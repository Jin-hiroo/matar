# Review: the demo settings panel and the clip script fixes (device test 3 prep)

Reviewed `git diff 60b2a39 111f52b`: `bdb75b4` (demo settings module and
tests), `44016ab` (settings changes in recordings and replay), `2ae8d12`
(on-screen settings panel and e2e), `ff30f33` (clip clock-match gate and
frame times) and `111f52b` (`docs/improve-progress/device-test-3.md`).
Code review only; no source changed. Every probe below ran from a scratch
folder outside the repo against the worktree's demo (Vite on localhost,
Chromium with the fake camera), and wrote nothing into the repo.

Verdict: the settings precedence, the URL round trip, the recording format
and the replay across restarts are right, and every check passes. Two
medium problems are in the restart logic: a second restart that comes
before the new tracker's first pose throws the measured focal length away,
and a hold change made while a restart is pending records switches the
tracker is not running yet. The still-clip gate of the clip script only
works where the frame timing happens to pair frames at 50 or 100 ms.

## Findings

### 1. Medium: a second restart before the new tracker's first pose starts from the prior

`demo/main.ts:640` (`const k = old.focalSource !== 'prior' ? ... : null`),
with `focalSource: 'prior'` set for every new session at `demo/main.ts:490`.

**Defect.** A session's `focalSource` is `'prior'` until its first pose
event. `restartNow` keeps the focal length only when the old session's
source is not `'prior'`. A session that was started from the measured focal
length (`intrinsics: k`) but has not produced a pose yet (its camera is
still opening) therefore counts as "prior", and the next tracker gets
`restore?.intrinsics` instead: the calibration saved before the page
loaded, or nothing (the 68° prior) when there was none.

