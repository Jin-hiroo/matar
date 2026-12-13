# December integration

On 2026-12-13, `improve/2026-12` started at main `f354bf7`.
Merge `5f34341` brings in [guided detection](detect-lane.md) at `a3d4558`.
Merge `df25bd1` adds [pose and motion](pose-lane.md) at `d96b9b5`.
Both merges preserve the reviewed histories. Timings below are from the
same shared Windows machine, Node 24.18.0 and pnpm 10.27.0 via Corepack.
They measure elapsed time on this host. Phone latency, sensor alignment and
real blurred video still need device tests.

## Original decisions

See [Gyro gap handling](#gyro-gap-handling-after-c5ba76f) and
[Visual holds and gyro expiry](#visual-holds-and-gyro-expiry-after-8f0da6c)
for the current return behavior and measurements.

- All four switches default off. The tracker forwards `detector.roi` and
  `detector.quickPan` only to the module worker, whose message transport
  copies the scratch detections. `motion.gyro` and `motion.gravity` also
  work inline. The Windows clipboard assertion accepts LF and CRLF.
- Process the sensor batch before region search so a clock reset, expired
  prior or rejected jump can discard stale visual predictions. A rejected
  jump leaves the previous accepted gyro anchor in place. A board change,
  new intrinsics or an accepted focal update clears both predictions.
- Prefer decoded tags, then a validated quickPan fit, then gyro carry.
  Validate outline support before committing a fit. Gated outlines can
  extend visual prediction within the original 235 ms limit. They supply
  no decoded IDs, spike immunity, calibration observations or new gyro
  anchor. This prevents inferred IDs from extending two prediction windows
  back to back. A failed fit clears the region lock, even during carry.
  Only raw visual fits seed regions and the ambiguity prior. A gyro or
  blended display matrix never enters either path.
- The combined synthetic test in `tests/synthetic/detect-quickpan.test.ts`
  uses two sharp views, a blurred view with zero decoded IDs, a blank
  frame and three repeated sharp views. QuickPan wins on blur. The blank
  frame has no raw pose and carries for **two** capture intervals
  (66.67 ms, rotation error below 0.1°). The repeated sharp view
  contradicts the simulated turn. The first return still carries at
  100 ms, the second confirms it and blends, and the third uses ROI.

## Verification at 588d7ba

- `pnpm install --frozen-lockfile` and unmodified `pnpm test` passed.
  All 452 tests in 41 files passed in 125.46 s, including the existing
  1280 × 720 clutter render budget in `src/synth/synth.test.ts`.
  Its 3,000 ms threshold and the default Vitest timeout are unchanged.
- `pnpm lint` passed after removing the temporary reference sources.
  The first lint and benchmark invocations on the merge picked up the
  extracted main tree and local harness. The extra files caused lint
  errors and two missing imports in copied benchmark suites. Both
  commands were rerun on the clean integration sources.
- `pnpm typecheck` and `pnpm size` passed. Minified gzip sizes were
  45.74 / 50 kB for core plus worker, 3.27 / 8 kB for three and
  **29.98 / 30 kB** for the worker alone. The worker has very little room.
- `pnpm fake-video` generated the 90-frame input. `pnpm test:e2e`
  passed all 17 Playwright tests with two workers. All 63 late frames
  in the accuracy check had a pose, worst 0.51 mm / 0.072° and focal
  length 474.8 px.

## Recording

Ran `pnpm replay tests/recordings/matar-recording-20261113-080939.json`
and repeated with `--pose raw` on main and the merge. Both replays gave
**1,158 poses in 1,599 frames and 20 spike rejections**. Raw replay drew
1,114 own poses and 181 carried, hid 277 and skipped 27. Against the
original phone output, both had zero pose-presence changes, at most
0.01 mm and 0.001° difference and 40 different draws. The phone's 52
spikes describe the saved session, separate from the replay's 20.

For a direct comparison, a temporary tsx harness loaded main from
`git archive f354bf7` alongside the merge. Node `deepStrictEqual` passed
for the complete arrays of 1,599 replay frames in both configurations,
including raw and smoothed poses, detections, intrinsics, shutter data and
draws. SHA-256 of each JSON array was
`0df4e9de9162ec123e8c6e4414bcacd545b7364b1febe50d3cdc6efc5c2558a0`.

The CLI injects recorded corners and has no flags for these new options.
This file has no pixels and an empty motion array. For the enabled replay
the harness set all four options in the replay processor and bypassed
both image searches for empty pixel buffers. No sensor data was invented.
This checks fallback only. The worker benchmarks and synthetic gap test exercise actual images and sensor readings.

### Paired replay timing

Rotate the order of the three configurations per replay, warm up three
times, measure six more runs each (9,594 worker frames per configuration).
Times in ms per frame, pooled mean / median / p95 / maximum of
`timingsMs.total`. Wall time covers the whole replay including drawing
simulation, divided by frame count and averaged over the six runs.

| Run | Mode | Worker                         | Wall  |
| --- | ---- | ------------------------------ | ----- |
| 1   | Main | 0.337 / 0.377 / 0.747 / 3.436  | 0.352 |
| 1   | Off  | 0.142 / 0.166 / 0.340 / 1.754  | 0.152 |
| 1   | On   | 0.156 / 0.167 / 0.392 / 22.251 | 0.168 |
| 2   | Main | 0.414 / 0.445 / 1.082 / 5.206  | 0.437 |
| 2   | Off  | 0.173 / 0.182 / 0.425 / 30.259 | 0.186 |
| 2   | On   | 0.195 / 0.201 / 0.486 / 2.644  | 0.212 |

Default worker mean fell about 58% in both runs. Median and p95 also
improved. The maximum varied, including a 30.259 ms frame with options off
in run 2. These results do not guarantee a bound on individual frames.

## Paired image timing

The same harness used the three `tests/bench/detect.bench.ts` images at
1280 × 720 with 15 tags, auto decimation, fixed intrinsics and a 30 Hz
capture clock. Rotate first position every frame. On uses ROI, quickPan,
gyro and gravity with two new static motion samples per frame, zero turn
and gravity from the known pose. Include every scheduled full scan.
After 48 warmups, measure 240 frames per mode and scene, then repeat with 720. Every frame used all 15 tags. Main and Off worker results were
deeply equal excluding timing fields, including the warmups.

Mean / median / p95 / maximum worker ms from gray input through focal
processing. Last column gives the median of the paired Off minus Main
differences, computed before sorting.

| Frames | Scene   | Main                              | Off                               | On                              | Paired change (ms) |
| ------ | ------- | --------------------------------- | --------------------------------- | ------------------------------- | ------------------ |
| 240    | clean   | 9.658 / 9.242 / 12.956 / 20.465   | 9.430 / 8.912 / 13.759 / 19.884   | 1.187 / 0.642 / 7.382 / 12.846  | -0.264             |
| 240    | clutter | 11.966 / 10.325 / 20.942 / 33.625 | 11.421 / 9.722 / 20.823 / 30.674  | 1.329 / 0.614 / 8.799 / 20.877  | -0.584             |
| 240    | close   | 13.528 / 10.827 / 24.332 / 40.967 | 12.755 / 10.857 / 23.276 / 34.452 | 1.569 / 0.774 / 7.672 / 21.597  | -0.307             |
| 720    | clean   | 16.744 / 14.871 / 27.433 / 71.683 | 16.061 / 14.316 / 26.179 / 53.002 | 2.131 / 1.026 / 11.675 / 44.898 | -0.449             |
| 720    | clutter | 16.241 / 13.373 / 31.436 / 83.548 | 15.902 / 13.021 / 30.947 / 69.595 | 1.844 / 0.788 / 9.537 / 38.309  | -0.311             |
| 720    | close   | 10.660 / 9.470 / 18.807 / 34.277  | 10.341 / 9.174 / 18.188 / 34.189  | 1.367 / 0.654 / 8.901 / 23.911  | -0.277             |

The default mean and median paired difference improved in every scene.
In the first run the close-up median was 0.030 ms higher and the clean
p95 was 0.803 ms higher. Neither repeated. The longer run had lower
default means, medians and p95s throughout. Enabling all four switches
reduced mean worker time by 87 to 89% relative to main on these static
images. Full scans still contribute to the upper tail.

## Paired pan timing

A temporary `pnpm bench` case ran the original six-frame combined
test, rotating the three modes each frame and repetition. Reuse the
renders, space starts 500 ms apart and discard 12 warmup sequences.
Each row has 80 measurements per mode, except the pooled row with 480.
Units and columns follow the previous table. Main and Off agreed on
every worker result excluding timings. On recovered every blurred pose
and carried on every blank. The repeated sharp image tests reacquisition
and ROI scheduling. It does not model the end of a real phone turn.

| Frame   | Main                              | Off                               | On                                |
| ------- | --------------------------------- | --------------------------------- | --------------------------------- |
| Sharp 1 | 7.415 / 6.871 / 12.263 / 16.142   | 6.789 / 6.523 / 9.680 / 20.320    | 6.783 / 6.451 / 11.389 / 12.793   |
| Sharp 2 | 8.502 / 8.255 / 11.880 / 17.041   | 7.950 / 7.624 / 11.992 / 15.139   | 8.449 / 7.969 / 13.432 / 15.251   |
| Blur    | 4.537 / 4.471 / 5.987 / 7.092     | 4.465 / 4.332 / 6.017 / 8.145     | 5.965 / 5.904 / 7.239 / 10.178    |
| Blank   | 6.331 / 5.983 / 9.899 / 13.750    | 6.074 / 5.761 / 9.407 / 12.390    | 6.719 / 6.476 / 9.623 / 12.962    |
| Return  | 11.756 / 11.105 / 18.200 / 21.842 | 11.147 / 10.434 / 16.318 / 20.019 | 10.996 / 10.367 / 16.134 / 25.509 |
| Stable  | 8.487 / 7.979 / 13.324 / 17.052   | 8.092 / 7.463 / 13.280 / 17.653   | 0.913 / 0.842 / 1.391 / 3.567     |
| Pooled  | 7.838 / 7.266 / 13.202 / 21.842   | 7.419 / 6.810 / 12.746 / 20.320   | 6.637 / 6.620 / 11.977 / 25.509   |

Compared with Off, On cost 1.50 ms on average to recover the blurred
frame and 0.65 ms more on the blank. The stable frame saved 7.18 ms.
The highest maximum was on return with all options enabled.

## Standalone benchmarks

Both clean runs of `pnpm bench --silent=false` passed four tests in two
files, including the 1, 15 and 40 tag pose cases. Vitest printed timing
summaries only for the standalone detector. All cases found 15 tags.
These are separate runs with differing machine load. Use the interleaved
worker timings above to compare features.

| Scene   | Decimation | Main median / p99 ms | Merge median / p99 ms |
| ------- | ---------- | -------------------- | --------------------- |
| Clean   | 1          | 12.78 / 24.18        | 7.57 / 13.42          |
| Clean   | 2          | 6.71 / 12.01         | 4.65 / 9.12           |
| Clean   | Auto       | 11.37 / 18.47        | 7.77 / 13.30          |
| Clutter | 1          | 17.31 / 22.95        | 8.94 / 15.78          |
| Clutter | 2          | 7.84 / 12.88         | 5.74 / 10.43          |
| Clutter | Auto       | 11.65 / 19.44        | 10.72 / 17.32         |
| Close   | 1          | 11.92 / 16.08        | 10.90 / 16.05         |
| Close   | 2          | 8.52 / 9.93          | 7.67 / 12.19          |
| Close   | Auto       | 8.18 / 9.10          | 8.15 / 14.37          |

## Integration review fixes through b802809

The comparison point is `588d7ba` on the integration branch. No solver
changes. The following regressions were reproduced before the fixes.

- With the 20 mm fixture, seed 74 and noisy observation 7038, the first
  returning fit moved the displayed camera 243.47 mm. A valid return
  followed by loss also carried a 2.4° blend residual. Now the raw fit
  stays available for diagnostics. While carrying or blending, a jump
  beyond 20 mm or 5° needs two consecutive fits within those tolerances.
  The mirror and the following blanks stay under 0.01 mm and 0.01° at
  ages 64, 96 and 128 ms. The next blank expires. A valid return carries
  from the accepted raw pose, independently of the 80 ms display blend.
- A same-size switch from VideoFrame to canvas found only 15 tags with
  ROI alone and with a silent gyro. It now finds 20 with no previous
  pose. Camera restarts and pauses also signal a reset independently of
  the sensor batch. Both predictions share one clock, using finite,
  advancing callback capture times or the display-lag and shutter
  fallback. With 33.33 ms captures and display times of 0, 16.67 and
  66.67 ms, the first blur went from no pose to 16 outline inliers,
  with and without gyro samples.
- One frame reserves at most 43,008 bilinear samples across both guided
  passes. A 36-tag view falls back to all 36 full detections. The 64-frame
  occlusion test dropped from 54 quad attempts to 12 by stopping once
  80% support is impossible. At 12 ms of detection time the worker skips
  optional outline recovery, preserving the mandatory full scan. The
  synthetic geometry tests control the clock, including a 13 ms miss.
- Quick pan alone and both modes together now build one code table per
  board instead of two. They share the detector's reader and gamma table.
  Prediction shares rotation interpolation and jump checks. Test-only
  candidate snapshots and counters moved out of production, saving a
  32 KiB debug buffer per detector. Native private fields let the bundler
  shorten internal state names. Minified gzip sizes at `588d7ba` and
  `b802809` were 45.74 / 45.54 kB for core plus worker, 29.98 / 29.84 kB
  for the worker alone and 3.27 / 3.27 kB for three.

### Paired replay after fixes

On this host, a temporary tsx harness loaded main and the previous
integration from git archives alongside the fixed tree. Both default
and raw replay of `matar-recording-20261113-080939.json` matched main with
`deepStrictEqual` for all 1,599 frames and the SHA-256 above. There were
1,158 poses and 20 replay spikes. The recording supplies corners only.

Rotate replay order, warm up three times, then time two sets of six
replays per version. Worker mean / median / p95 / max in ms, plus average
wall time per frame. The fixed default worker mean was 49 to 53% below
main. The peak in the second set shows the effect of isolated stalls.

| Set | Version | Worker ms                      | Wall ms |
| --- | ------- | ------------------------------ | ------- |
| 1   | Main    | 0.330 / 0.366 / 0.704 / 32.185 | 0.344   |
| 1   | Before  | 0.155 / 0.170 / 0.380 / 2.248  | 0.168   |
| 1   | Fixed   | 0.156 / 0.176 / 0.381 / 2.063  | 0.169   |
| 2   | Main    | 0.335 / 0.384 / 0.729 / 2.871  | 0.349   |
| 2   | Before  | 0.160 / 0.179 / 0.387 / 3.008  | 0.172   |
| 2   | Fixed   | 0.171 / 0.182 / 0.425 / 19.779 | 0.185   |

### Paired image costs after fixes

Both detector options on, fixed intrinsics, same rendered inputs as
`tests/bench/detect.bench.ts`. Alternate version order per frame and
reverse it every 16 frames and each repeat to balance full scans. For
Close 2 and two-column occlusion use 48 warmups and 240 measurements.
For the 132°/s pan and row slip use 12 warmup sequences, then 80 pairs
of third frames after two sharp locks, 500 ms between sequences.

| Set | Frame     | Before median / p95 / max ms | Fixed median / p95 / max ms |
| --- | --------- | ---------------------------- | --------------------------- |
| 1   | Close 2   | 0.687 / 9.297 / 21.764       | 0.686 / 9.389 / 17.164      |
| 1   | Occlusion | 2.470 / 4.714 / 23.428       | 2.474 / 4.981 / 16.962      |
| 1   | Blur      | 4.850 / 5.948 / 8.156        | 4.499 / 5.346 / 8.762       |
| 1   | Row slip  | 4.158 / 6.815 / 8.520        | 3.598 / 4.594 / 8.226       |
| 2   | Close 2   | 0.545 / 7.981 / 11.101       | 0.549 / 7.969 / 12.980      |
| 2   | Occlusion | 1.923 / 2.791 / 4.233        | 1.906 / 2.594 / 6.355       |
| 2   | Blur      | 4.759 / 9.565 / 32.529       | 4.483 / 7.760 / 8.845       |
| 2   | Row slip  | 3.691 / 4.812 / 7.056        | 3.257 / 5.131 / 7.473       |

Across both sets the worst worker frame fell from 32.529 to 17.164 ms.
The pooled maximum fell in all four scenes. Some individual maxima rose,
by up to 2.123 ms on occlusion in set 2. These timings include scheduling
noise. Only the strip count and the decision to start recovery are bounded.
Both versions retained every static pose, recovered all 160 pans and
rejected all 160 slips. Phone measurements remain open.

## Final verification at 42e6600

**The peak-time target remains open.** Default replay matched main and
ran faster. With all four options on, repeated timings varied. Some
individual frames took longer than at `588d7ba`, including a full scan
to confirm a contradictory return. All switches remain opt-in.

### Correctness and size

- `pnpm lint`, `pnpm typecheck`, all 463 tests in 41 files and all 17
  Playwright tests passed. All 63 late fake-camera frames had a pose.
  Worst errors were 0.49 mm and 0.070°, with focal length 474.7 px.
- Replayed the new regression tests against earlier source snapshots.
  The mirrored return, blend residual, stale canvas lock, missed capture
  time, duplicate code tables, dense strip search and late outline tests
  failed as expected. Their assertions all pass on the final branch.
- `42e6600` corrects a residual clock offset. A restart or loss of the
  callback capture clock cleared the prediction history but could leave
  its time within the 40 ms tolerance of the new estimate. For display
  time 1032 ms and lag 10 ms, the two new tests got 990 and 1012 ms
  at `b802809`. Both now start at 1022 ms and advance by the next
  32 ms camera interval.
- `pnpm size` passed at both revisions. Minified gzip kB for
  `588d7ba` / `42e6600` were **29.98 / 29.83** for the worker,
  **45.74 / 45.54** for core plus worker and **3.27 / 3.27** for three.
  The worker has about 0.17 kB left.
- Kept the native private fields and methods. The ES2022 build preserves
  them. [MDN compatibility data](https://github.com/mdn/browser-compat-data/blob/main/javascript/classes.json)
  lists both features by Safari 15 and Chrome 84, including their mobile
  counterparts. In a separate interleaved comparison of `1897c1e` and
  `b802809`, the seven-frame pan below took 5.468 / 5.295 ms per frame
  on average, then 5.204 / 5.202 ms. Maxima were 16.200 / 18.638 and
  13.356 / 13.418 ms. No consistent slowdown in mean or median emerged.
  These are Node timings. Neither mobile browser was timed.

### Replay of the Android recording

Compared the complete arrays for both default and raw drawing against
`f354bf7`. The SHA-256 above matched for all 1,599 frames, including
1,158 poses and 20 spikes, with all switches off and on. For the enabled
runs the harness injected the same corners and skipped pixel searches.
There were no motion readings. This measures the silent-sensor fallback.

Three warmups, ten timed replays per version, rotating the starting
version. Worker times are ms per frame. The last column is the median
of the ten single-replay maxima.

| Version     | Mean  | Median | p95   | p99   | Max    | Median max |
| ----------- | ----- | ------ | ----- | ----- | ------ | ---------- |
| Main        | 0.317 | 0.360  | 0.650 | 1.044 | 3.335  | 1.927      |
| Before, off | 0.166 | 0.170  | 0.426 | 0.698 | 2.300  | 1.811      |
| Final, off  | 0.181 | 0.179  | 0.444 | 0.749 | 32.345 | 2.170      |
| Before, on  | 0.169 | 0.176  | 0.426 | 0.762 | 4.598  | 1.893      |
| Final, on   | 0.166 | 0.177  | 0.424 | 0.703 | 13.862 | 1.846      |

The default worker mean fell 43% against main. Whole replay time per
frame, including drawing simulation, fell from 0.331 to 0.195 ms.
Both final maxima exceeded the previous integration's maxima.

To check whether the same frames were repeatedly slow, run five more
warmups and 15 timed replays per version, collecting garbage before
each replay outside the timed interval. Take each frame ID's median
over the 15 replays, then the largest of those medians. With all options
on, this fell from 1.243 to 1.006 ms. The highest individual sample
rose from 3.263 to 38.383 ms. That final sample was frame 310, whose
median was 0.358 ms. Main also had a 50.328 ms sample on frame 1514
with a 0.439 ms median. Default worker means in this repeat were
0.453 ms on main and 0.223 ms on the final branch. The repeat confirms
the default speedup but does not establish a ceiling on isolated stalls.

### Paired full worker timings

Both revisions passed all 15 cases of `MATAR_ROI=1 pnpm bench --silent=false`
in separate runs. With ROI and quickPan, Close 2 peaked at 7.767 / 11.759 ms
(before / final), and two-column occlusion at 3.006 / 1.715 ms. ROI alone
on that occlusion peaked at 2.962 / 1.849 ms. The quickPan-only recovery
case missed zero of 80 deadlines on the final branch.

For a direct comparison, a temporary tsx harness alternated `588d7ba`
and `42e6600` on identical renders with ROI, quickPan, gyro and gravity.
The pan uses the combined synthetic test's 132°/s readings. Close 2
and occlusion use zero turn. Fixed intrinsics and sample counts follow
the paired image test above. Repeat three times. Each cell lists the
three maxima in ms for `timingsMs.total`, including full scans.

| Frame                           | Before                   | Final                    |
| ------------------------------- | ------------------------ | ------------------------ |
| Close 2                         | 13.581 / 12.227 / 16.032 | 12.342 / 14.077 / 12.849 |
| Two columns hidden              | 6.097 / 3.718 / 26.463   | 8.184 / 3.443 / 26.448   |
| Blur after two sharp views      | 9.319 / 10.910 / 21.964  | 7.826 / 34.988 / 14.582  |
| Row slip                        | 9.451 / 10.045 / 15.486  | 7.488 / 13.195 / 9.561   |
| Seven-frame pan, gap and return | 22.681 / 22.099 / 18.280 | 20.161 / 36.773 / 17.108 |

All 720 static frames per scene kept their poses. Both versions rejected
240/240 slips. Separate blur recovery succeeded 240/240 before and 236/240
after. The four late frames had no outline pose. The slowest spent
34.962 ms in detection, past the 12 ms start deadline.

The seven-frame sequence recovered all 240 blurs and carried all 240
blanks. Its p95 fell in each set (13.555 to 12.988, 12.682 to 12.237,
10.798 to 10.648 ms). Mean time rose from 5.779 to 6.534 ms per frame.
The first returning image contradicts the continuing gyro turn, so the
worker needs a second full scan before trusting the return. Across the
three runs the median time for that frame rose from 0.700–0.798 ms to
6.732–7.398 ms. It also accounted for the 36.773 ms maximum. The next
frame used ROI. A phone test still needs to show how often this happens
with real movements, exposure times and sensor lag.

## Gyro gap handling after c5ba76f

This revision supersedes the return gate and blend described above.
Any decode ends gyro carry. Visual jumps pass through the usual filter
and renderer gates. A filter veto invalidates the saved measurement before
the worker can use it. It has no effect on ROI. Outlines still count
against the age of the last decoded anchor.

### Regressions

- On the 35-frame A4 sequence (one blank, 32 ms intervals, zero turn,
  alternating pairs at 600 and 623.1 mm), the original gyro path took
  **19 full scans** against 5 without gyro. Both now take **5**, with
  identical matrices on every frame with a fit, including the first
  return. The test sends jump feedback to the worker.
- A diagnostic raw pose at 240 mm with null `smoothed` ends tracking,
  clears velocity immediately and never enters the samples, including
  skipped draws and draws queued across a pause. After a correct 0 mm
  pose, a held frame stays at 0 mm. The raw spike gate keeps its visual
  velocity across gyro carry. Live smoothed playback also preserves the
  interval of the filter's hold.
- Seed 74, observation 7038 of the 20 mm tag, produced a raw mirror
  608.68 mm from truth. With 0.01 px added to one corner the next
  fit was 608.61 mm off. The two RMS errors on the first frame were
  0.362 and 0.650 px. The runner-up just clears the 0.636 px floor,
  but the difference does not. Neither one nor two such observations
  can start a new carry. The visual fit remains available. Gravity
  resolved the initial lock, and a separate 50 mm fixture started
  carry without gravity.
- Under a simulated 13 ms scan the old row-slip checks could skip
  recovery. The tests now freeze the processor clock and require
  blurred strip searches on the final image in all four cases. The
  default deadline permits an 11 ms start and skips at 12 ms. A 13 ms
  scan recovers with `quickPanDeadlineMs` set to 18 or `Infinity`.

### Paired worker timings

Two runs of a temporary `pnpm bench` case used archived `c5ba76f` sources
and the revised worker in one process. Alternate first position per
frame, reverse it every 16 repetitions and reverse the initial order
in run 2. Default and steady use the clean 1280 × 720 15-tag ring with
fixed intrinsics, 48 warmups and 320 measured frames each. Steady and
pan enable ROI, quickPan, gyro and gravity. The seven-frame pan uses
the combined synthetic fixture above, with 12 warmup sequences and 80
measured sequences per run. Include all full scans and real deadlines.

Worker total in ms, mean / median / p95 / max. The last column is the
median of the per-frame differences, revised minus baseline.

| Run | Scene   | c5ba76f                         | Revised                         | Paired ms |
| --- | ------- | ------------------------------- | ------------------------------- | --------- |
| 1   | Default | 7.781 / 7.423 / 11.016 / 15.279 | 7.672 / 7.358 / 9.920 / 14.505  | -0.016    |
| 2   | Default | 8.785 / 8.381 / 12.310 / 42.881 | 8.622 / 8.353 / 11.545 / 19.308 | +0.016    |
| 1   | Steady  | 1.163 / 0.644 / 8.212 / 10.454  | 1.178 / 0.647 / 8.115 / 13.961  | +0.003    |
| 2   | Steady  | 1.059 / 0.585 / 7.267 / 11.599  | 1.079 / 0.595 / 7.296 / 13.361  | +0.011    |
| 1   | Pan     | 5.327 / 5.417 / 9.054 / 16.984  | 4.616 / 4.865 / 9.145 / 17.691  | -0.008    |
| 2   | Pan     | 5.399 / 5.447 / 9.112 / 14.056  | 4.657 / 4.938 / 9.164 / 17.571  | -0.002    |

Steady used 20 full scans per run in both versions. Pan dropped from
480 to 400 per run. All 160 blurs recovered and all 160 blanks carried
in each version. The second returning frame's median fell from 5.944
to 0.663 ms and from 6.030 to 0.667 ms. Pan means fell by 13 to 14%.
The steady mean rose 0.015 to 0.020 ms, small compared with variation
between runs. Steady and pan maxima rose in both runs. These host
measurements do not establish a phone latency bound.

### Verification

- With all options off, Node deep equality against main `f354bf7` passed
  for every replay frame of `matar-recording-20261113-080939.json` in
  default, raw and smoothed modes. Default and raw retained the SHA-256
  above, 1,158 poses in 1,599 frames and 20 spikes each.
- Minified gzip sizes in kB at `c5ba76f` and after this change were
  29.34 / 29.28 for the worker, 45.06 / 45.01 for core plus worker
  and 3.27 / 3.27 for three.
- Lint, typecheck, all 475 tests in 41 files, all 17 Playwright tests,
  the four standard benchmark cases and the size checks passed. The
  fake camera had a pose on 64/64 late frames. Worst errors were
  0.40 mm and 0.063° with focal length 474.7 px. No physical phone
  was tested.

## Visual holds and gyro expiry after 8f0da6c

The tracker now reports the visual hold separately while gyro controls
the display. It keeps display loss latched across worker resets until a
visual fit arrives. The filter explicitly reports when it took a
measurement. The renderer samples the visual hold on draws and clears
velocity on visual loss, independently of carry. A queued event loses
its motion timestamp on reset, replacing the separate stale-event set.

### Regressions

All seven new tracker cases failed against the archived `8f0da6c` build
and passed after the changes. The tests run scripted fits through the
frame processor, tracker and, for draw comparisons, three.js.

- At 32 ms intervals, after 0, 1, 2 mm, five blanks and 0 mm, the
  240 mm spike and following blank draw at -0.33 and -0.67 mm with
  gyro on and off. With smoothing disabled or a 40 ms visual hold,
  both paths clear the old velocity even during active carry.
- Carry expires at 160 ms. A VideoFrame to canvas switch leaves the
  192 ms blank lost. A fit at 224 ms resumes tracking and the next
  blank carries again.
- With 32 ms video lead, skipping the first 19 mm draw in the sequence
  0, 1, 19, blank, 19 mm used to give 35.70 mm. Both paths now give
  22.56 mm. With five blanks and no skipped draw they agree at 23.49 mm.
- A repeated display timestamp leaves the filter holding 0.91 mm.
  The unintegrated 19 mm fit no longer starts a carry on the next blank.
- The earlier diagnostic loss, A4 scan counts (5 each), seed 74 mirror
  and frozen-clock row-slip cases still pass.

### Recording with all options off

Node deep equality matched all 1,599 frames of
`matar-recording-20261113-080939.json` on main `f354bf7`, `8f0da6c` and
this revision, in default, raw and smoothed modes. Default and raw
retained the SHA-256 above, 1,158 poses and 20 spikes. Rotate the three
versions, warm up three times, then measure two sets of six replays
each. In ms per frame, worker mean / median / p95 and mean wall time
including simulated draws were as follows.

| Set | Version | Worker                | Wall  |
| --- | ------- | --------------------- | ----- |
| 1   | Main    | 0.305 / 0.352 / 0.585 | 0.318 |
| 1   | 8f0da6c | 0.162 / 0.179 / 0.393 | 0.175 |
| 1   | Fixed   | 0.156 / 0.172 / 0.382 | 0.170 |
| 2   | Main    | 0.319 / 0.356 / 0.614 | 0.331 |
| 2   | 8f0da6c | 0.159 / 0.175 / 0.392 | 0.171 |
| 2   | Fixed   | 0.165 / 0.180 / 0.407 | 0.178 |

### Paired worker timings and verification

A temporary `pnpm bench` case used both TypeScript builds and the same
three scenes, warmups, frame counts and alternating order as the previous
paired worker test. Mean / median / p95 / maximum worker time in ms.
The last column is the median of paired differences, fixed minus baseline.

| Set | Scene   | 8f0da6c                         | Fixed                           | Paired ms |
| --- | ------- | ------------------------------- | ------------------------------- | --------- |
| 1   | Default | 9.551 / 8.559 / 14.520 / 33.504 | 9.518 / 8.606 / 15.549 / 21.770 | -0.010    |
| 2   | Default | 7.987 / 7.648 / 10.260 / 15.923 | 7.974 / 7.649 / 9.872 / 18.047  | -0.006    |
| 1   | Steady  | 1.103 / 0.574 / 7.855 / 12.614  | 1.087 / 0.580 / 7.861 / 10.194  | -0.003    |
| 2   | Steady  | 1.206 / 0.588 / 8.050 / 16.851  | 1.213 / 0.588 / 8.003 / 15.387  | -0.003    |
| 1   | Pan     | 4.704 / 5.065 / 9.504 / 18.449  | 4.650 / 5.067 / 9.271 / 15.319  | +0.003    |
| 2   | Pan     | 4.387 / 4.772 / 8.747 / 16.717  | 4.529 / 4.767 / 8.922 / 36.315  | +0.022    |

Both builds ran 320, 20 and 400 full scans per set respectively and
recovered all 160 blurs and carried all 160 blanks. The second pan
set had a higher peak and mean. The first set showed the opposite.
The standalone minified workers matched byte for byte (SHA-256
`bfaf1dd96d666eb0b81ee127723031016552ef74c9e9b67d0a2854ee36c83506`).
These host timings show no consistent slowdown. Phone latency remains
unmeasured.

- `pnpm size` passed. Minified gzip bytes before / after were
  45,005 / 44,994 for core plus worker, 3,271 / 3,238 for three.js
  support and 29,276 / 29,276 for the worker alone.
- Lint, typecheck, 482 tests in 41 files, all 17 Playwright tests and
  the four standard benchmark cases passed. The fake camera produced a
  pose on 62/62 late frames, with worst errors of 0.28 mm and 0.027°
  and focal length 474.7 px.

## Failed fits and held matrices after ba9c682

A decode without a fit now ends active carry and uses the ordinary
visual hold. Once display tracking is lost, only a fit restores it.
The filter copies accepted poses into one reusable buffer so editing a
drawn `smoothed` matrix cannot change a later `visualHold`.

- On `ba9c682`, the five-frame sequence lost tracking on frames 3 and 4,
  the seeded comparison failed at index 33, and the live draw reached
  -97 mm. The fix keeps tracking through all five frames, matches all
  512 flags with equal hold and carry limits, and draws at 1 mm.
  The expiry control passed on both revisions.
- All 1,599 replay frames matched main `f354bf7` and `ba9c682` in default,
  raw and smoothed modes. Default and raw retained 1,158 poses and 20 spikes.
- Two alternating benchmark runs against `ba9c682` gave median paired
  differences within 0.012 ms per frame across default, steady and pan
  scenes. Both builds recovered all 160 blurs and carried all 160 blanks.
  Core plus worker fell from 44,994 to 44,979 gzip bytes. The worker and
  three.js adapter stayed at 29,276 and 3,238 bytes.
- Lint, typecheck, 486 unit and synthetic tests, and 17 Playwright tests
  passed. The fake camera produced poses on all 59 late frames.
