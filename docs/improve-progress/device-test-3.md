# Device test 3 prep: recommended demo defaults, a settings panel, clip script fixes

The maintainer's request after Android device test 2: "Set your
recommendations as default. I want it to be selectable (toggle) on the
screen so I can adjust the numbers." Plus the clip script findings 1 to 6 of
`device-test-2-review.md`.

Nothing here was tested on a phone. No device result goes into
`docs/DEVICE-TESTS.md` until the maintainer runs it.

## What changed

All of it is in the demo and the scripts. `src/` is untouched (`git diff
--stat 60b2a39 -- src` is empty): the library's own options stay opt-in and
its defaults are unchanged.

### Demo defaults (`demo/settings.ts`)

| Setting          | Recommended (default, `?fast`) | Plain (`?plain`) |
| ---------------- | ------------------------------ | ---------------- |
| ROI search       | on                             | off              |
| Quick pan        | off                            | off              |
| Gyro             | on                             | off              |
| Gravity          | on                             | off              |
| Max exposure     | 4 ms                           | auto             |
| Hold (`?carry=`) | 150 ms                         | 80 ms            |

Precedence: the preset (the later of `?plain` and `?fast` in the query;
neither: recommended), then each explicit flag on top: `?roi`, `?quickpan`
(`=20` sets the deadline), `?gyro` (`=120` sets `motion.maxCarryMs`),
`?gravity`, each on with no value or `=1`/`on`/`true`/`yes` (and a positive
number for `quickpan` and `gyro`), off with `=0`/`off`/`false`/`no`;
`?exposure=4` (`auto`/`off`/`0`: automatic); `?carry=150`. A value that
doesn't parse (also a switch's, review finding 9) leaves the preset's. Before, `?fast` also turned quick pan on; it is now the
recommended set, which has quick pan off (device test 2: it never recovered
a real frame).

### Settings panel (`demo/panel.ts`, `demo/index.html`, `demo/main.ts`)

- A **Settings** button in the bottom bar (there before Start too) opens a
  sheet just above the bar, kept in the lower half of the screen so the
  board in the middle stays in view; it scrolls if the phone is short, and
  in landscape with little height the switches and the sliders sit side by
  side (review fixes 4 and 5 below).
- Toggles: ROI search, Gyro, Gravity, Quick pan, Tag outlines, Debug. ROI
  and Quick pan are greyed out on the inline worker path (they need the
  module worker).
- Sliders with their value shown: Max exposure 0 to 20 ms in 0.5 ms steps
  (0 shows "auto"), Hold 0 to 500 ms in 10 ms steps, Quick pan deadline 2 to
  40 ms (greyed out while quick pan is off; the library default 12 ms is
  shown when none is set).
- **Reset to recommended** and **Plain baseline** buttons. The panel's
  header says which preset the settings equal, or "custom (from …)".
