export type Vec3Tuple = [number, number, number]

export interface CadMetadata {
  version: string
  type: 'envmesh'
  name: string
  boundingBox: { min: Vec3Tuple; max: Vec3Tuple }
  coreBoundingBox?: { min: Vec3Tuple; max: Vec3Tuple }
  hierarchy: { firstChunkSize: number; stepSize: number; recordSize?: number }
  geometry: { url: string; format: string }
  bufferZones?: { url: string; format: string; name: string; triangleRatio?: number }[]
  triangleCount: number
  nodeCount: number
}

/** raw = geometry.bin, lod1 = geometry_lod.bin, lod2 = geometry_lod2.bin */
export type GeometryTier = 'raw' | 'lod1' | 'lod2'

/** A cell chunk decoded to typed arrays (no three.js types, so it can cross a worker boundary). */
export interface DecodedCell {
  positions: Float32Array<ArrayBuffer>
  /** Signed normalized, 4 bytes per vertex (the 4th is padding). */
  normals: Int8Array<ArrayBuffer>
  /** Unsigned normalized RGBA, 4 bytes per vertex. */
  colors: Uint8Array<ArrayBuffer>
  indices: Uint32Array<ArrayBuffer>
  /** min x, y, z, max x, y, z of the vertices. */
  box: [number, number, number, number, number, number]
}

/** Where decoded cells go; the GPU cell store implements it. */
export interface CellSink {
  /** Uploads a cell and returns its slot, or -1 when the sink is full. */
  addCell(cell: DecodedCell): number
  removeCell(slot: number): void
  /** Whether the HLOD selection wants the cell drawn this frame. */
  setSelected(slot: number, selected: boolean): void
}

export interface CadLoadProgress {
  phase: 'metadata' | 'hierarchy' | 'ready'
  loaded: number
  total: number
}

export interface CadStats {
  datasetTriangles: number
  datasetCells: number
  selectedCells: number
  selectedTriangles: number
  residentCells: number
  residentTriangles: number
  residentBytes: number
  cellsRaw: number
  cellsLod1: number
  cellsLod2: number
  pendingLoads: number
  failedLoads: number
  /** Cells installed since the model was created (a tier swap counts as one). */
  installedLoads: number
  /** Loads dropped before finishing since the model was created: the cell stopped being selected, or its wanted tier changed. */
  cancelledLoads: number
  visitedCells: number
}

export interface CadSettings {
  triangleBudget: number
  /** Cells projecting to fewer pixels than this are not descended into. */
  minScreenPixels: number
  /** Below this projected size a cell is drawn with the lod2 tier. */
  lod2BelowPixels: number
  /** Below this projected size (and above lod2's) a cell is drawn with the lod1 tier. */
  lod1BelowPixels: number
  maxResidentMB: number
  frozen: boolean
  /**
   * The least a cell with geometry costs against the budget, in triangles; 0 charges triangles only.
   * A cell is a draw call whatever it holds, so without a floor the budget fills up with tiny cells.
   */
  cellOverheadTriangles: number
  /**
   * The traversal only goes below a cell once the cell's own geometry is resident (at any tier).
   * Off, it descends into subtrees that cannot draw yet and requests all of them at once.
   */
  descendLoadedOnly: boolean
}
