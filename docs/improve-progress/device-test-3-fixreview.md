# Review: the device test 3 review fixes

Progress (for resuming): done. Diff read, checks run, clips replayed, e2e
probes run, findings written.

Reviewed `git diff 111f52b 0e6ab37` (commits `41a487a` to `0e6ab37`): the
fixes for `device-test-3-review.md` (findings 1 to 10) and the later
`0e6ab37` (a carried focal length only on the camera it was measured on).
Review only; no code changed. Probes ran from a scratch folder outside the
repo against the worktree's demo (the Vite server on port 5180 serving this
worktree, Chromium with the fake camera) and wrote nothing into the repo.
The maintainer's clips and recordings were read in place and not copied.

Verdict: both medium findings are fixed, also under conditions harder than
the worker's e2e tests (a chain of four restarts, a restart whose camera
fails). The clip gate gives the expected result on the maintainer's clips
and holds when the session is thinned to 15 or 10 fps. No new high or
medium problem. One low problem: with the floor removed, the settings
panel shows less than one row on a phone in landscape with the browser's
toolbar showing.

## Findings

### 1. Low: on short screens the panel is a sliver

`demo/panel.ts:176-181` (`place()`), with the bar's height after Start.

**Defect.** The fix for finding 5 removed the 120 px floor, so the panel's
height is `50dvh - bar - 12px` with nothing below it. After Start the bar
has one to three rows (66 px at 667 px wide, 115 px at 568, 165 px at 320 to
375 px wide), which leaves little or nothing of the lower half.

**Failure scenario.** Measured after Start with `?clip`, panel opened
before Start (scratch probe, same steps as the new e2e test):

