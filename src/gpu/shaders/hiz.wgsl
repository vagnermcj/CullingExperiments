// Hi-Z reduction, one dispatch per level: each dst texel keeps the max depth of the src block it
// covers. Level 0 reads the depth buffer; sizes follow max(1, floor(src / 2)).

@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var dst: texture_storage_2d<r32float, write>;

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dstSize = textureDimensions(dst);
  if (any(id.xy >= dstSize)) {
    return;
  }
  let srcSize = textureDimensions(src);

  // dst (x, y) covers src from (2x, 2y), 3 texels wide on odd axes so nothing is dropped; max is the
  // conservative depth. Coordinates are clamped for 1-texel-wide sources.

  let x_max = select(2u, 1u, srcSize.x % 2u == 0u);
  let y_max = select(2u, 1u, srcSize.y % 2u == 0u);
  var depth = 0.0;

  for (var y = 0u; y <= y_max; y = y + 1u) {
    for (var x = 0u; x <= x_max; x = x + 1u) {
      let coords = min(id.xy * 2u + vec2u(x, y), srcSize - vec2u(1u));
      let src_texel = textureLoad(src, coords, 0).r;
      depth = max(depth, src_texel);
    }
  }
  
  textureStore(dst, id.xy, vec4f(depth, 0.0, 0.0, 1.0));
}
