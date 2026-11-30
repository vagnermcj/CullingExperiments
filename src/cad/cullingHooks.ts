import { Matrix4, type Box3, type PerspectiveCamera } from 'three'
import { PLANE_COUNT, extractFrustumPlanes } from '../gpu/frustum'

export type CullingMode = 'none' | 'cpu-frustum' | 'frustum' | 'occlusion' | 'frustum+occlusion'

export const CULLING_MODES: { id: CullingMode; label: string }[] = [
  { id: 'none', label: 'No technique' },
  { id: 'cpu-frustum', label: 'Frustum (CPU baseline)' },
  { id: 'frustum', label: 'Frustum' },
  { id: 'occlusion', label: 'Occlusion' },
  { id: 'frustum+occlusion', label: 'Frustum + occlusion' },
]

/** The active scenario (set from the benchmark panel) and the debug freeze of the culling frustum. */
export const cullingConfig: { mode: CullingMode; freeze: boolean } = {
  mode: 'frustum',
  freeze: false,
}

export const usesFrustum = (mode: CullingMode): boolean =>
  mode === 'frustum' || mode === 'frustum+occlusion'

export const usesOcclusion = (mode: CullingMode): boolean =>
  mode === 'occlusion' || mode === 'frustum+occlusion'

/** The frustum test runs on the CPU, during the HLOD traversal (the GPU test is off in this mode). */
export const usesCpuFrustum = (mode: CullingMode): boolean => mode === 'cpu-frustum'

// CPU baseline: hierarchical view frustum culling over the HLOD octree (RTR4 19.4). The planes and the
// box / plane test are the same as in `cull.wgsl`, so the CPU and GPU scenarios differ only in where the
// test runs and in what it prunes: here one test drops a whole subtree, before it is selected or loaded.

const viewProjection = new Matrix4()
const planes = new Float32Array(PLANE_COUNT * 4)
let cpuFrustum = false
let havePlanes = false

/** Called once at the start of every HLOD selection pass. */
export const beginFrame = (camera: PerspectiveCamera): void => {
  cpuFrustum = usesCpuFrustum(cullingConfig.mode)
  if (!cpuFrustum) {
    havePlanes = false
    return
  }
  // The culling frustum follows the camera unless frozen, like the GPU one.
  if (!cullingConfig.freeze || !havePlanes) {
    viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    extractFrustumPlanes(viewProjection, planes)
    havePlanes = true
  }
}

/**
 * Asked for every candidate cell during traversal, with the cell's subtree bounds (it already
 * encloses all descendants). Returning false drops the cell and everything below it.
 */
export const isCellVisible = (box: Box3): boolean => {
  if (!cpuFrustum) return true

  const { min, max } = box
  const cx = (min.x + max.x) * 0.5
  const cy = (min.y + max.y) * 0.5
  const cz = (min.z + max.z) * 0.5
  const ex = (max.x - min.x) * 0.5
  const ey = (max.y - min.y) * 0.5
  const ez = (max.z - min.z) * 0.5

  for (let p = 0; p < PLANE_COUNT * 4; p += 4) {
    const nx = planes[p]
    const ny = planes[p + 1]
    const nz = planes[p + 2]
    // Signed distance of the box centre to the plane, and how far the box reaches along the plane normal.
    const distance = nx * cx + ny * cy + nz * cz + planes[p + 3]
    const reach = Math.abs(nx) * ex + Math.abs(ny) * ey + Math.abs(nz) * ez
    // Even the box corner that is deepest inside is still behind the plane: the whole subtree is outside.
    if (distance + reach < 0) return false
  }
  return true
}