- Applying a change:
  - The hold applies at once, also while its slider moves; no restart.
  - Tag outlines are shown or hidden at once.
  - Anything the tracker takes as an option (the switches, the exposure cap,
    the deadline, debug) stops the tracker and makes a new one, reopening
    the camera the way Start did (the saved camera's `deviceId`, else the
    library's lens rule; review finding 6), starting from the focal length
    the old one had measured or restored (a prior starts from the prior
    again; a tracker stopped before its first pose passes on what it was
    started from, review finding 1). The renderer, scene, report and recorder stay; the report's
    5 s window is reset. A slider other than the hold applies on release,
    and changes within 300 ms make one restart. A restart asked for while a
    clip records waits until the clip is saved (it would stop the camera
    the clip records). While a restart waits the panel says what is
    pending; a switch turned back before it cancels it.
  - The URL follows with `history.replaceState`: the shortest query that
    reads back to the same settings (the preset, then each value that
    differs from it), with the other keys (`bg`, `debug`, …) kept.
  - The HUD's `flags` line shows the running tracker's switches, the
    hold and the preset (`roi gyro gravity · hold 150 ms (recommended)`),
    and so does the report; a change still waiting for its restart is not
    in it (review finding 2). The report's `history` line gets a `settings …` entry for each
    change (`settings roi off`, `settings hold 300 ms`).
- Per frame: the render loop reads one number (the hold) instead of a
  constant; the panel is touched only when it is used or the worker kind is
  first known (`setModuleWorker` returns at once when unchanged). The HUD
  keeps its 5 per second refresh.

### Recordings and replay (`demo/record.ts`, `demo/recording.ts`, `scripts/replay.ts`, `tests/replay/replay.ts`)

- New optional `Recording.settings`: one entry at Start and one per change,
  each with the full settings, `at` (ms), `fromId` (the first frame ID
  analysed under them) and `restart` (the tracker was made again). A saved
  recording keeps the entry the oldest frame in its 60 s window ran under
  and every later one. `options` hold the first frame's settings, so older
  readers see what they expect. Older recordings (no `settings`) read as
  before.
- Frame IDs keep growing across a restart (the new tracker counts from 1
  again; the demo adds the old tracker's last ID), in the recording, the
  renders and the debug events.
- A recording from the inline path records ROI and quick pan as off, as
  `options` already did.
- `tests/replay/replay.ts` follows the entries: at a restart it starts a
  new pipeline, pose filter, motion ring and display from that frame's own
  intrinsics (as the demo did: no readout, no previous frame); a changed
  hold applies from its frame unless `carryMs` is given. The motion options
  are the ones given to the replay for every frame.
- `pnpm replay` prints a WARNING listing each change inside the recording
  (frame, whether the tracker was made again, the settings) and what the
  replay does about it.
- `Recording.options.decimate` (optional) records the clip script's
  `--decimate`.

### Clip script (`scripts/clip-to-recording.ts`, new `scripts/clip-align.ts`)

The pure parts moved to `scripts/clip-align.ts` so they are unit-tested
(`tests/scripts/clip-align.test.ts`).

1. **Quality gate (finding 1).** A match whose best mean corner difference
   is over 1 px is rejected ("not this session's clip, or another frame
   size"), with the best shift, cost and frame count printed. A clip taken
   as the session's only clip (renamed file) says so in the output.
2. **Flat curve (finding 2).** The best must stand out: at 50 and 100 ms
   from it the mean must be at least twice the best and 0.5 px above it,
   else "too little motion to align".
3. **Tolerance run (finding 3).** Two passes: the best shift over whichever
   frames pair there, then every shift scored on that fixed set of frames
   (an unpaired frame counts the 30 px cap), so the score no longer drops
   where a poor frame falls out. Shifts within 0.01 px or 5 % of the best
   form the run; its middle is the answer.
4. **Decimate recorded (finding 4).** In `options.decimate` and in `page`
   (`…, decimate 2`) when not auto.
5. **No misaligned motion (finding 5).** On a rejected match the times stay
   from the recorder's start, `motion` stays empty and `motionSensor` says
   why ("not aligned with the clip: …").
6. **Frame times (finding 6).** `best_effort_timestamp_time` instead of
   `pts_time`; a line that doesn't parse keeps its place and gets a time
   between its neighbours (counted in the output); a clip whose ffprobe and
   decoder frame counts differ is refused. The header comment says the
   quick-pan deadline is measured on the computer's clock.

Also: the detector switches come from the session's settings entry in
effect at the clip's first frame (session frames from 500 ms before the
recorder's start), with a warning if ROI search, quick pan or its deadline
changed during the aligned clip (not for a hold change; review finding 7);
the inline path still forces ROI and quick pan off.

## Decisions

- **Hold and gyro carry.** Two different limits. The hold (`carryMs`, the
  demo's own) is how long content stays drawn after the last frame with a
  pose of its own. The gyro carry (`motion.maxCarryMs`, library default
  150 ms, capped at 250) is how long the tracker turns the last pose with
  the gyro. The recommended hold of 150 ms equals the default gyro carry,
  so with the gyro on content is shown exactly as long as it is still being
  turned. A longer hold draws the pose the tracker holds without turning it
  after that; a shorter one hides content the gyro is still carrying. The
  panel offers the hold (0 to 500 ms); the gyro carry stays a URL-only
  number (`?gyro=120`), since device test 2 measured only the hold.
- **Restart, not live options.** The library takes the switches and the
  exposure cap only at `createTracker`, and `src/` was not to change, so
  the demo makes a new tracker. It reopens the camera through
  `getUserMedia` the way Start did. The camera opens again in Chromium
  (the e2e test accepts prompts automatically, so whether a second prompt
  would show is not observed there; review finding 8); not checked on a
  phone (open question 1).
- **Debug is a restart too** (it is a tracker option: the worker makes the
  gray thumbnail). Tag outlines are not.
- **A number kept for a switch that is off** (the deadline with quick pan
  off, the gyro carry with the gyro off) stays in the panel so it comes
  back with the switch, but does not count: no restart, the preset label
  ignores it, and the URL drops it.
- **The panel is there before Start** so the settings can be chosen before
  the first camera prompt; changes then only update the URL.
- **`?fast` is the recommended set**, not "all four" as before (quick pan
  off). Kept as an alias so old links work.
- **Clip 2's file.** The clip-2 file named in the brief is not in the
  attachments folder; the attachment whose time matches session B's clip
  (and whose session lists that clip) was used.

## How to use the panel

1. Open the demo. It starts with the recommended set; the URL has no
   settings in it.
2. Tap **Settings** (before or after Start). Toggle a switch or move a
   slider; the HUD shows "restarting the tracker…" for a moment when the
   tracker is made again, then tracks again without a camera prompt.
3. The URL now carries the changed values (`?roi=0&carry=300`, …): copy it
   to come back to the same settings, or to share the exact setup.
4. **Reset to recommended** clears them; **Plain baseline** compares with
   the demo as it was before (`?plain`).
5. **Save recording** stores the settings and each change with its frame;
   `pnpm replay` warns about and follows the changes.

## Checks

Run on this PC (Windows, Node 24) in the `improve-2026-12` worktree.

- `npx tsc --noEmit`: clean. `npx eslint .`: clean. Prettier run on every
  changed file.
- `npx vitest run`: 514 of 515 passed in 43 files; the one failure was a
  timeout under load (32.3 s against the 30 s limit) in
  `tests/synthetic/shutter-pipeline.test.ts` "keeps the focal length once it
  is measured, from the prior and from a saved one". Run alone: 6 of 6
  passed. The file does not touch any changed code. New unit tests: 12 in
  `tests/demo/settings.test.ts` (one of them for a number kept for an off
  switch) and 7 in `tests/scripts/clip-align.test.ts`.
- `npx playwright test` (both projects): 19 passed in 1.8 min. The panel
  test (12.5 s) opens the panel, checks it sits in the lower half, moves
  the hold (no restart), turns ROI off (restart: a second tracker runs,
  tracks, frame IDs keep growing), saves a recording with three settings
  entries and replays it across the restart to the recorded poses
  (< 0.05 mm, over 90 % of frames compared), then Reset to recommended and
  Plain baseline (third and fourth trackers, still tracking, no page
  errors, no request off the origin). The default-settings test checks the
  HUD flags line and that the 4 ms cap is asked for by default.
- `npx tsc -p tsconfig.build.json`: ok. `size-limit`: core 45.58 kB of
  50 kB, `matar/three` 3.24 kB of 8 kB, worker chunk 29.88 kB of 30 kB (all
  unchanged: `src/` is untouched). `vite build demo`: ok.
- Demo per-frame timing (measured by the previous worker on the fake
  camera): render 0.4 to 0.5 ms median before and after; not measured
  again after the two small fixes here, which do not touch the render loop.

### The maintainer's clips (outputs outside the repo)

| Run                           | Frames | With a pose | Shift    | Run of equal shifts | Corner cost      |
| ----------------------------- | ------ | ----------- | -------- | ------------------- | ---------------- |
| Clip 1 with session A         | 295    | 254         | −328 ms  | −334 to −322 ms     | 0.043 px, 245 fr |
| Clip 2 with session B         | 298    | 230         | −327 ms  | −334 to −320 ms     | 0.057 px, 212 fr |
| Clip 1 with session B (wrong) | 295    | 254         | rejected | (best −546 ms)      | 27.24 px, 133 fr |

The pose counts are those of device test 2. The shifts moved from −323 and
−320 ms (the edge of the plateau, review finding 3) to its middle: both
plateaus are −334 to −320/−322 ms, as the review measured. The wrong
pairing is now rejected with "the corners differ by 27.24 px at best (over
1 px): not this session's clip, or another frame size" and the output has
no motion sensor (`motionSensor`: "not aligned with the clip: …"), where
before it reported a −530 ms match and attached session B's sensor.
`pnpm replay` on clip 2's output: 0 to 20 °/s, 26 frames, 100 % with a
pose (the review had 25 frames at −320 ms).

## Open questions

1. **Camera reopen on iOS Safari.** The restart reopens the camera. Chrome
   and Safari usually keep a grant within the same page, but neither is
   checked on a phone, and the e2e test cannot see a prompt. If it asks, keeping the stream across a
   restart needs a library change (the tracker always opens its own
   camera): worth a `TrackerOptions` field?
2. **Exposure back to auto.** Turning the cap off reopens the camera without
   `maxExposureMs`; whether every Android camera returns to its automatic
   exposure on a new track (rather than keeping the manual one) is
   unchecked.
3. **Gyro carry in the panel.** Should `maxCarryMs` get a slider too (50 to
   250 ms), or stay a URL number?
4. **Library defaults.** The recommended set is the demo's only. Whether
   any of it (ROI, gravity on a flat mat) should become a library default
   is for after device test 3.

## Review fixes

Fixes for `device-test-3-review.md` (findings 1 to 10). `src/` is still
untouched.

1. **Second restart before the new tracker's first pose (medium).** The
   restart bookkeeping moved to `demo/restart.ts` (no DOM, unit-tested in
   `tests/demo/restart.test.ts`). Each session keeps the intrinsics it was
   started with, and its `focalSource` is null until its first pose event.
   `nextIntrinsics`: no pose yet: what it was started with; a prior: the
   calibration restored at Start, else the prior (as before); measured or
   provided: the tracker's own. New e2e test: `?fov=60` (prior 554 px
   against the fake camera's 474.4 px), `getUserMedia` delayed 800 ms after
   the estimate, ROI off, 600 ms later Gyro off. The second tracker has no
   pose before it is stopped (checked), and every frame of the third has
   `src` other than `prior` and fx within 3 % of 474.4 px. With the old
   rule put back, the test fails (30 frames on the prior).
2. **Pending settings recorded and shown as running (medium).** The session
   keeps the settings, preset and debug flag its tracker was made with
   (`runningSettings()` adds the hold, which applies at once). A hold
   change records the running switches with the new hold
   (`holdEntry`); the HUD `flags` line, the exposure HUD line, the
   report's flags and exposure note, and the exposure history read the
   running settings. Whether a restart is needed is decided against the
   running tracker (`needsRestartFrom`), so a switch turned off and on
   again within 300 ms (or during a clip) cancels the waiting restart; the
   panel status says `pending: gravity off (restarting the tracker in a
moment)` or `pending until the clip is saved: gravity off`, then
   `restarting the tracker…`, then clears. New e2e test: during a clip,
   Gravity off and the hold at 200 ms show as pending while the HUD keeps
   `roi gyro gravity · hold 200 ms`; Gravity on again clears it and no
   restart follows the clip; then Gravity off and the hold at 300 ms in one
   task record `[gravity on, 300, no restart]` before
   `[gravity off, 300, restart]`.
3. **Still-clip gate at 15 fps (low).** The contrast shifts are about 50 and
   100 ms rounded up to whole median session frame intervals (67 and 100 ms
   at 30 fps, 67 and 133 ms at 15 fps), and only frames paired both at the
   best and at the shift count, at least 20 of them (fewer: rejected as too
   few to tell). New tests with independent 0.05 px noise: a still board at
   30/30, 24/24 and 15/30 fps (session/clip) is rejected for 20 of 20 seeds
   each (the old gate fails the 15/30 case); a moving board at those rates
   and with a session keeping 50 % or 75 % of the frames, at 100, 300 and
   600 px/s, matches within 17 ms of the truth.
4. **Panel placed again when the bar grows (low).** A `ResizeObserver` on
   the bar calls `place()` while the panel is open (Start adds buttons
   without a resize).
5. **Small phones and iOS (low).** The height limit is
   `calc(50dvh - bar - 12px)` with a `50vh` fallback (the `dvh` value is
   set after the `vh` one; a browser without `dvh` ignores it), so the
   top stays 8 px below the middle of the visible view; no floor. `right`
   and the width respect the safe-area insets. Toggle rows, sliders and the
   preset buttons are 44 px high; a slider is one row (name and value, then
   the track). In landscape with at most 540 px of height the panel goes
   two columns (switches and presets left, sliders right). The panel
   scrolls (with `overscroll-behavior: contain`) when it is still taller.
   New e2e test at 375×667, 320×568 and 667×375 with `?clip`, opened
   before Start: after Start it ends above the bar and starts below the
   middle; the Hold slider and the toggle rows are 44 px high.
6. **Restart reopens by the running track's deviceId (low).** Decision:
   reopen the way Start did (`restore?.camera.deviceId`, else none), so
   the library's lens rule and its iOS zoom run again. Cost: on a phone
   without a saved calibration the lens rule may reopen once more on each
   restart, as it does at Start. The focal length carried over belongs to
   the camera the rule picks, which is the same camera unless the device
   list changed.
7. **Clip script settings window (low).** `clipSettings` in
   `scripts/clip-align.ts`: the settings at the clip's start come from the
   first session frame from 500 ms before the recorder's start
   (`CLIP_LEAD_MS`; the clip's first frame is about 320 ms before it). The
   warning is checked again on the aligned clip's span (else that window)
   and lists only entries whose ROI search, quick pan or (with quick pan
   on) its deadline differ from those used. Tests in
   `tests/scripts/clip-align.test.ts`.
8. **Second prompt claim (low).** The Decisions entry and open question 1
   now say the camera opens again in Chromium, where the e2e test accepts
   prompts automatically, so a second prompt is not observed.
9. **Unparsable switch values (low).** A switch is on only with no value or
   `1`, `on`, `true`, `yes` (a positive number too for `quickpan` and
   `gyro`), off with `0`, `off`, `false`, `no` (any case); anything else
   leaves the preset's value, also for `?plain` and `?fast`. Docs and the
   header comment match; one more test in `tests/demo/settings.test.ts`.
10. **Nits.** `settingsInWindow` returns copies, so the inline path's
    ROI and quick pan edit on Save no longer changes the recorder's entries;
    the duplicate doc comment on `recordingContext` is gone; the
    `RecordedSettings` comment says hold entries carry the running switches
    and that frames in flight and slider values in between can make a
    replay differ on a frame or two around a hold change. The toggle nit is
    fixed by 2.

### Checks after the fixes

Run on this PC at `0e6ab37` by the parent session (the fix worker stopped
at its usage limit before its final run):

- `pnpm typecheck` and `pnpm lint`: clean.
- `pnpm test`: 531 of 532 passed. The one failure was the same timeout
  under load as before (`tests/synthetic/shutter-pipeline.test.ts`, "keeps
  the focal length once it is measured"); run alone, 6 of 6 passed.
- `pnpm test:e2e`: 21 of 22 passed. The failure was the wobble limit
  (under 1 px) in "Mode switches the background without a reload", a test
  from `9463f23` that these commits don't touch, while a review ran on the
  same PC; run alone it passed (0.86 px).
- Review of `111f52b..0e6ab37`: `device-test-3-fixreview.md`. Its low
  finding (the panel a sliver on short screens) is fixed after it: the
  panel may now reach above the middle, to about three rows (150 px).
