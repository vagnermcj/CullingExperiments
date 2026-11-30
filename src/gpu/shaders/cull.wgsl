// GPU culling: one thread per cell slot decides whether the cell is drawn.
//
// Without occlusion culling this runs once per frame (PHASE_EARLY). With it, it runs twice:
//   PHASE_EARLY -> render pass 1 -> depth pyramid built from that depth -> PHASE_LATE -> render pass 2.
// Each run rewrites the instanceCount of every cell's draw arguments, for the render pass that follows it.

struct Params {
  planes: array<vec4f, 6>, // (nx, ny, nz, d), normals pointing into the frustum
  cellCount: u32,          // slots in use (high-water mark)
  flags: u32,              // bit 0: frustum test on, bit 1: two-pass occlusion culling on
  near: f32,               // distance of the camera's near plane
  phase: u32,              // PHASE_* below
  viewProj: mat4x4f,       // world -> clip space of this frame's camera (depth 0 = near, 1 = far)
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> boxes: array<vec4f>;        // slot * 2 = min.xyz, slot * 2 + 1 = max.xyz
@group(0) @binding(2) var<storage, read> selected: array<u32>;       // 1 when the CPU selection wants the cell this frame
@group(0) @binding(3) var<storage, read_write> args: array<u32>;     // drawIndexedIndirect args, 5 u32 per slot
@group(0) @binding(4) var<storage, read_write> counters: array<atomic<u32>, 4>; // selected, visible, triangles, occluded
// Depth pyramid (Hi-Z): r32float, level 0 is half the depth buffer, each texel is the farthest depth of
// the pixels it covers. Not filterable: read it with textureLoad(pyramid, texel, level).r.
@group(0) @binding(5) var pyramid: texture_2d<f32>;
// Memory between frames, one u32 per slot. Nothing but this shader writes it; a slot starts at 0 when a
// cell is loaded into it.
@group(0) @binding(6) var<storage, read_write> visibility: array<u32>;
// What happened to the cell this frame (STATUS_*), for the box overlay, the counters and the minimap.
@group(0) @binding(7) var<storage, read_write> status: array<u32>;

const FLAG_FRUSTUM = 1u;
const FLAG_OCCLUSION = 2u;

const PHASE_EARLY = 0u;   // before render pass 1; the pyramid still holds an older frame
const PHASE_LATE = 1u;    // after the pyramid was rebuilt from render pass 1; before render pass 2
const PHASE_RESOLVE = 2u; // bookkeeping only, see main

const STATUS_EMPTY = 0u;      // no cell in the slot
const STATUS_UNSELECTED = 1u; // resident, but the HLOD selection does not want it
const STATUS_CULLED = 2u;     // selected, drawn by neither pass (outside the frustum or occluded)
const STATUS_DRAWN = 3u;      // drawn by render pass 1 or 2

// True when the box is entirely behind at least one frustum plane.
fn outsideFrustum(center: vec3f, extent: vec3f) -> bool {
  for (var p = 0u; p < 6u; p++) {
    let plane = params.planes[p];
    // Signed distance of the box centre to the plane, and how far the box reaches along the plane normal.
    let distance = dot(plane.xyz, center) + plane.w;
    let reach = dot(abs(plane.xyz), extent);
    // Even the box corner that is deepest inside is still behind the plane.
    if (distance + reach < 0.0) {
      return true;
    }
  }
  return false;
}

// Texels the screen rectangle may span, on its larger side, at the level the occlusion test reads. Larger:
// a tighter test for big rectangles (finer level), but up to (MAX_SPAN + 1)^2 texture reads per box.
const MAX_SPAN = 4.0;

// True when the box (world-space min / max corners) is certainly hidden behind the depth in the pyramid.
fn occluded(lo: vec3f, hi: vec3f) -> bool {
  // 1. Project the 8 corners: keep the screen rectangle (in uv) and the nearest depth. A box that crosses
  //    the near plane cannot be projected, so it counts as visible.
  // 2. Pick the finest pyramid level where the rectangle spans at most MAX_SPAN texels.
  // 3. Hidden only if the box's nearest depth is behind every texel the rectangle touches at that level.

    var corners = array<vec4f, 8>(
        vec4f(lo.x, lo.y, lo.z, 1.0),
        vec4f(lo.x, lo.y, hi.z, 1.0),
        vec4f(lo.x, hi.y, lo.z, 1.0),
        vec4f(lo.x, hi.y, hi.z, 1.0),
        vec4f(hi.x, lo.y, lo.z, 1.0),
        vec4f(hi.x, lo.y, hi.z, 1.0),
        vec4f(hi.x, hi.y, lo.z, 1.0),
        vec4f(hi.x, hi.y, hi.z, 1.0)
    );

    var minUV = vec2f(1.0, 1.0);
    var maxUV = vec2f(-1.0, -1.0);
    var nearestDepth = 1.0;

    for (var i = 0u; i < 8u; i = i + 1u) {
        let clip = params.viewProj * corners[i];
        if (clip.w < params.near) {
            return false; 
        }
        let ndc = clip.xy / clip.w;
        let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5); // NDC -> uv
        if (uv.x < minUV.x) { minUV.x = uv.x; }
        if (uv.y < minUV.y) { minUV.y = uv.y; }
        if (uv.x > maxUV.x) { maxUV.x = uv.x; }
        if (uv.y > maxUV.y) { maxUV.y = uv.y; }
        if (clip.z / clip.w < nearestDepth) { nearestDepth = clip.z / clip.w; }
    }

