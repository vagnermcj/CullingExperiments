import * as THREE from 'three'
import { CHUNK_FORMATS, isChunkFormat } from './cellDecode'
import { CellDecodePool } from './cellDecodePool'
import { beginFrame, isCellVisible } from './cullingHooks'
import { Hierarchy, type TierRange } from './hierarchy'
import type {
  CadLoadProgress,
  CadMetadata,
  CadSettings,
  CadStats,
  CellSink,
  DecodedCell,
  GeometryTier,
} from './types'

const MAX_CONCURRENT_FETCHES = 6
const ABANDON_MS = 2000
const SWEEP_MS = 250
const RETRY_BASE_MS = 750
const RETRY_MAX_MS = 30_000
/** When the GPU store has no room for a new cell: how many of the oldest cells go at a time, and how often to retry. */
const STORE_FULL_BATCH = 128
const STORE_FULL_RETRIES = 8
const MB = 2 ** 20

const TIER_RANK: Record<GeometryTier, number> = { raw: 0, lod1: 1, lod2: 2 }

export const createDefaultSettings = (): CadSettings => ({
  triangleBudget: 3_000_000,
  minScreenPixels: 5,
  lod2BelowPixels: 25,
  lod1BelowPixels: 80,
  maxResidentMB: 1000,
  frozen: false,
  cellOverheadTriangles: 2000,
  descendLoadedOnly: true,
})

export const createEmptyStats = (): CadStats => ({
  datasetTriangles: 0,
  datasetCells: 0,
  selectedCells: 0,
  selectedTriangles: 0,
  residentCells: 0,
  residentTriangles: 0,
  residentBytes: 0,
  cellsRaw: 0,
  cellsLod1: 0,
  cellsLod2: 0,
  pendingLoads: 0,
  failedLoads: 0,
  installedLoads: 0,
  cancelledLoads: 0,
  visitedCells: 0,
})

interface CellState {
  index: number
  hasGeometry: boolean
  /** Slot in the cell sink holding the resident geometry, or -1. */
  slot: number
  tier: GeometryTier | null
  triangles: number
  bytes: number
  loading: GeometryTier | null
  abort: AbortController | null
  failures: number
  retryAt: number
  selectedFrame: number
  selectedAt: number
  priority: number
  wanted: GeometryTier
}

interface FetchJob {
  state: CellState
  tier: GeometryTier
  offset: number
  size: number
  signal: AbortSignal
}

/** Binary max-heap of (cell index, key). */
class MaxHeap {
  private items: number[] = []
  private keys: number[] = []

  get size(): number {
    return this.items.length
  }

  clear(): void {
    this.items.length = 0
    this.keys.length = 0
  }

  push(item: number, key: number): void {
    let i = this.items.length
    this.items.push(item)
    this.keys.push(key)
    while (i > 0) {
      const parent = (i - 1) >> 1
      if (this.keys[parent] >= key) break
      this.items[i] = this.items[parent]
      this.keys[i] = this.keys[parent]
      i = parent
    }
    this.items[i] = item
    this.keys[i] = key
  }

  peekKey(): number {
    return this.keys[0]
  }

  pop(): number {
    const top = this.items[0]
    const item = this.items.pop()!
    const key = this.keys.pop()!
    const n = this.items.length
    if (n > 0) {
      let i = 0
      for (;;) {
        let child = 2 * i + 1
        if (child >= n) break
        if (child + 1 < n && this.keys[child + 1] > this.keys[child]) child++
        if (this.keys[child] <= key) break
        this.items[i] = this.items[child]
        this.keys[i] = this.keys[child]
        i = child
      }
      this.items[i] = item
      this.keys[i] = key
    }
    return top
  }
}

const median3 = (x: number, y: number, z: number) =>
  x <= y ? (y <= z ? y : x <= z ? z : x) : x <= z ? x : y <= z ? z : y

const fetchRange = async (
  url: string,
  offset: number,
  size: number,
  signal: AbortSignal,
): Promise<ArrayBuffer> => {
  const res = await fetch(url, {
    headers: { Range: `bytes=${offset}-${offset + size - 1}` },
    signal,
  })
  // A server that ignores Range answers 200 with the whole multi-GB file; refuse it.
  if (res.status !== 206) {
    void res.body?.cancel()
    throw new Error(`${url}: expected 206 Partial Content, got ${res.status}`)
  }
  return res.arrayBuffer()
}

