# Changelog

All notable changes to matar. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/) (while < 1.0, a minor bump may change the API).

## [Unreleased]

## [0.4.0] - 2026-12-15

### Added

- **Several boards at once** (ARCHITECTURE.md §6.5, §7.4). `createTracker({ boards })`
  tracks up to `MAX_BOARDS` (8) boards, and `tracker.setBoards(boards)` changes them.
  The boards share one tag family and no tag ID, and every ID must be one of the family;
  otherwise `createTracker`, `setBoards` and `setBoard` throw a `BoardsError` (`name`
  `'MatarError'`) whose `code` is `'overlapping-ids'` (with the shared `ids` and the
  `boards` holding them), `'mixed-families'`, `'too-many-boards'` or `'invalid-boards'`.
  A change that throws (also when posting it to the worker fails) changes nothing. The
  worker decodes the union of the boards' IDs and solves one pose per board from that
  board's tags only, so its `usedTagIds` and `rejectedTagIds` hold only its own IDs; the
  focal self-calibration and the rolling-shutter estimate take the pose with the most
  inlier tags, and the focal viewing-direction rule compares views of one board only.
  `PoseEvent.boards` has `{ index, board, pose, smoothed }` per board, each with its own
  filter; `PoseEvent.pose` and `.smoothed` stay board 0's, so single-board apps see no
  change. `setBoards` keeps the filter of every board whose tag list is unchanged (at any
  index), and the focal self-calibration while any board is kept. `setBoard(board)`
  still starts everything afresh, as in 0.3.0.
- `pickTagIds(family, count, seed, exclude)`: the first `count` IDs of the seed's
  permutation of the family that aren't in `exclude`, for boards with disjoint IDs. An
  empty `exclude` (the default) gives exactly the IDs of 0.3.0.
- `matar/three`: `reference: 'first' | 'most-tags'` picks the board whose frame is the
  world: board 0 (the default, as before) or the board seen with the most tags, switched
  to when one other board has had more tags for 3 frames in a row or at once when it is
  lost (a switch ends the motion, so nothing is extrapolated across two boards). Boards
  are followed by identity through `setBoards`, not by index.
  `update()` also returns `reference`, `boards` and `placements`: per board
  `referenceFromBoard` in metres, to put each board's content under a node, smoothed
  heavily (a running mean that restarts after a jump of 20 mm or 5° lasting 3 frames).
- `matar/three`: a gap of more than 250 ms, and a frame whose result the tracker dropped,
  end the motion (no extrapolation across them).
- Demo: `?boards=2` (up to 4) prints and tracks several demo boards at once, a cube on
  each.
- `CONTRIBUTING.md`: contributions are under Apache-2.0 by default (section 5 of the
  licence).
- README: a short privacy statement for the demo, and the copyright line.
- Demo report: a `shutter` line fits a rolling shutter to the moving frames, apart
  from the tracker's own correction (the `readout` line), as a cross-check: refitting
  each pose to the corners as detected, the readout time and direction (and the focal
  length with it, unless the views are too straight-on to pin it down) that best fit
  the poses once each tag corner is moved back by its own motion over its readout
  delay (neighbouring frames unevenly spaced allowed for; none across a size change),
  the reprojection error of fast and still frames without and with it, and how far
  it moves the cube's top and base. On a synthetic 20 ms readout it finds 19.8 ms
  (21.3 ms on a 3 Hz shake, where the frame-to-frame motion undercounts the peak
  speed).

### Changed

- Types (`src/types.ts`): `TrackerOptions` is a union, `SingleBoardOptions` (`board`)
  or `MultiBoardOptions` (`boards`), both extending `TrackerOptionsBase`: giving both or
  neither is a type error. `Tracker` gains `boards` and `setBoards`; `PoseEvent` gains
  `boards` (`PoseEventBoard`); `MatarThreeUpdate` gains `reference`, `boards` and
  `placements`. The worker messages `init` and `board` carry `boards`, and `result`
  carries `poses`, only with several boards (and `board` from `setBoards`): `setBoard`
  sends what 0.3.0 sent.