    minUV = vec2f(clamp(minUV.x, 0.0,1.0), clamp(minUV.y, 0.0,1.0));
    maxUV = vec2f(clamp(maxUV.x, 0.0,1.0), clamp(maxUV.y, 0.0,1.0));

    // Texel range at level 0. `first0` rounds down and `last0` rounds up: level 0 is floor(depth / 2), so
    // with an odd depth size uv * size can fall up to half a texel short of the texel that holds the pixel.
    let size0 = vec2f(textureDimensions(pyramid, 0));
    let first0 = vec2u(clamp(floor(minUV * size0), vec2f(0.0), size0 - 1.0));
    let last0 = vec2u(clamp(ceil(maxUV * size0), vec2f(0.0), size0 - 1.0));

    // Finest level where the rectangle spans at most MAX_SPAN texels on its larger side, instead of the
    // level where it fits in one texel: a big or elongated rectangle no longer ends up in the last levels,
    // where one texel is a third of the screen (or all of it) and any far pixel in it means "visible".
    let span0 = last0 - first0 + vec2u(1u);
    let largest = f32(max(span0.x, span0.y));
    let topLevel = textureNumLevels(pyramid) - 1u;
    let level = min(u32(max(ceil(log2(largest / MAX_SPAN)), 0.0)), topLevel);

    // Texel i of level n covers the level 0 texels from i << n on (each level halves, rounding down, and
    // the last texel takes the leftover), so the range is a shift, not uv * size of the level: the sizes
    // are rounded down at every level and uv * size drifts away from the texel that covers the pixel.
    let lastTexel = textureDimensions(pyramid, level) - vec2u(1u);
    let first = min(first0 >> vec2u(level), lastTexel);
    let last = min(last0 >> vec2u(level), lastTexel);

    // At most (MAX_SPAN + 1)^2 texels. Hidden only if every one of them is nearer than the box; the first
    // texel at or behind the box's nearest depth settles it as visible.
    for (var y = first.y; y <= last.y; y++) {
        for (var x = first.x; x <= last.x; x++) {
            if (textureLoad(pyramid, vec2u(x, y), level).r >= nearestDepth) {
                return false;
            }
        }
    }
    return true;
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x;
  if (slot >= params.cellCount) {
    return;
  }

  // The minimap draws after both passes, when the draw arguments only hold render pass 2: put back
  // "drawn by either pass" from the status.
  if (params.phase == PHASE_RESOLVE) {
    args[slot * 5u + 1u] = select(0u, 1u, status[slot] == STATUS_DRAWN);
    return;
  }

  let indexCount = args[slot * 5u];
  let resident = indexCount > 0u;
  let wanted = resident && selected[slot] != 0u;

  let lo = boxes[slot * 2u].xyz;
  let hi = boxes[slot * 2u + 1u].xyz;

  var inFrustum = wanted;
  if (inFrustum && (params.flags & FLAG_FRUSTUM) != 0u) {
    if (outsideFrustum((lo + hi) * 0.5, (hi - lo) * 0.5)) {
      inFrustum = false;
    }
  }

  // Whether the render pass that follows this run draws the cell.
  var draw = inFrustum;

  if ((params.flags & FLAG_OCCLUSION) != 0u ) {
    // Two-pass occlusion culling. `visibility[slot]` is 1 when the cell was visible at the end of the
    // last frame.
    //   PHASE_EARLY: the pyramid is stale, so pass 1 draws what was visible last frame (the occluders).
    //   PHASE_LATE: every cell in the frustum is tested against the depth of pass 1; pass 2 draws the
    //     visible ones that pass 1 missed, and the result becomes the memory for the next frame.
    // A wrong memory only costs a wasted draw in pass 1; nothing visible is ever left out.
    if(params.phase == PHASE_EARLY) //First Pass
    {
      draw = (inFrustum && (visibility[slot] == 1u));
    }
    else if(params.phase == PHASE_LATE)
    {
     let drawnEarly = (inFrustum && (visibility[slot] == 1u));
     let visibleNow = (inFrustum && !occluded(lo, hi));
     draw = (visibleNow && !drawnEarly);
     visibility[slot] = select(0u, 1u, visibleNow);
    }
  }

  // instanceCount is what turns the CPU-recorded draw into a real draw (1) or a no-op (0).
  args[slot * 5u + 1u] = select(0u, 1u, draw);

  // Bookkeeping, derived from `draw`: status for the overlay / minimap, and the counters.
  if (params.phase == PHASE_EARLY) {
    var state = STATUS_EMPTY;
    if (resident) { state = STATUS_UNSELECTED; }
    // Culled unless one of the two passes draws it.
    if (wanted) { state = STATUS_CULLED; }
    if (draw) { state = STATUS_DRAWN; }
    status[slot] = state;
    if (wanted) {
      atomicAdd(&counters[0], 1u);
    }
  } else {
    let drawnEarly = status[slot] == STATUS_DRAWN;
    if (draw) {
      status[slot] = STATUS_DRAWN;
    } else if (inFrustum && !drawnEarly) {
      atomicAdd(&counters[3], 1u);
    }
  }

  if (draw) {
    atomicAdd(&counters[1], 1u);
    atomicAdd(&counters[2], indexCount / 3u);
  }
}
