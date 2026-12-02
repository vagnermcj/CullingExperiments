import { useEffect, useState } from 'react'
import { Leva, folder, monitor, useControls } from 'leva'
import type { OrthographicCamera } from 'three'
import type { PerfSnapshot } from './performance'
import type { CadSettings, CadStats } from './cad/types'
import type { BoxView } from './gpu/renderer'
import { activeScene, switchScene, type SceneId } from './cad/testScene'
import {
  cullingModeLabel,
  cullingConfig,
  usesCpuFrustum,
  usesFrustum,
  usesOcclusion,
} from './cad/cullingHooks'

const MB = 2 ** 20

interface ControlsPanelProps {
  perfRef: { current: PerfSnapshot }
  topCameraRef: { current: OrthographicCamera | null }
  topViewConfigRef: { current: { enabled: boolean } }
  boxViewRef: { current: { view: BoxView; onTop: boolean } }
  pyramidViewRef: { current: { mip: number } }
  /** How the draws are submitted; `supported` is false when the device lacks multi-draw indirect. */
  drawRef: { current: { multiDraw: boolean; supported: boolean } }
  cadSettings: CadSettings
  cadStats: CadStats
}

const readout = (value = '–') => ({ value, disabled: true })

const int = (n: number) => Math.round(n).toLocaleString('en-US')
const ms = (n: number) => `${n.toFixed(2)} ms`
const fps = (n: number) => n.toFixed(1)
const mb = (bytes: number) => `${(bytes / MB).toFixed(1)} MB`
const count = (n: number) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(2)} M` : n >= 1e4 ? `${(n / 1e3).toFixed(1)} k` : int(n)

const PANEL_REFRESH_MS = 250

// The value column takes a share of the panel instead of Leva's fixed 160px, so the readouts get
// the extra width of `.leva-host` (and shrink with it on narrow screens). Labels keep the rest.
const LEVA_THEME = { sizes: { controlWidth: '66%' } }

const TABS = ['Top View', 'CAD', 'Culling', 'Perf', 'Stats'] as const
type Tab = (typeof TABS)[number]

// Only the active tab is mounted, and Leva drops the inputs of an unmounted component. Each tab
// therefore seeds its inputs from the live settings, so switching tabs never resets a value.
const topViewState = { height: 150, extent: 175 }

type TopViewTabProps = Pick<ControlsPanelProps, 'topCameraRef' | 'topViewConfigRef'>

const applyTopView = ({ topCameraRef, topViewConfigRef }: TopViewTabProps, enabled: boolean) => {
  topViewConfigRef.current.enabled = enabled
  const cam = topCameraRef.current
  if (!cam) return
  cam.position.y = topViewState.height
  cam.left = -topViewState.extent
  cam.right = topViewState.extent
  cam.top = topViewState.extent
  cam.bottom = -topViewState.extent
  cam.updateProjectionMatrix()
}

const TopViewTab = (props: TopViewTabProps) => {
  const { topCameraRef, topViewConfigRef } = props
  const [values] = useControls(() => ({
    enabled: topViewConfigRef.current.enabled,
    height: { value: topViewState.height, min: 5, max: 300, step: 1 },
    extent: { value: topViewState.extent, min: 5, max: 250, step: 1 },
  }))

  useEffect(() => {
    topViewState.height = values.height
    topViewState.extent = values.extent
    applyTopView({ topCameraRef, topViewConfigRef }, values.enabled)
  }, [values, topCameraRef, topViewConfigRef])

  return null
}

const CadTab = ({ cadSettings }: Pick<ControlsPanelProps, 'cadSettings'>) => {
  const [values] = useControls(() => ({
    // Changing the scene reloads the page with (or without) `?scene=wall`.
    scene: {
      value: activeScene,
      options: { 'CAD model': 'cad', 'Wall (occlusion test)': 'wall' } satisfies Record<
        string,
        SceneId
      >,
    },
    triangleBudget: {
      value: cadSettings.triangleBudget / 1e6,
      min: 0.1,
      max: 20,
      step: 0.1,
      label: 'budget (M tris)',
    },
    minScreenPixels: {
      value: cadSettings.minScreenPixels,
      min: 1,
      max: 50,
      step: 1,
      label: 'min size (px)',
    },
    lod2BelowPixels: {
      value: cadSettings.lod2BelowPixels,
      min: 1,
      max: 300,
      step: 1,
      label: 'lod2 below (px)',
    },
    lod1BelowPixels: {
      value: cadSettings.lod1BelowPixels,
      min: 1,
      max: 600,
      step: 1,
      label: 'lod1 below (px)',
    },
    maxResidentMB: {
      value: cadSettings.maxResidentMB,
      min: 200,
      max: 10000,
      step: 100,
      label: 'resident cap (MB)',
    },
    cellOverheadTriangles: {
      value: cadSettings.cellOverheadTriangles,
      min: 0,
      max: 20000,
      step: 100,
      label: 'cell cost floor (tris)',
    },
    descendLoadedOnly: { value: cadSettings.descendLoadedOnly, label: 'descend loaded only' },
    frozen: { value: cadSettings.frozen, label: 'freeze selection' },
  }))

  useEffect(() => {
    switchScene(values.scene as SceneId)
    cadSettings.triangleBudget = values.triangleBudget * 1e6
    cadSettings.minScreenPixels = values.minScreenPixels
    cadSettings.lod2BelowPixels = values.lod2BelowPixels
    cadSettings.lod1BelowPixels = values.lod1BelowPixels
    cadSettings.maxResidentMB = values.maxResidentMB
    cadSettings.cellOverheadTriangles = values.cellOverheadTriangles
    cadSettings.descendLoadedOnly = values.descendLoadedOnly
    cadSettings.frozen = values.frozen
  }, [values, cadSettings])

  return null
}

const techniqueLabel = () => {
  const label = cullingModeLabel(cullingConfig.mode)
  const frustum = usesFrustum(cullingConfig.mode)
    ? 'GPU'
    : usesCpuFrustum(cullingConfig.mode)
      ? 'CPU'
      : 'OFF'
  return `${label} (frustum ${frustum}, occlusion ${
    usesOcclusion(cullingConfig.mode) ? 'ON' : 'OFF'
  })`
}

type CullingTabProps = Pick<ControlsPanelProps, 'boxViewRef' | 'pyramidViewRef' | 'drawRef'>

const CullingTab = ({ boxViewRef, pyramidViewRef, drawRef }: CullingTabProps) => {
  const [values, setCulling] = useControls(() => ({
    technique: readout(techniqueLabel()),
    freezeFrustum: { value: cullingConfig.freeze, label: 'freeze culling frustum' },
    // One draw command per slot block instead of one per cell. Experimental in Chromium, behind a flag.
    multiDraw: {
      value: drawRef.current.multiDraw,
      label: drawRef.current.supported ? 'multi-draw indirect' : 'multi-draw (unsupported)',
      disabled: !drawRef.current.supported,
      // Set here, not in the effect below: that effect also runs on other changes and would put a
      // stale checkbox back over the benchmark's setting.
      onChange: (value: boolean) => {
        drawRef.current.multiDraw = value && drawRef.current.supported
      },
      transient: false,
    },
    boxView: {
      value: boxViewRef.current.view,
      options: {
        Off: 'off',
        'Drawn cells': 'drawn',
        'Selected (drawn + culled)': 'selected',
        'All resident': 'resident',
      } satisfies Record<string, BoxView>,
      label: 'bounding boxes',
    },
    boxesOnTop: { value: boxViewRef.current.onTop, label: 'boxes on top' },
    // Levels past the last one show the last one (1x1).
    pyramidMip: {
      value: pyramidViewRef.current.mip,
      min: -1,
      max: 12,
      step: 1,
      label: 'Hi-Z level (-1 off)',
    },
  }))

  // The technique is chosen in the Benchmark panel; showing it here makes it obvious when the GPU test is off.
  // The mega benchmark also flips multi-draw between runs, so the checkbox follows the live setting.
  useEffect(() => {
    const id = window.setInterval(
      () => setCulling({ technique: techniqueLabel(), multiDraw: drawRef.current.multiDraw }),
      PANEL_REFRESH_MS,
    )
    return () => window.clearInterval(id)
  }, [setCulling, drawRef])

  useEffect(() => {
    cullingConfig.freeze = values.freezeFrustum
    boxViewRef.current.view = values.boxView as BoxView
    boxViewRef.current.onTop = values.boxesOnTop
    pyramidViewRef.current.mip = values.pyramidMip
  }, [values, boxViewRef, pyramidViewRef])

  return null
}

// Frame timing and memory. Setting Leva values every frame is costly, so the readouts are pushed
// at a low rate (and once on mount, so a freshly opened tab is not blank).
const PerfTab = ({ perfRef }: Pick<ControlsPanelProps, 'perfRef'>) => {
  const [, setPerf] = useControls(
    () => ({
      frameGraph: monitor(() => perfRef.current.frameMs, { graph: true, interval: 50 }),
      Frame: folder({
        fps: readout(),
        frameTime: readout(),
        gpuTime: readout(),
        gpuFrame: readout(),
        gpuIdle: readout(),
        waitTime: readout(),
        fps1Low: readout(),
        fps01Low: readout(),
        worstFrame: readout(),
      }),
      'CPU time': folder({
        updateTime: readout(),
        renderTime: readout(),
      }),
      Memory: folder({
        gpuTotal: readout(),
        jsHeap: readout(),
      }),
    }),
    [],
  )

  useEffect(() => {
    const push = () => {
      const p = perfRef.current
      setPerf({
        fps: fps(p.fps),
        frameTime: ms(p.frameMs),
        gpuTime: p.gpuMs > 0 ? ms(p.gpuMs) : 'n/a',
        gpuFrame: p.gpuFrameMs > 0 ? ms(p.gpuFrameMs) : 'n/a',
        gpuIdle: p.gpuIdleMs > 0 ? ms(p.gpuIdleMs) : 'n/a',
        waitTime: ms(p.waitMs),
        fps1Low: fps(p.fps1Low),
        fps01Low: fps(p.fps01Low),
        worstFrame: ms(p.worstFrameMs),
        updateTime: ms(p.updateMs),
        renderTime: ms(p.renderMs),
        gpuTotal: mb(p.gpuTotalBytes),
        jsHeap: p.jsHeapBytes === null ? 'n/a' : mb(p.jsHeapBytes),
      })
    }
    push()
    const id = window.setInterval(push, PANEL_REFRESH_MS)
    return () => window.clearInterval(id)
  }, [setPerf, perfRef])

  return null
}

// What was drawn and culled in the main view, and the state of the HLOD selection / streaming.
const StatsTab = ({ perfRef, cadStats }: Pick<ControlsPanelProps, 'perfRef' | 'cadStats'>) => {
  const [, setStats] = useControls(
    () => ({
      'Main view': folder({
        drawCalls: readout(),
        issuedDraws: readout(),
        triangles: readout(),
        culled: readout(),
        occluded: readout(),
        cullPass: readout(),
      }),
      HLOD: folder({
        dataset: readout(),
        selected: readout(),
        drawnByTier: readout(),
        resident: readout(),
        residentMemory: readout(),
        loads: readout(),
        visited: readout(),
      }),
    }),
    [],
  )

  useEffect(() => {
    const push = () => {
      const p = perfRef.current
      const c = cadStats
      const culled = Math.max(0, p.selectedDraws - p.drawCalls)
      setStats({
        // Each value has to fit the value column on one line (about 28 characters): Leva shows a
        // readout as a single-line input and clips the rest.
        drawCalls: `${int(p.drawCalls)} visible`,
        issuedDraws: int(p.issuedDraws),
        triangles: count(p.triangles),
        culled: `${int(culled)} of ${int(p.selectedDraws)} (${
          p.selectedDraws > 0 ? ((culled / p.selectedDraws) * 100).toFixed(0) : '0'
        }%)`,
        occluded: `${int(p.occludedDraws)} by Hi-Z`,
        cullPass: p.cullGpuMs > 0 ? `${p.cullGpuMs.toFixed(3)} ms GPU` : 'n/a',
        dataset: `${count(c.datasetCells)} cells · ${count(c.datasetTriangles)} tris`,
        selected: `${int(c.selectedCells)} cells · ${count(c.selectedTriangles)} tris`,
        drawnByTier: `${count(c.cellsRaw)} raw · ${count(c.cellsLod1)} l1 · ${count(c.cellsLod2)} l2`,
        resident: `${int(c.residentCells)} cells · ${count(c.residentTriangles)} tris`,
        residentMemory: mb(c.residentBytes),
        loads: `${int(c.pendingLoads)} pending · ${int(c.failedLoads)} failed`,
        visited: int(c.visitedCells),
      })
    }
    push()
    const id = window.setInterval(push, PANEL_REFRESH_MS)
    return () => window.clearInterval(id)
  }, [setStats, perfRef, cadStats])

  return null
}

export const ControlsPanel = ({
  perfRef,
  topCameraRef,
  topViewConfigRef,
  boxViewRef,
  pyramidViewRef,
  drawRef,
  cadSettings,
  cadStats,
}: ControlsPanelProps) => {
  const [tab, setTab] = useState<Tab>('Culling')
  const [collapsed, setCollapsed] = useState(false)

  // The minimap camera needs its defaults even if the Top View tab is never opened.
  useEffect(() => {
    applyTopView({ topCameraRef, topViewConfigRef }, topViewConfigRef.current.enabled)
  }, [topCameraRef, topViewConfigRef])

  return (
    <div className="controls-panel">
      <div className="controls-tabs" role="tablist" aria-label="Control categories">
        {TABS.map((name) => (
          <button
            key={name}
            role="tab"
            aria-selected={name === tab}
            className={name === tab ? 'active' : undefined}
            onClick={() => {
              setTab(name)
              setCollapsed(false)
            }}
          >
            {name}
          </button>
        ))}
        <button
          className="controls-collapse"
          title={collapsed ? 'Show panel' : 'Hide panel'}
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((c) => !c)}
        >
          {collapsed ? '+' : '–'}
        </button>
      </div>
      {tab === 'Top View' && (
        <TopViewTab topCameraRef={topCameraRef} topViewConfigRef={topViewConfigRef} />
      )}
      {tab === 'CAD' && <CadTab cadSettings={cadSettings} />}
      {tab === 'Culling' && (
        <CullingTab boxViewRef={boxViewRef} pyramidViewRef={pyramidViewRef} drawRef={drawRef} />
      )}
      {tab === 'Perf' && <PerfTab perfRef={perfRef} />}
      {tab === 'Stats' && <StatsTab perfRef={perfRef} cadStats={cadStats} />}
      <Leva fill flat hidden={collapsed} titleBar={false} hideCopyButton theme={LEVA_THEME} />
    </div>
  )
}
