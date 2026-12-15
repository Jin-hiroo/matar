# matar: Tasks (the "who/when")

Each task is completable and testable on its own. Tick the box in the same
commit that finishes it. A task is **done** when its code and tests are in,
`pnpm lint && pnpm typecheck && pnpm test` pass, its acceptance criteria are
met, and docs are updated if it changed an API (ARCHITECTURE.md §8).

Tolerances below are checked by tests over **seeded** random cases (≥ 200 per
test unless stated); tests print the seed on failure. "M-series" timings are
reported, not CI-gated (machines vary).

## Owned directories

| Workstream                             | Owns                                                                                                                     | Depends on                    |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------- |
| **WS-0 Lead / integration**            | `src/types.ts`, `src/index.ts`, `src/tags/`, `package.json`, lockfile, configs, `docs/`, `NOTICE`, `THIRD_PARTY_NOTICES` | none                          |
| **WS-B Boards & print**                | `src/board/`                                                                                                             | tags                          |
| **WS-S Synthetic renderer**            | `src/synth/`, `scripts/make-fake-video.ts`                                                                               | tags                          |
| **WS-D Detector**                      | `src/detect/`, `tests/synthetic/detect*`, `tests/bench/detect*`                                                          | tags, synth (tests)           |
| **WS-P Pose & maths**                  | `src/math/`, `src/pose/`, `tests/synthetic/pose*`, `tests/bench/pose*`                                                   | types only                    |
| **WS-C Camera, worker, tracker, demo** | `src/camera/`, `src/worker/`, `src/tracker/`, `demo/`, `tests/e2e/`, `playwright.config.ts`                              | detect, pose (via interfaces) |
| **WS-3 three.js adapter**              | `src/three/`                                                                                                             | tracker (via interfaces)      |

Rules (CLAUDE.md): stay in your directories; code against `src/types.ts` and
stub what isn't there yet; don't edit `package.json`, the lockfile,
`src/types.ts` or `src/index.ts` from a parallel branch (each workstream
exports from its own `src/<dir>/index.ts`; the lead wires `src/index.ts`).
Shared code already on `main` (`src/tags/*`, `src/board/corners.ts`,
`src/synth/*`) is **imported, never copied**. Library code must not import
`src/synth` (it is test-only); tests may. `src/synth` keeps its own projection
maths on purpose, as the independent test oracle. Anything else you need from a
workstream that hasn't landed: code against `src/types.ts` and stub it.

## Order

1. **Batch 0 (lead)**: docs, scaffold, T1 tag family. → `main`.
2. **Batch 1 (parallel)**: WS-B, WS-P (P1–P5), WS-D (D1–D4); lead does WS-S.
3. **Batch 2 (parallel)**: WS-C, WS-3, P6 focal calibration, D5 performance.
4. **Batch 3 (lead)**: I1–I4 integration, e2e, size, v0.1.0.
5. **Device**: maintainer runs DEVICE-TESTS.md on one iPhone and one Android phone.

---

## WS-0 Lead / integration

- [x] **L0 Scaffold and docs**: repo, configs, CLAUDE.md, SPEC, ARCHITECTURE,
      TASKS, RESEARCH, DEVICE-TESTS, `src/types.ts`; docs reviewed.
- [x] **T1 tag36h11 family** (`src/tags/`): `tag36h11.ts` (table + bit
      positions from AprilTag `tag36h11.c` @ a29f685f, `/*! @license */`
      header), `getFamily`, `getFamilyDef`, `DEFAULT_FAMILY`, `tagCells`;
      `THIRD_PARTY_NOTICES`.
      _Accept_: 587 codes, first `0x0000000d7e00984b`; min Hamming distance over
      all rotations computed in a test = 11; `tagCells` for IDs 0, 1, 42, 586
      equal the official apriltag-imgs patterns (transcribed in the test);
      border cells all black.

## WS-B Boards & print (`src/board/`)

