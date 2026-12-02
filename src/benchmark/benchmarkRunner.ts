import * as THREE from 'three'
import type { CadSettings, CadStats } from '../cad/types'
import {
  CULLING_MODES,
  cullingConfig,
  cullingModeLabel,
  type CullingMode,
} from '../cad/cullingHooks'
import { lowFps, type PerformanceMonitor } from '../performance'
import { createBenchmarkPath, type BenchmarkPath } from './cameraPath'
import { benchmarkStorage } from './storage'
import type {
  BenchmarkBin,
  BenchmarkOptions,
  BenchmarkRun,
  BenchmarkState,
  BenchmarkSummary,
  FrameSample,
  LiveStats,
  SystemInfo,
} from './types'

const BIN_COUNT = 240
// Warm-up lap speed relative to the recorded one. 1 = same speed: every run starts from an empty
// cache, and a faster lap would outrun the streaming and leave the recorded lap more to load.
const WARMUP_SPEEDUP = 1
const MIN_WARMUP_SEC = 8
const SETTLE_STABLE_SEC = 1
const SETTLE_MAX_SEC = 10
/** A hitch longer than this must not teleport the camera along the path. */
const MAX_STEP_SEC = 0.25
const SKIP_FRAMES_AFTER_START = 2
const NOTIFY_MS = 100
const MB = 2 ** 20

// Duration of the recorded lap. The path is fixed, so this sets the camera speed: runs of
// different durations are not comparable.
export const BENCHMARK_DURATION_SEC = 90

const warmupLapSec = (durationSec: number) => Math.max(MIN_WARMUP_SEC, durationSec / WARMUP_SPEEDUP)

export const submissionLabel = (multiDraw: boolean) => (multiDraw ? 'multi-draw' : 'draw per cell')

// Mega benchmark runs: every technique with multi-draw on and off, each pair back to back so both
// see the same thermal state.
const megaBenchmarkPlan = (multiDrawSupported: boolean, warmup: boolean): BenchmarkOptions[] => {
  const submissions = multiDrawSupported ? [true, false] : [false]
  return CULLING_MODES.flatMap((mode) =>
    submissions.map((multiDraw) => ({
      scenario: mode.id,
      durationSec: BENCHMARK_DURATION_SEC,
      warmup,
      multiDraw,
    })),
  )
}

/** Lower bound of how long a plan takes: the laps, without the wait for the streaming to settle. */
export const planSeconds = (plan: BenchmarkOptions[]): number =>
  plan.reduce(
    (total, job) =>
      total +
      job.durationSec +
      (job.warmup ? warmupLapSec(job.durationSec) : 0) +
      SETTLE_STABLE_SEC,
    0,
  )

interface Queue {
  batch: { id: string; label: string }
  jobs: BenchmarkOptions[]
  index: number
  /** Saves still in flight or done; each resolves to an error message, or null when saved. */
  saves: Promise<string | null>[]
  /** What the user had selected before the queue started. */
  restore: { mode: CullingMode; multiDraw: boolean }
}

export interface BenchmarkDeps {
  camera: THREE.PerspectiveCamera
  perf: PerformanceMonitor
  cadSettings: CadSettings
  cadStats: CadStats
  /** The live draw submission setting, shared with the Culling tab and the frame loop. */
  draw: { multiDraw: boolean; supported: boolean }
  /** Null until the model has loaded. */
  getModel: () => { name: string; bounds: THREE.Box3 } | null
  /** Empties the streaming cache (resident cells and pending loads); a no-op on static scenes. */
  resetCache: () => void
  getSystem: () => SystemInfo
}

const emptyLive = (): LiveStats => ({
  fps: 0,
  frameMs: 0,
  gpuMs: null,
  triangles: 0,
  drawCalls: 0,
  selectedCells: 0,
  pendingLoads: 0,
})

const mean = (values: number[]) =>
  values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length

const percentile = (sortedAscending: number[], fraction: number) =>
  sortedAscending.length === 0
    ? 0
    : sortedAscending[Math.floor(fraction * (sortedAscending.length - 1))]

