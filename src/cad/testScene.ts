import * as THREE from 'three'
import type { CadStats, CellSink, DecodedCell } from './types'

/** Which scene the page shows, chosen with the `?scene=` URL parameter. */
export type SceneId = 'cad' | 'wall'

export const activeScene: SceneId =
  new URLSearchParams(window.location.search).get('scene') === 'wall' ? 'wall' : 'cad'

/** Reloads the page on another scene; the GPU state is simply rebuilt from scratch. */
export const switchScene = (scene: SceneId): void => {
  if (scene === activeScene) return
  const url = new URL(window.location.href)
  if (scene === 'cad') url.searchParams.delete('scene')
  else url.searchParams.set('scene', scene)
  window.location.assign(url)
}

/** What the frame loop and the benchmark need from a scene, CAD model or synthetic. */
export interface SceneModel {
  readonly metadata: { name: string }
  readonly coreBounds: THREE.Box3
  update(camera: THREE.PerspectiveCamera, viewportHeight: number): void
}

type Vec3 = [number, number, number]

// Wall, in metres: it stands on the ground in the z = 0 plane, with a window in the middle.
const WALL_HALF_WIDTH = 40
const WALL_HEIGHT = 30
const WALL_HALF_THICKNESS = 0.5
const WINDOW_HALF_WIDTH = 4
const WINDOW_BOTTOM = 3
const WINDOW_TOP = 3

// One face per row: outward normal, then the four corners (as 0/1 selectors of min/max per axis).
const FACES: { normal: Vec3; corners: Vec3[] }[] = [
  {
    normal: [1, 0, 0],
    corners: [
      [1, 0, 0],
      [1, 1, 0],
      [1, 1, 1],
      [1, 0, 1],
    ],
  },
  {
    normal: [-1, 0, 0],
    corners: [
      [0, 0, 0],
      [0, 0, 1],
      [0, 1, 1],
      [0, 1, 0],
    ],
  },
  {
    normal: [0, 1, 0],
    corners: [
      [0, 1, 0],
      [0, 1, 1],
      [1, 1, 1],
      [1, 1, 0],
    ],
  },
  {
    normal: [0, -1, 0],
    corners: [
      [0, 0, 0],
      [1, 0, 0],
      [1, 0, 1],
      [0, 0, 1],
    ],
  },
  {
    normal: [0, 0, 1],
    corners: [
      [0, 0, 1],
      [1, 0, 1],
      [1, 1, 1],
      [0, 1, 1],
    ],
  },
  {
    normal: [0, 0, -1],
    corners: [
      [0, 0, 0],
      [0, 1, 0],
      [1, 1, 0],
      [1, 0, 0],
    ],
  },
]

/** An axis-aligned box as one cell: 24 vertices (flat-shaded faces), 12 triangles. */
const boxCell = (min: Vec3, max: Vec3, color: THREE.Color): DecodedCell => {
  const positions = new Float32Array(24 * 3)
  const normals = new Int8Array(24 * 4)
  const colors = new Uint8Array(24 * 4)
  const indices = new Uint32Array(36)
  const rgb = [color.r, color.g, color.b].map((c) => Math.round(c * 255))

  FACES.forEach(({ normal, corners }, face) => {
    corners.forEach((corner, k) => {
      const v = face * 4 + k
      for (let axis = 0; axis < 3; axis++) {
        positions[v * 3 + axis] = corner[axis] ? max[axis] : min[axis]
        normals[v * 4 + axis] = normal[axis] * 127
      }
      colors.set([rgb[0], rgb[1], rgb[2], 255], v * 4)
    })
    const base = face * 4
    indices.set([base, base + 1, base + 2, base, base + 2, base + 3], face * 6)
  })

  return { positions, normals, colors, indices, box: [...min, ...max] }
}

/** Deterministic pseudo-random number in [0, 1), so the scene is the same on every load. */
const hash = (n: number): number => {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453
  return s - Math.floor(s)
}

