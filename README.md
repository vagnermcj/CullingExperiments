# culling-experiments

A Vite + TypeScript test bed for frustum and occlusion culling experiments, rendered with raw WebGPU and WGSL (three.js is only used for math, cameras and fly controls).

The scene is a real industrial CAD model (an `envmesh` dataset, P-75: ~499 M triangles in ~1.47 M octree cells), streamed from `public/data/cad/` as an HLOD hierarchy. The frustum culling runs on the GPU (see below); occlusion culling is left to implement, with its extension point marked.

## Dataset

`public/data/cad/` is git-ignored (multi-GB) and removed from `dist/` on build. It must contain `metadata.json`, `hierarchy.bin`, `geometry.bin`, `geometry_lod.bin` and `geometry_lod2.bin`. The dev server must answer HTTP Range requests (Vite does). Only the `cell-chunks-v2.2-quantized` geometry format is supported; the PVS (`visibility.bin`) and chunked hierarchy files are not used.

## How the model is loaded (`src/cad/`)

- **Hierarchy** (`hierarchy.ts`): `hierarchy.bin` is downloaded whole (~100 MB) and kept as bytes, one 70-byte record per cell. The octree uses ADD refinement: a cell keeps drawing its own geometry while its children add detail.
- **LOD tiers**: every cell can ship `raw` (`geometry.bin`), `lod1` and `lod2` geometry. A tier a cell lacks falls back to the next finer one.
- **Selection** (`cadModel.ts`, `select()`): every frame a best-first traversal from the root, ordered by projected size, picks cells until the triangle budget is spent. Cells below the minimum size are not descended into. The tier comes from the projected size. A resident finer tier is kept rather than swapped for a coarser one. Two rules keep the selection small (both from fleet3d-lib, both switchable): a cell with geometry costs at least the _cell cost floor_ against the budget (a cell is a draw call whatever it holds), and the traversal only goes below a cell once the cell's own geometry is resident (_descend loaded only_), so it never selects and requests a whole subtree that cannot draw yet.
- **Streaming**: selected cells that are not resident are fetched with HTTP Range requests (priority = projected size), decoded in workers (`cellDecode*.ts`) and uploaded to the GPU as one set of buffers per cell (the decoded arrays are not kept on the CPU). Cells not selected for 2 s have their loads cancelled, and an LRU over the resident cap evicts the rest.
- **CPU culling hooks** (`cullingHooks.ts`): `beginFrame(camera)` runs once per selection pass and `isCellVisible(box)` is asked for every candidate cell. Both are pass-through. Returning `false` drops the cell and its whole subtree, which also frees its share of the triangle budget. The GPU culling below is separate and does not use them.

The **CAD** folder in the controls panel sets the triangle budget, the minimum size, the tier thresholds, the resident cap, the cell cost floor, the _descend loaded only_ rule and a _freeze selection_ toggle (freeze, then fly around to inspect what was selected). The **HLOD** folder shows what the traversal selected, drew and loaded. The minimap is off by default because it draws the scene a second time.

## GPU-driven frustum culling (`src/gpu/`)

The CPU still chooses _what to load_ (the HLOD selection above, which has no frustum test, so it also selects cells outside the view). Every frame the GPU then decides _which of the selected cells are drawn_: the CPU records one indirect draw per selected cell and never reads a visibility result back. Resident cells that are not selected are not submitted at all: the CPU already knows they cannot be drawn.

```
CPU   camera -> cad.update() (selection flags) -> frustum planes -> uniforms
GPU   1. clear the counters
      2. cull.wgsl compute: one thread per cell slot writes instanceCount = 0 or 1 into the cell's draw arguments
      3. render pass: per geometry page, bind its buffers once, then drawIndexedIndirect(args, slot * 20) for every
         selected cell in it (instanceCount 0 draws nothing), or one multiDrawIndexedIndirect over the
         selected range of each slot block
      4. optional minimap pass: same arguments, seen from above, with the culling frustum outlined
      5. counters and timestamps are copied to a staging ring and read back a frame or two later
```

