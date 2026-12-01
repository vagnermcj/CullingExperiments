import type { CadSettings } from '../cad/types'
import type { CullingMode } from '../cad/cullingHooks'

export interface BenchmarkOptions {
  scenario: CullingMode
  durationSec: number
  /** Fly one fast lap first so the recorded lap measures rendering, not streaming. */
  warmup: boolean
  /** Forces the draw submission for this run (mega benchmark); left as the Culling tab has it when missing. */
  multiDraw?: boolean
}

/** One time slice of the run, averaged over the frames that fall in it. */
export interface BenchmarkBin {
  frameMs: number
  frameMsMax: number
  gpuMs: number | null
  /** GPU time of the culling pass alone. */
  cullMs: number | null
  updateMs: number
  renderMs: number
  triangles: number
  drawCalls: number
  selectedCells: number
  residentMB: number
  pendingLoads: number
  // Streaming detail; missing in runs saved before it was recorded.
  /** Cells resident at the end of the slice. */
  residentCells?: number
  /** Most cells in failure back-off at once during the slice. */
  failedLoads?: number
  /** Cells installed during the slice. */
  installs?: number
  /** Loads cancelled during the slice (cell no longer selected, or its wanted tier changed). */
  cancels?: number
  // GPU time by stage; missing in runs saved before it was recorded, null without timestamp queries.
  /** GPU time of the render passes (both, with two-pass occlusion culling). */
  drawMs?: number | null
  /** GPU time of the depth pyramid build; null unless two-pass occlusion culling ran. */
  pyramidMs?: number | null
  /** Draw commands the CPU encoded per frame, over both render passes. */
  issuedDraws?: number
}

export type BenchmarkMetric = keyof BenchmarkBin

export interface BenchmarkSummary {
  frames: number
  seconds: number
  avgFps: number
  fps1Low: number
  fps01Low: number
  avgFrameMs: number
  p50FrameMs: number
  p95FrameMs: number
  p99FrameMs: number
  maxFrameMs: number
  avgUpdateMs: number
  avgRenderMs: number
  avgGpuMs: number | null
  avgCullGpuMs: number | null
  avgTriangles: number
  avgDrawCalls: number
  avgSelectedCells: number
  peakResidentMB: number
  maxPendingLoads: number
  // Streaming detail; missing in runs saved before it was recorded.
  maxFailedLoads?: number
  totalInstalls?: number
  totalCancels?: number
  // GPU time by stage; missing in runs saved before it was recorded.
  avgDrawGpuMs?: number | null
  avgPyramidGpuMs?: number | null
  avgIssuedDraws?: number
}

export interface SystemInfo {
  gpu: string
  userAgent: string
  resolution: [number, number]
  pixelRatio: number
  gpuTiming: boolean
  /**
   * How the draws were submitted: one indirect draw per selected cell, or one multi-draw per slot block.
   * Missing in runs saved before the shared geometry pages (one indirect draw and four buffers per cell).
   */
  drawSubmission?: 'per-cell' | 'multi-draw'
}

export interface BenchmarkRun {
  id: string
  createdAt: number
  label: string
  /** Set on the runs of one mega benchmark, so the history can show them together. */
  batch?: { id: string; label: string }
  /** Runs saved before the occlusion-only scenario was removed may still hold `'occlusion'`. */
  scenario: CullingMode
  durationSec: number
  warmup: boolean
  system: SystemInfo
  model: { name: string; triangles: number; cells: number }
  settings: CadSettings
  summary: BenchmarkSummary
  bins: BenchmarkBin[]
}

/** Raw numbers for one rendered frame. */
export interface FrameSample {
  frameMs: number
  gpuMs: number | null
  cullMs: number | null
  updateMs: number
  renderMs: number
  triangles: number
  drawCalls: number
  selectedCells: number
  residentMB: number
  pendingLoads: number
  residentCells: number
  failedLoads: number
  /** Cells installed since the previous frame. */
  installs: number
  /** Loads cancelled since the previous frame. */
  cancels: number
  drawMs: number | null
  pyramidMs: number | null
  issuedDraws: number
}

export type BenchmarkPhase = 'idle' | 'warmup' | 'settle' | 'running' | 'finished'

export interface LiveStats {
  fps: number
  frameMs: number
  gpuMs: number | null
  triangles: number
  drawCalls: number
  selectedCells: number
  pendingLoads: number
}

export interface BenchmarkState {
  phase: BenchmarkPhase
  options: BenchmarkOptions | null
  /** Position in the mega benchmark queue (`index` is 0-based); null for a single run. */
  queue: { index: number; total: number } | null
  /** Progress through the current phase, 0..1. */
  progress: number
  elapsed: number
  live: LiveStats
  result: BenchmarkRun | null
  notice: string
}