const fetchWithProgress = async (
  url: string,
  expectedBytes: number,
  onProgress: (loaded: number, total: number) => void,
): Promise<ArrayBuffer> => {
  const res = await fetch(url)
  if (!res.ok || !res.body) throw new Error(`${url}: HTTP ${res.status}`)
  let buffer = new Uint8Array(
    expectedBytes > 0 ? expectedBytes : Number(res.headers.get('content-length')) || 1 << 20,
  )
  let loaded = 0
  const reader = res.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (loaded + value.length > buffer.length) {
      const grown = new Uint8Array(Math.max(buffer.length * 1.5, loaded + value.length))
      grown.set(buffer.subarray(0, loaded))
      buffer = grown
    }
    buffer.set(value, loaded)
    loaded += value.length
    onProgress(loaded, expectedBytes || buffer.length)
  }
  return loaded === buffer.length ? buffer.buffer : buffer.buffer.slice(0, loaded)
}

const guessRecordSize = (totalBytes: number): number => {
  for (const size of [70, 58, 46]) if (totalBytes % size === 0) return size
  return 70
}

export class CadModel {
  /** Mutated by the control panel; read every frame. */
  readonly settings: CadSettings
  readonly stats: CadStats
  readonly coreBounds: THREE.Box3
  readonly metadata: CadMetadata

  private readonly hierarchy: Hierarchy
  private readonly urls: Record<GeometryTier, string | null>
  private readonly tierRatio: Record<GeometryTier, number>
  private readonly sink: CellSink
  private readonly decoder: CellDecodePool
  private readonly states = new Map<number, CellState>()
  private readonly heap = new MaxHeap()
  private readonly scratchBox = new THREE.Box3()
  private readonly scratchCenter = new THREE.Vector3()
  private readonly scratchRange: TierRange = { offset: 0, size: 0 }

  private selected: CellState[] = []
  private pending: FetchJob[] = []
  /** Cancelled jobs stay in `pending` (aborted) until the next compaction, see `cancelLoad`. */
  private pendingHasAborted = false
  private activeFetches = 0
  private failed = new Set<CellState>()
  private frame = 0
  private lastSweep = 0
  private residentBytes = 0
  private residentTriangles = 0
  private residentCells = 0

  constructor(
    metadata: CadMetadata,
    hierarchy: Hierarchy,
    baseUrl: string,
    settings: CadSettings,
    stats: CadStats,
    sink: CellSink,
  ) {
    this.metadata = metadata
    this.sink = sink
    this.hierarchy = hierarchy
    this.settings = settings
    this.stats = stats
    const format = metadata.geometry.format
    if (!isChunkFormat(format)) throw new Error(`Unsupported geometry format: ${format}`)
    this.decoder = new CellDecodePool(CHUNK_FORMATS[format].deflated)
    const zone = (name: string) => metadata.bufferZones?.find((z) => z.name === name)
    this.urls = {
      raw: `${baseUrl}/${metadata.geometry.url}`,
      lod1: zone('lod') ? `${baseUrl}/${zone('lod')!.url}` : null,
      lod2: zone('lod2') ? `${baseUrl}/${zone('lod2')!.url}` : null,
    }
    this.tierRatio = {
      raw: 1,
      lod1: zone('lod')?.triangleRatio ?? 0.35,
      lod2: zone('lod2')?.triangleRatio ?? 0.12,
    }
    const core = metadata.coreBoundingBox ?? metadata.boundingBox
    this.coreBounds = new THREE.Box3(new THREE.Vector3(...core.min), new THREE.Vector3(...core.max))
    stats.datasetTriangles = metadata.triangleCount
    stats.datasetCells = hierarchy.count
  }

  /** Runs the HLOD selection and starts the loads it needs. Call once per frame, before rendering. */
  update(camera: THREE.PerspectiveCamera, viewportHeight: number): void {
    if (!this.settings.frozen) this.select(camera, viewportHeight)
    this.sweepAbandoned()
    this.compactPending()
    this.refreshStats()
  }

  // Drops every resident cell and every queued or in-flight load; the next `update` streams from
  // scratch. The benchmark calls it before each run, so no run inherits the cache of the one before.
  resetCache(): void {
    for (const state of this.states.values()) this.release(state)
    this.states.clear()
    this.failed.clear()
    this.selected = []
    this.pending.length = 0
    this.pendingHasAborted = false
    this.refreshStats()
  }

  dispose(): void {
    this.resetCache()
    this.decoder.dispose()
  }