**Failure scenario.** Reproduced in headless Chromium with `getUserMedia`
delayed 800 ms (a phone's camera open): Start, wait for the estimate
(`src: estimated`), turn ROI off, 600 ms later turn the gyro off. The
saved recording's frames after the last restart (`fromId` 53) have
`src: "prior"`; the frames before it `"estimated"`. On the Android test
phone the prior is 68° against a measured 59°, so poses are wrong until
the self-calibration finishes again (seconds), and the same happens to
the third tracker on every quick series of changes more than 300 ms
apart. The e2e test cannot see it: the fake camera's prior (474.4 px)
equals its true focal length.

**Suggested fix.** Keep the intrinsics a session was started with
(`o.intrinsics`) on the `Session`, and in `restartNow` use
`old.focalSource !== 'prior' ? old.tracker.intrinsics : (old.startIntrinsics ?? restore?.intrinsics)`;
or set the session's initial `focalSource` to `'provided'` when it was
given intrinsics.

### 2. Medium: settings that are pending (debounce or clip) are recorded and shown as running

`demo/main.ts:331-338` (the hold-only `recorder.addSettings`), and the
readers of `settings` that describe the running tracker: `flagsLine`
(`demo/main.ts:894-896`, the HUD and report `flags` line), the exposure
HUD (`demo/main.ts:1093`, `1108-1110`) and the exposure history test in
the pose listener (`demo/main.ts:541`).

**Defect.** `onPanelChange` writes the new settings into `settings` at
once, but a change that needs a restart only takes effect 300 ms later,
or after a clip is saved (up to 10 s). A hold change in that window adds a
recording entry with `restart: false` that carries the full pending
settings, and the HUD shows the pending switches and exposure as if they
ran.

**Failure scenario.** Reproduced: turn Gravity off and move the hold to
300 ms in the same moment. The saved recording has
`[153, restart: false, gravity: false, hold 300]` and then
`[159, restart: true, gravity: false]`: frames 153 to 158 ran with gravity
on but the recording says off. During a clip the window is up to 10 s:
`pnpm replay` lists the switch change at the wrong frame, the clip script
warns that the settings "changed during the clip" (they did not: the
restart waits for the clip), and if the oldest frame of the 60 s window
falls in that span, `options` (from `firstSettings`) states switches the
tracker never ran. The HUD's `flags` line and `exposure: asking for N ms`
line also show the pending values while the clip records.

**Suggested fix.** Keep the settings the running tracker was made with on
the `Session` (`session.settings`, set in `openSession`), record hold-only
entries as `{ ...session.settings, carryMs: settings.carryMs }`, and let
`flagsLine` and the exposure HUD read `session.settings` (with "pending:
…" in the panel status while a restart waits).

### 3. Low: the still-clip gate passes when the shifted frames do not pair at 50 and 100 ms

`scripts/clip-align.ts:165-175` (review finding 2 of device test 2).

**Defect.** The contrast test compares the best with the cost at ±50 and
±100 ms on the fixed frame set, where an unpaired frame counts the 30 px
cap. Whether a frame pairs at those shifts depends on the frame timing,
not on motion: when the session's frames are 66.7 ms apart (the phone
analyses at 15 fps), `t + 50` and `t + 100` are both more than 16 ms from
any session frame, every frame counts 30 px and the test passes for a
still camera. It works at 30 fps only because 100 ms is three frames.

**Failure scenario.** Synthetic (scratch script, independent 0.05 px
detection noise in session and clip, board still, true shift -323 ms):
30 fps session and clip, or 24 fps: 20 of 20 rejected as intended.
Session analysed at 15 fps, clip at 30 fps: 20 of 20 accepted, at shifts
from -427 to -293 ms (one 15 fps frame either way of the truth), reported
as a match with the motion sensor attached. A real still take on a phone
whose analysis runs at half the camera rate hits this. False rejects on
moving clips were not found: a session that analyses 50 % to 100 % of
the camera frames at 100 to 600 px/s gave -323 ms every time.

**Suggested fix.** Score the contrast only over frames paired at both
shifts (skip, do not cap, an unpaired frame), and require that a minimum
number pair there; or test the shifts one and two session frame
intervals away (the median interval) instead of fixed 50 and 100 ms.

### 4. Low: the panel opened before Start is not placed again when the bar grows

`demo/panel.ts:135-138` and `167-171`.

**Defect.** `place()` runs on open and on `resize` only. Start hides Print
and Start and shows Mode, Copy report, Save recording (and Clip), so the
bar gets taller without a resize.

**Failure scenario.** 375 × 667 with `?clip`, panel opened before Start:
after Start the bar is 165 px tall (three rows) and starts at y 502, the
panel still ends at y 597. The bar's buttons are drawn over the Hold
slider and the second slider's value (screenshot in the probe), so the
hold cannot be dragged until the panel is closed and opened again.

**Suggested fix.** Call `place()` from a `ResizeObserver` on the bar (or
after Start), or position the panel with CSS relative to a variable the
bar sets.

### 5. Low: the panel on small phones and iOS Safari

`demo/panel.ts:170`, `demo/index.html` (`#settings`).

- The height limit uses `50vh`, which on iOS Safari is the large viewport
  (toolbar hidden). With the toolbar shown, the panel's top sits up to
  about half the toolbar height above the visible centre. `dvh` (iOS
  16+) with a `vh` fallback keeps it at the middle.
- The 120 px floor wins on short screens: at 320 × 568 the top is at
  y 279 (centre 284), in landscape 667 × 375 at y 185 (centre 187.5).
  Small, but the floor also means only 120 of the panel's 399 px show,
  and at 375 × 667 with three bar rows only 157 px: every slider is below
  the fold. A two-column layout of the sliders in landscape, or fewer bar
  rows while the panel is open, would help more than the floor.
- `right: 8px` ignores `env(safe-area-inset-right)` in landscape with
  `viewport-fit=cover` (the notch side); use
  `right: max(8px, env(safe-area-inset-right))`.
- Touch targets: toggle rows are 32 px and the range input 28 px high,
  under the 44 px Apple suggests; iOS Safari's range input also moves only
  when the thumb itself is dragged (a tap on the track does nothing), so a
  taller row helps.

### 6. Low: the restart reopens by deviceId, which skips the iOS zoom the first open applied

`demo/main.ts:637-638`.

**Defect.** The restart passes the running track's `deviceId`. With a
requested deviceId, `chooseLens` keeps the track and applies no zoom
(`src/camera/lens.ts` rule 1). On an iPhone whose labels are not English
(no `Back Camera`), the first open stays on the virtual multi-lens device
and applies `zoom: 1`; the restart opens the same virtual device without
it, while starting from the old focal length.

**Failure scenario.** Unverified on a phone: RESEARCH.md says the virtual
device's default was the ultra-wide view before iOS 16.4, so on iOS 17+
the framing is probably the same; if not, the restart changes the lens
under a carried focal length. Android pins `camera N, facing back` and is
not affected.

**Suggested fix.** Reopen the way the first session did: pass
`restore?.camera.deviceId` (undefined when none) instead of the running
track's, so the library's lens rule runs again; or note it in the open
questions next to the iOS permission one.

### 7. Low: the clip script's settings window starts 1 s before the recorder's start

`scripts/clip-to-recording.ts:110-114` and `213`.

**Defect.** The settings in effect "at the clip's start" come from the
first session frame up to 1000 ms before `startAt`, while the clip's
first frame is about 320 ms before it. A restart in that second (a
change, then Clip at once) makes the script use the old switches and
print the "changed during the clip" warning. Hold-only entries (which do
not affect detection) trigger the warning too.

**Suggested fix.** Start the window at `startAt - 500` (or at the aligned
clip start once the shift is known) and warn only for entries whose
`roi`, `quickPan` or deadline differ.

### 8. Low: the doc says Chromium shows that the restart does not prompt again

`docs/improve-progress/device-test-3.md:148-150`.

**Defect.** The e2e project runs with `permissions: ['camera']` and
`--use-fake-ui-for-media-stream`, which accept every prompt without
showing it, so the test cannot observe whether a second prompt would be
asked. That the restart reuses a granted permission is not checked in
Chromium either; only that the camera opens again.

**Suggested fix.** Say "the camera opens again in Chromium (the e2e test
accepts prompts automatically, so a second prompt is not observed)"; keep
open question 1.