- [x] **B1 Board model**: `createBoard` (validation per ARCHITECTURE.md §3.1,
      frozen copy), `boardTagCornersMm` (already in `src/board/corners.ts`,
      used by `src/synth`; keep its signature), `scaleBoard`, `pickTagIds`.
      _Accept_: corner order/rotation test (θ = 0, 90, 180, 270, 30°: TL maps
      where §2.3 says; clockwise seen from +Y); overlap and duplicate-ID errors
      with clear messages; `pickTagIds` deterministic per seed, distinct, all
      IDs reachable, two seeds' 40-sets overlap ≈ 2.7 on average (±1, 1000 seed
      pairs).
- [x] **B2 Layout**: `layoutBorderTags` per ARCHITECTURE.md §3.1 (border band
      of `areaMm`, margin to the white ring, ≥ 1-cell gap, corners shared, max
      count per edge evenly spaced, clockwise from top-left, rectangular
      keep-outs drop tags). _Accept_: A4 (210 × 297) with 32 mm tags gives
      exactly **16** tags; a 100 × 80 mm keep-out at the centre changes nothing;
      one over the top-left corner drops the tags it touches; an inner ring of
      20 mm tags around a footprint (second call) doesn't overlap the outer
      ring (A3 with 120 × 90 mm: 26 + 18 tags; A4 with 50 × 100 mm: 16 + 12;
      120 × 90 mm doesn't fit inside the A4 ring); too small an area throws; deterministic; property test
      over random areas/sizes/keep-outs: no overlaps, none outside the area or
      inside the margin, none in keep-outs, `createBoard` accepts the result.
- [x] **B3 SVG**: `tagSvg`, `boardSvg` (page in mm, tags, origin cross, 100 mm
      ruler, ID-1 card outline 85.60 × 53.98 mm, "Print at 100 % (Actual
      size)" text, optional title). _Accept_: parsing the SVG back gives the
      exact cells of `tagCells` (round trip) and exact tag positions (1e-6 mm);
      `shape-rendering="crispEdges"`; cells merged into few paths (file size
      for one tag < 2 KB); width/height attributes in `mm`; ruler exactly
      `rulerMm`.

## WS-S Synthetic renderer (`src/synth/`)

- [x] **S1 renderBoard** (ARCHITECTURE.md §9.1), `projectBoardCorners`,
      `lookAtPose`, `mulberry32`. _Accept_: a fronto-parallel tag with
      integer-aligned cells reproduces `tagCells` exactly; edge positions
      measured from coverage match projected positions within 0.02 px mean
      (bias < 0.005 px, 16 × 16 samples) on tilted views; same seed → identical bytes; 1280 × 720 clean render ≤ 1.5 s on
      M-series.
- [x] **S2 Fake camera video**: `scripts/make-fake-video.ts` (`pnpm fake-video`)
      renders a periodic camera path into a Y4M (`C420jpeg`) for Chromium's
      fake capture plus a JSON ground truth (pose per frame); output in
      `tests/out/` (gitignored). Default 640 × 480, 90 frames, ≈ 30 s. Each
      frame carries its index (16 blocks of 8 × 8 px, top-left, ARCHITECTURE.md
      §9.2); the script warns if a tag comes near that strip.

## WS-D Detector (`src/detect/`)

- [x] **D1 Threshold + candidates**: decimation, tile threshold, border
      following, Douglas–Peucker, quad filters (ARCHITECTURE.md §4.1 steps 1–3).
      _Accept_: on synthetic boards (or local test images until S1 lands) every
      tag's quad is found for ≥ 3 px/cell, tilt ≤ 60°; no crash on all-black,
      all-white, 1 × 1, odd sizes; buffers reused across calls (no allocation
      after warm-up, checked by a test hook).
- [x] **D2 Edge refinement** (step 4, with the `edgeGamma` linearisation).
      _Accept_ (`edgeGamma` = the render's `gamma`, 2.2): clean renders (blur
      0.8 px, no noise, ≥ 5 px/cell, tilt ≤ 50°) corner RMS ≤ 0.1 px, max
      ≤ 0.25 px; noise 3 DN + blur 1.2 px: RMS ≤ 0.3 px. Ground truth from
      `projectBoardCorners`. Also report the RMS with `edgeGamma: 1` (expected
      ≈ 0.7 px) to show the linearisation matters.
- [x] **D3 Decode + order** (steps 5–7) incl. `src/detect/decode.ts` matcher.
      _Accept_: all four in-plane rotations give the right ID and corner order
      (TL, TR, BR, BL); up to 2 flipped data cells decode to the right ID, 3
      don't decode at all; tags whose shortest projected cell edge is ≥ 3 px,
      tilt ≤ 60°, blur 0.8 px, noise 2 DN: ≥ 99 % detected, **100 % correct
      IDs**.
- [x] **D4 False positives**: 1000 clutter frames (`randomPatches` distractors,
      tags with IDs not on the board, random tag-like squares) → **0** detections of board IDs
      in CI; `pnpm test:long` runs 10 000. Tune `minContrast` and border checks
      only with these tests.
- [x] **D5 Performance** (batch 2). Measured at D4 (M2, Node 24, 1280 × 720, 15
      tags, median): decimate 1 clean 7.1 ms, with clutter + 2 DN noise 20 ms
      (noise on flat paper exceeds `minContrast` 10, ≈ 240 specks per frame);
      decimate 2: 3.0 / 3.9 ms. Candidates: `'auto'` decimation, a higher
      default `minContrast`, a despeckle step. `decimate: 'auto'` (§4.1 step 1, then the
      default); `tests/bench/detect.bench.ts` (vitest 5: `bench` is a test
      fixture, see `tests/bench/pose.bench.ts`; `pnpm bench`); report the
      median for 1280 × 720 with 15 tags on M-series (target ≤ 4 ms). Optimise
      only measured hot spots; if far over, propose ROI tracking or WASM SIMD in
      the report instead of doing it.

## WS-P Pose & maths (`src/math/`, `src/pose/`)

- [x] **P1 Maths + frames**: small linear algebra (3×3/4×4 ops, Jacobi SVD for
      3×3 and small symmetric eigen, Cholesky ≤ 9×9, homography DLT with
      Hartley normalisation), `src/pose/frames.ts` (CV ↔ GL, inversions),
      `projectionFromIntrinsics(k, near, far)` (§2.6, near/far in camera-space
      units), `focalPrior` (§5.5 step 1). _Accept_: identities to 1e-12;
      projection matrix matches pinhole `u, v` to 1e-9 px; DLT exact on exact
      data, stable for nearly degenerate (collinear-ish) inputs (no NaN).
- [x] **P2 IPPE + LM**: §5.2–5.3. _Accept_: exact correspondences recover the
      pose to 1e-6 mm / 1e-6°; 12-tag A4 board at 40 cm, tilt 20–50°, corner
      noise σ = 0.15 px: camera position RMS ≤ 0.5 mm, rotation ≤ 0.1°, overlay
      error of a point 100 mm above the board centre (difference of its
      projections under true and estimated pose, in mm at its depth)
      ≤ 0.3 mm RMS.
- [x] **P3 Ambiguity**: single 40 mm tag at 30 cm, tilt ≥ 20°, σ = 0.15 px,
      previous pose = truth perturbed by 2°: correct branch ≥ 99 %; overlay
      error on the board ≤ 1 mm.
- [x] **P4 Outliers**: §5.4. _Accept_: one board tag displaced 20 mm in the
      board data and one fake detection with random corners → both in
      `rejectedTagIds`, pose still meets P2; deterministic; ≤ 1 ms for 15 tags
      on M-series.
- [x] **P5 Filter**: §5.6 `createPoseFilter` (`PoseFilter` in `src/types.ts`):
      One Euro with one shared α per step, jump gating, loss hold. _Accept_
      (defaults, 30 fps): static pose with Gaussian noise of 1 mm / 0.2° RMS
      as 3D magnitudes (σ/√3 per axis) → output 3D RMS ≤ 0.55 mm / 0.10°
      (simulated ≈ 0.45 mm / 0.09°); orbiting the board at 30°/s at 400 mm (rotation fast,
      position slow) → content at the board origin slides ≤ 0.3 mm; 100 mm/s
      constant motion → steady lag ≤ 20 ms; a 30 mm one-frame spike is ignored;
      a persisting jump is taken after 3 frames; `update(null)` holds the last
      output until `lostAfterMs`, then returns null and resets.
- [x] **P6 Focal self-calibration** (batch 2): §5.5 `createFocalEstimator`
      (closed form + per-keyframe spread, no bundle). _Accept_: 20 views tilt
      20–60°, σ = 0.3 px: f within 0.3 %; 3 views: within 1 %; fronto-parallel
      only views → no estimate; accept/limit/jump rules unit-tested; prior from
      `fovPriorDeg` correct for portrait and landscape.
- [x] **P7 Rolling shutter**: §5.7 `createShutterEstimator` (`ShutterEstimator`
      in `src/types.ts`), wired into `FrameProcessor` before the pose, and the
      focal gate of §5.5 step 2. _Accept_ (demo board, 720 × 1280, hand-held
      at 520 mm, σ = 0.2 px, 3 % of tags missed): readouts of 20 / −30 ms along
      x and 25 / −12 ms along y within 15 % after 12 s of quick movement, the
      other axis within 3 ms; within 5 ms with f 14 % short or 16 % long;
      |T| < 1.5 ms with a global shutter and the cube's top no more than
      0.15 px worse; the cube's top against the frame ≥ 2× (slight) and
      ≥ 2.5× (quick) closer than uncorrected; through `FrameProcessor`, the
      focal length in use within 4 % of the truth and 2 % of itself once
      measured, from the prior, from 2 % long and from 16 % long; frames
      200 ms apart held still leave the prior, and a turn at 90°/s (no mean
      shift, 358 px/s at the corners) offers the focal length nothing.
      Measured: readouts within 1 ms; cube top 1.4 → 0.4 px and 5.1 → 0.9 px;
      focal 949 → 1134 px then within 1 %.

## WS-C Camera, worker, tracker, demo

- [x] **C1 Camera**: constraints, lens selection as a pure function of
      (platform, devices, capabilities) → decision (§6.1), `listCameras`, error
      mapping to codes (§6.4). _Accept_: unit tests for iOS virtual/pinned,
      Android `camera2 N`, deviceId override, unknown platforms.
- [x] **C2 Frame path**: rVFC loop, one frame in flight, the `grab` event
      before the transfer, `VideoFrame` → gray for planar YUV and RGB formats
      with stride/offset, `format === null` handling, rotation (`frame.rotation`
      or transposed vs `displayWidth × displayHeight` → `screenAngleDeg`);
      canvas fallback (§6.2). _Accept_: pure conversion functions tested on synthetic
      buffers of each format and rotation; backpressure test (never > 1 in
      flight).
- [x] **C3 Worker + tracker**: protocol (`MainToWorker`/`WorkerToMain`, §6.3),
      lifecycle (§6.4), inline mode via dynamic `import()`, fallback to inline
      when the worker fails, events (`TrackerEventMap`), pose filter + loss
      hold (`createPoseFilter` from WS-P; stub until merged), the auto-created
      video kept in the DOM. `processFrame` takes injected detect/pose/focal
      functions until I1. No browser globals at module top level.
      _Accept_: unit tests with a fake worker and fake processor; visibility/
      mute pause and resume; restart after `ended`; worker failure → inline +
      `worker-failed` event; importing the module in Node doesn't throw.
- [x] **C4 Demo app** (`demo/`, Vite + basic-ssl): Print board, Start, axes +
      a 50 mm cube on the board, debug HUD with the DEVICE-TESTS fields (camera
      label + all labels, lens, fps, worker ms, err px, jitter mm, f + source,
      worker mode, VideoFrame format / coded size / rotation, a thumbnail of
      the analysed gray frame), `?inline`, `?debug`, `?bg=frame|video`
      (DEVICE-TESTS.md platform checks). _Accept_: `pnpm dev` serves it over HTTPS and
      `pnpm demo:build` builds.
- [x] **C5 e2e harness**: `playwright.config.ts` (Chromium, fake camera from
      S2's Y4M), `tests/e2e/demo.spec.ts`. _Accept_: demo starts with the fake
      camera and emits pose events; no requests outside the page origin; no
      request bodies.

- [x] **C6 Session recorder** (`demo/recording.ts`, `demo/record.ts`; §9.3):
      **Save recording** (the last 60 s as JSON: corners, poses, shutter stats,
      drawn camera, motion sensor; no image) and `?clip` (**Clip**: 10 s of
      the camera as a video file). _Accept_ (e2e): the saved file replays in
      Node to the recorded poses within 0.05 mm / 1e-4 rad; the clip is a
      file of ≥ 20 kB listed in the recording; no requests off the page's
      origin, no request bodies; no Clip button without `?clip`.
- [x] **C10 Spike gate only for poses from few tags** (`src/three/trust.ts`,
      `src/three/matar-three.ts`, §7.2 "Spikes"): a raw pose fitted to 4 tags
      or more that don't lie along one line is drawn as it is. _Accept_: a
      turn back at 30 mm a frame is drawn frame by frame from 4 tags, and as
      two spikes from 3 or from 6 in a row; after a trusted pose 28 mm off, a
      right pose from 1 tag is taken and the 28 mm leave the velocity; a pose
      from 1 tag near neither of the last two poses is still a spike; in every recording in
      `tests/recordings/` no trusted pose is drawn with a carried-on one.
- [x] **C9 Exposure that follows the light** (`ExposureKeeper`,
      `src/camera/exposure.ts`, `meanGray` in `src/worker/process.ts`; §6.1):
      under `camera.maxExposureMs` the picture stays as bright as the
      automatic exposure made it. _Accept_ (a simulated camera): the mean gray
      value is back within 6.5 % of the automatic picture's after the light
      changes four times between × 0.5 and × 1.4, in ≤ 12 requests, and after a first step
      scaled from an ISO report that wasn't the gain in use; nothing is asked
      for a change within 6 %; too dark for the maximum at the highest ISO
      gives a longer time (`long`, ≤ 33 ms) and `short` again when the light
      is back; a camera that stops taking the time ends on automatic after 4
      attempts; the tracker feeds it every result's `brightness`.
- [x] **C8 Exposure asked again** (`src/camera/exposure.ts`, §6.1): up to 4
      attempts when the camera reports another time than the one asked for;
      `stats.camera.exposure.attempts`; the demo's HUD line. _Accept_: a track
      that takes the time on the third request ends `short` with
      `attempts: 3`; one that never does ends `refused` after 4 and is back
      on `continuous`.
- [x] **C7 Replay** (`tests/replay/`, `scripts/replay.ts`,
      `scripts/clip-to-recording.ts`; §9.3). _Accept_: a simulated 10 s
      session saved through JSON replays to the same poses (0.05 mm,
      1e-4 rad), focal length (0.02 px), readout (0.02 ms) and drawn kind on
      every frame; without the rolling-shutter correction the replayed cube
      top is ≥ 1.67× further off; in a simulated pan the motion sensor matches
      the poses' turn rate (r > 0.95, gain within 10 %), losses with ≥ 8 tags
      in view are told from the sheet leaving (< 2 in view), and the cube's
      stray on carried-on frames is within 25 % + 3 px of the truth.

## WS-3 three.js adapter (`src/three/`)

- [x] **T3-1 Camera sync**: `MatarThree.update()`: pose → `camera.matrix` →
      `decompose` (mm → m), `makePerspective` with the crop intrinsics and
      `coordinateSystem`/`reversedDepth` (§7.1, §7.3); throws if the camera
      has a non-identity parent. _Accept_: a board point projects to the same
      canvas pixel through three's camera as through the pinhole model + crop
      (1e-6 px) for portrait/landscape canvases and frames.
- [x] **T3-2 Texture ring** (§7.2): 3 `VideoFrameTexture`s uploaded on the
      `grab` event; `synced` and `none` backgrounds. _Accept_: with a fake
      renderer, pose N always shows texture N; a real-three Playwright test
      (Chromium, WebGL) reads pixels back and finds frame N's content behind
      pose N.
- [x] **T3-3 Taps**: `pointerToNdc`, `raycaster`. _Accept_: tapping the
      projection of a board point gives a ray through it (1e-6 mm).
- [x] **T3-5 `carriedMs`** (§7.2, Carried poses): `update()` reports how long
      the drawn camera has gone without a pose of the frame's own; the demo
      hides the cube after 80 ms (`?carry=`). _Accept_: 0 on frames with
      their own pose, the capture time since the last one on frames without
      (also on a pose taken for a spike and on the filter's hold), `Infinity`
      with nothing to count from; in the simulated phone pan the cube's top
      is under 60 px off (90th percentile) on the frames still shown.
- [x] **T3-4 Motion on the capture clock** (§7.2, Timing): velocities, spike
      gate and extrapolation limits over `stats.shutter.dtMs`. _Accept_:
      frames captured 33.3 ms apart and stamped 16.7 / 50 ms apart, moving
      12 mm each, are all drawn at their own pose (on timestamps one is
      replaced by a prediction 24 mm past it); a frame without a pose is
      carried one capture interval on; `live` reaches ahead by the
      timestamps with the capture-interval velocity. Simulated pan
      (`tests/synthetic/pan.test.ts`, 84 °/s, display times on 60 Hz
      refreshes): every frame has a pose and is drawn with it, cube top
      within 3 px.

## Batch 3: integration (lead)

- [x] **I1 Wire the worker**: `processFrame` = detect → pose → focal; tracker
      uses the real worker; `src/index.ts` exports per §8.
- [x] **I2 e2e accuracy**: with S2's path and `?debug`, each pose is compared
      with the ground truth of its `debugFrameIndex`: within 2 mm / 0.5° after
      the first second (end-to-end through Chromium's capture pipeline).
      Measured: every late frame has a pose; worst 0.47–0.54 mm / 0.07°; f
      converges to 474.7 px (truth 474.4).
- [x] **I3 Size + bundlers**: `.size-limit.json`; `pnpm size` passes (core +
      worker ≤ 35 KB then, 50 KB since 2026-10-23; three ≤ 8 KB min+gzip). Smoke apps installing the
      `pnpm pack` tarball build with Vite, webpack 5 and Next.js (Turbopack):
      the worker chunk is emitted, and in Chromium with the fake camera
      `ready` arrives and pose events follow; `import 'matar'` in Node (SSR)
      doesn't throw.
      Measured (min+gzip): whole core entry + worker 33.8 KB; worker chunk
      21.5 KB; matar/three 1.4 KB. With code splitting (esbuild), a typical
      import (`createTracker` + board helpers) is 9.9 KB on the main thread
      plus the worker; the 20.8 KB detect+pose chunk loads only for inline mode.
      `pnpm smoke` (tests/smoke + scripts/smoke-bundlers.ts): Next.js 16.3
      Turbopack build and dev, Next webpack build, Vite 8: each 30/30 poses
      from the module worker, no foreign requests; the Next server component
      imports matar during prerendering (SSR safe).
- [x] **I4 Release v0.1.0**: README usage, CHANGELOG, `pnpm pack` tarball for
      integrators; tag `v0.1.0`.
- [ ] **I5 Release v0.2.0 on npm**: package metadata, README install from npm,
      CHANGELOG; `pnpm publish` from `main` and tag `v0.2.0`.

## Several boards (v0.4; ARCHITECTURE.md §6.5, §7.4)

Owned by WS-0 (types, docs), WS-B (`src/board/ids.ts`, `src/board/boards.ts`),
WS-C (`src/worker/process.ts`, `src/tracker/`, `demo/`) and WS-3
(`src/three/`); done in one branch.

- [x] **M1 Disjoint ID sets**: `pickTagIds(family, count, seed, exclude = [])`.
      _Accept_: an empty `exclude` gives exactly 0.3.0's IDs (pinned for 4
      seeds and the whole family's permutation for one); the result is the
      seed's permutation with the excluded IDs left out; a longer list for the
      same seed and `exclude` starts with the shorter one; fewer than
      `count` IDs left throws.
- [x] **M2 Board rules and `setBoards`** (`src/board/boards.ts`,
      `src/tracker/`): `createTracker({ boards })` (exactly one of `board`
      and `boards`), `setBoards`, `MAX_BOARDS` 8, `BoardsError`.
      _Accept_: overlapping IDs throw `'overlapping-ids'` with the shared IDs
      and the board indices; mixed families, more than 8 boards, none, both
      options (also a type error), an unknown family or IDs outside it
      throw; a throwing `setBoards` (also a port that throws on posting)
      changes nothing, the frame in flight included; one filter per board in
      `PoseEvent.boards`, board 0's in `pose`/`smoothed`; `setBoards`
      keeps the filter of a board whose tag list is unchanged (at any index)
      and starts the others afresh; `setBoard` resets even for the same
      board (0.3.0), with the worker messages 0.3.0 sent; a failed worker
      control message is answered and the next frame still gets a result.
- [x] **M3 Worker grouping** (`src/worker/process.ts`): the detector decodes
      the union; one pose per board from its own tags with its own
      `previous`; focal and shutter fed the pose with the most inlier tags;
      focal keyframes kept while any board is kept, their viewing directions
      compared within one board. _Accept_ (fake stages): the calls and their
      inputs (the most inliers, not detections; a tie; a failed solve); a
      fixed camera over three turned boards gives no focal estimate;
      (synthetic, `tests/synthetic/multi-board.test.ts`,
      three A5 boards with 14 tags of 24 mm on one table, rendered in one
      frame): every board with ≥ 4 tags in view within 1 mm / 0.2° at
      46–53 cm and 2 mm / 0.5° at 75–85 cm, from its own tags only; a board
      out of view has no pose. Measured: 0.46 mm / 0.05° and 1.49 mm / 0.09°.
- [x] **M4 Reference and placements** (`src/three/`):
      `reference: 'first' | 'most-tags'`, `MatarThreeUpdate.reference`,
      `boards` and `placements`.
      _Accept_: `'first'` keeps one board as before (identity placement);
      `'most-tags'` switches on the third frame in a row in which one board
      has more tags, at once when the reference is lost, never on a tie or
      on alternating challengers; a switch, a gap over 250 ms and a dropped
      result end the motion; boards followed by identity through
      `setBoards` (removed, replaced, reordered); frames on screen keep their
      own reference; placements average noise, ignore a 40 mm jump for 2
      frames and restart on the third (with both raw poses in a row), ignore
      non-finite samples, null for a board not tracked; in a synthetic pan
      from one board to the other the switch comes 2 frames after the other first has more tags,
      the camera stays within 1 mm of the truth in the reference's frame and
      the other board is placed within 3 mm / 0.5°.
- [x] **M5 Docs, demo, release prep**: SPEC (F13), ARCHITECTURE §6.5, §7.4,
      §8, README, CHANGELOG 0.4.0, `package.json` 0.4.0; demo `?boards=2`.
- [ ] **M6 Device**: two printed demo boards (`?boards=2`) on a table, on
      one iPhone and one Android phone: the cubes stay on both sheets while
      panning from one to the other, the reference switch doesn't make the
      content jump, and the second cube stays on its sheet when the first
      leaves the view (DEVICE-TESTS.md).

## Device (maintainer)

- [ ] **DV1** DEVICE-TESTS smoke test on one iPhone (Safari) and one Android
      phone (Chrome); rows recorded. Results feed back into RESEARCH.md
      (camera labels, fps, EIS crop, timings) and the filter defaults.
- [ ] **DV2** Rolling shutter (§5.7) on both phones: the `readout` line after
      moving the phone for 10 s, and the cube with and without `?rs=0`
      (DEVICE-TESTS.md, Platform checks).
- [ ] **DV3** A pan on both phones (DEVICE-TESTS.md, Platform checks, "Pan"):
      a recording saved right after panning, put in `tests/recordings/`, and
      what `pnpm replay` says its losses were (blur or the sheet leaving),
      whether the motion sensor gave samples and matched the poses, and how
      many correct poses were taken for spikes. Android: done 2026-11-13
      (blur at a 10 ms exposure; no rotation rate from the motion sensor).
      iPhone: open.
- [x] **DV4** The same pan on the Android phone with `?exposure=4` (C8, C9):
      a recording. Done 2026-11-13 (DEVICE-TESTS.md): 4 ms at the first
      attempt, brightness and grain acceptable to the maintainer, the ISO
      followed the shading, a pose on 1450 of 1450 frames (79 % on the
      automatic exposure).
- [ ] **DV5** Quick pans on the Android phone with `?exposure=4` and the
      trusted poses (C10): does the cube still jump for a frame in the
      turns (22 poses in 48 s were drawn 110–280 px off before the rule); a
      recording, and how many poses `pnpm replay` says were taken for spikes.
      With `?clip`: a clip of the pan, for the detector under real blur.
- [x] **DV6** Start on the Android phone with `?exposure=4` and the demo's
      default `?bright=1.5`, the phone still over the sheet: how long the
      picture stays too bright after the first step (3.2 s before the keeper
      measured the camera's response and settled on 0.25 s windows;
      DEVICE-TESTS.md 2026-12-08),
      and a recording.
      Done 2026-12-08: 0.75 s, one correction (DEVICE-TESTS.md).
- [x] **DV7** Start on the Android phone with `?exposure=4` (the demo's
      flash guard on by default): is the first short exposure's flash off
      the screen (`?flash=0` shows it, to compare); a recording.
      Done 2026-12-08: "slight flickering", the guard let go between two
      corrections (DEVICE-TESTS.md).
- [x] **DV8** The same with the guard held until the keeper is done: any
      flicker left after Start; a recording.
      Done 2026-12-08: "still has little flickering", right after Start, a
      colour shift (the first step's clipping; DEVICE-TESTS.md).
- [x] **DV9** The same with the first step aiming low (`FIRST_STEP_GAIN`):
      any flicker or colour change after Start, and the ISO it settles at;
      a recording.
      Done 2026-12-08: "looks good" (no recording; DEVICE-TESTS.md).

## Later (not v0.1)

ROI tracking · WASM SIMD stages · a degrees-of-freedom-aware ambiguity
threshold for single small tags (§5.2) · worker-side `MediaStreamTrackProcessor` ·
principal point and k1 in the focal bundle · per-tile offset estimation for
tiled boards · gravity to break the planar ambiguity · more families ·
frame intervals snapped to the camera's frame period where only display times
exist (§5.7 step 5) · a rolling-shutter-aware overlay for content far from the
middle of the mat (§5.7) · a pose from tags blurred past decoding (their
outlines, matched to the board by where the last pose puts them), for the
middle of a quick pan at a 10 ms exposure (DEVICE-TESTS.md 2026-11-13) · poses
carried through frames without tags by the phone's gyroscope, where it has
one.
