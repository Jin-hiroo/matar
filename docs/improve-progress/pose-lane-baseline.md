# Pose and motion measurements

Windows, Node 24.18.0, pnpm 10.27.0. Clean main and origin/main were both
`f354bf7`. The same machine hosts other work, so timings include scheduling noise.

## Before and after

`pnpm bench` passed 4 tests. To print the tables use
`pnpm bench --silent=false --reporter=default`. Times in ms.

| Stage | Before | After |
| --- | --- | --- |
| estimatePose 1 tag, mean / p99 / max | 0.0770 / 0.1260 / 0.6234 | pending |
| estimatePose 15 tags | 0.7172 / 1.1501 / 2.1690 | pending |
| estimatePose 40 tags | 6.2557 / 8.2977 / 8.7030 | pending |
| detect auto clean, median / p99 | 9.47 / 15.45 | pending |
| detect auto noise | 10.37 / 20.67 | pending |
| detect auto close | 11.26 / 18.47 | pending |
| Replay frame, median / p95 / max | 0.5324 / 1.1336 / 2.4224 | pending |

For per-frame times, wrap `FrameProcessor.process` with `performance.now()`
in Node with tsx, collect all 1,599 durations into a Float64Array per pass
of `replay(rec)`, sort numerically and take indices 799, 1519 and 1598.
Report the median of each statistic across nine runs after three warmups.
Replay includes the recorded detections in place of image processing.

Run `pnpm replay tests/recordings/matar-recording-20261113-080939.json`
and repeat with `--pose raw` to print the replay's own drawing counts.
The recording has no rotation rates or independent pose ground truth.

| Replay result | Before | After |
| --- | --- | --- |
| Frames with poses in both / only one | 1158 / 0 | pending |
| Max disagreement with recording | 0.01 mm / 0.001° | pending |
| Own / carried / hidden / skipped | 1114 / 181 / 277 / 27 | pending |
| Spike rejections | 20 | pending |
| Drawn differently from recording | 40 | pending |
