# Android motion test 1

Work started at `be62a3e` on improve/2026-12. The private December
recording (Android 10, Chrome 158, back camera, 720 × 1280 portrait,
30 fps, 20 ms exposure at ISO 250, f ≈ 1131 px, demo `/?fast`: ROI,
quickPan, gyro, gravity, carry 80 ms, rolling shutter on, raw pose) stays
outside git. It holds 60 s from mid-session and no images, so the detector
cannot be rerun. All numbers below come from it unless a test is named.
Scratch analysis scripts were not committed; `scripts/replay.ts` reproduces
the summaries (`--gyro on --lag 30 --timing` for the motion replay).

The maintainer's report: stable within the stabiliser's range, but under
aggressive shake or sudden moves the cube disappears or lands in the wrong
place. Moving the paper tracks well. Moving the phone the same way does not.

## Baseline

- 1,756 frames at 29.3/s, 1,537 raw fits, 219 frames without a pose in
  90 runs. **All 219 had zero decodes.** Every decode gave a pose. No
  outline-only (quickPan) pose was recorded.
- Drawn: 1,468 own pose, 169 carried (28 of them spike rejections),
  77 hidden, 42 never on screen.
- Timing: the pose event arrives a median 5 ms before the frame's display
  time `t` (rVFC `expectedDisplayTime`), the grab about 14 ms before it.
  Worker time median 9.2 ms, p95 22.8 ms. Display times step by vsync
  (16.7 / 33.4 / 50.1 ms) while capture intervals stay near 33.3 ms, so `t`
  jitters ±16 ms against capture. DeviceMotion arrives at 60 Hz.

## Findings

### (a) Gyro timing

