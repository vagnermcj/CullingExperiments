import * as THREE from 'three'
import cullShader from './shaders/cull.wgsl?raw'
import hizShader from './shaders/hiz.wgsl?raw'
import hizDebugShader from './shaders/hizDebug.wgsl?raw'
import overlayShader from './shaders/overlay.wgsl?raw'
import renderShader from './shaders/render.wgsl?raw'
import { ARGS_BYTES, CellStore } from './cellStore'
import { DepthPyramid } from './depthPyramid'
import { requestGpuDevice } from './device'
import { PLANE_COUNT, extractFrustumPlanes } from './frustum'

export const MINIMAP_SIZE = 220
export const MINIMAP_MARGIN = 20

const DEPTH_FORMAT: GPUTextureFormat = 'depth32float'
const WORKGROUP_SIZE = 64
const BACKGROUND = 0x9cc7e8
const FRAME_FLOATS = 36
// 6 planes (96 bytes), cellCount, flags, near, pad, then viewProj at byte 112
const CULL_UNIFORM_BYTES = 176
const CULL_NEAR_FLOAT = 26
const CULL_VIEW_PROJ_FLOAT = 28
const FLAG_FRUSTUM = 1
const CULL_PHASE_INT = 27
const FLAG_OCCLUSION = 2
// Runs of the culling shader (PHASE_* in cull.wgsl); each has its own uniform buffer and bind group.
const PHASE_EARLY = 0
const PHASE_LATE = 1
const PHASE_RESOLVE = 2
const PHASE_COUNT = 3
// Timestamp pairs (begin, end): early cull, render pass 1, depth pyramid, late cull, render pass 2.
// Then two single stamps from empty compute passes at the very start and the very end of the frame's
// command buffer, so the GPU time between and around the timed passes can be measured too.
const QUERY_FRAME_BEGIN = 10
const QUERY_FRAME_END = 11
const QUERY_COUNT = 12
// counters (4 x u32) then the timestamps (u64 each)
const STAGING_COUNT = 3
const STAGING_BYTES = 16 + QUERY_COUNT * 8

export interface GpuFrameStats {
  /** Cells the HLOD selection asked for, and how many survived culling. Read back from the GPU, one to two frames late. */
  selectedDraws: number
  visibleDraws: number
  visibleTriangles: number
  /** Cells that passed the frustum test and were then rejected by the occlusion test. */
  occludedDraws: number
  /** Draw commands encoded this frame over both passes: one per selected cell, or per slot block. */
  issuedDraws: number
  /** GPU milliseconds; null without `timestamp-query`. Cull and render add up both passes. */
  gpuMs: number | null
  cullMs: number | null
  renderMs: number | null
  /** Depth pyramid build; null when two-pass occlusion culling is off. */
  pyramidMs: number | null
  /**
   * GPU time from the first to the last command of the frame's command buffer: the timed passes plus
   * everything between them (counter clear, the indirect-draw validation passes Dawn inserts before
   * each render pass, barriers and idle bubbles between dependent passes, the readback copies).
   */
  gpuFrameMs: number | null
  /**
   * GPU idle time between the end of the previous frame's command buffer and the start of this one:
   * the GPU is waiting on the CPU side (JS, IPC to the GPU process, Dawn's command translation) or
   * running the queued `writeBuffer` uploads. Null when the previous frame was not read back.
   */
  gpuIdleMs: number | null
  gpuBytes: number
  cells: number
}

/** Which cell bounding boxes to draw: none, only the drawn cells, every HLOD-selected cell, or every resident cell. */
export type BoxView = 'off' | 'drawn' | 'selected' | 'resident'

const BOX_VIEW_CODE: Record<BoxView, number> = { off: 0, drawn: 1, selected: 2, resident: 3 }

export interface RenderRequest {
  camera: THREE.PerspectiveCamera
  /** When set, the minimap is drawn from this camera, with the main camera's culling results. */
  minimapCamera: THREE.OrthographicCamera | null
  /** Run the frustum test in the culling shader. */
  frustumCulling: boolean
  /** Two-pass Hi-Z occlusion culling (off while the culling frustum is frozen). */
  occlusionCulling: boolean
  /** Keep culling against the last frustum while the camera moves freely. */
  freezeCulling: boolean
  /** Bounding-box overlay: green drawn, red culled, grey not selected. */
  boxView: BoxView
  /** Draw the boxes through the geometry instead of depth-testing them against it. */
  boxesOnTop: boolean
  /** Debug: build the depth pyramid and show this level of it over the main view; null for off. */
  pyramidMip: number | null
  /** Submit each slot block with one multi-draw instead of one indirect draw per cell; ignored when unsupported. */
  multiDraw: boolean
}

