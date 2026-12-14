# Pose lane

- Branch `feat/pose-imu-ambiguity` from `f354bf7`. See the
  [benchmark and replay report](pose-lane-baseline.md) for the clean main,
  exhaustive search and early-exit results.
- Single-tag ambiguity (`ba656a5`). With a previous pose, the noise floor
  reduced wrong branches from 63 to 0 across 500 seeded views. Measured
  up alone with the floor also gave 0.
- Opt-in motion (`7e13832`, `cf9e497`). The worker handles gravity,
  gyro carry and the 80 ms return blend. The tracker reads the sensor
  ring only when enabled. Permission stays with the integrator. Both
  three.js modes and the demo report carry age.
- Eight motion tests pass, including the 150 ms default, the 250 ms cap,
  silent sensors and a synthetic accelerating pan (`77d2e9e`).
- Kept `7008f49`. Replay frame median / p95 / max fell from
  0.5324 / 1.1336 / 2.4224 ms on main to 0.2888 / 0.6110 / 1.7214 ms.
  All 1,599 replayed pose and drawing results match main and exhaustive
  search exactly. Both comparisons retain 1,158 poses and 20 spikes.
- Lint, typecheck, size and all 17 Playwright tests passed. The
  fake camera had a pose on 67/67 late frames, worst 0.51 mm / 0.077°.
- Two normal Vitest runs passed 419/420. The only remaining failure was
  the existing 3 s rendering budget at `src/synth/synth.test.ts:202`.
  A single-worker rerun of that file took 3.43 s for the render alone.
  The test imports the synthetic renderer and tags, both unchanged from
  main. It does not estimate a pose. The budget and renderer are unchanged.
- No physical phone was used. The Android recording contains no rotation
  rates. Live gyro alignment and demo smoothness still need a device check.

## Review fixes

- Corrected the live and replay rotation rates and synthetic fixtures to
  [W3C DeviceMotion order](https://www.w3.org/TR/orientation-event/#devicemotionrotationrate).
  All nine signed axis tests at 0°, 90° and 270° failed before the fix.
- Reproduced 16 ms of reported carry for 32 ms of capture time. The canvas
  regression now checks a full 4° turn and expiry at the next frame with a
  50 ms limit. Clock reversals, repeats and source changes reset prediction.
- Seed 74 reproduced a 599.08 mm mirror error in all three sequences. The
  visual-only ratio now recovers immediately. With sensor samples, three
  consecutive ratio wins override the floor, and the first clean frame
  after 384 ms of loss recovers without the stale prior.
- Reproduced the rejected 200 mm jump on the first tag-less frame. The
  worker now waits for the tracker gate before committing an anchor. The
  regression checks the original position, 8° rotation and 64 ms of age
  across the rejected frame, then expiry at the 70 ms limit.
- The worker keeps sensor history across frames. A structured clone of
  two new rows now has a 112-byte backing buffer (previously 1,792 bytes).
  The carry matrix transfers ownership. Two successive predictions survive
  detachment in the host test.
- Profiling under contention identified refinement as the largest cost.
  The strict full mask avoids another fit (`a308787`). The fixed six-column
  Jacobian skips known zero products (`fc8c00e`), with the original
  `Math.hypot` for Huber residuals (`2d37ace`). A new test checks all 36
  matrix entries over 200 cases. All 1,599 replay frames and 1,000 seeded
  estimates with motion off matched main exactly. Replay kept 1,158
  poses and 20 spikes.
- Lint, typecheck, size (42.62 / 3.27 / 27.37 kB for core, three and
  worker), and 17 Playwright tests passed. The fake camera had 70/70
  late poses, worst 0.47 mm / 0.070°. Vitest passed 439/440, with only
  the unchanged synthetic render budget failing (7.92 s, limit 3 s).
  The additional 200-case normal matrix check passed separately.