- Worker: an `init`, `board` or `intrinsics` message that fails is answered with an
  `error` (no `frameId`) and the worker goes on; before, a failure could stop the module
  worker's message queue. The worker checks the boards of a `board` message again
  (`checkBoards`) before it takes them, also before the first frame.
- **The tracker copies the boards it is given.** `createTracker`, `setBoard` and
  `setBoards` keep deep-frozen copies of each board's data (`family`; each tag's `id`,
  `centerMm`, `sizeMm`, `rotationDeg`), made when they are called; `tracker.boards`
  and `PoseEventBoard.board` return those copies, not the app's objects, and fields
  other than the data aren't kept. Editing a board object afterwards changes nothing; to
  track an edited board, pass it again. It is a new board, except that `setBoards`
  keeps the copy and filter of a board whose data equals a tracked one's (`setBoard`
  always starts afresh).
- Board checks are stricter: `family` must be a string (an array holding a name used to
  pass), and every tag needs a numeric ID and a finite geometry (`centerMm` an array of
  exactly two finite numbers, `sizeMm` finite and > 0, `rotationDeg` finite); a missing
  slot in the board list or a tag list (`[a, , b]`) is rejected too. All of these throw
  `'invalid-boards'`, not a `TypeError`.

### Migration from 0.3

Code that only calls `createTracker({ board, ... })`, `setBoard` and reads pose events
needs no change. These break at compile time:

- **Reading `options.board` from a `TrackerOptions` value**: `board` is optional in the
  union. Type your own options as `SingleBoardOptions`, or narrow:
  `const board = 'board' in opts && opts.board ? opts.board : opts.boards[0]`.
- **Implementing `Tracker`** (a test double, a wrapper): add `boards` and
  `setBoards(boards)`; for one board, `boards = [board]` and `setBoards` may call your
  `setBoard`.
- **Building a `PoseEvent` or `MatarThreeUpdate` by hand**: add `boards` (one
  `{ index: 0, board, pose, smoothed }` entry for one board), and `reference: 0`,
  `boards` and `placements` to an update. `MatarThree` still accepts an event without
  `boards` at run time (board 0 only), and a tracker without `boards`.

One change shows only at run time:

- **Board identity.** In 0.3.0 the tracker kept the board object you gave it, in a
  TypeScript-private `board` field that JavaScript could still read
  (`tracker.board === myBoard` was true). That field is gone, and `tracker.boards` and
  `PoseEventBoard.board` hold the tracker's own copies, so comparing them with your
  objects by identity is false, and compiles without a warning. Use `tracker.boards[0]`
  in place of the old field, and compare boards by content or keep the copies. Only
  `setBoards` reuses a copy (and its filter) when the new board's data equals a tracked
  one's; `setBoard` always makes a fresh copy, as it always starts afresh.

### Fixed

- A board change made in a `grab` listener no longer drops the result of the frame
  being grabbed (it is sent after the change, for the new boards). Only a frame already
  in flight is dropped.
- Licensing: `THIRD_PARTY_NOTICES` now carries the notices for the `apriltag-imgs`
  test fixtures (BSD-2-Clause), and for three.js and Vite's runtime helpers (MIT),
  whose copies in the hosted demo build lost their notices when bundled;
  `pnpm demo:build` now emits `THIRD_PARTY_NOTICES.txt`, `LICENSE.txt` and
  `NOTICE.txt` next to the demo page, and `.vercelignore` includes their
  source files in the deployment upload. The versioned-demo script
  (`scripts/demo-versions/build.ts`) adds the same files to every archived
  version, whose old Vite configs don't emit them.

## [0.3.0] - 2026-12-08

### Changed