/** The experimental multi-draw call (see `device.ts`), missing from the WebGPU typings. */
type MultiDrawPass = GPURenderPassEncoder & {
  multiDrawIndexedIndirect(
    indirectBuffer: GPUBuffer,
    indirectOffset: number,
    maxDrawCount: number,
  ): void
}

type ShaderModules = Record<'render' | 'overlay' | 'cull' | 'hiz' | 'hizDebug', GPUShaderModule>

const sRgb = (hex: number) => [
  ((hex >> 16) & 255) / 255,
  ((hex >> 8) & 255) / 255,
  (hex & 255) / 255,
]

const [clearR, clearG, clearB] = sRgb(BACKGROUND)
const CLEAR_COLOR: GPUColor = { r: clearR, g: clearG, b: clearB, a: 1 }

/** Frame uniform: viewProj, then the lighting constants of the old three.js scene. */
const createFrameUniform = (): Float32Array => {
  const data = new Float32Array(FRAME_FLOATS)
  const sun = new THREE.Vector3(3, 5, 4).normalize()
  const sunColor = new THREE.Color('#ffe6bf')
  const skyColor = new THREE.Color('#d7f3ff')
  const groundColor = new THREE.Color('#3a4a2a')
  const [br, bg, bb] = sRgb(BACKGROUND)
  data.set([sun.x, sun.y, sun.z, 0], 16)
  data.set([sunColor.r, sunColor.g, sunColor.b, 1.1], 20)
  data.set([skyColor.r, skyColor.g, skyColor.b, 0.9], 24)
  data.set([groundColor.r, groundColor.g, groundColor.b, 0], 28)
  data.set([br, bg, bb, 1], 32)
  return data
}

const checkShader = async (module: GPUShaderModule, name: string): Promise<void> => {
  const info = await module.getCompilationInfo()
  const errors = info.messages.filter((m) => m.type === 'error')
  if (errors.length > 0) {
    throw new Error(
      `${name} failed to compile:\n${errors.map((m) => `  line ${m.lineNum}: ${m.message}`).join('\n')}`,
    )
  }
}

export class GpuRenderer {
  readonly store: CellStore
  readonly stats: GpuFrameStats = {
    selectedDraws: 0,
    visibleDraws: 0,
    visibleTriangles: 0,
    occludedDraws: 0,
    issuedDraws: 0,
    gpuMs: null,
    cullMs: null,
    renderMs: null,
    pyramidMs: null,
    gpuFrameMs: null,
    gpuIdleMs: null,
    gpuBytes: 0,
    cells: 0,
  }
  readonly timestamps: boolean
  /** Whether `RenderRequest.multiDraw` can be honoured on this device. */
  readonly multiDrawSupported: boolean
  pixelRatio = 1

  private readonly canvas: HTMLCanvasElement
  private readonly device: GPUDevice
  private readonly context: GPUCanvasContext
  private readonly format: GPUTextureFormat

  private readonly renderPipeline: GPURenderPipeline
  private readonly backgroundPipeline: GPURenderPipeline
  private readonly linePipeline: GPURenderPipeline
  private readonly boxPipeline: GPURenderPipeline
  private readonly boxOnTopPipeline: GPURenderPipeline
  private readonly boxUniform: GPUBuffer
  private readonly boxBindGroup: GPUBindGroup
  private readonly boxParams = new Uint32Array(4)
  private readonly cullPipeline: GPUComputePipeline
  private readonly pyramid: DepthPyramid

  private readonly mainUniform: GPUBuffer
  private readonly minimapUniform: GPUBuffer
  private readonly mainBindGroup: GPUBindGroup
  private readonly minimapBindGroup: GPUBindGroup
  /** One per phase: the phases differ only in `Params.phase`, but all are written before the frame is submitted. */
  private readonly cullUniforms: GPUBuffer[] = []
  private readonly cullLayout: GPUBindGroupLayout
  /** One per phase. They hold a view of the depth pyramid, so they are recreated with it on resize. */
  private cullBindGroups: GPUBindGroup[] = []
  private readonly counters: GPUBuffer
  private readonly lineBuffer: GPUBuffer

