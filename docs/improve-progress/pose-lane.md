# Pose lane

- Branch `feat/pose-imu-ambiguity` from `f354bf7`. Baseline recorded in
  [pose-lane-baseline.md](pose-lane-baseline.md) before source edits.
- Single-tag tests passed. With a previous pose the noise floor cut wrong
  branches from 63 to 0 across 500 seeded views. Up alone also gave 0.
  The Android replay still has 20 spikes. Next up is opt-in sensor wiring.
- Keep the recorded Android session as a no-rate regression case. Phone
  verification remains with the maintainer.