  private tierAvailable(index: number, tier: GeometryTier): boolean {
    return (
      this.urls[tier] !== null && this.hierarchy.tierRange(index, tier, this.scratchRange).size > 0
    )
  }

  /** The coarsest tier this cell ships that is no coarser than `preferred`; cells missing a tier use the next finer one. */
  private resolveTier(index: number, preferred: GeometryTier): GeometryTier {
    if (preferred === 'lod2' && this.tierAvailable(index, 'lod2')) return 'lod2'
    if (preferred !== 'raw' && this.tierAvailable(index, 'lod1')) return 'lod1'
    return 'raw'
  }

  /** Projected size in pixels: median half-extent of the box plus a proximity term, over distance. */
  private screenSize(
    index: number,
    camera: THREE.PerspectiveCamera,
    angular: number,
    proximity: number,
  ): number {
    const box = this.hierarchy.readBox(index, this.scratchBox)
    const sx = box.max.x - box.min.x
    const sy = box.max.y - box.min.y
    const sz = box.max.z - box.min.z
    const radius = median3(sx, sy, sz) * 0.5
    const distance = camera.position.distanceTo(box.getCenter(this.scratchCenter))
    if (distance < radius) return Infinity
    return (radius * angular + proximity) / distance
  }

  private tierForSize(size: number): GeometryTier {
    if (size < this.settings.lod2BelowPixels) return 'lod2'
    if (size < this.settings.lod1BelowPixels) return 'lod1'
    return 'raw'
  }

  private satisfies(state: CellState, wanted: GeometryTier): boolean {
    return state.slot >= 0 && state.tier !== null && TIER_RANK[state.tier] <= TIER_RANK[wanted]
  }

  private getState(index: number): CellState {
    let state = this.states.get(index)
    if (!state) {
      state = {
        index,
        hasGeometry: this.hierarchy.tierRange(index, 'raw', this.scratchRange).size > 0,
        slot: -1,
        tier: null,
        triangles: 0,
        bytes: 0,
        loading: null,
        abort: null,
        failures: 0,
        retryAt: 0,
        selectedFrame: 0,
        selectedAt: 0,
        priority: 0,
        wanted: 'raw',
      }
      this.states.set(index, state)
    }
    return state
  }

  private select(camera: THREE.PerspectiveCamera, viewportHeight: number): void {
    const frame = ++this.frame
    const now = performance.now()
    const { settings, hierarchy, heap } = this
    const angular = (viewportHeight * 0.5) / Math.tan(THREE.MathUtils.degToRad(camera.fov) * 0.5)
    const proximity = viewportHeight * 0.25
    beginFrame(camera)

    const selected: CellState[] = []
    // `used` is what the budget is charged (triangles, or the per-cell floor); `triangles` is the geometry alone.
    let used = 0
    let triangles = 0
    let visited = 0
    heap.clear()
    heap.push(0, this.screenSize(0, camera, angular, proximity))

    // Best-first by projected size, so the budget goes to what is biggest on screen.
    while (heap.size > 0) {
      const size = heap.peekKey()
      const index = heap.pop()
      visited++
      if (size < settings.minScreenPixels) continue
      if (used >= settings.triangleBudget) break
      if (!isCellVisible(hierarchy.readBox(index, this.scratchBox))) continue

      const state = this.getState(index)
      const wanted = this.resolveTier(index, this.tierForSize(size))
      let cost = 0
      let cellTriangles = 0
      if (state.hasGeometry) {
        cellTriangles = this.satisfies(state, wanted)
          ? state.triangles
          : hierarchy.numTriangles(index) * this.tierRatio[wanted]
        cost = Math.max(cellTriangles, settings.cellOverheadTriangles)
      }
      if (used + cost > settings.triangleBudget) continue

      used += cost
      triangles += cellTriangles
      state.selectedFrame = frame
      state.selectedAt = now
      state.priority = size
      state.wanted = wanted
      selected.push(state)

      // Descent rule: a cell whose own geometry is not resident yet stops the descent. Refinement is
      // ADD, so nothing below it could draw without a hole above, and going on would select (and
      // request) the whole subtree at once. Cells with no geometry of their own pass through, and so
      // do cells whose load keeps failing: one bad chunk must not hide everything below it.
      const descend =
        !settings.descendLoadedOnly || !state.hasGeometry || state.slot >= 0 || state.failures > 0
      const first = hierarchy.firstChild[index]
      if (descend && first >= 0) {
        const mask = hierarchy.childMask(index)
        let k = 0
        for (let slot = 0; slot < 8; slot++) {
          if (!(mask & (1 << slot))) continue
          const child = first + k++
          heap.push(child, this.screenSize(child, camera, angular, proximity))
        }
      }
    }

    // The GPU culling pass draws the cells flagged here (minus what it culls).
    for (const state of this.selected) {
      if (state.selectedFrame !== frame && state.slot >= 0) this.sink.setSelected(state.slot, false)
    }
    for (const state of selected) {
      if (state.slot >= 0) this.sink.setSelected(state.slot, true)
      if (state.hasGeometry && !this.satisfies(state, state.wanted)) this.requestLoad(state)
    }
    this.selected = selected
    this.stats.visitedCells = visited
    this.stats.selectedTriangles = triangles

    this.evictOverCap(frame)
  }