  private readonly querySet: GPUQuerySet | null
  private readonly resolveBuffer: GPUBuffer | null
  private readonly staging: GPUBuffer[] = []
  private readonly stagingBusy: boolean[] = []
  /** Whether the frame copied into each staging buffer ran both passes (the late timestamps are valid). */
  private readonly stagingTwoPass: boolean[] = []
  /** Frame number copied into each staging buffer, to pair a frame's start with the previous frame's end. */
  private readonly stagingFrame: number[] = []
  private frameNumber = 0
  /** End timestamp (ns) of the last frame read back, and its frame number. */
  private lastFrameEnd: { frame: number; ns: bigint } | null = null

  private depthTexture: GPUTexture | null = null
  private minimapDepthTexture: GPUTexture | null = null
  private width = 0
  private height = 0

  private readonly mainFrame = createFrameUniform()
  private readonly minimapFrame = createFrameUniform()
  private readonly cullParams = new ArrayBuffer(CULL_UNIFORM_BYTES)
  private readonly cullFloats = new Float32Array(this.cullParams)
  private readonly cullInts = new Uint32Array(this.cullParams)
  private readonly planes = new Float32Array(PLANE_COUNT * 4)
  private readonly frustumLines = new Float32Array(24 * 3)
  private haveCullFrustum = false
  private readonly viewProjection = new THREE.Matrix4()
  private readonly corner = new THREE.Vector3()

  private pendingCapture:
    | ((image: { width: number; height: number; bgra: Uint8Array }) => void)
    | null = null