Fit: rotate each fit by the integrated gyro over `[t₁ − L, t₂ − L]` on the
sensor arrival clock (the recorder's `performance.now()`) and compare with
the next fit. RMS rotation error, one-frame pairs with at least two tags:

| Segment                   | Hold  | L = 0 | L = 30 ms | Best           |
| ------------------------- | ----- | ----- | --------- | -------------- |
| 0–23 s                    | 1.07° | 2.08° | 1.64°     | 0.98° at 82 ms |
| 23–41 s, phone moves      | 1.67° | 1.91° | 1.63°     | 1.12° at 92 ms |
| 42–60 s, aggressive shake | 1.31° | 4.59° | 3.74°     | 2.24° at 80 ms |

Per-axis rate cross-correlation peaks at 92–120 ms (r 0.75–0.87). The
same fit on the capture-interval clock (`dt`) instead of `t` gives the same
lag, so vsync jitter is not the cause. **The sensor lines up 80–90 ms
before the display time.** Gyro integrated at the display time is worse
than not turning at all.

The phone did not integrate at the display time: replaying with the
display-time fallback (`captureLagMs` 0) reproduces the recorded carries
only to a median 2.0° (p90 10°); a 40 ms lag gets closest (median 0.8°).
So Chrome most likely supplied an rVFC `captureTime` 30–40 ms before
display, and the carries read the sensor about 50 ms later than where it
matches the image. Splitting 80–90 ms into camera latency (capture to
display) and sensor delay (motion to event) needs `captureTime` and the
event `timeStamp`, which this recording lacks. The demo now records both.

### (a2) The sheet moved with the phone

Per second, gyro and fitted turn rates agree (correlation about 0.9,
similar size) from 23 to 41 s. From 42 s on the gyro reads 80–157 °/s RMS
while the fits turn 12–80 °/s relative to the sheet, for example 83 against
12 °/s at 50 s with no losses. The sheet was moving with the phone. A
sensor carry assumes a still sheet and rotates the cube by the whole
phone turn: this is the "wrong position" when "the phone moves the same as
the sheet". No sensor timing fixes it; only a gain can.

### (b) Ablations

Masked replay: hide every 12th decoded frame (or run of three), replay
with the display-time fallback and compare the drawn camera with the
hidden fit. Mean / p90 rotation error. "Head" is `be62a3e`, "new" this
change, carry limit 150 ms.

| Gap      | Segment | Hold         | Head, L 0     | Head, L 30    | New          |
| -------- | ------- | ------------ | ------------- | ------------- | ------------ |
| 1 frame  | 0–23 s  | 0.97 / 2.13° | 1.28 / 2.89°  | 1.24 / 3.05°  | 0.97 / 1.85° |
| 1 frame  | 23–41 s | 0.80 / 1.81° | 1.39 / 2.44°  | 1.25 / 2.25°  | 0.92 / 1.67° |
| 1 frame  | 42–60 s | 2.60 / 7.18° | 3.28 / 6.86°  | 3.44 / 6.84°  | 2.52 / 5.79° |
| 3 frames | 0–23 s  | 1.98 / 5.56° | 2.67 / 7.12°  | 2.46 / 6.62°  | 1.67 / 3.90° |
| 3 frames | 23–41 s | 2.07 / 4.65° | 3.09 / 5.90°  | 2.71 / 5.01°  | 1.86 / 3.21° |
| 3 frames | 42–60 s | 3.80 / 8.35° | 5.95 / 10.66° | 6.08 / 10.22° | 3.65 / 7.12° |

Real losses, where carries are actually seen: also hide the first decoded
frame after each of the 90 loss runs (carry limit 250 ms) and compare the
carry there with its fit. Mean rotation error (n with a carry):

| Segment      | Hold       | Head, L 0  | Head, L 30 | New   |
| ------------ | ---------- | ---------- | ---------- | ----- |
| 0–23 s (16)  | 21.7°      | 19.0°      | 14.0°      | 13.6° |
| 23–41 s (4)  | 9.9°       | 6.3°       | 5.5°       | 4.3°  |
| 42–60 s (54) | 13.9° (55) | 12.7° (41) | 8.9°       | 8.6°  |

These turns are large (losses last 100–180 ms at 150–300 °/s), so even
the best carry is several degrees off. Head with L 0 lost coverage on 13
more returns in the shake. Return snaps (last carried draw against the
first fit, carry 80 ms as recorded) follow the same order but mix in real
motion between the two frames.

Sensor and detector switches cannot change the 219 losses in replay:
every one had zero decodes, and the replay injects recorded corners (no
pixels for ROI or quickPan). Gravity only breaks single-tag ties; no
single-tag ambiguity was recorded.

### (c) Blur

Fits by gyro rate (from the replay summary; blur f·ω·20 ms):
0–20 °/s 100 % (≈ 3 px), 20–50 °/s 100 % (≈ 13 px), 50–100 °/s 96 %
(≈ 29 px), 100–200 °/s 56 % (≈ 56 px), over 200 °/s 18 % (≈ 88 px). In
the shake the sensor overstates image motion (the sheet moved too), so the
image speed across each loss, from the fits before and after, is the
better measure: median 1,856 px/s (p10–p90 1,205–3,194), **37 px of blur
at 20 ms (24–64 px)**. Decoded tags are a median 88 px across (p10–p90
72–120), about 11 px per tag36h11 cell. Losses start when blur passes
roughly 2–3 cells. At 4 ms the median loss would blur 7 px; 86 % of loss
speeds stay under 12 px at 4 ms, 57 % at 6 ms, 29 % at 8 ms, 10 % at
10 ms.

### (d) Rolling shutter under rotation

The readout estimate wandered from (−8.8, −0.8) to (−2.5, −5.5) ms along
(x, y). With the 90 ms gyro as reference, fit-to-fit turns agreed equally
with and without the correction: 0.930° / 0.926° RMS from 23 to 41 s,
1.974° / 1.949° above 60 °/s. The correction neither helps nor hurts the
rotation here; its effect on corners in blurred frames needs images.

### (e) What the recording cannot show

- Whether Chrome sent `captureTime`, and its offset from exposure. Fixed
  in the demo for the next test.
- Electronic stabilisation (EIS): any crop or warp of the camera picture
  would make the image turn differently from the gyro. A 30 fps
  `getUserMedia` track is normally unstabilised, but nothing here proves it.
- Detector behaviour on blurred images: no pixels, so neither the losses
  nor ROI and quickPan recovery can be replayed. The synthetic blur tests
  remain the only evidence for those paths.
- Translation during carries: the gyro carry keeps the camera centre.

## Changes

- `src/pose/motion.ts` (gyro on only): each anchor that follows another
  within 100 ms scores 13 sample offsets (−30 to 150 ms) against the fitted
  turn. A carry reads the samples at the best offset and scales the turn by
  √(Σ fitted² / Σ sensed²), capped at 1, 0 if the turns disagree in sign.
  Decay 0.9 per moving pair, pairs under 0.3° skipped. On this recording
  the chosen offset was a median 105 ms (0–23 s) and 90 ms (later), p10–p90
  45–135 ms. The gain was a median 0.9 (p10 0.67–0.73) before 41 s and
  0.51 (p10 0.32) in the shake. See ARCHITECTURE.md §5.8. A least-squares
  slope instead of the size ratio gave 0.75 even with a still sheet and
  worse real-loss carries (10.3° in the shake); full gain with the best
  offset gave 10.2°.
- Regression tests: a sensor 90 ms late on a 2.5 Hz shake (offset found,
  carry within 0.2° while holding is over 2° off) and a sheet that turns
  with the phone, then at half its rate (carry holds, then damps). Both
  fail on `be62a3e`. The tracker test fixture now turns its scripted fits
  with its constant 15 °/s gyro; before, it claimed a 125 °/s turn the fits
  never showed, which is the moving-sheet case.
- Replay: `--gyro`, `--gravity`, `--lag` and `--timing` flags (approximate:
  sensor arrival times, reconstructed capture clock). Its motion test now
  aligns the synthetic sensor clock and starts the gap after five fits on a
  smooth turn; the pan path starts with a half-rate sample at t = 0.
- Demo recordings add `cameraClocks` (display, `captureTime`,
  `receiveTime` per camera frame) and the DeviceMotion `timeStamp` as an
  eighth motion column. Older recordings still load.

## Verification

- All options off: every replay frame deep-equal between this change and
  `be62a3e` on this recording (default, raw, smoothed) and on
  `matar-recording-20261113-080939.json`, which also matches main.
  **Pre-existing:** on this recording `be62a3e` itself differs from main in
  676 frames from frame 1080 by at most 2.8e-7 mm and 7.4e-10 rad (around
  the focal estimate updates). Not introduced here.
- Cost with gyro on: PoseMotion `begin` + `finish` per frame on a
  90 %-decoded synthetic shake, median of 10 × 30,000 frames, went from
  0.34 to 8.00 µs (13 offset integrations per decoded pair). That is under
  0.1 % of the phone's 9.2 ms median worker frame. Allocation-free: fixed
  scratch arrays, no closures.
- Whole replay of this recording, alternating head and new, 3 warmups,
  median of 12, wall ms per frame including simulated draws: all off
  0.2193 / 0.2264 (identical code, so this gap is noise), gyro and gravity
  0.2233 / 0.2418.
- `npx vitest bench`: all cases found 15 tags. They do not run the gyro
  code; head and new medians differed by up to 3.3 ms on identical code
  (close-up ×1: 9.40 / 12.72 ms), which is run-to-run noise on this host.
- `npx vitest run`: 489 tests in 41 files passed. Lint, typecheck and
  Prettier passed. `npx playwright test`: 18 passed.
- Size (minified gzip): worker 29.28 → **29.76 / 30 kB**, core plus worker
  45.46 / 50 kB, three 3.24 / 8 kB. The worker has 0.24 kB left.

## Review fixes

Findings 1 to 7 of `device-test-1-review.md`, on top of `aa41aaf`.

1. **Timing resets.** `PoseMotion.resetTiming()` clears the offset (0),
   gain (1), sums and pending pair. `FrameProcessor` calls it when the
   prediction clock switches between `captureTime` and the display
   estimate (`PredictionClock.switched`), on `restart()` (frame path change
   or a camera restart from the tracker) and on `setBoard`. Ordinary clock
   breaks and orientation changes keep the estimate. Test: learn 45 ms on
   `captureTime`, switch to the display estimate (90 ms there): reset at
   once, 90 ms after four pairs, carry within 0.3°; a display hiccup and a
   screen turn keep it; a new frame path and a new board reset it. Fails on
   `aa41aaf` and with the `switched` call removed (offset stays 45).
2. **Tests.** New: a late sensor turning about (0.6, −0.64, 0.48) in GL
   camera axes at screen angle 90°, so alpha, beta and gamma are all
   nonzero; and every other frame lost, so each fit follows a carry and
   nothing may be learned. Mutations, run against `tests/synthetic`,
   `src/tracker`, `src/worker` and `tests/replay`:
   - dropping the `!this.ageMs` gate: now caught (the new carried-pair test
     and an existing tracker test fail).
   - negating x and y in `turnVector`: still passes, and cannot fail. Both
     the sensed and the fitted turn go through `turnVector`, so the
     mutation changes no dot product, correlation or gain (an equivalent
     mutant). What decides the carry's direction is the x/y mapping in
     `#turn`. Negating it fails 9 tests and dropping the screen rotation
     fails 6, including the new landscape test. The review's failure
     scenario, a sign error that only one side sees, is covered there.
3. **Rejected fits.** A pair is held in `#pair` and learned at the next
   `begin` unless that batch says `rejectedPrevious`, so it needs no new
   storage. Test: a 6° bad fit between good ones, rejected, leaves exactly
   the offset and gain of a run where that frame decoded without a fit.
   Fails on `aa41aaf`.
4. **Low gain.** Below a gain of 0.1 (`MIN_GAIN`), `finish` starts no
   carry and returns `undefined`, so the visual hold applies as with the
   gyro off. Documented in §5.8. The moving-sheet test now expects no
   carry at gain 0. That assertion fails on `aa41aaf`, which carried a
   still pose there.
5. **Offset ranking.** Offsets are ranked by correlation,
   Σ g·v / √(Σ g² Σ v²), and the gain stays the size ratio. An offset
   without samples, or with a sensed turn over 10°, counts as sensing no
   turn in that pair, so a partly covered offset scores lower and cannot
   win on the pairs it happened to cover. A pair no offset covers is not
   learned. Test: a growing shake (older windows hold less sensor energy)
   that the sheet mostly shares (fits show a fifth): offset 90, gain 0.15
   to 0.25. Fails on `aa41aaf`. §5.8 now says fit noise inflates the
   ratio.
6. **Ring length.** The worker keeps 64 readings (batches stay at most
   32): 320 ms at 200 Hz, enough for (150 + 100 + 40) ms and newer
   readings. `#turn` binary-searches the first reading a window needs,
   which gives the same result as the old scan and is cheaper. Test:
   200 Hz readings, 10 fps capture (100 ms pairs), 120 ms offset: found,
   carry within 0.5°. Fails on `aa41aaf`.
7. **Replay.** Samples are timed by column 7 (the event `timeStamp`) when
   present. Availability still uses column 0, the arrival time. The filter
   gets `gap` as `reuseHold`. Test: the same events delivered 1 ms after
   their timeStamp replay to the same carry. Fails without the change. The
   `gap` change cannot be tested by value: both branches return the last
   accepted pose's values, and the change only matches the tracker and
   avoids an allocation.

### Verification

- Gyro off: every replay frame is deep-equal between `aa41aaf` and this
  change, with default, raw, smoothed and explicit motion-off options. On
  the device recording that is 1,756 frames, and on
  `matar-recording-20261113-080939.json` 1,599 frames.
- Cost: PoseMotion `begin` + `finish` per frame, gyro on, a 2.5 Hz shake
  with all three axes, 90 % decoded, readings at 60 Hz, median of
  10 × 30,000 frames with the clock-only loop subtracted. Three alternating
  runs: `aa41aaf` 7.60 / 7.76 / 7.71 µs, this change 4.81 / 4.17 /
  4.34 µs. With the 64-row history and a linear scan, it was 11.8 to
  12.8 µs. Allocation-free, no closures.
- Whole replay of the device recording, gyro and gravity on, lag 0,
  3 warmups, median of 12 alternating runs: `aa41aaf` 0.2407, this
  change 0.2413 ms per frame.
- Size (minified gzip): worker **29.88 / 30 kB** (was 29.76), core plus
  worker 45.58 / 50 kB (a fresh build at 585af99, re-review finding 4), three
  3.24 / 8 kB. The worker has 0.12 kB left. Budget unchanged.
- `npx vitest run`: 496 tests in 41 files passed. `npx tsc --noEmit -p .`
  is clean, and `npx eslint .` passes (excluding an untracked scratch
  folder). Prettier passes on the changed files.
  `docs/improve-progress/device-test-1-review.md` and
  `pose-lane-baseline.md` were already failing Prettier and are untouched.

### Masked-gap and real-loss tables, re-measured

The scratch script behind the tables above was not committed, and a new
one does not reproduce its numbers. So every column below comes from
one new script, and these numbers are comparable only with each other.
Setup: `replay()` with the display-time fallback (`captureLagMs` 0),
gyro and gravity on, display carry limit off, `maxCarryMs` 150 (250 for
real losses). The truth is the unmasked replay's own fit. Masked frames:
every 12th decoded frame (1 frame), or decoded frames 10 to 12 of every
12 (3 frames, every masked frame scored). Frames that end up hidden or
off screen are excluded (counted). Mean / p90 rotation error (n).

| Gap      | Segment | Hold               | `aa41aaf`          | Fixed              |
| -------- | ------- | ------------------ | ------------------ | ------------------ |
| 1 frame  | 0–23 s  | 1.43 / 4.29° (48)  | 1.07 / 3.59° (48)  | 0.95 / 2.81° (48)  |
| 1 frame  | 23–41 s | 0.91 / 1.27° (45)  | 1.15 / 1.37° (45)  | 1.09 / 1.43° (45)  |
| 1 frame  | 42–60 s | 5.13 / 15.05° (31) | 4.37 / 12.84° (31) | 4.21 / 12.84° (31) |
| 3 frames | 0–23 s  | 2.22 / 8.02° (146) | 1.77 / 5.70° (143) | 1.77 / 5.85° (144) |
| 3 frames | 23–41 s | 1.56 / 3.36° (134) | 1.27 / 2.20° (133) | 1.22 / 2.21° (133) |
| 3 frames | 42–60 s | 7.36 / 19.29° (90) | 6.04 / 19.29° (82) | 5.80 / 19.29° (82) |

Excluded: 4 / 4 / 4 (1 frame), 14 / 26 / 25 (3 frames). With the gyro on,
more frames end hidden because a carry expires at 150 ms.

Real losses: the first decoded frame after each of the 90 loss runs is
also hidden. The table gives the mean error of frames that were carried
(drawn differently from the gyro-off hold) and of the hold on those same
frames. The gyro-off hold over all those frames: 21.8° (16),
10.3° (3), 13.8° (56).

| Segment | `aa41aaf` carry / hold (n) | Fixed carry / hold (n) |
| ------- | -------------------------- | ---------------------- |
| 0–23 s  | 5.0° / 21.2° (8)           | 6.0° / 21.2° (8)       |
| 23–41 s | 2.8° / 10.3° (3)           | 2.8° / 10.3° (3)       |
| 42–60 s | 3.5° / 13.5° (29)          | 3.8° / 13.6° (28)      |

The fixes leave the masked gaps unchanged or slightly better (1 frame,
0–23 s: mean 1.07 to 0.95°, p90 3.59 to 2.81°). On real losses the carry
is 0.3 to 1.0° worse, on n of 8 and 28. Those carries span 100 to 180 ms
of 150 to 300 °/s turns, so a small change in the chosen offset or gain
moves them by degrees. I did not trace which of the fixes causes the
difference, or why one fewer loss frame in the shake carries (28
against 29). Both stay far below the hold.

## Recommendations

1. **Exposure is the cause of the disappearing cube.** Every loss had
   zero decodes at a median 37 px of blur over 11 px cells. A 4 ms
   exposure would keep 86 % of the loss speeds under 12 px of blur. The
   demo supports it now: `/?fast&exposure=4` (the camera allows 0–150 ms
   and ISO 12–3200; the demo raises ISO to keep brightness). Try 4, 6 and
   8 ms on the same phone and record each.
2. Do not start a detector rewrite before that test: shorter exposure
   addresses the measured cause directly, and the recording cannot show
   how the detector behaves on blurred pixels.
3. Next recording: same moves, with the new demo, so `cameraClocks` shows
   whether `captureTime` exists on Android Chrome and how far it is from
   the exposure. Hold the sheet still in one take and move it with the
   phone in another, to check the gain against known truth.

## Questions for the maintainer

- Which exposure cap should `?fast` use by default, if any (4, 6, 8 ms or
  none)? Shorter exposure trades blur for noise and possible flicker under
  mains lighting.
- In the last 18 s, was the sheet held in a hand or moving with the phone?
  The data says so (gyro 80–157 °/s against 12–80 °/s relative to the
  sheet). If it was taped down, something else, such as image
  stabilisation, is turning the picture.
- The demo hides content 80 ms into a carry and the library carries at
  most 150 ms. Losses here lasted 100–180 ms. Now that carries are closer,
  should either limit change?
- The branch head already differs from main by up to 7.4e-10 rad on this
  recording with all options off (676 frames from frame 1080). Is
  floating-point identity required, or identity within rounding?
- Should the estimated offset and gain be reported in `stats` (a public
  type change in `src/types.ts`) so the demo report can show them?