export class BenchmarkRunner {
  private current: BenchmarkState = {
    phase: 'idle',
    options: null,
    queue: null,
    progress: 0,
    elapsed: 0,
    live: emptyLive(),
    result: null,
    notice: '',
  }
  private readonly listeners = new Set<() => void>()
  private readonly deps: BenchmarkDeps

  private path: BenchmarkPath | null = null
  private options: BenchmarkOptions | null = null
  private queue: Queue | null = null
  private phaseTime = 0
  private stableTime = 0
  private skipFrames = 0
  private samples: { t: number; sample: FrameSample }[] = []
  private lastNotify = 0
  /** The model's running install / cancel counts at the previous frame, to turn them into per-frame counts. */
  private lastInstalled = 0
  private lastCancelled = 0
  private savedPosition = new THREE.Vector3()
  private savedQuaternion = new THREE.Quaternion()
  private readonly scratchPosition = new THREE.Vector3()
  private readonly scratchTarget = new THREE.Vector3()

  constructor(deps: BenchmarkDeps) {
    this.deps = deps
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot = (): BenchmarkState => this.current

  /** True while the runner owns the camera. */
  get active(): boolean {
    const { phase } = this.current
    return phase === 'warmup' || phase === 'settle' || phase === 'running'
  }

  start(options: BenchmarkOptions): boolean {
    if (!this.takeCamera()) return false
    this.begin(options)
    return true
  }

  /** The runs `startMega` would queue on this device. */
  megaPlan(warmup: boolean): BenchmarkOptions[] {
    return megaBenchmarkPlan(this.deps.draw.supported, warmup)
  }

  /** Runs every technique with multi-draw on and off, saving each run to the history as it ends. */
  startMega(warmup: boolean): boolean {
    const { draw } = this.deps
    const jobs = this.megaPlan(warmup)
    if (!this.takeCamera()) return false
    const startedAt = Date.now()
    this.queue = {
      batch: {
        id: `mega-${startedAt.toString(36)}`,
        label: `Mega ${new Date(startedAt).toLocaleString()}`,
      },
      jobs,
      index: 0,
      saves: [],
      restore: { mode: cullingConfig.mode, multiDraw: draw.multiDraw },
    }
    this.begin(jobs[0])
    return true
  }

  cancel(): void {
    if (!this.active) return
    this.restoreCamera()
    this.samples = []
    const { queue } = this
    if (!queue) {
      this.enter('idle', { notice: 'Benchmark cancelled.', result: null, elapsed: 0 })
      return
    }
    this.queue = null
    this.restoreSelection(queue)
    this.enter('idle', {
      notice: `Mega benchmark cancelled during run ${queue.index + 1} of ${queue.jobs.length}; the finished runs were saved.`,
      result: null,
      queue: null,
      elapsed: 0,
    })
  }

  /** Called once per frame before rendering; moves the camera while a benchmark runs. */
  update(deltaSec: number): void {
    if (!this.active || !this.path || !this.options) return
    const step = Math.min(deltaSec, MAX_STEP_SEC)
    const { durationSec } = this.options
    this.phaseTime += step

    switch (this.current.phase) {
      case 'warmup': {
        const lap = warmupLapSec(durationSec)
        this.pose(this.phaseTime / lap)
        if (this.phaseTime >= lap) this.enter('settle', {})
        else this.progress(this.phaseTime / lap)
        break
      }
      case 'settle': {
        this.pose(0)
        this.stableTime = this.deps.cadStats.pendingLoads === 0 ? this.stableTime + step : 0
        if (this.stableTime >= SETTLE_STABLE_SEC || this.phaseTime >= SETTLE_MAX_SEC)
          this.enter('running', { elapsed: 0 })
        else
          this.progress(
            Math.max(this.stableTime / SETTLE_STABLE_SEC, this.phaseTime / SETTLE_MAX_SEC),
          )
        break
      }
      case 'running': {
        this.pose(this.phaseTime / durationSec)
        if (this.phaseTime >= durationSec) this.finish()
        else this.progress(this.phaseTime / durationSec, this.phaseTime)
        break
      }
    }
  }

  /** Called once per frame after rendering. */
  recordFrame(frameMs: number): void {
    const { perf, cadStats } = this.deps
    const snapshot = perf.snapshot
    const sample: FrameSample = {
      frameMs,
      gpuMs: perf.latest.gpuMs,
      cullMs: perf.latest.cullMs,
      updateMs: perf.latest.updateMs,
      renderMs: perf.latest.renderMs,
      triangles: snapshot.triangles,
      drawCalls: snapshot.drawCalls,
      selectedCells: cadStats.selectedCells,
      residentMB: cadStats.residentBytes / MB,
      pendingLoads: cadStats.pendingLoads,
      residentCells: cadStats.residentCells,
      failedLoads: cadStats.failedLoads,
      installs: cadStats.installedLoads - this.lastInstalled,
      cancels: cadStats.cancelledLoads - this.lastCancelled,
      drawMs: perf.latest.drawMs,
      pyramidMs: perf.latest.pyramidMs,
      issuedDraws: snapshot.issuedDraws,
      gpuFrameMs: perf.latest.gpuFrameMs,
      gpuIdleMs: perf.latest.gpuIdleMs,
      postMs: perf.latest.postMs,
      waitMs: perf.latest.waitMs,
    }
    this.lastInstalled = cadStats.installedLoads
    this.lastCancelled = cadStats.cancelledLoads
    this.current.live = {
      fps: snapshot.fps,
      frameMs,
      gpuMs: snapshot.gpuMs > 0 ? snapshot.gpuMs : null,
      triangles: sample.triangles,
      drawCalls: sample.drawCalls,
      selectedCells: sample.selectedCells,
      pendingLoads: sample.pendingLoads,
    }
    if (this.current.phase === 'running') {
      if (this.skipFrames > 0) this.skipFrames--
      else this.samples.push({ t: this.phaseTime, sample })
    }
    this.notify(false)
  }

  /** Keeps the finished run in the history. Returns an error message, or null when saved. */
  async saveResult(label: string): Promise<string | null> {
    const run = this.current.result
    if (!run) return null
    const error = await benchmarkStorage.save({ ...run, label: label.trim() || run.label })
    if (error) return error
    this.set({ phase: 'idle', result: null, notice: 'Benchmark saved.' })
    return null
  }

  discardResult(): void {
    this.set({ phase: 'idle', result: null, notice: 'Benchmark discarded.' })
  }

  clearNotice(): void {
    if (this.current.notice) this.set({ notice: '' })
  }

  /** Remembers where the user's camera was and builds the path. False when a run cannot start now. */
  private takeCamera(): boolean {
    const model = this.deps.getModel()
    if (!model) {
      this.set({ notice: 'The model is still loading.' })
      return false
    }
    if (this.active) return false
    const { camera } = this.deps
    this.savedPosition.copy(camera.position)
    this.savedQuaternion.copy(camera.quaternion)
    this.path = createBenchmarkPath(model.bounds)
    return true
  }

  /** Starts one run; the camera is already ours. */
  private begin(options: BenchmarkOptions): void {
    const { cadSettings, draw } = this.deps
    this.options = options
    cullingConfig.mode = options.scenario
    if (options.multiDraw !== undefined) draw.multiDraw = options.multiDraw && draw.supported
    cadSettings.frozen = false
    // Every run starts from the same streaming state: otherwise the cache grows over a batch and the
    // later runs pay for evictions (and a larger store) that the first ones never see.
    this.deps.resetCache()
    this.samples = []
    this.enter(options.warmup ? 'warmup' : 'settle', {
      options,
      queue: this.queue ? { index: this.queue.index, total: this.queue.jobs.length } : null,
      result: null,
      notice: '',
      elapsed: 0,
    })
  }

  private restoreSelection(queue: Queue): void {
    cullingConfig.mode = queue.restore.mode
    this.deps.draw.multiDraw = queue.restore.multiDraw
  }

  /** A queued run ended: save it in the background and move on, or wrap the queue up after the last one. */
  private advanceQueue(queue: Queue, run: BenchmarkRun | null): void {
    queue.saves.push(run ? benchmarkStorage.save(run) : Promise.resolve('No frames were recorded.'))
    queue.index++
    if (queue.index < queue.jobs.length) {
      this.begin(queue.jobs[queue.index])
      return
    }

    this.queue = null
    this.restoreCamera()
    this.restoreSelection(queue)
    const total = queue.jobs.length
    this.enter('idle', {
      notice: `Mega benchmark finished; saving ${total} runs…`,
      queue: null,
      elapsed: 0,
    })
    void Promise.all(queue.saves).then((results) => {
      const errors = results.filter((r): r is string => r !== null)
      // Leave whatever the user started in the meantime alone.
      if (this.current.phase !== 'idle') return
      this.set({
        notice:
          errors.length === 0
            ? `Mega benchmark finished: ${total} runs saved to the history.`
            : `Mega benchmark finished: ${total - errors.length} of ${total} runs saved. ${errors[0]}`,
      })
    })
  }

  private pose(t: number): void {
    const { camera } = this.deps
    this.path!.sample(t, this.scratchPosition, this.scratchTarget)
    camera.position.copy(this.scratchPosition)
    camera.lookAt(this.scratchTarget)
  }

  private restoreCamera(): void {
    const { camera } = this.deps
    camera.position.copy(this.savedPosition)
    camera.quaternion.copy(this.savedQuaternion)
  }

  private enter(phase: BenchmarkState['phase'], patch: Partial<BenchmarkState>): void {
    this.phaseTime = 0
    this.stableTime = 0
    if (phase === 'running') {
      this.skipFrames = SKIP_FRAMES_AFTER_START
      this.samples = []
    }
    this.set({ phase, progress: 0, ...patch })
  }

  private progress(progress: number, elapsed?: number): void {
    this.current = { ...this.current, progress, elapsed: elapsed ?? this.current.elapsed }
    this.notify(false)
  }

  private set(patch: Partial<BenchmarkState>): void {
    this.current = { ...this.current, ...patch }
    this.notify(true)
  }

  private notify(force: boolean): void {
    const now = performance.now()
    if (!force && now - this.lastNotify < NOTIFY_MS) return
    this.lastNotify = now
    this.current = { ...this.current }
    for (const listener of this.listeners) listener()
  }

  private finish(): void {
    const run = this.buildRun()
    this.samples = []
    if (this.queue) {
      this.advanceQueue(this.queue, run)
      return
    }
    this.restoreCamera()
    if (!run) {
      this.enter('idle', { notice: 'No frames were recorded.', elapsed: 0 })
      return
    }
    this.enter('finished', { result: run, progress: 1 })
  }

  private buildRun(): BenchmarkRun | null {
    const { options } = this
    const { samples } = this
    const model = this.deps.getModel()
    if (!options || !model || samples.length < 2) return null

    const frameTimes = samples.map((s) => s.sample.frameMs)
    const ascending = [...frameTimes].sort((a, b) => a - b)
    const descending = [...ascending].reverse()
    const total = frameTimes.reduce((a, b) => a + b, 0)
    const col = (pick: (s: FrameSample) => number) => samples.map((s) => pick(s.sample))
    // Mean of a timing that may be missing (no timestamp queries), null when it always is.
    const meanOf = (pick: (s: FrameSample) => number | null) => {
      const values = samples.map((s) => pick(s.sample)).filter((v): v is number => v !== null)
      return values.length > 0 ? mean(values) : null
    }

    const summary: BenchmarkSummary = {
      frames: samples.length,
      seconds: total / 1000,
      avgFps: (samples.length * 1000) / total,
      fps1Low: lowFps(descending, 0.01),
      fps01Low: lowFps(descending, 0.001),
      avgFrameMs: total / samples.length,
      p50FrameMs: percentile(ascending, 0.5),
      p95FrameMs: percentile(ascending, 0.95),
      p99FrameMs: percentile(ascending, 0.99),
      maxFrameMs: ascending[ascending.length - 1],
      avgUpdateMs: mean(col((s) => s.updateMs)),
      avgRenderMs: mean(col((s) => s.renderMs)),
      avgGpuMs: meanOf((s) => s.gpuMs),
      avgCullGpuMs: meanOf((s) => s.cullMs),
      avgTriangles: mean(col((s) => s.triangles)),
      avgDrawCalls: mean(col((s) => s.drawCalls)),
      avgSelectedCells: mean(col((s) => s.selectedCells)),
      peakResidentMB: Math.max(...col((s) => s.residentMB)),
      maxPendingLoads: Math.max(...col((s) => s.pendingLoads)),
      maxFailedLoads: Math.max(...col((s) => s.failedLoads)),
      totalInstalls: col((s) => s.installs).reduce((a, b) => a + b, 0),
      totalCancels: col((s) => s.cancels).reduce((a, b) => a + b, 0),
      avgDrawGpuMs: meanOf((s) => s.drawMs),
      avgPyramidGpuMs: meanOf((s) => s.pyramidMs),
      avgIssuedDraws: mean(col((s) => s.issuedDraws)),
      avgGpuFrameMs: meanOf((s) => s.gpuFrameMs),
      avgGpuIdleMs: meanOf((s) => s.gpuIdleMs),
      avgPostMs: mean(col((s) => s.postMs)),
      avgWaitMs: mean(col((s) => s.waitMs)),
    }

    const technique = cullingModeLabel(options.scenario)
    const createdAt = Date.now()
    const batch = this.queue?.batch
    return {
      id: `${createdAt.toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      createdAt,
      // Queued runs are told apart by what varies inside the batch, not by the time they ran.
      label: batch
        ? `${technique} · ${submissionLabel(this.deps.draw.multiDraw)}`
        : `${technique} ${new Date(createdAt).toLocaleString()}`,
      ...(batch ? { batch } : {}),
      scenario: options.scenario,
      durationSec: options.durationSec,
      warmup: options.warmup,
      cacheReset: true,
      system: this.deps.getSystem(),
      model: {
        name: model.name,
        triangles: this.deps.cadStats.datasetTriangles,
        cells: this.deps.cadStats.datasetCells,
      },
      settings: { ...this.deps.cadSettings },
      summary,
      bins: this.bin(options.durationSec),
    }
  }

  /** Averages the frames into fixed time slices, so a run is a few KB however long it was or fast it ran. */
  private bin(durationSec: number): BenchmarkBin[] {
    type Acc = {
      n: number
      gpuN: number
      cullN: number
      drawN: number
      pyramidN: number
      frameN: number
      idleN: number
      bin: BenchmarkBin
    }
    const accs: Acc[] = Array.from({ length: BIN_COUNT }, () => ({
      n: 0,
      gpuN: 0,
      cullN: 0,
      drawN: 0,
      pyramidN: 0,
      frameN: 0,
      idleN: 0,
      bin: {
        frameMs: 0,
        frameMsMax: 0,
        gpuMs: 0,
        cullMs: 0,
        updateMs: 0,
        renderMs: 0,
        triangles: 0,
        drawCalls: 0,
        selectedCells: 0,
        residentMB: 0,
        pendingLoads: 0,
        residentCells: 0,
        failedLoads: 0,
        installs: 0,
        cancels: 0,
        drawMs: 0,
        pyramidMs: 0,
        issuedDraws: 0,
        gpuFrameMs: 0,
        gpuIdleMs: 0,
        postMs: 0,
        waitMs: 0,
      },
    }))

    for (const { t, sample } of this.samples) {
      const acc = accs[Math.min(BIN_COUNT - 1, Math.floor((t / durationSec) * BIN_COUNT))]
      const b = acc.bin
      acc.n++
      b.frameMs += sample.frameMs
      b.frameMsMax = Math.max(b.frameMsMax, sample.frameMs)
      if (sample.gpuMs !== null) {
        b.gpuMs = (b.gpuMs ?? 0) + sample.gpuMs
        acc.gpuN++
      }
      if (sample.cullMs !== null) {
        b.cullMs = (b.cullMs ?? 0) + sample.cullMs
        acc.cullN++
      }
      b.updateMs += sample.updateMs
      b.renderMs += sample.renderMs
      b.triangles += sample.triangles
      b.drawCalls += sample.drawCalls
      b.selectedCells += sample.selectedCells
      b.residentMB = Math.max(b.residentMB, sample.residentMB)
      b.pendingLoads = Math.max(b.pendingLoads, sample.pendingLoads)
      // Frames arrive in time order, so the last one of the slice wins.
      b.residentCells = sample.residentCells
      b.failedLoads = Math.max(b.failedLoads ?? 0, sample.failedLoads)
      b.installs = (b.installs ?? 0) + sample.installs
      b.cancels = (b.cancels ?? 0) + sample.cancels
      if (sample.drawMs !== null) {
        b.drawMs = (b.drawMs ?? 0) + sample.drawMs
        acc.drawN++
      }
      if (sample.pyramidMs !== null) {
        b.pyramidMs = (b.pyramidMs ?? 0) + sample.pyramidMs
        acc.pyramidN++
      }
      b.issuedDraws = (b.issuedDraws ?? 0) + sample.issuedDraws
      if (sample.gpuFrameMs !== null) {
        b.gpuFrameMs = (b.gpuFrameMs ?? 0) + sample.gpuFrameMs
        acc.frameN++
      }
      if (sample.gpuIdleMs !== null) {
        b.gpuIdleMs = (b.gpuIdleMs ?? 0) + sample.gpuIdleMs
        acc.idleN++
      }
      b.postMs = (b.postMs ?? 0) + sample.postMs
      b.waitMs = (b.waitMs ?? 0) + sample.waitMs
    }

    // A bin that caught no frame (a long hitch) repeats the previous one, so charts stay continuous.
    const bins: BenchmarkBin[] = []
    for (const { n, gpuN, cullN, drawN, pyramidN, frameN, idleN, bin } of accs) {
      if (n === 0) {
        // Nothing was counted in it, though: the per-slice counts stay zero.
        bins.push(
          bins.length > 0 ? { ...bins[bins.length - 1], installs: 0, cancels: 0 } : { ...bin },
        )
        continue
      }
      const round = (v: number) => Math.round(v * 100) / 100
      bins.push({
        frameMs: round(bin.frameMs / n),
        frameMsMax: round(bin.frameMsMax),
        gpuMs: gpuN > 0 ? round((bin.gpuMs ?? 0) / gpuN) : null,
        cullMs: cullN > 0 ? Math.round(((bin.cullMs ?? 0) / cullN) * 1000) / 1000 : null,
        updateMs: round(bin.updateMs / n),
        renderMs: round(bin.renderMs / n),
        triangles: Math.round(bin.triangles / n),
        drawCalls: Math.round(bin.drawCalls / n),
        selectedCells: Math.round(bin.selectedCells / n),
        residentMB: Math.round(bin.residentMB),
        pendingLoads: bin.pendingLoads,
        residentCells: bin.residentCells,
        failedLoads: bin.failedLoads,
        installs: bin.installs,
        cancels: bin.cancels,
        drawMs: drawN > 0 ? round((bin.drawMs ?? 0) / drawN) : null,
        pyramidMs:
          pyramidN > 0 ? Math.round(((bin.pyramidMs ?? 0) / pyramidN) * 1000) / 1000 : null,
        issuedDraws: Math.round((bin.issuedDraws ?? 0) / n),
        gpuFrameMs: frameN > 0 ? round((bin.gpuFrameMs ?? 0) / frameN) : null,
        gpuIdleMs: idleN > 0 ? round((bin.gpuIdleMs ?? 0) / idleN) : null,
        postMs: round((bin.postMs ?? 0) / n),
        waitMs: round((bin.waitMs ?? 0) / n),
      })
    }
    return bins
  }
}
