# Pose lane

- Branch `feat/pose-imu-ambiguity` from `f354bf7`. Baseline recorded in
  [pose-lane-baseline.md](pose-lane-baseline.md) before source edits.
- Single-tag tests passed. With a previous pose the noise floor cut wrong
  branches from 63 to 0 across 500 seeded views. Up alone also gave 0.
  The Android replay still has 20 spikes. Pose consensus can finish as
  soon as all tags agree, preserving the same mask.
- Tracker, worker, renderer and demo are wired. Six motion tests and
  60 tracker and renderer tests pass. Lint, typecheck and size pass.
- The first full run hit two timing checks under CPU contention. Retrying
  with two workers. Fixed a Windows clipboard newline in the demo test.
  Full Playwright rerun and final measurements pending.
- Keep the recorded Android session as a no-rate regression case. Phone
  verification remains with the maintainer.
