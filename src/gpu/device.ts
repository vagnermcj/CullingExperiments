export interface GpuDevice {
  device: GPUDevice
  /** True when `timestamp-query` is available, so passes can be timed on the GPU. */
  timestamps: boolean
  /** True when the experimental multi-draw indirect feature is available (see MULTI_DRAW_FEATURE). */
  multiDraw: boolean
}

/**
 * Not in the WebGPU specification yet: Chromium exposes `multiDrawIndirect` / `multiDrawIndexedIndirect`
 * under this name, and only with the "Unsafe WebGPU Support" (or "WebGPU Developer Features") flag on.
 * https://developer.chrome.com/blog/new-in-webgpu-131
 */
const MULTI_DRAW_FEATURE = 'chromium-experimental-multi-draw-indirect'

export const requestGpuDevice = async (onLost: (message: string) => void): Promise<GpuDevice> => {
  if (!navigator.gpu) throw new Error('WebGPU is not available in this browser.')
  const adapter = await navigator.gpu.requestAdapter()
  if (!adapter) throw new Error('No WebGPU adapter was found.')

  const timestamps = adapter.features.has('timestamp-query')
  const multiDraw = adapter.features.has(MULTI_DRAW_FEATURE)
  const requiredFeatures: GPUFeatureName[] = []
  if (timestamps) requiredFeatures.push('timestamp-query')
  if (multiDraw) requiredFeatures.push(MULTI_DRAW_FEATURE as GPUFeatureName)
  const device = await adapter.requestDevice({ requiredFeatures })

  device.addEventListener('uncapturederror', (event) =>
    console.error('[WebGPU]', (event as GPUUncapturedErrorEvent).error.message),
  )
  void device.lost.then((info) => {
    if (info.reason !== 'destroyed') onLost(info.message || 'The GPU device was lost.')
  })
  return { device, timestamps, multiDraw }
}