- `camera.maxExposureMs`'s first step asks for half the ISO that would keep the
  light by the camera's report (`FIRST_STEP_GAIN`, src/camera/exposure.ts), and the
  keeper brings it up from there. On the Android test phone, whose report under the
  automatic exposure is about twice the gain in use, the full ISO drew the picture too
  bright for 0.8 s (mean gray 137 → 178) and its brightest parts clipped: a brief
  colour change after Start that the demo's flash guard, which matches only the
  brightness, couldn't take away. There the half lands within the keeper's tolerance
  (simulated through the phone's measured response); on a camera whose report is the
  gain, the first 0.8 s is half as bright instead and one correction follows (with no
  frame before the first step to compare with, it stays that dark). ISO and time
  requests are now on the range's `step` when the camera reports one, and whole
  numbers otherwise, within the range.

- `camera.maxExposureMs` now follows the light: the picture stays as bright as the
  phone's automatic exposure made it (before, the exposure was set once and stayed).
  The worker reports each frame's mean gray value (`stats.camera.brightness`, a new
  required field of `TrackerStats`; `result.brightness`), the tracker takes its mean
  under the automatic exposure as the reference and, under the short one, changes the
  ISO when the mean over 0.5 s (0.25 s until it first matches after the first step) is
  more than 6 % off, by (reference / mean) to the power the camera's last change showed
  (2.5 before the first, 1–4); with the ISO at its lowest the
  time gets shorter, with it at its highest the time gets longer than the maximum, up
  to 33 ms (new `ExposureState` `'long'`). This also corrects a first step whose ISO
  was scaled from a report that wasn't the gain in use (too dark or too bright a
  picture). A request now counts as taken only if the ISO reported is within 10 % of the
  one asked for, as well as the time. `stats.camera.exposure.attempts` now counts the requests for the exposure
  in use. On an Android phone the picture at a fixed 4 ms and ISO 624 was hard to see
  clearly, and on the automatic exposure quick pans lost the pose on 21 % of the
  frames. One camera track has one exposure: the preview and the tracker see the same
  frames. On that phone (2026-11-13, `?exposure=4`): 4 ms taken at the first request,
  the ISO corrected from 624 to 385 in 2 s and then moved between 263 and 433 while
  the sheet was shaded, the mean gray value within 125–158 of 255, a pose on all 1450
  frames of 48 s with quick pans. On 2026-12-08 the first step on the same phone was
  too bright (gray 186 against 139) and the keeper, then changing by a fixed power 1.6
  over 0.5 s, took three steps and 3.2 s to bring it back: the phone's picture
  responds less to the exposure than a plain tone curve. Through that phone's
  measured response the keeper now takes two steps, about 1.5 s (simulated).

- `MatarThree` (`pose: 'raw'`): a pose fitted to 4 tags or more that don't lie along
  one line is no longer taken for a spike. A quick turn changes speed faster than the
  20 mm / 5° gate allows, so correct poses were replaced by the last motion carried on:
  22 in a 48 s session on an Android phone at a 4 ms exposure, the cube up to 283 px off
  for a frame or two each time. Replayed with the rule, 2 are. The gate stays for poses
  from 1–3 tags, the ones blur throws off, and for tags in one row. After a trusted pose
  that is off the prediction, the next poses are also held against the last poses, so a
  trusted pose that was a little off doesn't set the velocity that judges them.

- The focal self-calibration is offered only frames held nearly still, or whose
  rolling-shutter skew is known to be small (ARCHITECTURE.md §5.7 step 6: under
  77 px/s at a long side of 1280 px until the readout is measured, about 460 px/s
  with a 20 ms readout measured). A moving frame's skew reads as another focal
  length, and the jump rule followed it: in a simulated hand-held session with a
  20 ms readout the focal length in use went 949 → 1333 → 1002 → … px, and the demo
  saved whichever value was current for the next session. Now it goes 949 → 1134 px
  and stays within 1 %, also from a saved value 16 % off. A phone that never holds
  still calibrates once the readout is measured, after a few seconds of movement
  (the e2e fake camera, which keeps turning at 65–78 px/s in a 640 px frame: the
  first estimate after 2.5–3.6 s, was 0.4 s). Frames up to 1 s apart still tell
  whether the phone holds still; further apart, nothing is offered.

### Fixed

- `camera.maxExposureMs`: when the camera reports another exposure time than the one
  asked for, the tracker asks again, up to 4 times, before going back to the automatic
  exposure. On the Android test phone Chrome sometimes took the ISO and kept 10 ms
  (2026-10-23, 2026-11-13) and sometimes took the 4 ms too (2026-10-28), with the same
  request; asked once, the session of 2026-11-13 stayed at 10 ms, and a quick pan there
  blurred the middle of every swing past the detector (24 px median). Whether a repeat
  takes on that phone is not measured yet.

