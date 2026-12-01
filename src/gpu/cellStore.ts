import type { CellSink, DecodedCell } from '../cad/types'

export const MAX_SLOTS = 32768
/** drawIndexedIndirect arguments: indexCount, instanceCount, firstIndex, baseVertex, firstInstance. */
export const ARGS_U32 = 5
export const ARGS_BYTES = ARGS_U32 * 4
/**
 * Slots are handed to the geometry pages in blocks of this many. Every slot of a block belongs to the
 * same page, so the block's draw arguments are contiguous in `args` and one multi-draw covers them.
 */
export const SLOT_BLOCK = 256

const BLOCK_COUNT = MAX_SLOTS / SLOT_BLOCK
/** Target size of a geometry page, vertex and index buffers together. */
const PAGE_BYTES = 64 * 2 ** 20
const POSITION_BYTES = 12
const NORMAL_BYTES = 4
const COLOR_BYTES = 4
const VERTEX_BYTES = POSITION_BYTES + NORMAL_BYTES + COLOR_BYTES
const INDEX_BYTES = 4
/** Indices per vertex assumed for the first page; later pages follow what the cells really had. */
const DEFAULT_INDEX_RATIO = 3

/** First-fit allocator of ranges inside a buffer, in elements (vertices or indices). */
class RangeAllocator {
  readonly capacity: number
  /** Free ranges, sorted by start and never touching (neighbours are merged on free). */
  private readonly starts: number[] = [0]
  private readonly sizes: number[]

  constructor(capacity: number) {
    this.capacity = capacity
    this.sizes = [capacity]
  }

  /** Start of a free range of `size` elements, or -1 when none is large enough. */
  alloc(size: number): number {
    if (size === 0) return 0
    const { starts, sizes } = this
    for (let i = 0; i < starts.length; i++) {
      if (sizes[i] < size) continue
      const start = starts[i]
      if (sizes[i] === size) {
        starts.splice(i, 1)
        sizes.splice(i, 1)
      } else {
        starts[i] += size
        sizes[i] -= size
      }
      return start
    }
    return -1
  }

  free(start: number, size: number): void {
    if (size === 0) return
    const { starts, sizes } = this
    // First free range that begins after the one being returned.
    let lo = 0
    let hi = starts.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (starts[mid] < start) lo = mid + 1
      else hi = mid
    }
    const joinsPrevious = lo > 0 && starts[lo - 1] + sizes[lo - 1] === start
    const joinsNext = lo < starts.length && start + size === starts[lo]
    if (joinsPrevious && joinsNext) {
      sizes[lo - 1] += size + sizes[lo]
      starts.splice(lo, 1)
      sizes.splice(lo, 1)
    } else if (joinsPrevious) {
      sizes[lo - 1] += size
    } else if (joinsNext) {
      starts[lo] = start
      sizes[lo] += size
    } else {
      starts.splice(lo, 0, start)
      sizes.splice(lo, 0, size)
    }
  }
}

/**
 * Vertex and index buffers shared by many cells. A cell is a range of each, reached through the
 * `firstIndex` / `baseVertex` of its draw arguments, so the buffers are bound once per page.
 */
export interface GeometryPage {
  readonly position: GPUBuffer
  readonly normal: GPUBuffer
  readonly color: GPUBuffer
  readonly index: GPUBuffer
  /** The slot blocks whose cells live in this page. */
  readonly blocks: number[]
  /** Cells currently stored in the page. */
  cells: number
}

interface Page extends GeometryPage {
  readonly vertices: RangeAllocator
  readonly indices: RangeAllocator
  readonly bytes: number
}

interface StoredCell {
  page: Page
  firstVertex: number
  vertexCount: number
  firstIndex: number
  indexCount: number
}

/**
 * Resident cells on the GPU. The geometry lives in shared pages; each cell also has a slot, and the
 * per-slot tables (box, selected flag, draw arguments) are what the culling compute shader reads and writes.
 */