const buildWallScene = (): DecodedCell[] => {
  const cells: DecodedCell[] = []
  const ground = new THREE.Color(0.25, 0.3, 0.25)
  const wall = new THREE.Color(0.6, 0.6, 0.62)
  const t = WALL_HALF_THICKNESS

  cells.push(boxCell([-60, -0.5, -90], [60, 0, 60], ground))

  // The wall is four separate cells around the window, so hiding something behind it needs the
  // occluders to fuse in the depth pyramid (no single cell covers the whole wall).
  cells.push(boxCell([-WALL_HALF_WIDTH, 0, -t], [-WINDOW_HALF_WIDTH, WALL_HEIGHT, t], wall))
  cells.push(boxCell([WINDOW_HALF_WIDTH, 0, -t], [WALL_HALF_WIDTH, WALL_HEIGHT, t], wall))
  cells.push(boxCell([-WINDOW_HALF_WIDTH, 0, -t], [WINDOW_HALF_WIDTH, WINDOW_BOTTOM, t], wall))
  cells.push(
    boxCell([-WINDOW_HALF_WIDTH, WINDOW_TOP, -t], [WINDOW_HALF_WIDTH, WALL_HEIGHT, t], wall),
  )

  // A grid of objects behind the wall (-z side). The grid is wider than the wall, so the outer
  // columns stay visible from the front, and every fourth column is a tower taller than the wall.
  const columns = 15
  const rows = 8
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < columns; col++) {
      const id = row * columns + col
      const x = (col - (columns - 1) / 2) * 4
      const z = -8 - row * 8
      const half = 0.6 + hash(id) * 0.8
      const height = false ? WALL_HEIGHT + 4 + hash(id + 0.5) * 4 : 1.5 + hash(id + 0.5) * 5
      const color = new THREE.Color().setHSL(hash(id + 0.25), 0.65, 0.5)
      cells.push(boxCell([x - half, 0, z - half], [x + half, height, z + half], color))
    }
  }

  // A few objects in front of the wall (+z side): never occluded when looking from the front.
  for (let i = 0; i < 5; i++) {
    const x = (i - 2) * 7
    const color = new THREE.Color().setHSL(0.08, 0.8, 0.35 + i * 0.08)
    cells.push(boxCell([x - 1, 0, 9], [x + 1, 2 + i * 0.5, 11], color))
  }

  return cells
}

/**
 * A small synthetic scene to validate occlusion culling: a wall with a window, objects behind it
 * and a few in front. Every box is one cell in the sink, always selected (there is no HLOD), so
 * what is drawn depends only on the GPU culling.
 */
export class WallTestScene implements SceneModel {
  readonly metadata = { name: 'Wall test scene' }
  readonly coreBounds = new THREE.Box3()

  constructor(sink: CellSink, stats: CadStats) {
    const cells = buildWallScene()
    let triangles = 0
    let bytes = 0
    for (const cell of cells) {
      const slot = sink.addCell(cell)
      if (slot < 0) throw new Error('GPU cell store is full')
      sink.setSelected(slot, true)
      triangles += cell.indices.length / 3
      bytes +=
        cell.positions.byteLength +
        cell.normals.byteLength +
        cell.colors.byteLength +
        cell.indices.byteLength
    }
    // The ground (first cell) is left out so the framing and the benchmark path follow the wall and the objects.
    for (const cell of cells.slice(1)) {
      const [x0, y0, z0, x1, y1, z1] = cell.box
      this.coreBounds.expandByPoint(new THREE.Vector3(x0, y0, z0))
      this.coreBounds.expandByPoint(new THREE.Vector3(x1, y1, z1))
    }

    stats.datasetCells = cells.length
    stats.datasetTriangles = triangles
    stats.selectedCells = cells.length
    stats.selectedTriangles = triangles
    stats.residentCells = cells.length
    stats.residentTriangles = triangles
    stats.residentBytes = bytes
    stats.cellsRaw = cells.length
  }

  /** Places the camera in front of the wall at eye height, where the wall hides most of the objects. */
  placeCamera(camera: THREE.PerspectiveCamera): void {
    camera.position.set(0, 2, 40)
    camera.lookAt(0, 4, 0)
  }

  update(): void {
    // Static scene: nothing to select or stream.
  }
}