  private requestLoad(state: CellState): void {
    if (state.loading === state.wanted) return
    if (state.failures > 0 && performance.now() < state.retryAt) return
    if (this.residentBytes >= this.settings.maxResidentMB * MB) return
    if (state.loading) {
      this.cancelLoad(state)
      this.stats.cancelledLoads++
    }

    const range = this.hierarchy.tierRange(state.index, state.wanted, { offset: 0, size: 0 })
    if (range.size === 0) return
    const abort = new AbortController()
    state.abort = abort
    state.loading = state.wanted
    this.pending.push({
      state,
      tier: state.wanted,
      offset: range.offset,
      size: range.size,
      signal: abort.signal,
    })
    this.pump()
  }

  private cancelLoad(state: CellState): void {
    state.abort?.abort()
    state.abort = null
    state.loading = null
    // Aborted queued jobs stay in the queue (removing them was quadratic with tens of thousands);
    // `pump` skips them and `compactPending` drops them once per frame.
    this.pendingHasAborted = true
  }

  /** Drops the cancelled jobs from the queue in one pass. */
  private compactPending(): void {
    if (!this.pendingHasAborted) return
    this.pending = this.pending.filter((job) => !job.signal.aborted)
    this.pendingHasAborted = false
  }

  private pump(): void {
    while (this.activeFetches < MAX_CONCURRENT_FETCHES && this.pending.length > 0) {
      let best = -1
      for (let i = 0; i < this.pending.length; i++) {
        const job = this.pending[i]
        if (job.signal.aborted) continue
        if (best < 0 || job.state.priority > this.pending[best].state.priority) best = i
      }
      if (best < 0) {
        this.compactPending() // only cancelled jobs were left
        break
      }
      const [job] = this.pending.splice(best, 1)
      void this.run(job)
    }
  }

  private async run(job: FetchJob): Promise<void> {
    const { state, tier, signal } = job
    this.activeFetches++
    try {
      const buf = await fetchRange(this.urls[tier]!, job.offset, job.size, signal)
      if (signal.aborted) return
      const cell = await this.decoder.decode(buf)
      if (signal.aborted) return
      this.install(state, tier, cell)
    } catch (error) {
      if (!signal.aborted) {
        state.failures++
        state.retryAt =
          performance.now() + Math.min(RETRY_BASE_MS * 2 ** (state.failures - 1), RETRY_MAX_MS)
        this.failed.add(state)
        if (state.failures <= 2)
          console.warn(`[CadModel] cell ${state.index} (${tier}) failed:`, error)
      }
    } finally {
      this.activeFetches--
      if (state.loading === tier && state.abort?.signal === signal) {
        state.loading = null
        state.abort = null
      }
      this.pump()
    }
  }

  private install(state: CellState, tier: GeometryTier, cell: DecodedCell): void {
    // The store runs out of slots or pages long before the byte cap when the cells are small, so a full
    // store makes room the same way the cap does: the cells not selected for the longest time go.
    let slot = this.sink.addCell(cell)
    for (let attempt = 0; slot < 0 && attempt < STORE_FULL_RETRIES; attempt++) {
      if (this.evictOldest(STORE_FULL_BATCH, state) === 0) break
      slot = this.sink.addCell(cell)
    }
    if (slot < 0) throw new Error('GPU cell store is full')

    // The old geometry (another tier of the same cell) is released only once the new one is in.
    this.release(state)
    state.slot = slot
    state.tier = tier
    state.triangles = cell.indices.length / 3
    state.bytes =
      cell.positions.byteLength +
      cell.normals.byteLength +
      cell.colors.byteLength +
      cell.indices.byteLength
    state.failures = 0
    state.retryAt = 0
    this.failed.delete(state)
    this.sink.setSelected(slot, state.selectedFrame === this.frame)
    this.residentBytes += state.bytes
    this.residentTriangles += state.triangles
    this.residentCells++
    this.stats.installedLoads++
  }