export class CellStore implements CellSink {
  readonly boxes: GPUBuffer
  readonly selectedBuffer: GPUBuffer
  readonly args: GPUBuffer
  /** One u32 per slot, owned by the culling shader: its memory between frames. Zeroed when a slot is (re)used. */
  readonly visibility: GPUBuffer
  /** One u32 per slot, written by the culling shader every frame: what happened to the cell (STATUS_* in cull.wgsl). */
  readonly status: GPUBuffer
  /** CPU copy of `boxes`: 8 floats per slot (min.xyz, 0, max.xyz, 0). */
  readonly boxCpu = new Float32Array(MAX_SLOTS * 8)

  private readonly device: GPUDevice
  private readonly slots: (StoredCell | null)[] = []
  private readonly pageList: Page[] = []
  /** Per block: the page it is assigned to, the slots handed out so far, and the ones given back. */
  private readonly blockPage: (Page | null)[] = new Array<Page | null>(BLOCK_COUNT).fill(null)
  private readonly blockHigh = new Uint16Array(BLOCK_COUNT)
  private readonly blockUsed = new Uint16Array(BLOCK_COUNT)
  private readonly blockFree: number[][] = Array.from({ length: BLOCK_COUNT }, () => [])
  private readonly selectedCpu = new Uint32Array(MAX_SLOTS)
  /** Per block: the first selected slot (offset inside the block) and the span up to the last one; span 0 when none. */
  private readonly blockSelectedFirst = new Uint16Array(BLOCK_COUNT)
  private readonly blockSelectedSpan = new Uint16Array(BLOCK_COUNT)
  private dirty = false
  /** Slots up to the last assigned block. */
  private slotLimit = 0
  private residentCells = 0
  private totalBytes = 0
  private seenVertices = 0
  private seenIndices = 0

  constructor(device: GPUDevice) {
    this.device = device
    this.boxes = device.createBuffer({
      label: 'cell boxes',
      size: MAX_SLOTS * 32,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    })
    this.selectedBuffer = device.createBuffer({
      label: 'cell selected',
      size: MAX_SLOTS * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    })
    this.args = device.createBuffer({
      label: 'cell draw args',
      size: MAX_SLOTS * ARGS_BYTES,
      usage:
        GPUBufferUsage.STORAGE |
        GPUBufferUsage.INDIRECT |
        GPUBufferUsage.COPY_DST |
        GPUBufferUsage.COPY_SRC,
    })
    this.visibility = device.createBuffer({
      label: 'cell visibility',
      size: MAX_SLOTS * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    })
    this.status = device.createBuffer({
      label: 'cell status',
      size: MAX_SLOTS * 4,
      usage: GPUBufferUsage.STORAGE,
    })
  }

  /** Slots in use, counting holes: the compute shader runs over this many. */
  get highWater(): number {
    return this.slotLimit
  }

  /** GPU memory of the geometry pages, whether or not cells fill them. */
  get bytes(): number {
    return this.totalBytes
  }

  /** Cells currently stored. */
  get cellCount(): number {
    return this.residentCells
  }

  get pages(): readonly GeometryPage[] {
    return this.pageList
  }

  /**
   * The slots of the block that hold the selected cells, as of the last `flush`: the first one and how
   * many slots there are up to the last one (0 when the block has none). Only selected cells can be
   * drawn, so this is all a render pass has to submit; the slots in between that are not selected are
   * draws of zero instances.
   */
  selectedFirst(block: number): number {
    return block * SLOT_BLOCK + this.blockSelectedFirst[block]
  }

  selectedSpan(block: number): number {
    return this.blockSelectedSpan[block]
  }

  /** Whether the HLOD selection wants the cell in the slot, as of the last `setSelected`. */
  isSelected(slot: number): boolean {
    return this.selectedCpu[slot] !== 0
  }

