// GPU culling: one thread per cell slot writes the instanceCount of its indirect draw.
// With occlusion it runs twice: EARLY -> pass 1 -> depth pyramid -> LATE -> pass 2.

struct Params {
  planes: array<vec4f, 6>, // normals point into the frustum
  cellCount: u32,
  flags: u32,
  near: f32,
  phase: u32,
  viewProj: mat4x4f,
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> boxes: array<vec4f>; // min, max per slot
@group(0) @binding(2) var<storage, read> selected: array<u32>;
@group(0) @binding(3) var<storage, read_write> args: array<u32>; // 5 u32 per slot
@group(0) @binding(4) var<storage, read_write> counters: array<atomic<u32>, 4>; // selected, visible, triangles, occluded
@group(0) @binding(5) var pyramid: texture_2d<f32>; // Hi-Z, max depth, level 0 = half resolution
@group(0) @binding(6) var<storage, read_write> visibility: array<u32>; // visible at the end of last frame
@group(0) @binding(7) var<storage, read_write> status: array<u32>; // STATUS_*, for overlay and minimap

const FLAG_FRUSTUM = 1u;
const FLAG_OCCLUSION = 2u;

const PHASE_EARLY = 0u;
const PHASE_LATE = 1u;
const PHASE_RESOLVE = 2u;

const STATUS_EMPTY = 0u;
const STATUS_UNSELECTED = 1u;
const STATUS_CULLED = 2u;
const STATUS_DRAWN = 3u;

// True when the box is entirely behind one of the planes.
fn outsideFrustum(center: vec3f, extent: vec3f) -> bool {
  for (var p = 0u; p < 6u; p++) {
    let plane = params.planes[p];
    if (dot(plane.xyz, center) + plane.w + dot(abs(plane.xyz), extent) < 0.0) {
      return true;
    }
  }
  return false;
}

// Max texels the screen rectangle may span at the level read: tighter test vs. more reads.
const MAX_SPAN = 4.0;

// Projects the box to a screen rectangle and checks its nearest depth against the pyramid.
// Boxes crossing the near plane count as visible.
fn occluded(lo: vec3f, hi: vec3f) -> bool {
  var minUV = vec2f(1.0);
  var maxUV = vec2f(-1.0);
  var nearestDepth = 1.0;

  for (var i = 0u; i < 8u; i++) {
    let corner = select(lo, hi, vec3<bool>((i & 1u) != 0u, (i & 2u) != 0u, (i & 4u) != 0u));
    let clip = params.viewProj * vec4f(corner, 1.0);
    if (clip.w < params.near) {
      return false;
    }
    let ndc = clip.xyz / clip.w;
    let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
    minUV = min(minUV, uv);
    maxUV = max(maxUV, uv);
    nearestDepth = min(nearestDepth, ndc.z);
  }
  minUV = clamp(minUV, vec2f(0.0), vec2f(1.0));
  maxUV = clamp(maxUV, vec2f(0.0), vec2f(1.0));

  // Level 0 texel range, rounded outwards (level 0 is floor(depth / 2), so odd sizes drift).
  let size0 = vec2f(textureDimensions(pyramid, 0));
  let first0 = vec2u(clamp(floor(minUV * size0), vec2f(0.0), size0 - 1.0));
  let last0 = vec2u(clamp(ceil(maxUV * size0), vec2f(0.0), size0 - 1.0));

  // Finest level where the rectangle spans at most MAX_SPAN texels; ranges are shifted down from
  // level 0 because uv * size drifts when the level sizes round down.
  let span0 = last0 - first0 + vec2u(1u);
  let largest = f32(max(span0.x, span0.y));
  let level = min(u32(max(ceil(log2(largest / MAX_SPAN)), 0.0)), textureNumLevels(pyramid) - 1u);
  let lastTexel = textureDimensions(pyramid, level) - vec2u(1u);
  let first = min(first0 >> vec2u(level), lastTexel);
  let last = min(last0 >> vec2u(level), lastTexel);

  // Hidden only if every texel is nearer than the box.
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

  // The minimap draws after both passes: restore "drawn by either pass" in the args.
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
    inFrustum = !outsideFrustum((lo + hi) * 0.5, (hi - lo) * 0.5);
  }

  var draw = inFrustum;
  // Two-pass: pass 1 draws what was visible last frame; the late phase tests everything in the
  // frustum against pass 1's depth, draws what pass 1 missed and updates the memory.
  if ((params.flags & FLAG_OCCLUSION) != 0u) {
    let drawnEarly = inFrustum && visibility[slot] == 1u;
    if (params.phase == PHASE_EARLY) {
      draw = drawnEarly;
    } else {
      let visibleNow = inFrustum && !occluded(lo, hi);
      draw = visibleNow && !drawnEarly;
      visibility[slot] = select(0u, 1u, visibleNow);
    }
  }

  args[slot * 5u + 1u] = select(0u, 1u, draw);

  // Bookkeeping: status for the overlay / minimap, and the counters.
  if (params.phase == PHASE_EARLY) {
    var state = STATUS_EMPTY;
    if (resident) { state = STATUS_UNSELECTED; }
    if (wanted) { state = STATUS_CULLED; }
    if (draw) { state = STATUS_DRAWN; }
    status[slot] = state;
    if (wanted) {
      atomicAdd(&counters[0], 1u);
    }
  } else if (draw) {
    status[slot] = STATUS_DRAWN;
  } else if (inFrustum && status[slot] != STATUS_DRAWN) {
    atomicAdd(&counters[3], 1u);
  }

  if (draw) {
    atomicAdd(&counters[1], 1u);
    atomicAdd(&counters[2], indexCount / 3u);
  }
}
