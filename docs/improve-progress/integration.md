# December integration

On 2026-12-13, `improve/2026-12` started at main `f354bf7`.
Merge `5f34341` brings in [guided detection](detect-lane.md) at `a3d4558`.
Merge `df25bd1` adds [pose and motion](pose-lane.md) at `d96b9b5`.
Both merges preserve the reviewed histories. Timings below are from the
same shared Windows machine, Node 24.18.0 and pnpm 10.27.0 via Corepack.
They measure CPU work on this host. Phone latency, sensor alignment and
real blurred video still need device tests.

## Decisions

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
  frame and two sharp views. It checks that quickPan wins on blur, the
  blank frame has no raw pose and carries for **two** capture intervals
  (66.67 ms, rotation error below 0.1°), and the first returning image
  gets a full scan and blend. The next image succeeds via ROI.

## Verification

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

A temporary `pnpm bench` case ran the same six inputs as the combined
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