  addCell(cell: DecodedCell): number {
    const vertexCount = cell.positions.length / 3
    const indexCount = cell.indices.length

    // A cell needs room for its geometry and a slot, both in the same page.
    let stored: StoredCell | null = null
    let slot = -1
    for (const page of this.pageList) {
      stored = this.place(page, vertexCount, indexCount)
      if (!stored) continue
      slot = this.takeSlot(page)
      if (slot >= 0) break
      this.unplace(stored)
      stored = null
    }
    if (!stored) {
      // A new page needs a slot block of its own.
      if (!this.blockPage.includes(null)) return -1
      const page = this.createPage(vertexCount, indexCount)
      stored = this.place(page, vertexCount, indexCount)
      slot = this.takeSlot(page)
      if (!stored || slot < 0) {
        this.destroyPage(page)
        return -1
      }
    }

    const { device } = this
    const { page, firstVertex, firstIndex } = stored
    device.queue.writeBuffer(page.position, firstVertex * POSITION_BYTES, cell.positions)
    device.queue.writeBuffer(page.normal, firstVertex * NORMAL_BYTES, cell.normals)
    device.queue.writeBuffer(page.color, firstVertex * COLOR_BYTES, cell.colors)
    device.queue.writeBuffer(page.index, firstIndex * INDEX_BYTES, cell.indices)
    this.slots[slot] = stored
    page.cells++
    this.residentCells++
    this.seenVertices += vertexCount
    this.seenIndices += indexCount

    const [x0, y0, z0, x1, y1, z1] = cell.box
    this.boxCpu.set([x0, y0, z0, 0, x1, y1, z1, 0], slot * 8)
    device.queue.writeBuffer(this.boxes, slot * 32, this.boxCpu, slot * 8, 8)
    // The indices are local to the cell: baseVertex moves them to the cell's vertices in the page.
    device.queue.writeBuffer(
      this.args,
      slot * ARGS_BYTES,
      new Uint32Array([indexCount, 0, firstIndex, firstVertex, 0]),
    )
    // The slot may have held another cell: the new one starts with no history.
    device.queue.writeBuffer(this.visibility, slot * 4, new Uint32Array(1))
    this.selectedCpu[slot] = 0
    this.dirty = true
    return slot
  }

  removeCell(slot: number): void {
    const stored = this.slots[slot]
    if (!stored) return
    this.slots[slot] = null
    // indexCount 0 makes the compute shader skip the slot until it is reused.
    this.device.queue.writeBuffer(this.args, slot * ARGS_BYTES, new Uint32Array(ARGS_U32))
    this.selectedCpu[slot] = 0
    this.dirty = true

    const { page } = stored
    this.unplace(stored)
    this.returnSlot(slot, page)
    page.cells--
    this.residentCells--
    // An empty page is released, except the last one: the next cell would only recreate it.
    if (page.cells === 0 && this.pageList.length > 1) this.destroyPage(page)
  }

  setSelected(slot: number, selected: boolean): void {
    const value = selected ? 1 : 0
    if (this.selectedCpu[slot] === value) return
    this.selectedCpu[slot] = value
    this.dirty = true
  }

  /** Sends the selection flags to the GPU and refreshes the selected ranges; call once per frame before culling. */
  flush(): void {
    if (!this.dirty) return
    const { selectedCpu } = this
    for (let block = 0; block * SLOT_BLOCK < this.slotLimit; block++) {
      const base = block * SLOT_BLOCK
      const high = this.blockPage[block] ? this.blockHigh[block] : 0
      let first = 0
      while (first < high && selectedCpu[base + first] === 0) first++
      let last = high - 1
      while (last > first && selectedCpu[base + last] === 0) last--
      this.blockSelectedFirst[block] = first < high ? first : 0
      this.blockSelectedSpan[block] = first < high ? last - first + 1 : 0
    }
    this.device.queue.writeBuffer(
      this.selectedBuffer,
      0,
      this.selectedCpu,
      0,
      Math.max(1, this.slotLimit),
    )
    this.dirty = false
  }

  /** Reserves the cell's vertex and index ranges in the page, or null when either does not fit. */
  private place(page: Page, vertexCount: number, indexCount: number): StoredCell | null {
    const firstVertex = page.vertices.alloc(vertexCount)
    if (firstVertex < 0) return null
    const firstIndex = page.indices.alloc(indexCount)
    if (firstIndex < 0) {
      page.vertices.free(firstVertex, vertexCount)
      return null
    }
    return { page, firstVertex, vertexCount, firstIndex, indexCount }
  }