- **Files:** `renderer.ts` (device, pipelines, the frame above), `cellStore.ts` (slots and the buffers below), `frustum.ts` (plane extraction), `shaders/cull.wgsl`, `shaders/render.wgsl`, `shaders/overlay.wgsl`.
- **Per-slot buffers:** `boxes` (min/max of the cell's own geometry, 2 x `vec4f`), `selected` (`u32`, written by the CPU each frame), `args` (5 x `u32` in `drawIndexedIndirect` layout; the CPU writes `indexCount`, the compute shader writes `instanceCount`), plus 4 atomic `counters` (selected, visible, visible triangles).
- **Geometry pages:** cells do not own buffers. `cellStore.ts` packs them into shared pages (three vertex buffers and one index buffer, about 64 MB together), each cell being a range reached through the `firstIndex` / `baseVertex` of its draw arguments. Slots are handed to pages in blocks of 256, so the draw arguments of a block are contiguous and belong to one page.
- **Multi-draw indirect (optional):** when the device has Chromium's experimental `chromium-experimental-multi-draw-indirect` feature (needs the "Unsafe WebGPU Support" flag), the selected range of each slot block is submitted with a single `multiDrawIndexedIndirect`, so the CPU encodes a few dozen commands instead of one per selected cell. The **Culling** folder has the toggle, and saved benchmark runs record which path was used.
- **The test:** `frustum.ts` extracts the six planes from the view-projection matrix (Gribb and Hartmann; WebGPU depth range is 0..1, so the near plane is row 2). `cull.wgsl` tests the box by centre and extent: it is outside when, for some plane, `dot(n, centre) + d + dot(abs(n), extent) < 0`.
- **Scenarios:** `cullingConfig.mode` turns the frustum test on for `frustum` and `frustum+occlusion`. Because the selection is the same either way, the image is identical with and without culling; only the cost changes.
- **Where occlusion goes:** `cull.wgsl` has a reserved flag bit (`FLAG_OCCLUSION`) and a marked spot after the frustum test. The main pass already renders to a `depth32float` texture with `TEXTURE_BINDING` usage and without MSAA, so a depth pyramid can be built from it.
- **Debugging:** the **Culling** folder has _freeze culling frustum_: culling keeps using the frustum of the moment you ticked it while the camera moves, so you can fly out and see what was cut. With the minimap on, you see the cut from above: it is drawn with the same culling results, so cells outside the yellow outline (the culling frustum) disappear. The **Culling** folder shows whether the frustum test is on; the technique itself is picked in the Benchmark panel, and `No technique` leaves culling off. The **Main view** folder shows draws visible/issued, the percentage culled and the GPU time of the culling pass.
- **Not done yet:** without the experimental multi-draw feature one draw per selected cell is still encoded on the CPU, the draw list is not compacted (culled cells stay in it as empty draws, in both passes of the two-pass occlusion culling), and the test is flat over the resident cells rather than hierarchical.

## Benchmark (`src/benchmark/`)

A game-style benchmark: pick a technique in the **Benchmark** panel (top right) and press **Play**. The camera then flies a fixed closed loop in 60 s (one duration only: the lap has a fixed length, so the duration sets the camera's speed and runs of different durations would not be comparable) in three layers, each a lap of the model's length (bow to stern along one lane, around behind the stern and back along the other): above the model looking down at it, then through its middle and through its base looking where it is going (`cameraPath.ts`, edit its waypoints to change what is measured; runs saved with an earlier path are not comparable with later ones), slowing down as it nears the model and flying slowest inside it, while the panel shows live numbers; **Esc** cancels and puts the camera back.

- **Phases:** the streaming cache is emptied first (resident cells and pending loads, `CadModel.resetCache`), so every run starts from the same state instead of inheriting the cache of the run before; runs saved before this are not comparable with later ones and lack the "cache reset" mark in the history. Then an optional warm-up lap (the same loop at the same speed, so the recorded lap finds its cells already resident and measures rendering rather than streaming; a faster lap abandons loads before they arrive), a short wait until the loads settle, then the recorded lap. The path is driven by time, so every run sees the same poses.
- **Results:** average FPS, 1% / 0.1% lows, frame-time percentiles, GPU time, GPU frame span and idle time, CPU update/render/after-submit/wait time, triangles, draw calls, selected cells and resident memory, plus a chart of any of them over the run (including the GPU time of the culling pass). **Save** keeps the run (name it first), **Discard** throws it away.
- **History:** every saved run is written as one JSON file to the repository's `benchmarks/` folder (`<date>_<time>_<scenario>_<id>.json`) by a small endpoint of the dev / preview server (`benchmark-files` in `vite.config.ts`), so runs can be committed and compared across machines. A static build has no server to write files and falls back to the browser's `localStorage`; runs found there are moved to the folder the next time the dev server is used. Each run is stored with the GPU, resolution and CAD settings it was measured with. Filter by technique or GPU, tick runs to overlay them on one chart, open one for its details, or delete it.
- **GPU time** comes from WebGPU timestamp queries, so it is not capped by vsync like FPS is. It shows `n/a` where the browser does not support `timestamp-query`. It adds up the inside of the timed passes (culling, render passes, depth pyramid) only.
- **Where the frame goes:** the frame loop waits for the GPU before starting the next frame, so a frame is _CPU update + CPU render + CPU after submit + CPU waiting for GPU_. Two more GPU stamps, from empty compute passes at the start and the end of the frame's command buffer, give the _GPU frame span_ (the timed passes plus what lies between them: the counter clear, the indirect-draw validation passes Dawn inserts before each render pass, barriers and bubbles between dependent passes, the readback copies) and the _GPU idle between frames_ (from the end of one frame's command buffer to the start of the next: the GPU waits on JS, the IPC to the browser's GPU process and Dawn's command translation, or runs the queued `writeBuffer` uploads). Span minus GPU time is the cost between passes; wait minus span is the round trip outside GPU execution. Chrome rounds timestamps to 100 µs unless _WebGPU Developer Features_ is on in `chrome://flags`, which matters for single frames of short passes but not for averages.
- **Techniques:** the four scenarios (no technique, frustum on the CPU, frustum, frustum + occlusion) set `cullingConfig.mode` in `src/cad/cullingHooks.ts`. There is no occlusion-only scenario; runs of it saved earlier still show in the history. During a run the controls panel and minimap are hidden.
- **Mega benchmark:** one click queues every technique, each with multi-draw on and off (off only where the device lacks the feature): 8 runs, roughly 17 minutes with the warm-up laps. Each run is saved to the history as soon as it ends, labelled with its technique and draw submission, and the history can be filtered to one mega benchmark. **Esc** cancels the rest of the queue (the finished runs stay saved); the technique and the multi-draw toggle go back to what they were.

## Requirements

- Node.js 18+ (Vite 8 requires Node 18 or 20)
- npm (bundled with Node.js)

## Install

```bash
npm install
```

## Run dev server

```bash
npm run dev
```

Vite will print a local URL (typically `http://localhost:5173`). Open it in a browser.

Controls: drag to look, `WASD` to move (fly controls).

## Other scripts

```bash
npm run build      # type-check and build for production
npm run preview    # preview the production build
npm run lint       # run eslint
npm run lint:fix   # run eslint with --fix
npm run format     # format with prettier
```