| viewport | bar | panel height | content |
| --- | --- | --- | --- |
| 667 × 320 (iPhone SE 2/3 landscape, Safari toolbar shown) | 66 px | 82 px | 259 px |
| 844 × 340 (a 6.1" iPhone landscape, toolbar shown) | 66 px | 92 px | 259 px |
| 568 × 320 | 115 px | 33 px | 259 px |
| 375 × 553 (iPhone SE portrait, toolbars shown) | 165 px | 99.5 px | 407 px |
| 320 × 480 | 165 px | 63 px | 414 px |

At 82 px the head and under one 44 px row show; at 33 px not even the
head. Everything is reachable by scrolling inside the panel, so nothing is
lost, but a slider has to be found by scrolling a two-row window, and on
iOS the range input moves only by its thumb. The new e2e test checks the
panel's position and the row heights, not how much of it shows, so it
passes at 667 × 375, where the panel is about 110 px (computed from the bar).

**Suggested fix.** Let the panel go above the middle when the lower half
is too short: a floor of about three rows, for example
`max(min(150px, 100dvh - bar - 16px), 50dvh - bar - 12px)`; or hide Mode,
Copy report and Save recording while the panel is open, so the bar is one
row; or, in landscape, put the panel at the top right, where it covers the
camera picture's edge rather than the board in the middle. Add the visible
height (for example at least 130 px) to the e2e test.

### 2. Nits

- `docs/improve-progress/device-test-3.md`, last section: "Checks after
  the fixes" still says "(to be filled in)". Several lines added in the
  same doc are not wrapped (lines with "review finding 9", "started from,
  review finding 1", "in it (review finding 2)").
- `scripts/clip-align.ts:187`: `frames.at(-1)!` has no comment of its own
  (the one on the line above covers `frames[0]!`);
  `scripts/clip-to-recording.ts:213-214`: the `!` on `clip!` has its
  comment on the next line. CLAUDE.md asks for the comment with the `!`.
- `demo/main.ts:694-695`: while a restart from the prior (another camera
  opened, `restartFresh`) waits for a clip, the status says "restarting
  the tracker from the prior" without saying it waits for the clip, unlike
  `pendingText`.
- `demo/settings.ts:113-116`: `flagOrNumber` uses `Number(v)`, so
  `?gyro=0x10` or `?quickpan=1e1` turns the switch on (and sets 16 or
  10 ms). Harmless; a `/^\d+(\.\d+)?$/` test would match the docs exactly.

## Earlier findings: verified

1. **Second restart before the first pose (medium): fixed.**
   `demo/restart.ts:49-57`: a session's `focalSource` is null until its
   first pose or intrinsics event, and then `nextIntrinsics` returns what
   it was started from. The intrinsics event only ever carries
   `'estimated'` (the worker posts no other, `src/worker/process.ts`), so
   no early event can turn a carried focal length back into the prior.
   Reproduced the review's case and two harder ones in Chromium with
   `?fov=60` (prior 554 px, true 474.4 px):
   - `getUserMedia` delayed 800 ms, four changes 600 ms apart (ROI off,
     Gyro off, Gravity off, ROI on): four restarts, three trackers stopped
     before their first pose, and the last tracker's 28 frames are all
     `provided` or `estimated` at 474.9 px.
   - the restarted tracker's `getUserMedia` rejected once
     (`NotReadableError`): the panel says "restart failed: see the HUD";
     the next change restarts from the carried focal length (474.7 to
     474.9 px, no `prior` frame).
2. **Pending settings recorded and shown as running (medium): fixed.**
   The `Session` keeps the settings, preset and debug flag it was made
   with; the hold entry (`demo/main.ts:363-372`) records the running
   switches with the new hold; `flagsLine`, `exposureNote`, the exposure
   HUD line and the exposure history in the pose listener read the running
   values (`runningSettings()` or the session's `made`). No other reader
   of `settings` describes the running tracker (the rest are the URL, the
   history line and the panel, which should show what was asked for).
   `needsRestartFrom` compares with the running tracker, so a switch
   turned back cancels the restart, also one waiting for a clip
   (`scheduleRestart(false)` clears `restartAfterClip`). The worker's e2e
   test covers the clip case and the one-task gravity plus hold case.
3. **Still-clip gate at 15 fps (low): fixed.** Shifts rounded up to whole
   median session intervals over the clip, and only frames paired at both
   the best and the shift count (at least 20). On the maintainer's clips
   (scratch script calling `clockShift` on the script's output against the
   session): full session 0 ms (0.043 and 0.057 px); every 2nd session
   frame −3 and −1 ms; every 3rd 4 and −1 ms; 75 % kept −3 and −1 ms; the
   clip made still (every frame given one frame's corners, session too) is
   rejected, also with the session at half rate.
4. **Panel not placed again when the bar grows (low): fixed.** A
   `ResizeObserver` on the bar; `place()` writes only the panel's style, so
   it cannot loop.
5. **Small phones and iOS (low): fixed as asked, see finding 1 above.**
   `dvh` after `vh` in two assignments (an unknown unit is ignored, so the
   `vh` value stays); safe-area insets on `right` and the width; 44 px rows,
   sliders and buttons. The landscape grid does not defeat `hidden`
   (`#settings[hidden]` is more specific than the media query's
   `#settings`).
6. **Restart reopens by the running track's deviceId (low): fixed** as the
   worker decided (reopen the way Start did), and `0e6ab37` handles the
   cost: a restart whose camera reports another label than the one the
   carried focal length was measured on is made again from the prior.
   Checked by reading: the label compared is the first pose's
   `stats.camera.label`, after the lens rule's reopen; an unknown label on
   either side does nothing; the fresh restart carries no camera, so it
   cannot loop; `restartFresh` keeps `restartWanted` true, so turning a
   switch back or a clip ending does not drop it; it is consumed in
   `restartNow` before the new session opens. Not checkable with one fake
   camera.
7. **Clip script settings window (low): fixed.** `clipSettings` from
   `CLIP_LEAD_MS` (500 ms) before the recorder's start, checked again on the
   aligned span; the clip is processed again only when the detector
   switches differ, and the warning counts only ROI, quick pan and its
   deadline. Unit tests cover these.
8. **Second-prompt claim (low): fixed** in the Decisions entry and open
   question 1.
9. **Unparsable switch values (low): fixed.** `?gyro=abc`, `?roi=maybe`
   and `?plain=maybe` leave the preset's value; tested.
10. **Nits: fixed.** `settingsInWindow` returns copies (the inline Save no
    longer edits the recorder's entries); the duplicate doc comment is
    gone; the `RecordedSettings` comment covers hold entries and frames in
    flight.

## Restart races checked

- Change during a pending restart: the timer is cleared and set again; the
  restart uses the settings asked for when it fires.
- Change while the new tracker's camera opens: covered by finding 1 above;
  the stopped tracker's stream is stopped when it arrives (library
  `live(gen)`, as the earlier review found) and the probe's state list
  shows each one `stopped`, no error.
- Change before Start finishes its awaits (saved camera lookup):
  `onPanelChange` returns before scheduling (no session yet) and the first
  tracker is made with the settings asked for by then.
- Stop during a restart: the demo has no Stop control; the only stop is
  `restartNow`'s `dispose`, which runs synchronously with the new session
  replacing it, so `session` is never left null after Start.
- Leaks: one timer at a time; every replaced tracker is disposed; the old
  tracker's pose and frame callbacks return once it is not current.

## Clip alignment on the maintainer's clips

`npx tsx scripts/clip-to-recording.ts <clip> --recording <session>`, output
to a scratch folder:

| clip | session | result |
| --- | --- | --- |
| 1 (2026-12-14, 15:52) | 1 | 295 frames, 254 with a pose; −328 ms, 0.043 px over 245 frames, −334 to −322 ms as good |
| 2 (15:55) | 2 | 298 frames, 230 with a pose; −327 ms, 0.057 px over 212 frames, −334 to −320 ms as good |
| 1 | 2 | rejected: 27.24 px at best |
| 2 | 1 | rejected: 27.15 px at best |

As expected. Neither clip was processed again (each starts under the
settings found from 500 ms before the recorder's start), and no "changed
during the clip" warning.

## Checks run (Windows, Node 24, in the worktree)

- `npx tsc --noEmit -p .`: clean.
- `npx eslint demo scripts tests/demo tests/scripts tests/e2e`: clean.
- `npx vitest run tests/demo tests/scripts`: 61 of 61 passed in 6 files.
- e2e: not the suite (the parent runs it); the scratch Playwright probes
  above against the worktree's demo.
- `git diff --stat 111f52b 0e6ab37 -- src`: empty, so no library code and
  no browser globals at module top level changed; `demo/restart.ts` and
  `demo/settings.ts` touch no DOM. No `any` added. A Unicode scan of every
  added line found no U+2014, U+2015 or HTML mdash entity. No clip,
  recording or attachment path is in any commit.