  private unplace(stored: StoredCell): void {
    stored.page.vertices.free(stored.firstVertex, stored.vertexCount)
    stored.page.indices.free(stored.firstIndex, stored.indexCount)
  }

  private createPage(vertexCount: number, indexCount: number): Page {
    const { device } = this
    // Split the page between vertices and indices like the cells seen so far, so neither side runs out
    // long before the other. A cell larger than a page gets a page of its own size.
    const ratio =
      this.seenVertices > 0
        ? Math.min(Math.max(this.seenIndices / this.seenVertices, 1), 8)
        : DEFAULT_INDEX_RATIO
    const vertexCapacity = Math.max(
      vertexCount,
      Math.floor(PAGE_BYTES / (VERTEX_BYTES + ratio * INDEX_BYTES)),
    )
    const indexCapacity = Math.max(indexCount, Math.ceil(vertexCapacity * ratio))

    const number = this.pageList.length
    const buffer = (label: string, size: number, usage: number) =>
      device.createBuffer({
        label: `page ${number} ${label}`,
        size,
        usage: usage | GPUBufferUsage.COPY_DST,
      })
    const page: Page = {
      position: buffer('position', vertexCapacity * POSITION_BYTES, GPUBufferUsage.VERTEX),
      normal: buffer('normal', vertexCapacity * NORMAL_BYTES, GPUBufferUsage.VERTEX),
      color: buffer('color', vertexCapacity * COLOR_BYTES, GPUBufferUsage.VERTEX),
      index: buffer('index', indexCapacity * INDEX_BYTES, GPUBufferUsage.INDEX),
      blocks: [],
      cells: 0,
      vertices: new RangeAllocator(vertexCapacity),
      indices: new RangeAllocator(indexCapacity),
      bytes: vertexCapacity * VERTEX_BYTES + indexCapacity * INDEX_BYTES,
    }
    this.pageList.push(page)
    this.totalBytes += page.bytes
    return page
  }

  private destroyPage(page: Page): void {
    page.position.destroy()
    page.normal.destroy()
    page.color.destroy()
    page.index.destroy()
    for (const block of page.blocks) this.blockPage[block] = null
    page.blocks.length = 0
    this.pageList.splice(this.pageList.indexOf(page), 1)
    this.totalBytes -= page.bytes
    this.updateSlotLimit()
  }

  /** A free slot in one of the page's blocks, assigning it a new block when they are full; -1 when none is left. */
  private takeSlot(page: Page): number {
    for (const block of page.blocks) {
      const slot = this.blockFree[block].pop()
      if (slot !== undefined) {
        this.blockUsed[block]++
        return slot
      }
      if (this.blockHigh[block] < SLOT_BLOCK) {
        this.blockUsed[block]++
        return block * SLOT_BLOCK + this.blockHigh[block]++
      }
    }
    // Lowest free block first, so the slots the compute shader runs over stay packed.
    const block = this.blockPage.indexOf(null)
    if (block < 0) return -1
    this.blockPage[block] = page
    this.blockHigh[block] = 1
    this.blockUsed[block] = 1
    this.blockFree[block].length = 0
    page.blocks.push(block)
    this.updateSlotLimit()
    return block * SLOT_BLOCK
  }

  private returnSlot(slot: number, page: Page): void {
    const block = Math.floor(slot / SLOT_BLOCK)
    this.blockUsed[block]--
    if (this.blockUsed[block] > 0) {
      this.blockFree[block].push(slot)
      return
    }
    // Empty block: back to the pool, for any page.
    this.blockPage[block] = null
    this.blockHigh[block] = 0
    this.blockFree[block].length = 0
    page.blocks.splice(page.blocks.indexOf(block), 1)
    this.updateSlotLimit()
  }

  private updateSlotLimit(): void {
    let last = BLOCK_COUNT - 1
    while (last >= 0 && !this.blockPage[last]) last--
    this.slotLimit = (last + 1) * SLOT_BLOCK
  }
}
