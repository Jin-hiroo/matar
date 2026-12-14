# Android device test 2: the blinking cube

Work started at `df788f0` on improve/2026-12. The private recordings and
clips stay outside git; derived files went to the git-ignored `tests/out/`
and the scratch analysis scripts were not committed. The phone is the same
as in [device test 1](device-test-1.md): Android 10, Chrome 159, back
camera, 720 × 1280 portrait, 30 fps, f ≈ 1132 to 1145 px.

| Name    | Page                  | Exposure     | Frames | Lost       | Clip               |
| ------- | --------------------- | ------------ | ------ | ---------- | ------------------ |
| A       | `/?fast&clip`         | 10 ms (auto) | 1,064  | 171 (16 %) | 295 frames, 10.0 s |
| B       | `/?gyro&gravity&clip` | 10 ms (auto) | 477    | 108 (23 %) | 298 frames, 10.0 s |
| Earlier | `/?fast`              | 20 ms (auto) | 751    | 262 (35 %) | none               |
| Test 1  | `/?fast`              | 20 ms (auto) | 1,756  | 219 (12 %) | none               |

`/?fast` is ROI, quickPan, gyro and gravity on; B has ROI and quickPan off.
ISO 250 in all four. In every lost frame of every session the detector
decoded zero tags.

The maintainer's report: the cube blinks too often, dropping for 0.2 to
0.5 s many times, also while the phone moves slowly. The suspect was the
ROI path, quickPan or the decimation state returning zero decodes where a
full scan would decode.

## Summary

- **Neither ROI nor quickPan nor decimation causes the losses.** Each clip
  through the real pipeline loses exactly the same frames with ROI and
  quickPan on, either one, or both off (41 of 295 in A, 68 of 298 in B).
  The clips reproduce the phone's losses frame for frame: 41 of A's 42
  phone losses in the clip window and 66 of B's 69.
- **Every loss is motion blur** of about 2 to 3 tag cells. The fit rate
  falls from 95 % at 0.5 to 1 cell of blur to 20 % at 1.5 to 2 cells.
  Dumped frames show it plainly (horizontal smear across whole tags).
- **The "slow" losses are a timing artefact.** Read at the frame's display
  time, the gyro shows the phone about 85 ms in the future (the camera
  pipeline is that much slower than the sensor; device test 1 measured the
  same). Read 85 ms earlier, A and B have **no loss under 50 °/s** (0 of 225
  and 0 of 317 frames in A; 0 of 84 and 0 of 114 in B), and every clip loss
  is at 66 °/s or more. In the earlier 20 ms session the slow losses are
  real but the image still moved 740 to 1,800 px/s across them: the phone
  moved sideways or the sheet moved, which the gyro does not see.
- **quickPan never recovers a real blurred frame.** Its prediction is
  dropped before the loss (the last fit had over 1.5 px rms or under six
  tags), and where it does run, the outline search matches no tag, even
  with every gate and blur limit relaxed.
- **What would help:** a shorter exposure (cuts the blur where it is made)
  and a longer visual hold in the demo (150 ms instead of 80 ms removes
  about 90 % of the blinks). Both are the maintainer's choice: see the
  questions.
- **Changed:** `scripts/clip-to-recording.ts` now uses the session's ROI
  and quickPan switches (it ignored them, so every clip ran with both off),
  takes `--roi`, `--quickpan` and `--decimate`, finds the clip in a session
  whose clip file was renamed, and puts the clip on the session's clock by
  matching tag corners (the recorder's start time was 320 ms off). No
  library code changed.

## 1. The clips through each configuration

`FrameProcessor` with the real stages, the session's intrinsics and board,
autoFocal on, frame times from the clip's presentation times (no motion
sensor given, so no gyro hints). Per frame: decodes, pose, whether the ROI
search returned tags, whether a full scan ran and at which decimation,
whether quickPan produced a pose. Detect time is on this PC, not the phone.

Clip A (295 frames):