- `MatarThree` (`pose: 'raw'`, and the `'live'` extrapolation) timed motion on the
  frames' timestamps, which are display times: a 60 Hz screen shows frames captured
  33.3 ms apart 16.7, 33.3 or 50 ms apart. A velocity over a 16.7 ms interval is twice
  too fast, and carried over a following 50 ms it lands three steps on. Above about
  300 mm/s or 75 °/s the next, correct, pose was then more than 20 mm or 5° from that
  prediction, was taken for a spike and replaced by it for a frame. Motion is now
  timed on the capture intervals (`stats.shutter.dtMs`; ARCHITECTURE.md §7.2,
  Timing). In a simulated 12 s pan with such display times, 5, 15 and 20 of 360 poses
  were replaced at peak turn rates of 84, 126 and 188 °/s, each drawing the demo
  cube's top 100–235 px off for that frame; now 0, 0 and 2, and the cube's top stays
  within 2.5, 3.7 and 5.5 px. Found with the session recorder below, in the demo run
  in Chromium (11 frames drawn 20–27 mm off their own pose). Where frames carry no
  capture clock (the canvas path) nothing changes. Not measured on a phone.

### Added

- `stats.camera.exposure.asking` (a new required field of `CameraExposure`): a
  request is with the camera, sent and not yet confirmed or refused. The camera
  applies a request on its next frame, while `state` changes only once it is confirmed
  (0.5 s later), so this is how an app knows the frames already show it: the demo
  keeps the first short exposure's flash off the screen with it.

- Rolling-shutter correction, on by default (`TrackerOptions.rollingShutter`;
  ARCHITECTURE.md §5.7). A phone sensor reads its rows out over 10–33 ms, so a
  moving board comes out skewed and the pose pays for it with the camera position:
  content above the paper slides while the phone moves. The worker measures the
  readout time from the tags' own motion (one signed value per image axis, kept per
  frame size and screen angle) and moves each frame's corners to one instant before
  the pose is solved. `stats.shutter.readoutMs` reports the readout in use, [0, 0]
  until measured (a new required field of `TrackerStats`, so code that builds stats
  objects, such as test doubles, needs it); `rollingShutter: false` gives poses from
  the corners as detected. Simulated on the demo board with a 20 ms readout: found
  within 1 ms after a few seconds of quick movement, and the top of the demo's 50 mm
  cube is 0.4 px off the frame instead of 1.4 px when moved slightly (220 px/s) and
  0.9 px instead of 5.1 px when moved quickly (800 px/s). The cost: content on the
  paper far from the middle of the tags in view now shifts against the video while
  moving (the tags' centres round the page 3.1 px instead of 0.9 px in the quick
  move), where before the paper's outline fitted and the error went into the height.
  Not measured on a phone yet.
- Demo: `?rs=0` sets `rollingShutter: false` to compare, and the report has a
  `readout` line with the readout in use.
- Demo: the camera picture is drawn brighter, `?bright=1.5` by default (three.js
  `scene.backgroundIntensity`, which `matar/three` leaves to the app; `?bright=1`
  draws it as the camera gives it); the tracker's image is unchanged. On an Android
  phone the picture under `?exposure=4`, held as bright as the automatic exposure,
  felt dark, and 1.5 looked right. With `?exposure=` the demo also keeps the first
  short exposure's flash off the screen (demo/flash.ts; `?flash=0` shows it; not with
  `bg=live`): from the first step's request (`exposure.asking`) until the keeper is
  done (0.5 s and 7 measured frames without a request), each frame is drawn as much darker as it is brighter
  than under the automatic exposure, then faded back over 0.5 s. Through the phone's
  two recordings of 2026-12-08 (140 → 188 → 149, and 145 → 196 → 154 → 143) the screen
  moves by at most a gray level from one frame to the next.