  /** Frees the cell's resident geometry, if any. */
  private release(state: CellState): void {
    this.cancelLoad(state)
    if (state.slot < 0) return
    this.sink.removeCell(state.slot)
    this.residentBytes -= state.bytes
    this.residentTriangles -= state.triangles
    this.residentCells--
    state.slot = -1
    state.tier = null
    state.triangles = 0
    state.bytes = 0
  }

  /** Over the resident cap, drop the cells not selected for the longest time. */
  private evictOverCap(frame: number): void {
    const cap = this.settings.maxResidentMB * MB
    if (this.residentBytes <= cap) return
    for (const state of this.evictionOrder(frame)) {
      if (this.residentBytes <= cap) break
      this.evict(state)
    }
  }

  /** Drops up to `count` of the cells not selected for the longest time; returns how many went. */
  private evictOldest(count: number, keep: CellState): number {
    const candidates = this.evictionOrder(this.frame)
    let evicted = 0
    for (const state of candidates) {
      if (evicted >= count) break
      if (state === keep) continue
      this.evict(state)
      evicted++
    }
    return evicted
  }

  /** Resident cells the current selection does not use, least recently selected first. */
  private evictionOrder(frame: number): CellState[] {
    const candidates: CellState[] = []
    for (const state of this.states.values())
      if (state.slot >= 0 && state.selectedFrame !== frame) candidates.push(state)
    return candidates.sort((a, b) => a.selectedFrame - b.selectedFrame)
  }

  private evict(state: CellState): void {
    this.release(state)
    this.failed.delete(state)
    this.states.delete(state.index)
  }

  /** In-flight and queued loads for cells the traversal stopped asking for are cancelled. */
  private sweepAbandoned(): void {
    const now = performance.now()
    if (now - this.lastSweep < SWEEP_MS) return
    this.lastSweep = now
    for (const state of this.states.values()) {
      if (state.loading && now - state.selectedAt > ABANDON_MS) {
        this.cancelLoad(state)
        this.stats.cancelledLoads++
      }
    }
  }

  private refreshStats(): void {
    const s = this.stats
    let raw = 0
    let lod1 = 0
    let lod2 = 0
    for (const state of this.selected) {
      if (state.slot < 0) continue
      if (state.tier === 'raw') raw++
      else if (state.tier === 'lod1') lod1++
      else lod2++
    }
    s.selectedCells = this.selected.length
    s.residentCells = this.residentCells
    s.residentTriangles = this.residentTriangles
    s.residentBytes = this.residentBytes
    s.cellsRaw = raw
    s.cellsLod1 = lod1
    s.cellsLod2 = lod2
    s.pendingLoads = this.pending.length + this.activeFetches
    s.failedLoads = this.failed.size
  }
}

export const loadCadModel = async (
  baseUrl: string,
  settings: CadSettings,
  stats: CadStats,
  sink: CellSink,
  onProgress: (progress: CadLoadProgress) => void,
): Promise<CadModel> => {
  onProgress({ phase: 'metadata', loaded: 0, total: 0 })
  const res = await fetch(`${baseUrl}/metadata.json`, { cache: 'no-cache' })
  if (!res.ok)
    throw new Error(`CAD dataset not found: ${baseUrl}/metadata.json (HTTP ${res.status})`)
  const metadata = (await res.json()) as CadMetadata
  // Every tier must share one format: the decoder is told once whether chunks are deflated.
  const formats = [metadata.geometry?.format, ...(metadata.bufferZones ?? []).map((z) => z.format)]
  for (const format of formats) {
    if (format !== metadata.geometry?.format || !isChunkFormat(format))
      throw new Error(`Unsupported geometry format: ${format}`)
  }

  const expected = metadata.hierarchy.recordSize
    ? metadata.nodeCount * metadata.hierarchy.recordSize
    : 0
  const buffer = await fetchWithProgress(`${baseUrl}/hierarchy.bin`, expected, (loaded, total) =>
    onProgress({ phase: 'hierarchy', loaded, total }),
  )
  const hierarchy = new Hierarchy(
    buffer,
    metadata.hierarchy.recordSize ?? guessRecordSize(buffer.byteLength),
  )

  onProgress({ phase: 'ready', loaded: 1, total: 1 })
  return new CadModel(metadata, hierarchy, baseUrl, settings, stats, sink)
}