### 9. Low: a switch value that doesn't parse turns the switch on

`demo/settings.ts:98-100` and `119-135`; the claim at
`demo/settings.ts:23` and `device-test-3.md:32`.

**Defect.** `flagOn` treats every value except `0`, `off`, `false`, `no`
as on, so `?plain&gyro=abc` or `?roi=maybe` turns the switch on, while the
header and the doc say a value that doesn't parse leaves the preset's.
Numbers are handled as documented.

**Suggested fix.** Accept only empty, `1`, `on`, `true`, `yes` (and a
number for `quickpan`/`gyro`) as on, and ignore anything else; or change
the docs to "any other value turns it on".

### 10. Nits

- `demo/main.ts:705`: on the inline path Save sets `roi`/`quickPan` to
  false on `rec.settings`, whose objects are the recorder's own (the
  window is a shallow `slice`), so the recorder's stored entries change
  too. Harmless while the worker kind stays the same, wrong after a
  restart that brings the module worker back. Copy the entries in
  `settingsInWindow` (`.map((x) => ({ ...x }))`).
- `demo/main.ts:916-920`: two doc comments on `recordingContext`; the
  first is the old one.
- A hold change's `fromId` is the next frame to be grabbed, but frames
  already in flight are drawn with the new hold, and the values passed
  while the slider moves are drawn but not recorded; a replay can differ
  on one or two frames around a hold change. Worth a line in the
  `RecordedSettings` comment.