| Configuration    | Lost | ROI hits | Full scans (×2) | quickPan poses | Detect ms median / p95 |
| ---------------- | ---- | -------- | --------------- | -------------- | ---------------------- |
| ROI + quickPan   | 41   | 139      | 156 (108)       | 0              | 4.79 / 17.39           |
| ROI              | 41   | 139      | 156 (108)       | 0              | 4.53 / 14.40           |
| quickPan         | 41   | 0        | 295 (241)       | 0              | 8.52 / 16.05           |
| both off         | 41   | 0        | 295 (241)       | 0              | 8.29 / 16.13           |
| off, decimate 1  | 43   | 0        | 295 (0)         | 0              | 12.45 / 21.48          |
| off, decimate 2  | 41   | 0        | 295 (295)       | 0              | 7.56 / 12.05           |
| ROI + qP, dec. 1 | 43   | 139      | 156 (0)         | 0              | 9.85 / 17.22           |

Clip B (298 frames):

| Configuration      | Lost | ROI hits | Full scans (×2) | quickPan poses | Detect ms median / p95 |
| ------------------ | ---- | -------- | --------------- | -------------- | ---------------------- |
| ROI + quickPan     | 68   | 81       | 217 (136)       | 0              | 8.12 / 14.88           |
| ROI                | 68   | 81       | 217 (136)       | 0              | 8.02 / 15.85           |
| quickPan           | 68   | 0        | 298 (212)       | 0              | 8.58 / 18.53           |
| both off (session) | 68   | 0        | 298 (212)       | 0              | 8.21 / 15.69           |
| off, decimate 1    | 72   | 0        | 298 (0)         | 0              | 12.13 / 19.13          |
| off, decimate 2    | 63   | 0        | 298 (298)       | 0              | 7.53 / 12.31           |
| ROI + qP, dec. 1   | 72   | 81       | 217 (0)         | 0              | 10.29 / 20.05          |

The lost sets are identical, not just their counts, across the four
switch combinations. A fresh detector at fixed ×1 or ×2 on each lost
frame of "both off" decodes a tag in 0 of 41 (A) and 2 or 5 of 68 (B).

Why ROI cannot cause a zero-decode frame: `Regions.detect` returns either
at least six decoded tags or null, and null makes `FrameProcessor` run the
full detector on the same image (`process.ts`, `decoded ?? detector.detect`).
Backoff and refresh only skip the ROI attempt, never the full scan. The one
shared state is auto decimation (`rememberForAuto`), and the table shows it
changes nothing here.

Decimation: fixed ×2 recovers 5 of B's 68 (all second or later frames of a
loss, where auto had switched to ×1 after an empty frame) and none of A's.
Fixed ×1 loses 2 (A) and 6 (B) more frames, recovering 2 in B (first
frames of a loss, where auto used ×2). Small, mixed, and on one clip: see
the questions.

### Alignment with the phone

The clip frames were matched to the session's frames by tag corners: one
constant shift for each clip gives a mean corner difference of 0.08 px (A,
246 frames) and 0.06 px (B, 213 frames). The shift is the same in both
sessions: the first clip frame was shown about 320 ms before the
recorder's start time. In the clip window:

| Clip | Lost on both | Phone only | Clip only | Tracked on both |
| ---- | ------------ | ---------- | --------- | --------------- |
| A    | 41           | 1          | 0         | 253             |
| B    | 66           | 3          | 2         | 227             |