- `MatarThree.update()` returns `carriedMs`: 0 when the frame on screen is drawn with
  its own pose, otherwise how long before it the last such frame was captured (the
  frame had no pose, or its pose was taken for a spike, and the last poses were
  carried on). A carried camera strays when the phone speeds up or slows down, so an
  app can hide content beyond a frame or two; `tracking` is unchanged. The demo hides
  the cube after 80 ms (`?carry=`; `?carry=300` shows it as long as the tracker holds
  on, as before). In a quick pan recorded on an Android phone with a 10 ms exposure
  (±17° every 0.7 s), the frames in the middle of each swing found no tag for
  130–230 ms and the cube stood still on the screen meanwhile, 290–330 px (median)
  from the next measured pose: "stuck to the edge of the screen". Simulated, hiding
  after 80 ms leaves it 42 px off (median) for 2 frames per loss, against 138 px shown
  throughout.
- Demo recordings carry each frame's mean gray value (`lu`) and the exposure the camera
  reported through the session (`exposures`, read once a second); `pnpm replay` prints
  them, and for the runs of frames without a pose the image speed across each run and
  which exposure times would keep that under the 12 px of blur the detector takes.
- `stats.camera.exposure.attempts`: how many times `camera.maxExposureMs` was asked of
  the camera. A new required field of `CameraExposure`. The demo's HUD says whether
  the short exposure is on when `?exposure=` is given.
- `stats.shutter.dtMs` and `stats.shutter.speedPxS`: the interval each frame's motion
  was timed over (the capture clock's where frames carry one; null for the first frame)
  and how fast the tags' corners moved in the image over it. New required fields of
  `TrackerStats`, so code that builds stats objects needs them. The worker's `result`
  carries them as `motionDtMs` and `speedPxS`.
- Demo: **Save recording** saves the last 60 s as a JSON file on the device (format
  `matar-recording/1`, about 3.5 MB for 60 s with 16 tags): every frame's detected
  corners, pose, intrinsics and shutter stats, the camera every render drew with, the
  display time of every camera frame, and the phone's motion sensor (turn rate; where
  the browser wants a permission for it, as iOS does, the demo asks at Start). No image, and nothing is uploaded. `?clip` adds a **Clip**
  button that saves 10 s of the camera picture as a video file, only when tapped.
- Replay (`tests/replay/`, `pnpm replay <recording.json>`; ARCHITECTURE.md §9.3): a
  recording's corners go through the shutter correction, pose, focal calibration,
  pose filter and `MatarThree` again, in Node, with `--rs on|off`, `--pose
raw|smoothed` or `--lost-after <ms>` to compare. The summary says how many frames
  had a pose and how each was drawn by turn rate, and for every run of frames without
  a pose whether the tags were in view (blur) or the sheet had left the picture, from
  the motion sensor. Recordings put in `tests/recordings/` are replayed by `pnpm test`.
  `pnpm clip <clip>` (needs `ffmpeg`) turns a saved clip into a recording by running
  the real detector on every frame.
