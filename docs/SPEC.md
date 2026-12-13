# matar — Spec (the "what")

## 1. Purpose

Put AR content on a **printed paper mat** in a phone's web browser, on iPhone
and Android alike, with nothing to install and a small, predictable download.

The mat ("board") carries square ID tags at known positions. The library:

1. opens the rear camera,
2. finds the tags in each video frame,
3. computes the camera's pose relative to the board,
4. hands that pose (and matching camera projection) to the renderer, so content
   drawn in board coordinates lines up with the paper.

Because the tags are printed by the consumer, the library never has to recognise
anything natural: no SLAM, no feature matching, no models to download.

## 2. Who uses it

- **Integrators** (app developers): describe a board as data, generate the
  printable tags, start a tracker, render with three.js (or anything else).
  ExhibitAR is the first integrator.
- **Viewers** (end users): open a web page on a phone, allow the camera, point it
  at the mat. One permission prompt, no other steps.
- **Printers** of the mat: get an SVG/PDF from the integrator's app. They need
  to print at 100 % scale (see §7).

## 3. Features (v0.1)

| ID  | Feature                               | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1  | **Tag family + board model**          | One built-in tag family: AprilTag **tag36h11** (ARCHITECTURE.md §3). A board is a list of `{ id, centerMm, sizeMm, rotationDeg }` on the paper plane. Boards may span several printed pages (tiling); the library only sees tag positions.                                                                                                                                                                                                                        |
| F2  | **Board layout helper**               | A border ring of tags filling the edge band of a rectangle on the page (8 mm margin, 1-cell gaps, corners shared, evenly spaced); an inner ring around the object by a second call; rectangular keep-outs drop tags; seeded unique IDs.                                                                                                                                                                                                                           |
| F3  | **Print output**                      | SVG of a single tag (to embed in the integrator's own artwork) and SVG of a whole test board with a 100 mm ruler and an ID-1 card outline for the print-scale check. Exact mm units. `scaleBoard()` applies a measured print-scale correction.                                                                                                                                                                                                                    |
| F4  | **Camera**                            | Start/stop the rear main camera at 1280×720, pin one lens where the platform allows it (iOS's default rear device switches lenses up close), list cameras for an app-side picker, handle permission errors, pause when hidden or muted. Opt-in: a shorter exposure against motion blur where the browser allows it (Android Chrome), held as bright as the automatic one from the frames' mean gray value; one exposure serves the preview and the tracker alike. |
| F5  | **Detection**                         | Find tags in each frame inside a Web Worker. Reports ID, four sub-pixel corners, bit errors.                                                                                                                                                                                                                                                                                                                                                                      |
| F6  | **Pose**                              | Camera pose relative to the board from all visible tags in one fit. Works with one visible tag; rejects wrong/outlier tags; reports quality (reprojection error, tags used). Corrects for the camera's rolling shutter: the sensor's readout time is measured from the tags' own motion and each frame's corners are moved to one instant first, so content at the middle of the mat slides less while the phone moves (`rollingShutter`, default on).            |
| F7  | **Intrinsics**                        | Browsers don't expose focal length. Start from a field-of-view prior, refine focal length automatically from the board (from frames held nearly still, or whose rolling-shutter skew is known to be small), and let the integrator persist/restore it per device.                                                                                                                                                                                                 |
| F8  | **Smoothing**                         | Low-jitter pose with fast response to real motion (One Euro filter). Configurable.                                                                                                                                                                                                                                                                                                                                                                                |
| F9  | **`matar/three`**                     | Video background, a `PerspectiveCamera` whose projection matches the real camera (cover crop included), and the pose applied to the camera. The overlay is drawn on the same video frame that was analysed (no "swimming"). `update()` says how long the drawn camera has gone without a pose of the frame's own, so an app can hide content rather than show it carried on (`carriedMs`).                                                                        |
| F10 | **Debug data**                        | Every `pose` event carries detections, reprojection error, fps, per-stage timings, focal length and its source, the rolling-shutter readout in use with the interval and image speed the frame's motion was timed over, and the camera label. Drawing them is up to the app; the demo HUD shows how.                                                                                                                                                              |
| F11 | **`matar/testing`**                   | Synthetic renderer: an image of a board seen from a known camera pose, with blur/noise. Used by our tests, exported for integrators' tests.                                                                                                                                                                                                                                                                                                                       |
| F12 | **Demo app** (`demo/`, not published) | Print a test board, track it, show axes + a cube + the debug HUD. Used for device tests. **Save recording** writes the last 60 s as a JSON file on the device (tag corners, poses, the phone's turn rate; no image) for the replay tests, and with `?clip` a **Clip** button saves 10 s of the camera picture as a video file. Both are downloads made when tapped; nothing is sent, and the library itself records nothing (§8).                                 |

## 4. Public API (shape; ARCHITECTURE.md §8 is normative)

```ts
import { createBoard, layoutBorderTags, pickTagIds, createTracker } from '@jinsa/matar';
import { MatarThree } from '@jinsa/matar/three';

const tags = layoutBorderTags({
  areaMm: { x: 0, y: 0, width: 210, height: 297 }, // A4 page
  originMm: [105, 148.5], // board origin at the page centre
  sizeMm: 32,
  ids: pickTagIds('tag36h11', 40, 'my-board'),
});
const board = createBoard({ tags });
const tracker = createTracker({ board, intrinsics: saved ?? undefined });
tracker.addEventListener('pose', (e) => {
  /* e.smoothed (boardFromCamera, mm), e.pose?.rmsErrPx, e.stats … */
});
tracker.addEventListener('intrinsics', (e) => save(e.intrinsics)); // persist per device
await tracker.start(); // asks for the camera; call from a user gesture

const ar = new MatarThree({ tracker, renderer, scene, camera }); // per-frame sync
```

The core never imports three.js. Everything returned is plain data (typed
arrays / numbers). Importing `matar` has no side effects and touches no
browser globals, so it is safe in server-side rendering.

All listeners receive the same `pose` event. You can keep a filtered or
gyro-carried `e.smoothed` matrix and edit it once all listeners and
renderers have finished with the frame. With smoothing off, a visual
fit uses the raw `e.pose.boardFromCamera` matrix. Copy raw matrices
before editing them because inline tracking can use the previous fit.
Treat `e.visualHold` as read-only and copy it before the next event if
you need to keep it. The tracker reuses that buffer.

### Optional guided detection

For module workers, `createTracker({ board, detector: { roi: true } })`
enables detection around predicted tag edges with periodic and same-frame
full searches (§4.3 of ARCHITECTURE.md). It defaults to off pending phone
measurements. Inline processing and standalone `createDetector` are unchanged.

`detector: { quickPan: true }` independently enables short, motion-gated
fits from blurred tag outlines in the module worker (default off, compatible
with `roi`). A pose with empty `detections` means the IDs in `usedTagIds`
were inferred from geometry. Only decoded tags can grant spike immunity.
Use a clip to test this mode, since a recording saves only decoded corners.
The worker starts outline recovery only while less than
`detector.quickPanDeadlineMs` has elapsed since gray input (default 12 ms).
Raise it on devices with slower full scans, or set it to `Infinity` to allow
recovery regardless of scan time. This can increase frame latency.

### Optional phone motion

Both sensor cues default off. For a rear camera, use
`createTracker({ board, motion: { gyro: true, gravity: true } })`. Enable
`gravity` only on a horizontal mat with its printed side up. Where permission
is required, the integrator calls `DeviceMotionEvent.requestPermission()`
directly in a tap, before awaiting other work. The tracker never asks.
Missing or denied sensors leave the visual path available.

- `gyro` turns the last accepted camera from decoded tags in place
  through short tag losses. Any decode ends prediction immediately. The
  usual visual filter, jump checks and scan schedule apply on return.
  If a decode ends active prediction but yields no fit, the ordinary
  visual hold applies. A failed fit cannot restore tracking after expiry.
  A rejected or ambiguous fit leaves the next gap without gyro carry.
  This includes a measurement held because its timestamp did not advance.
  A single tag needs a clear error advantage or a gravity tie-break. Set
  `motion.maxCarryMs` to limit prediction (default 150 ms, maximum 250 ms).
  `motion.captureLagMs` estimates the display delay if capture time is
  unavailable (default 0). Consecutive tag fits also time the sensor
  against the frames and measure how much of its turn is relative to the
  sheet, so a sheet held and moved with the phone damps the carried turn
  (ARCHITECTURE.md §5.8). Translation and motion during unreported delay
  can still move the overlay off the paper.
- `e.pose` stays the raw tag fit or null. During prediction `e.smoothed`
  carries the camera, `e.gyro` is `'carried'` and `e.carriedMs` gives its age
  on the capture clock. Both three.js modes draw the carried pose.
  When prediction expires or loses sensor coverage, tracking stays lost
  until the next visual fit, even if the camera switches to canvas.
  During prediction and the resulting loss, `e.visualHold` gives the
  ordinary filter hold or null if it has ended or smoothing is off.
  The renderer keeps the same visual history as with gyro disabled.
  A null `e.smoothed` ends tracking even if a diagnostic raw fit is present.
  `MatarThree.update().carriedMs` also covers ordinary holds and spikes.
- `gravity` breaks ties between planar pose solutions. Pure-stage callers
  can supply `estimatePose` with `options.upCamera`, a unit vector pointing
  up in GL camera coordinates. The visual-only path keeps the 1.5 ratio.
  Gravity tracking or an up cue enables the single-tag noise floor. An explicit
  `options.ambiguityRatio` always uses a fixed ratio (§5.2 of ARCHITECTURE.md).

## 5. Budgets (enforced or measured)

| Budget                                  | Target                                                                                                                                       | How checked           |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| Core bundle (`matar`, incl. worker)     | ≤ 50 KB min+gzip                                                                                                                             | `pnpm size`           |
| `matar/three` (excl. three.js)          | ≤ 8 KB min+gzip                                                                                                                              | `pnpm size`           |
| Runtime network requests by the library | **0** besides its own worker chunk (same origin)                                                                                             | e2e test asserts none |
| Upload                                  | **0 bytes**: frames never leave the device                                                                                                   | code review + e2e     |
| Processing rate                         | ≥ 30 fps at 1280×720 on iPhone 12 / Pixel 7-class                                                                                            | device tests          |
| Worker time per frame                   | median ≤ 12 ms on those devices                                                                                                              | debug HUD             |
| Synthetic accuracy (exact focal)        | corners ≤ 0.1 px RMS clean, ≤ 0.3 px with noise + blur; pose at 40 cm ≤ 0.5 mm, ≤ 0.1°; focal self-calibration ≤ 0.3 % (details in TASKS.md) | synthetic tests       |
| Overlay accuracy on device              | ≤ 2 mm at the board plane, ≤ 3 mm at 10 cm above it                                                                                          | device tests          |
| Jitter (static phone)                   | ≤ 0.5 mm RMS at the board plane after smoothing                                                                                              | device tests          |

## 6. Platforms

- iOS / iPadOS Safari 17+ (and browsers on iOS, which all use WebKit).
- Android Chrome (current stable) and Chromium-based Android browsers.
- Desktop Chrome/Safari/Firefox with a webcam: works, but not a target.
- In-app browsers (LINE, Instagram…): best effort; `getUserMedia` support varies,
  detect and tell the user to open the page in the browser.

See `docs/RESEARCH.md` for the sourced support details.

## 7. Known limitations (documented to users)

- **The board must be in view.** Without visible tags there is no new
  measurement. A short hold or optional gyro prediction can bridge a gap.
- **Print scale is not observable.** A mat printed at 97 % looks exactly like a
  100 % mat seen from 3 % further away, so the overlay is drawn 3 % off in scale.
  Integrators must tell users to print at 100 % and should put a scale check (a
  ruler of known length) on the mat.
- Glare on glossy paper, very low light and strong motion blur stop detection.
- **Rolling shutter.** While the phone moves, the camera's frame is skewed, and one
  pose per frame can't follow that everywhere. With the correction (the default)
  content near the middle of the tags in view stays put and content on the paper
  far from there shifts against the video by up to its speed × the readout time ×
  its distance from the middle as a share of the frame (3 px RMS at the mat's edge
  in a quick move at 800 px/s, simulated). With `rollingShutter: false` the paper's
  outline fits and content above it slides instead (5 px for a 50 mm cube in the
  same move). The readout takes a few seconds of movement to measure. On the one
  phone measured so far (Android, 2026-11-13) the frames showed a readout of
  under 10 ms and the correction made no measurable difference.
- Lens distortion is assumed corrected by the phone (true for main cameras);
  ultra-wide lenses are not supported. The principal point is assumed at the
  image centre (an offset of 20 px moves content 10 cm above the mat by ≈ 1.3 mm).
- iPhone Pro main lenses can't focus closer than ≈ 15 cm; keep the phone
  ≳ 20 cm from the mat.
- Tiled (multi-page) mats must be aligned to ≲ 1 mm; misalignment shows up as
  overlay error.

## 8. Non-goals (v0.1)

SLAM / world tracking · natural-image or object recognition · WebXR · more than
one board at a time · ultra-wide/fisheye lenses · recording or uploading video ·
React components (integrators wrap the API themselves).