- Toggling a switch off and on again within 300 ms still restarts
  (`needsRestart` compares with the pending settings, not the running
  ones); fixing finding 2 with `session.settings` also fixes this.

## What I checked and found fine

- **Precedence and parsing** (`demo/settings.ts`): the later of `?plain`
  and `?fast` wins, `?fast=0`/`?plain=0` are ignored, explicit flags go on
  top, `?quickpan=20`/`?gyro=120` set the numbers only when on and above
  1 ms, `?exposure=0|off|auto` give automatic, negative or non-numeric
  exposure and carry keep the preset, `?carry=0` is kept. `writeSettings`
  produces the shortest query and reads back to the same settings for
  every combination the tests and I tried (plain with switches on,
  recommended with exposure auto, deadlines and carries kept for an off
  switch dropped); `debug`, `outline`, `bg`, `inline`, `clip` stay.
  `sameSettings`, `presetMatching` and `needsRestart` compare the
  effective values, so a number kept for an off switch changes nothing.
- **Restart mechanics**: one animation loop for the whole page (the
  session is swapped, the loop skips a null one); the old tracker's pose
  and camera-frame callbacks return once it is not current, its
  `requestVideoFrameCallback` loop ends, its MatarThree is disposed and
  `tracker.stop()` stops the camera stream and terminates the worker
  (`src/tracker/tracker.ts`). A stop during `start()` stops the stream
  that arrives later and emits no error (`live(gen)`), so quick changes
  do not leak cameras or workers. Frame IDs keep growing across restarts
  (`idBase + lastId`), and the old tracker's late poses are dropped, so
  IDs never repeat. Restart while a clip records waits for it, and a clip
  cannot start on a tracker that has no stream yet. The exposure cap is
  given to each new tracker (`camera.maxExposureMs`), so it is applied to
  the new track.
- **Recording and replay**: `settingsInWindow` keeps the entry the oldest
  frame ran under; `settingsFor` and `settingsChanges` pick entries by
  `fromId`; the replay starts a new pipeline, filter, ring and display at
  every restart entry, also when a hold-only entry shares its `fromId`
  (all entries up to the frame are walked). Old recordings without
  `settings` read and replay as before (`holdAt` falls back to
  `options.carryMs`, no changes listed). The e2e replay across a restart
  matches the recorded poses within 0.05 mm.
- **Clip script**: frame times from `best_effort_timestamp_time` with
  placeholders, the ffprobe/decoder count check, `decimate` in `options`
  and `page`, the motion sensor left out on a rejected match, the
  "assumed to be the only clip" note, the fixed-set second pass and the
  tolerance run. The 1 px gate rejects the wrong pairing and passes the
  real ones (0.043 and 0.057 px in the doc). The inline session forces ROI
  and quick pan off.
- **Per-frame cost**: the render loop reads `holdMs` and the current
  session; `panel.setModuleWorker` returns at once when unchanged; no DOM
  work per frame beyond the existing 5 Hz HUD.
- **CLAUDE.md**: no em dash, U+2015 or HTML mdash entity in any added
  line or changed file (checked with a Unicode scan). `src/` is untouched
  (`git diff --stat 60b2a39 111f52b -- src` is empty), so no library
  code gained browser globals; `demo/settings.ts` has no DOM and is
  imported by Node tests. No network use was added (the e2e privacy check
  passes). `git show --stat` of each commit lists only code, tests and the
  doc: no clip, recording or attachment path; the doc names the
  attachments folder without a path.
- **Checks** (Windows, Node 24, in the worktree):
  `npx tsc --noEmit -p .` clean; `npx eslint .` clean; `npx vitest run`
  515 of 515 passed in 43 files (171 s); `npx playwright test` (both
  projects, Vite started with `npx` since `pnpm` is not on PATH, fake
  video rendered with `npx tsx scripts/make-fake-video.ts`) 19 of 19
  passed in 1.5 min, including the panel test.