The clip is the camera picture after the phone's H.264 encoder, so edges
are softer than what the tracker saw (a still tag edge rises over 3 px,
10 to 90 %, in the clip; the phone's own frames were not saved). Here that
limits little: the losses come at 16 to 20 px of blur, and the clip and
the phone disagree on only 1 and 5 frames at the threshold. The clip cannot show what the phone's own gray conversion or
timing did differently on those few frames.

## 2. Causes

### Gyro timing behind the "slow" losses

Correlation of the gyro rate magnitude with the fitted turn rate, by how
long before the frame's display time the sensor is read:

| Session | 0 ms  | 30 ms | 50 ms | 70 ms | 85 ms | 100 ms | 150 ms |
| ------- | ----- | ----- | ----- | ----- | ----- | ------ | ------ |
| A       | 0.135 | 0.206 | 0.342 | 0.498 | 0.501 | 0.432  | 0.222  |
| B       | 0.182 | 0.135 | 0.202 | 0.378 | 0.400 | 0.335  | 0.245  |
| Earlier | 0.329 | 0.365 | 0.394 | 0.418 | 0.393 | 0.375  | 0.354  |
| Test 1  | 0.235 | 0.309 | 0.470 | 0.636 | 0.675 | 0.614  | 0.287  |

Lost / all frames by gyro rate (°/s, mean over ±17 ms), read at the
display time and 85 ms before it:

| Session | Read at | 0–20   | 20–50  | 50–100  | 100–200 | ≥ 200 |
| ------- | ------- | ------ | ------ | ------- | ------- | ----- |
| A       | 0 ms    | 3/226  | 38/313 | 71/274  | 58/232  | 0/14  |
| A       | 85 ms   | 0/225  | 0/317  | 9/271   | 147/229 | 14/15 |
| B       | 0 ms    | 2/84   | 20/105 | 30/135  | 45/117  | 10/34 |
| B       | 85 ms   | 0/84   | 0/114  | 8/130   | 70/113  | 28/33 |
| Earlier | 0 ms    | 37/147 | 94/291 | 90/245  | 41/66   | 0/0   |
| Earlier | 85 ms   | 27/137 | 61/298 | 111/249 | 63/67   | 0/0   |
| Test 1  | 85 ms   | 0/407  | 0/483  | 8/418   | 175/375 | 36/42 |

A and B at matched rates (85 ms): no losses below 50 °/s in either, 3 %
and 6 % at 50 to 100 °/s, 64 % and 62 % at 100 to 200 °/s. B (ROI and
quickPan off) is no better than A at any rate; it lost more overall
because it moved faster (lost-frame median 168 against 144 °/s).

The phone shakes back and forth, so at a turnaround the gyro read at the
display time is low while the picture, about 85 ms older, is still smeared.
Every clip loss reads 66 °/s or more at 85 ms; some read 14 to 30 °/s at
0 ms (A frame 123: 14 °/s at 0 ms, 223 °/s at 85 ms).

The earlier 20 ms session is different: its slow losses stay slow at
85 ms (27 of 137 frames under 20 °/s) and the gyro matches the fits poorly
at any lag (0.42 at best). The image speed across those runs, from the
fit before to the fit after, was 740 to 1,800 px/s (for example 970 px/s
across a run read at 9 °/s): 15 to 36 px of blur at 20 ms over 7.7 px
cells. The picture moved without the phone turning, so the phone moved
sideways or the sheet moved. No clip exists for it, so this rests on the
corners alone.

### Blur

Fit rate by blur in tag cells, from image speed (tracked frames: shared
corners against the previous frame; lost frames: across the whole loss
run), times the exposure, over the median cell size (outer black square
side / 8):

| Session (exposure, cell) | 0–0.5   | 0.5–1   | 1–1.5   | 1.5–2 | 2–3    | 3–4   |
| ------------------------ | ------- | ------- | ------- | ----- | ------ | ----- |
| A (10 ms, 8.5 px)        | 611/612 | 135/142 | 42/79   | 17/84 | 5/59   | 2/2   |
| B (10 ms, 8.6 px)        | 223/231 | 65/68   | 22/28   | 11/29 | 2/52   | 1/19  |
| Earlier (20 ms, 7.9 px)  | 84/84   | 172/172 | 95/95   | 55/66 | 38/131 | 2/82  |
| Test 1 (20 ms, 10.1 px)  | 694/696 | 348/349 | 191/199 | 71/84 | 89/155 | 28/98 |

Lost-frame blur medians: 16.1 px (A), 19.7 px (B), 25.1 px (earlier),
33.5 px (test 1). Across a loss the measured speed is a lower bound (a
turn back in between does not show), and in the 20 ms sessions 78 and 35
lost frames share no tag with the frames either side and are left out,
the fastest ones. So the 20 ms rows look better than they are, and the
sessions should not be compared with each other on this table; within A
and B the threshold is about 1 to 1.5 cells.

Is the exposure really 10 ms? The 10 to 90 % width of tag edges moving
along their normal in the clips: 3 px still, 6 to 7 px at 600 to 1,000 px/s,
9 px at 1,000 to 1,500 px/s and 15 px at 1,500 to 2,000 px/s. A box blur
of length L adds 0.8 L, which puts the exposure at about 6 to 9 ms: close
to the reported 10 ms, not double.

Frames: A 121, 122, 123, 125 and B 49, 50, 52 (the slowest losses by the
gyro read at the display time) were dumped as PNG. The lost frames show
the whole board smeared sideways by roughly two to three cells; the frames
two later are sharp. Nothing else was seen: no glare on the tags, no
focus hunt in the dumped frames (the frames after each loss are sharp), no
exposure change (one reading through each session; brightness median 154,
5th to 95th percentile 146 to 161 in A), the board fully in view. The tags
are about 68 px across (8.5 px cells), smaller than in test 1 (88 px).

Classification of the lost frames:

| Cause                                 | A clip | B clip | Earlier session                        |
| ------------------------------------- | ------ | ------ | -------------------------------------- |
| Motion blur from turning (≥ 66 °/s)   | 41/41  | 68/68  | 174/262 at ≥ 50 °/s                    |
| Blur from sideways motion (gyro slow) | 0      | 0      | 88/262 under 50 °/s, from corners only |
| Glare, focus, exposure, out of view   | 0      | 0      | cannot be seen without pixels          |

### quickPan on real blur

Instrumented `Regions.outlines` on both clips (ROI and quickPan on,
deadline off):

| Why no outline pose         | A   | B   |
| --------------------------- | --- | --- |
| no prediction (reset)       | 37  | 62  |
| turn gate (under 57 °/s)    | 4   | 6   |
| outline search ran, no pose | 0   | 0   |

The prediction resets when a fit has under six tags or over 1.5 px rms
(`Regions.remember`), which is what the slightly smeared frames just
before a loss look like (for example 15 tags at 1.83 px), and on every
lost frame, so only the first frame of a run can be tried. With the rms
gate at 1,000 px and the turn gate off, 12 (A) and 11 (B) frames reached
the outline search and none matched: the first four sampleable tags all
failed, so the search gave up. Widening the search too (reach 22 to
40 px, stretch limit 13 to 25 px, side offset 8 to 16 px) still gave 0.
The search was built for the synthetic 132 °/s pan; the real smear here
is larger and the constant-velocity prediction meets a phone that is
turning back. Making it work would be a new algorithm, not a gate change,
so nothing in quickPan was changed.

## 3. What would reduce the blinking

### Shorter exposure

The losses happen at 16 to 20 px of blur at 10 ms. At 4 ms the same
speeds give 6.4 to 7.9 px, 0.75 to 0.9 cells, where A and B track 95 %
and 96 % of frames; at 6 ms, 9.7 to 11.8 px (1.1 to 1.4 cells, 53 to 79 %).
These are lower bounds for the speed, so the real gain is smaller. The
demo already has `?exposure=` (device test 1); neither A nor B used it.

### A longer visual hold

Loss runs in A: 72 (10 of one frame, 37 of two, 16 of three, 6 of four,
3 of five), last pose to next pose median 100 ms, p90 167 ms, at most
200 ms. B: 43 runs, median 100, p90 167, at most 267 ms. The demo hides
content 80 ms into a carry (`carryMs` 80), so most two-frame losses blink.
Replay with the gyro on (approximate: sensor arrival times):

| Hold   | A hidden frames / blinks | A return jump median / p90 | B hidden / blinks | B return jump median / p90 |
| ------ | ------------------------ | -------------------------- | ----------------- | -------------------------- |
| 80 ms  | 48 / 34                  | 4.5° / 9.2°, 22 / 56 mm    | 36 / 25           | 5.2° / 13.3°, 19 / 72 mm   |
| 150 ms | 4 / 4                    | 5.9° / 11.9°, 24 / 67 mm   | 4 / 2             | 5.9° / 16.4°, 24 / 85 mm   |
| 250 ms | 2 / 2                    | 6.1° / 15.2°, 24 / 76 mm   | 1 / 1             | 6.5° / 16.4°, 24 / 85 mm   |

With the gyro off the return jumps are about twice as large (median 10.9°
in A at 150 ms). The recorded sessions had 34 (A) and 26 (B) hide events,
matching the 80 ms row. The jump is the carried camera against the first
fit after the loss, so it includes real motion between the two frames.

## Changes

- `scripts/clip-to-recording.ts`:
  - The session's `roi`, `quickPan` and `quickPanDeadlineMs` are passed to
    the `FrameProcessor` and written into the recording; before, every
    clip ran with both off whatever the session used, so it could not
    show ROI or quickPan behaviour at all.
  - `--roi on|off`, `--quickpan on|off`, `--decimate 1|2|auto` override
    them, for A/B runs.
  - A session with one clip is used for a clip file that was renamed
    (attachments and downloads rename files); before, the times started
    at 0 and the motion sensor was dropped.
  - The clip is moved onto the session's display clock by matching tag
    corners (±1 s in 2 ms steps, the middle of the best run). Without it
    the gyro lined up 320 ms wrong and the replay's turn-rate table showed
    85 % fits at 0 to 20 °/s for B; with it, 100 % (A and B), as on the
    phone.
- No library code changed, so all-off replay is identical to `df788f0` by
  construction, and the worker size is unchanged.

Both clips through the fixed script reproduce the scratch runs: A 254 of
295 frames with a pose (ROI, quickPan on), B 230 of 298 (both off); the
frames move −323 and −320 ms.

## Verification

- Only `scripts/clip-to-recording.ts` and this note changed. No code under
  `src/`, `demo/` or `tests/` changed, so the all-off replay equals
  `df788f0` frame for frame by construction, and no bench or replay timing
  was needed. The detect medians in section 1 compare the configurations
  only (this PC, not the phone).
- `npx vitest run`: 496 tests in 41 files passed.
- `npx tsc --noEmit -p .` clean, `npx eslint .` clean, Prettier clean on
  both changed files.
- Size (`npx size-limit` after the build): worker **29.88 / 30 kB**
  (unchanged), core plus worker 45.58 / 50 kB, three 3.24 / 8 kB.
- Playwright not run: the demo did not change.

## Resuming

The scratch scripts (per-configuration runs with instrumented detector
calls, clock alignment, lag and blur tables, quickPan gate tally, edge
widths, display hold replay) are not in git. To redo section 1 without
them: `pnpm clip <clip> --recording <session> [--roi off] [--quickpan off]
[--decimate 1|2]` for each configuration, then `pnpm replay` on each
output; the per-run blur and turn rate lines of the replay give section 2.

## Questions for the maintainer

1. **Exposure in `?fast`.** Every loss in A and B is 16 to 20 px of blur
   at the camera's own 10 ms. A 4 ms cap would bring the median loss under
   one cell (95 % fit rate there in these sessions). Should `?fast` set
   `exposure=4` (or 6) by default, or should the next test run
   `/?fast&exposure=4&clip` and `/?fast&exposure=6&clip` first? Shorter
   exposure raises ISO (noise) and can flicker under mains light.
2. **Demo hold.** Raising the demo's hide limit from 80 to 150 ms (the
   library's carry limit) removes 30 of 34 blinks in A and 23 of 25 in B,
   for a median 5.9° jump when tracking returns (4.5 to 5.2° now). Should
   `carryMs` default to 150?
3. **Decimation after an empty frame.** Fixed ×2 kept 5 more of B's 68
   lost frames (later frames of a loss, where auto drops to ×1) and none
   of A's. Worth trying ×2 on every other empty frame, or not worth a
   default change on this evidence?
4. **quickPan.** It recovered nothing on real blur. Keep it in `?fast`
   (it costs nothing measurable when it does not run), or drop it from
   `?fast` until it is redesigned for 2 to 3 cells of smear?
5. **Next clip.** A take holding the phone still while sliding the sheet,
   and one moving the phone sideways without turning, would test the
   translation explanation for the earlier session's slow losses.