- A simulated pan (`tests/synthetic/pan.test.ts`): the phone turning where it stands,
  55° from straight down at 520 mm. While the tags are found, every frame has a pose
  and the cube's top stays within 2.5 px at 84 °/s. The detector finds all 16 tags
  through 12 px of sideways blur and 14, 10, 4 and 1 of 16 at 14, 16, 18 and 22 px,
  so half are lost at about 207 °/s with a 4 ms exposure, 52 °/s with 16 ms and
  25 °/s with 33 ms. Frames blurred past it are drawn with the last poses carried on
  for up to 300 ms, and there the cube's top is a median 114 px off (up to 298 px)
  before the content hides: this matches a pan reported on a phone ("the cube can't
  keep up, as if stuck to the edge of the screen"), but which of the two a phone
  shows is not measured yet.

## [0.2.0] - 2026-11-24

The first release on npm, as `@jinsa/matar` (`pnpm add @jinsa/matar`; npm doesn't
accept the bare name `matar`). Earlier builds were only shared as packed
tarballs.

First device test (Android): tracking worked but felt laggy: the cube trailed the
paper and the video lagged behind the camera.

### Changed

- `MatarThree` drives the camera with each frame's own pose by default (`pose: 'raw'`);
  the smoothed pose only bridges frames without one. Content no longer trails the
  paper by the filter's lag. `pose: 'smoothed'` restores the old behaviour.
- `MatarThree` (`pose: 'raw'`): a frame without a pose gets the last two raw poses
  extrapolated to its timestamp instead of the smoothed hold pose, which lags. Content
  no longer jumps for a frame when detection drops out while turning or moving the phone
  (second Android test). With `background: 'live'` those frames no longer feed the
  hold pose into the velocity. A loss or a tracker restart clears the velocity.
- The detector's adaptive threshold is halfway between the local extrema in linear
  light (`edgeGamma`), not in encoded gray values. Under motion blur longer than about
  one tag cell, the blurred black borders used to fall above the threshold and whole
  frames lost every tag (moving the phone on the second Android test). With 9 px
  cells and 12–14 px of blur, 31 of 32 tags are found (was 16; in a full 720 × 1280
  demo-board frame at 12 px, 15 of 16, was 0). Same speed. In dark, low-contrast tiles
  (within 24 DN of white) it keeps the encoded midpoint, so noisy dim frames do as
  before.
- The detector's `'auto'` decimation switches to ×2 from 5 px cells (was 8 px);
  ×2 still finds 99.6 % of tags at 3–4 px/cell.
- `'auto'` decimation skips its full-resolution search every 8th frame while the
  previous frame found every ID looked for: there is no small tag left to find, and
  that frame was the slowest in eight (benchmark close-up p99 4.9 → 3.5 ms).
- The tracker grabs a frame that came while the worker was busy once the result is
  back, if the video still shows that frame (`VideoFrame.timestamp` matches the
  frame callback's `mediaTime`; `videoframe` path). Camera frames presented 16.7 ms
  apart on a 60 Hz screen were dropped whenever the worker took longer than that,
  the likely cause of 26.8 analysed fps from a 29.9 fps camera on the second
  Android test. Still one frame in flight.
- Pose consensus (`estimatePose`): a second, relaxed pass when the strict one
  (every corner within `inlierPx`) leaves tags out. A tag agrees with a tag pair
  there when its shift (the mean of its corner errors) is within `inlierPx` and
  every corner within 3 × `inlierPx`; its set is used if larger and either the
  strict set has under half the tags or the relaxed set's tags don't lie along
  one line.
  Motion blur longer than a tag cell stretches every tag along the motion while
  it barely shifts, so blurred frames split into small consensus sets. At 16 px
  of blur (9 px cells) 5 of 11–13 tags were kept and the camera was 26–58 mm and
  3–8° off; now all are kept and it is within 3.1 mm and 0.4°. The relaxed test
  alone kept a misprinted tag when the tags in view lay along one line (up to
  765 mm off); the two passes are as safe there as the strict test.
- `MatarThree` (`pose: 'raw'`): a raw pose more than 20 mm or 5° from the last
  raw poses extrapolated to its time is drawn like a frame without a pose and
  adds nothing to the velocity; the third in a row restarts the motion there (the
  filter's jump gate, which raw mode bypassed). A frame where blur left 1–3
  badly placed tags no longer throws the content off for a frame. A bad first or
  second pose doesn't set the velocity that judges the next ones, and a new
  orientation or a tracker stop, pause or restart starts a new motion.
- Demo HUD: per-stage worker timings and the delay since the frame; refreshed 5×
  a second instead of every frame.

### Fixed

- `stats.focal.source` and `stdDevPct` went back to `'prior'` and null right after
  the first estimate, and stayed there until the next one, while the estimated focal
  length was in use (on the Android test phone for 25.7 s after a jump from the
  prior). The worker posted the estimate before the result of the frame that made
  it, whose source was from before; it now posts the result first.
- Demo: the saved calibration is used after a one-time camera grant too. Camera
  names aren't listed before Start then, so the demo opens the back camera briefly to
  get the permission prompt and looks the saved camera up again.
- Android: the lens rule (use the lowest-numbered back camera) works with current
  Chrome's labels, `camera N, facing back`. It only matched the older `camera2 N, …`,
  so on Chrome 155 the tracker kept whichever back camera `facingMode` opened (on the
  test phone `camera 2`, which the demo's `fit` line puts at an 83–87° long side,
  against the 68° prior) and reported `lens: 'unknown'`. Infrared back cameras
  (`…, infrared`) are skipped.
- `tracker.stop()` during `start()`: `start()` no longer hangs when stopped while
  waiting for the worker's `ready`, and no longer starts a worker or reports a camera
  error when stopped while `video.play()` was pending.
- `tracker.setBoard()` with a frame in flight: that frame's result, solved for the
  old board, is no longer published as a pose.
- `tracker.stop()` from a `grab` listener no longer throws; the grabbed frame is
  closed instead of sent.
- `tracker.start()` from a `'stopped'` state listener restarts cleanly (the event now
  fires after the teardown), and `stop()` from a `worker-failed` listener no longer
  starts the inline fallback anyway.
- A camera reacquire (a track that ended in the background) still pending across
  `stop()` and `start()` no longer replaces the new camera and leaks its stream.
- Focal self-calibration up close: a keyframe's homography fit now qualifies under
  1 px **or** under 1 mm on the paper (new `FocalEstimatorOptions.maxFitRmsMm`; the
  mm from the corners' image scale, their spread in the image over that on the
  board). Up close a pixel is less paper: on a phone at 291 mm and 47–54° tilt the
  fits were 1.1–1.5 px and no frame qualified, so a fresh start there kept the 68°
  prior. In the synthetic tests with σ 1–1.4 px at 230–300 mm, 0 of 150 runs
  calibrated before and 150 of 150 now (f error median 0.13–0.2 %, max 2.2 %).
- Focal self-calibration from one angle: a prior more than 10 % off is replaced by the
  median of 5 consecutive good frames that agree within 5 %. This is the jump rule,
  which only ran after acceptance; it now runs in every state (inside [0.7, 1.4] ×
  the reference until accepted), so a lens switch back right after a jump is
  followed too. Accepting still needs 3 viewing directions 10° apart, which needs
  the phone moved round the board; held at one angle, a phone stayed on its prior
  20 % short (err 3.4 px against 0.64 px with the right focal length).

### Added

- `MatarThree` `background: 'live'`: the newest camera frame with the pose
  extrapolated to it, for the lowest latency (demo: `?bg=live`). Opt-in: on the
  first Android test the default `synced` felt better (docs/DEVICE-TESTS.md).
- Demo: after Start, **Mode** switches between `frame` and `live` without a reload,
  and **Copy report** copies the last 5 s of timings (fps, per-stage worker times,
  how old the background and the pose are at render, spacing of the analysed frames,
  runs of frames without a pose, time in the `grab` event, where the camera was:
  height above the paper and tilt, how fast the board moved in the image and the
  camera's reported exposure (so the motion blur in px), tags found and used, the
  corner error by distance from the image centre, and the focal length that fits
  tilted frames best, and the camera list) for device-test notes. `?fov=` sets the
  long-side field of view the tracker starts from; `?exposure=` (ms) sets
  `camera.maxExposureMs` and reports what became of it. The demo saves the focal length the tracker measures in `localStorage`
  under the camera's label and starts the next time from it on that camera
  (`TrackerOptions.intrinsics`, `camera.deviceId` looked up by label), so the
  calibration isn't redone on every load; `?fresh` forgets it. The report shows the
  URL options, where the focal length came from, (`calib`) how many frames pass
  each keyframe rule of the self-calibration (in the window and since Start), the
  time to the first estimate, and the `err` in mm on the paper. `calib` also splits
  the homography fit and the one-frame focal length by board speed (a rolling
  shutter skews a moving board); a `history` line has the camera, focal-length and
  exposure changes timed from the first frame; the exposure line adds zoom, focus
  distance and resize mode where reported; a `corners` line has one still frame's
  detected tag corners (geometry only), which `scripts/refit-corners.ts` refits to
  tell a lens, a bent sheet and edge placement apart when the corners don't fit a
  flat board; an `edges` line has how much bigger or smaller the tags look than
  printed against the board's own spacing (blur with a tone curve unlike the
  detector's `edgeGamma` moves every edge alike), and `?edgeGamma=` sets
  `detector.edgeGamma`; a `centre` line splits the one-frame focal length since
  Start by the image edge the paper recedes towards and fits the lens centre that
  makes opposite edges agree (the self-calibration takes the lens centre it starts
  with, the image centre unless given). `?centre=dx,dy` starts the saved calibration
  from a lens centre that far from the image centre, px. A `wobble` line has how far
  the cube's top jumps against the paper from frame to frame beyond steady motion,
  by board speed (where content above the paper appears on it depends only on the
  camera position, so this is that position's jitter), and `?outline` draws each
  tag's outline on the paper with the pose: it stays on the printed squares while
  the picture on screen and the pose agree.
- `TrackerOptions.camera.maxExposureMs` (opt-in): a shorter exposure against motion
  blur. About 1 s after the camera opens, an automatic exposure longer than this is
  set to it with the ISO raised by the same factor (Image Capture manual exposure,
  Android Chrome); the settings are read back 0.5 s later and the camera goes back to
  automatic unless it reports the time asked for. Fixed from then on (it doesn't
  follow the light). `stats.camera.exposure` reports the outcome (`ExposureState`;
  a new required field of `TrackerStats.camera`, so code that builds stats objects,
  such as test doubles, needs it).
  iOS Safari has no exposure constraints: `'unsupported'`. On the Android test phone
  4 ms kept a pose on every frame of a fast shake where the 10 ms automatic exposure
  lost 21 of 150. The demo's `?exposure=` now uses it (`?iso=` is gone).
- Demo hosting on Vercel: `vercel.json` (build `pnpm demo:build`, serve `demo/dist`,
  immutable hashed assets) and `.vercelignore` (upload only what the build reads).
  `MATAR_DEMO_URL=<url>` points the demo e2e at a deployed copy.

## [0.1.0] - 2026-10-20

First version: the whole pipeline works end to end in desktop Chromium with a synthetic
camera. Not yet tested on real phones (docs/DEVICE-TESTS.md).

### Added

- **Tags and boards**: AprilTag tag36h11 (587 IDs); `createBoard`, `layoutBorderTags`
  (border ring, rectangular keep-outs), `pickTagIds` (seeded ID sets), `scaleBoard`
  (print-scale correction), `tagSvg` / `boardSvg` (exact mm, 100 mm ruler, ID-1 card
  outline).
- **Detection** (`createDetector`): adaptive threshold, border following, quad fitting,
  gamma-aware sub-pixel edge refinement, decoding against the board's IDs with up to 2
  corrected bits. Synthetic: 0.01 px corner RMS clean, 0.05 px with noise; 100 % correct
  IDs; 0 false positives in 10 000 clutter frames; 3.8 ms per noisy 1280 × 720 frame on
  an M2 (2.4 ms with the default `'auto'` decimation).
- **Pose** (`estimatePose`): homography + IPPE + Huber LM over all visible tags, tag-pair
  consensus against wrong tags, planar-ambiguity handling for single tags;
  `createPoseFilter` (One Euro, jump gating, loss hold); `createFocalEstimator` (focal
  length from the board, ≤ 0.3 % after 20 views); `projectionFromIntrinsics`.
- **Tracker** (`createTracker`, `listCameras`): rear-camera opening with lens pinning
  (iOS "Back Camera", Android lowest `camera2 N`), a module worker with an inline
  fallback, one frame in flight, `VideoFrame` → gray for YUV and RGB formats with a canvas
  fallback, pause/resume on visibility and mute, re-acquisition after `ended`; `pose`,
  `grab`, `intrinsics`, `state` and `error` events.
- **`matar/three`** (`MatarThree`): camera pose and projection with the cover crop, the
  analysed frame as the background (texture ring), tap rays.
- **`matar/testing`**: `renderBoard` (synthetic camera images with blur, noise, motion
  blur and distractors), camera helpers.
- **Demo** (`pnpm dev`) with a debug HUD; Playwright e2e with a fake camera; bundler smoke
  tests (Next.js 16 Turbopack/webpack, Vite 8); size budgets (core + worker 34 KB
  min+gzip).