  private constructor(
    canvas: HTMLCanvasElement,
    device: GPUDevice,
    timestamps: boolean,
    multiDraw: boolean,
    modules: ShaderModules,
  ) {
    this.canvas = canvas
    this.device = device
    this.timestamps = timestamps
    this.multiDrawSupported = multiDraw
    const context = canvas.getContext('webgpu')
    if (!context) throw new Error('Could not create a WebGPU canvas context.')
    this.context = context
    this.format = navigator.gpu.getPreferredCanvasFormat()
    // COPY_SRC lets tests read the final image back.
    context.configure({
      device,
      format: this.format,
      alphaMode: 'opaque',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    })

    this.store = new CellStore(device)
    this.pyramid = new DepthPyramid(device, modules.hiz, modules.hizDebug, this.format)

    const uniformLayout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform' },
        },
      ],
    })
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [uniformLayout] })
    const target: GPUColorTargetState = { format: this.format }
    const overlayDepth: GPUDepthStencilState = {
      format: DEPTH_FORMAT,
      depthWriteEnabled: false,
      depthCompare: 'always',
    }

    this.renderPipeline = device.createRenderPipeline({
      label: 'cells',
      layout: pipelineLayout,
      vertex: {
        module: modules.render,
        entryPoint: 'vs',
        buffers: [
          { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] },
          { arrayStride: 4, attributes: [{ shaderLocation: 1, offset: 0, format: 'snorm8x4' }] },
          { arrayStride: 4, attributes: [{ shaderLocation: 2, offset: 0, format: 'unorm8x4' }] },
        ],
      },
      fragment: { module: modules.render, entryPoint: 'fs', targets: [target] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: 'less' },
    })
    this.backgroundPipeline = device.createRenderPipeline({
      label: 'minimap background',
      layout: pipelineLayout,
      vertex: { module: modules.overlay, entryPoint: 'bgVs' },
      fragment: { module: modules.overlay, entryPoint: 'bgFs', targets: [target] },
      primitive: { topology: 'triangle-list' },
      depthStencil: overlayDepth,
    })
    this.linePipeline = device.createRenderPipeline({
      label: 'frustum lines',
      layout: pipelineLayout,
      vertex: {
        module: modules.overlay,
        entryPoint: 'lineVs',
        buffers: [
          { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] },
        ],
      },
      fragment: { module: modules.overlay, entryPoint: 'lineFs', targets: [target] },
      primitive: { topology: 'line-list' },
      depthStencil: overlayDepth,
    })
    const boxLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
      ],
    })
    const boxPipeline = (label: string, depthStencil: GPUDepthStencilState) =>
      device.createRenderPipeline({
        label,
        layout: device.createPipelineLayout({ bindGroupLayouts: [uniformLayout, boxLayout] }),
        vertex: { module: modules.overlay, entryPoint: 'boxVs' },
        fragment: { module: modules.overlay, entryPoint: 'boxFs', targets: [target] },
        primitive: { topology: 'line-list' },
        depthStencil,
      })
    this.boxPipeline = boxPipeline('cell boxes', {
      format: DEPTH_FORMAT,
      depthWriteEnabled: false,
      depthCompare: 'less-equal',
    })
    this.boxOnTopPipeline = boxPipeline('cell boxes on top', overlayDepth)
    // Explicit layout: the pyramid is r32float (not filterable), and an automatic layout would drop the
    // binding while the shader does not read it yet.
    this.cullLayout = device.createBindGroupLayout({
      label: 'cull',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        {
          binding: 5,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: 'unfilterable-float' },
        },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    })
    this.cullPipeline = device.createComputePipeline({
      label: 'cull',
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.cullLayout] }),
      compute: { module: modules.cull, entryPoint: 'main' },
    })

    const uniformBuffer = (label: string) =>
      device.createBuffer({
        label,
        size: FRAME_FLOATS * 4,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      })
    this.mainUniform = uniformBuffer('main frame')
    this.minimapUniform = uniformBuffer('minimap frame')
    this.mainBindGroup = device.createBindGroup({
      layout: uniformLayout,
      entries: [{ binding: 0, resource: { buffer: this.mainUniform } }],
    })
    this.minimapBindGroup = device.createBindGroup({
      layout: uniformLayout,
      entries: [{ binding: 0, resource: { buffer: this.minimapUniform } }],
    })

    for (let phase = 0; phase < PHASE_COUNT; phase++) {
      this.cullUniforms.push(
        device.createBuffer({
          label: `cull params, phase ${phase}`,
          size: CULL_UNIFORM_BYTES,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        }),
      )
    }
    this.counters = device.createBuffer({
      label: 'cull counters',
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    })
    this.boxUniform = device.createBuffer({
      label: 'box params',
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
    this.boxBindGroup = device.createBindGroup({
      layout: boxLayout,
      entries: [
        { binding: 0, resource: { buffer: this.store.boxes } },
        { binding: 1, resource: { buffer: this.store.status } },
        { binding: 2, resource: { buffer: this.boxUniform } },
      ],
    })
    this.lineBuffer = device.createBuffer({
      label: 'frustum lines',
      size: this.frustumLines.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    })

    this.querySet = timestamps
      ? device.createQuerySet({ type: 'timestamp', count: QUERY_COUNT })
      : null
    this.resolveBuffer = timestamps
      ? device.createBuffer({
          label: 'timestamps',
          size: QUERY_COUNT * 8,
          usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
        })
      : null
    for (let i = 0; i < STAGING_COUNT; i++) {
      this.staging.push(
        device.createBuffer({
          label: `readback ${i}`,
          size: STAGING_BYTES,
          usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
        }),
      )
      this.stagingBusy.push(false)
      this.stagingTwoPass.push(false)
      this.stagingFrame.push(0)
    }
  }

  static async create(
    canvas: HTMLCanvasElement,
    onLost: (message: string) => void,
  ): Promise<GpuRenderer> {
    const { device, timestamps, multiDraw } = await requestGpuDevice(onLost)
    const module = (code: string, label: string) => device.createShaderModule({ label, code })
    const sources = {
      render: renderShader,
      overlay: overlayShader,
      cull: cullShader,
      hiz: hizShader,
      hizDebug: hizDebugShader,
    }
    const names = Object.keys(sources) as (keyof typeof sources)[]
    const modules = Object.fromEntries(
      names.map((name) => [name, module(sources[name], `${name}.wgsl`)]),
    ) as ShaderModules
    await Promise.all(names.map((name) => checkShader(modules[name], `${name}.wgsl`)))
    return new GpuRenderer(canvas, device, timestamps, multiDraw, modules)
  }

  get size(): { width: number; height: number } {
    return { width: this.canvas.clientWidth, height: this.canvas.clientHeight }
  }

  resize(cssWidth: number, cssHeight: number, pixelRatio: number): void {
    this.pixelRatio = pixelRatio
    const width = Math.max(1, Math.round(cssWidth * pixelRatio))
    const height = Math.max(1, Math.round(cssHeight * pixelRatio))
    if (width === this.width && height === this.height) return
    this.width = width
    this.height = height
    this.canvas.width = width
    this.canvas.height = height
    this.depthTexture?.destroy()
    this.minimapDepthTexture?.destroy()
    this.minimapDepthTexture = null
    this.depthTexture = this.createDepth('main depth')
    this.pyramid.rebuild(this.depthTexture)
    this.cullBindGroups = this.cullUniforms.map((uniform, phase) =>
      this.device.createBindGroup({
        label: `cull, phase ${phase}`,
        layout: this.cullLayout,
        entries: [
          { binding: 0, resource: { buffer: uniform } },
          { binding: 1, resource: { buffer: this.store.boxes } },
          { binding: 2, resource: { buffer: this.store.selectedBuffer } },
          { binding: 3, resource: { buffer: this.store.args } },
          { binding: 4, resource: { buffer: this.counters } },
          { binding: 5, resource: this.pyramid.view },
          { binding: 6, resource: { buffer: this.store.visibility } },
          { binding: 7, resource: { buffer: this.store.status } },
        ],
      }),
    )
  }

  render(request: RenderRequest): void {
    const { device, store } = this
    const {
      camera,
      minimapCamera,
      frustumCulling,
      occlusionCulling,
      freezeCulling,
      boxView,
      boxesOnTop,
      pyramidMip,
    } = request
    const multiDraw = request.multiDraw && this.multiDrawSupported
    if (!this.depthTexture || this.cullBindGroups.length === 0) return

    // The culling frustum follows the camera unless frozen.
    this.viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    this.mainFrame.set(this.viewProjection.elements, 0)
    if (!freezeCulling || !this.haveCullFrustum) {
      extractFrustumPlanes(this.viewProjection, this.planes)
      this.updateFrustumLines(camera)
      this.haveCullFrustum = true
    }
    device.queue.writeBuffer(this.mainUniform, 0, this.mainFrame)

    const cellCount = store.highWater
    this.cullFloats.set(this.planes, 0)
    this.cullInts[24] = cellCount
    // The pyramid comes from the live camera, so the occlusion test makes no sense against a frozen frustum.
    const twoPass = occlusionCulling && !freezeCulling
    this.cullInts[25] = (frustumCulling ? FLAG_FRUSTUM : 0) | (twoPass ? FLAG_OCCLUSION : 0)
    this.cullFloats[CULL_NEAR_FLOAT] = camera.near
    this.cullFloats.set(this.viewProjection.elements, CULL_VIEW_PROJ_FLOAT)
    for (let phase = 0; phase < PHASE_COUNT; phase++) {
      this.cullInts[CULL_PHASE_INT] = phase
      device.queue.writeBuffer(this.cullUniforms[phase], 0, this.cullParams)
    }
    store.flush()
    const boxPipeline =
      boxView === 'off' || cellCount === 0
        ? null
        : boxesOnTop
          ? this.boxOnTopPipeline
          : this.boxPipeline
    if (boxPipeline && this.boxParams[0] !== BOX_VIEW_CODE[boxView]) {
      this.boxParams[0] = BOX_VIEW_CODE[boxView]
      device.queue.writeBuffer(this.boxUniform, 0, this.boxParams)
    }

    const room = (MINIMAP_SIZE + MINIMAP_MARGIN) * this.pixelRatio
    const minimap =
      minimapCamera !== null && this.width > room && this.height > room ? minimapCamera : null
    if (minimap) {
      minimap.updateMatrixWorld()
      this.viewProjection.multiplyMatrices(minimap.projectionMatrix, minimap.matrixWorldInverse)
      this.minimapFrame.set(this.viewProjection.elements, 0)
      device.queue.writeBuffer(this.minimapUniform, 0, this.minimapFrame)
    }

    const target = this.context.getCurrentTexture()
    const encoder = device.createCommandEncoder({ label: 'frame' })
    const staging = this.stagingBusy.indexOf(false)
    this.frameNumber++
    this.stampFrame(encoder, QUERY_FRAME_BEGIN)

    // 1. Reset the counters, 2. cull on the GPU: this is what decides which draws below do anything.
    encoder.clearBuffer(this.counters)
    this.encodeCull(encoder, PHASE_EARLY, cellCount, 0)

    // 3. Draw every selected cell with an indirect draw; culled ones have instanceCount 0.
    let main = this.beginMainPass(encoder, target, this.depthTexture, true, 2)
    const issued = this.drawCells(main, this.mainBindGroup, multiDraw)

    // 4. Two-pass occlusion culling: the depth of pass 1 becomes the pyramid, the culling shader runs
    // again against it and rewrites the draw arguments, and pass 2 draws on top of pass 1.
    if (twoPass) {
      main.end()
      this.pyramid.encode(encoder, this.stamps(4))
      this.encodeCull(encoder, PHASE_LATE, cellCount, 6)
      main = this.beginMainPass(encoder, target, this.depthTexture, false, 8)
      this.drawCells(main, this.mainBindGroup, multiDraw)
    }
    if (boxPipeline) this.drawBoxes(main, this.mainBindGroup, boxPipeline, cellCount)
    main.end()

    // Debug view of the pyramid: the one the late cull just read, or one built only for the view.
    if (pyramidMip !== null) {
      if (!twoPass) this.pyramid.encode(encoder)
      this.pyramid.encodeDebugView(encoder, target, pyramidMip, camera.near, camera.far)
    }

    // 5. The minimap shows the same culling results from above, plus the culling frustum. After two
    // passes the draw arguments only hold pass 2, so they are first rebuilt for "drawn by either pass".
    if (minimap) {
      if (twoPass) this.encodeCull(encoder, PHASE_RESOLVE, cellCount)
      this.drawMinimap(encoder, target, boxPipeline, cellCount, multiDraw)
    }

    if (this.pendingCapture) this.encodeCapture(encoder, target)
    this.stampFrame(encoder, QUERY_FRAME_END)

    // 6. Counters and timestamps come back a frame or two later.
    if (staging >= 0) {
      this.stagingTwoPass[staging] = twoPass
      this.stagingFrame[staging] = this.frameNumber
      encoder.copyBufferToBuffer(this.counters, 0, this.staging[staging], 0, 16)
      if (this.querySet && this.resolveBuffer) {
        encoder.resolveQuerySet(this.querySet, 0, QUERY_COUNT, this.resolveBuffer, 0)
        encoder.copyBufferToBuffer(
          this.resolveBuffer,
          0,
          this.staging[staging],
          16,
          QUERY_COUNT * 8,
        )
      }
    }
    device.queue.submit([encoder.finish()])
    if (staging >= 0) this.readBack(staging)

    this.stats.issuedDraws = issued * (twoPass ? 2 : 1)
    this.stats.cells = store.cellCount
    this.stats.gpuBytes =
      store.bytes +
      this.width * this.height * 4 * (this.minimapDepthTexture ? 2 : 1) +
      this.pyramid.bytes
  }

  /** Test utility: the draw arguments the culling shader wrote last frame (5 u32 per slot). */
  async debugReadArgs(): Promise<Uint32Array> {
    const size = Math.max(1, this.store.highWater) * ARGS_BYTES
    const buffer = this.device.createBuffer({
      size,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    })
    const encoder = this.device.createCommandEncoder()
    encoder.copyBufferToBuffer(this.store.args, 0, buffer, 0, size)
    this.device.queue.submit([encoder.finish()])
    await buffer.mapAsync(GPUMapMode.READ)
    const copy = new Uint32Array(buffer.getMappedRange().slice(0))
    buffer.destroy()
    return copy
  }

  /** Test utility: the final image of the next rendered frame, as BGRA with rows padded to 256 bytes. */
  captureNextFrame(): Promise<{ width: number; height: number; bgra: Uint8Array }> {
    return new Promise((resolve) => {
      this.pendingCapture = resolve
    })
  }

  private createDepth(label: string): GPUTexture {
    return this.device.createTexture({
      label,
      size: [this.width, this.height],
      format: DEPTH_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    })
  }

  /** Timestamp writes for a pass, into the query pair starting at `index`. */
  private stamps(index: number | undefined): GPUComputePassTimestampWrites | undefined {
    if (!this.querySet || index === undefined) return undefined
    return {
      querySet: this.querySet,
      beginningOfPassWriteIndex: index,
      endOfPassWriteIndex: index + 1,
    }
  }

  /** A single timestamp from an empty compute pass: marks the start or the end of the frame's work. */
  private stampFrame(encoder: GPUCommandEncoder, index: number): void {
    if (!this.querySet) return
    encoder
      .beginComputePass({
        label: index === QUERY_FRAME_BEGIN ? 'frame begin stamp' : 'frame end stamp',
        timestampWrites: { querySet: this.querySet, beginningOfPassWriteIndex: index },
      })
      .end()
  }

  /** One run of the culling shader over every slot. */
  private encodeCull(
    encoder: GPUCommandEncoder,
    phase: number,
    cellCount: number,
    queryIndex?: number,
  ): void {
    const pass = encoder.beginComputePass({
      label: `cull, phase ${phase}`,
      timestampWrites: this.stamps(queryIndex),
    })
    pass.setPipeline(this.cullPipeline)
    pass.setBindGroup(0, this.cullBindGroups[phase])
    if (cellCount > 0) pass.dispatchWorkgroups(Math.ceil(cellCount / WORKGROUP_SIZE))
    pass.end()
  }

  /** A render pass on the main view: the first one of the frame clears, a later one draws on top. */
  private beginMainPass(
    encoder: GPUCommandEncoder,
    target: GPUTexture,
    depth: GPUTexture,
    first: boolean,
    queryIndex: number,
  ): GPURenderPassEncoder {
    return encoder.beginRenderPass({
      label: first ? 'main view, pass 1' : 'main view, pass 2',
      colorAttachments: [
        {
          view: target.createView(),
          clearValue: CLEAR_COLOR,
          loadOp: first ? 'clear' : 'load',
          storeOp: 'store',
        },
      ],
      depthStencilAttachment: {
        view: depth.createView(),
        depthClearValue: 1,
        depthLoadOp: first ? 'clear' : 'load',
        depthStoreOp: 'store',
      },
      timestampWrites: this.stamps(queryIndex),
    })
  }

  // Encodes the draws of the selected cells and returns the draw count. Unselected resident cells are
  // skipped on the CPU (most of the list); buffers are bound once per geometry page.
  private drawCells(
    pass: GPURenderPassEncoder,
    bindGroup: GPUBindGroup,
    multiDraw: boolean,
  ): number {
    const { store } = this
    pass.setPipeline(this.renderPipeline)
    pass.setBindGroup(0, bindGroup)
    let issued = 0
    for (const page of store.pages) {
      let bound = false
      for (const block of page.blocks) {
        const count = store.selectedSpan(block)
        if (count === 0) continue
        if (!bound) {
          pass.setVertexBuffer(0, page.position)
          pass.setVertexBuffer(1, page.normal)
          pass.setVertexBuffer(2, page.color)
          pass.setIndexBuffer(page.index, 'uint32')
          bound = true
        }
        const first = store.selectedFirst(block)
        if (multiDraw) {
          // One command for the block's selected range: its draw arguments are contiguous, and the
          // unselected, empty or culled slots in it are draws of zero indices or zero instances.
          ;(pass as MultiDrawPass).multiDrawIndexedIndirect(store.args, first * ARGS_BYTES, count)
          issued++
          continue
        }
        for (let slot = first; slot < first + count; slot++) {
          if (!store.isSelected(slot)) continue
          pass.drawIndexedIndirect(store.args, slot * ARGS_BYTES)
          issued++
        }
      }
    }
    return issued
  }

  private drawBoxes(
    pass: GPURenderPassEncoder,
    bindGroup: GPUBindGroup,
    pipeline: GPURenderPipeline,
    cellCount: number,
  ): void {
    pass.setPipeline(pipeline)
    pass.setBindGroup(0, bindGroup)
    pass.setBindGroup(1, this.boxBindGroup)
    pass.draw(24, cellCount)
  }

  private drawMinimap(
    encoder: GPUCommandEncoder,
    target: GPUTexture,
    boxPipeline: GPURenderPipeline | null,
    cellCount: number,
    multiDraw: boolean,
  ): void {
    this.minimapDepthTexture ??= this.createDepth('minimap depth')
    const size = Math.round(MINIMAP_SIZE * this.pixelRatio)
    const x = this.width - size - Math.round(MINIMAP_MARGIN * this.pixelRatio)
    // WebGPU's viewport origin is the top-left corner.
    const y = this.height - size - Math.round(MINIMAP_MARGIN * this.pixelRatio)

    const pass = encoder.beginRenderPass({
      label: 'minimap',
      colorAttachments: [{ view: target.createView(), loadOp: 'load', storeOp: 'store' }],
      depthStencilAttachment: {
        view: this.minimapDepthTexture.createView(),
        depthClearValue: 1,
        depthLoadOp: 'clear',
        depthStoreOp: 'discard',
      },
    })
    pass.setViewport(x, y, size, size, 0, 1)
    pass.setScissorRect(x, y, size, size)
    pass.setPipeline(this.backgroundPipeline)
    pass.setBindGroup(0, this.minimapBindGroup)
    pass.draw(3)
    // Same draw arguments as the main view: what the culling removed is not drawn here either.
    this.drawCells(pass, this.minimapBindGroup, multiDraw)
    if (boxPipeline) this.drawBoxes(pass, this.minimapBindGroup, boxPipeline, cellCount)
    pass.setPipeline(this.linePipeline)
    pass.setBindGroup(0, this.minimapBindGroup)
    pass.setVertexBuffer(0, this.lineBuffer)
    pass.draw(24)
    pass.end()
  }

  /** The 12 edges of the culling camera's frustum, in world space. */
  private updateFrustumLines(camera: THREE.PerspectiveCamera): void {
    const corners: THREE.Vector3[] = []
    for (const z of [0, 1]) {
      for (const [x, y] of [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ]) {
        corners.push(
          this.corner
            .set(x, y, z)
            .clone()
            .applyMatrix4(camera.projectionMatrixInverse)
            .applyMatrix4(camera.matrixWorld),
        )
      }
    }
    const edges = [0, 1, 1, 2, 2, 3, 3, 0, 4, 5, 5, 6, 6, 7, 7, 4, 0, 4, 1, 5, 2, 6, 3, 7]
    edges.forEach((corner, i) => corners[corner].toArray(this.frustumLines, i * 3))
    this.device.queue.writeBuffer(this.lineBuffer, 0, this.frustumLines)
  }

  /** Resolves once the GPU has finished everything submitted so far. */
  whenIdle(): Promise<void> {
    return this.device.queue.onSubmittedWorkDone()
  }

  private encodeCapture(encoder: GPUCommandEncoder, target: GPUTexture): void {
    const resolve = this.pendingCapture
    this.pendingCapture = null
    if (!resolve) return
    const bytesPerRow = Math.ceil((this.width * 4) / 256) * 256
    const buffer = this.device.createBuffer({
      size: bytesPerRow * this.height,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    })
    encoder.copyTextureToBuffer({ texture: target }, { buffer, bytesPerRow }, [
      this.width,
      this.height,
    ])
    const { width, height } = this
    void this.device.queue.onSubmittedWorkDone().then(async () => {
      await buffer.mapAsync(GPUMapMode.READ)
      const bgra = new Uint8Array(buffer.getMappedRange().slice(0))
      buffer.destroy()
      resolve({ width, height, bgra })
    })
  }

  private readBack(index: number): void {
    const buffer = this.staging[index]
    this.stagingBusy[index] = true
    buffer
      .mapAsync(GPUMapMode.READ)
      .then(() => {
        const data = buffer.getMappedRange().slice(0)
        buffer.unmap()
        this.stagingBusy[index] = false
        const counts = new Uint32Array(data, 0, 4)
        const s = this.stats
        s.selectedDraws = counts[0]
        s.visibleDraws = counts[1]
        s.visibleTriangles = counts[2]
        s.occludedDraws = counts[3]
        if (this.querySet) {
          const t = new BigUint64Array(data, 16, QUERY_COUNT)
          const ms = (from: number) =>
            t[from + 1] >= t[from] ? Number(t[from + 1] - t[from]) / 1e6 : null
          const sum = (...parts: (number | null)[]) =>
            parts.reduce<number | null>((a, b) => (a === null || b === null ? null : a + b), 0)
          // The late queries are only written (and only meaningful) on two-pass frames.
          const twoPass = this.stagingTwoPass[index]
          s.cullMs = twoPass ? sum(ms(0), ms(6)) : ms(0)
          s.renderMs = twoPass ? sum(ms(2), ms(8)) : ms(2)
          s.pyramidMs = twoPass ? ms(4) : null
          s.gpuMs = sum(s.cullMs, s.renderMs, s.pyramidMs ?? 0)
          const begin = t[QUERY_FRAME_BEGIN]
          const end = t[QUERY_FRAME_END]
          s.gpuFrameMs = end >= begin && begin > 0n ? Number(end - begin) / 1e6 : null
          const frame = this.stagingFrame[index]
          const last = this.lastFrameEnd
          s.gpuIdleMs =
            last && last.frame === frame - 1 && begin >= last.ns && begin > 0n
              ? Number(begin - last.ns) / 1e6
              : null
          this.lastFrameEnd = end > 0n ? { frame, ns: end } : null
        }
      })
      .catch(() => {
        this.stagingBusy[index] = false
      })
  }
}
