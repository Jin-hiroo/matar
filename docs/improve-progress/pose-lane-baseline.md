# Pose and motion measurements

Windows, Node 24.18.0, pnpm 10.27.0. Clean main and origin/main were both
`f354bf7` at the baseline. The comparison uses `cf9e497` with only
`src/pose/consensus.ts` restored from the parent of `7008f49` (exhaustive)
and the same branch with `7008f49` in place (early exit).

## Timings in ms

`pnpm bench --silent=false --reporter=default` passed all four benchmarks.
The pose rows report mean / p99 / max, the detector rows median / p99.
The last row measures worker processing with recorded detections.

| Stage                            | Clean main               | Exhaustive               | Early exit               |
| -------------------------------- | ------------------------ | ------------------------ | ------------------------ |
| estimatePose 1 tag               | 0.0770 / 0.1260 / 0.6234 | 0.0887 / 0.1965 / 1.6139 | 0.0540 / 0.0909 / 0.4171 |
| estimatePose 15 tags             | 0.7172 / 1.1501 / 2.1690 | 0.6705 / 1.0880 / 1.5319 | 0.1928 / 0.3703 / 0.9208 |
| estimatePose 40 tags             | 6.2557 / 8.2977 / 8.7030 | 4.7011 / 7.2635 / 8.3823 | 0.3961 / 0.6449 / 0.9507 |
| detect auto clean                | 9.47 / 15.45             | 11.19 / 19.24            | 10.69 / 17.75            |
| detect auto noise                | 10.37 / 20.67            | 12.42 / 21.26            | 10.79 / 17.87            |
| detect auto close                | 11.26 / 18.47            | 11.39 / 18.69            | 9.60 / 13.02             |
| Replay frame, median / p95 / max | 0.5324 / 1.1336 / 2.4224 | 0.5438 / 1.2115 / 2.1979 | 0.2888 / 0.6110 / 1.7214 |

The host is shared. The first exhaustive benchmark hit contention (clean
detector median 24.19 ms, 15-tag mean 1.5772 ms). The table uses the repeat
immediately before the early-exit benchmark. Neither the detector nor
one-tag fits run pair search. Their variation, including the higher clean
and noisy detector medians versus main, indicates run-to-run noise.

For per-frame times, wrap `FrameProcessor.process` with `performance.now()`
in Node with tsx, collect all 1,599 durations into a Float64Array per pass
of `replay(rec)`, sort numerically and take indices 799, 1519 and 1598.
Report the median of each statistic across nine runs after three warmups.
The largest individual frame across those nine passes was 16.4820 ms
exhaustive and 2.3915 ms with the early exit. These measurements exclude
image processing, sensor delivery, rendering and display latency.

## Android recording

Run `pnpm replay tests/recordings/matar-recording-20261113-080939.json`
and repeat with `--pose raw` to print the replay's own drawing counts.
The recording has no rotation rates or independent pose ground truth.

| Replay result                        | Clean main            | Exhaustive            | Early exit            |
| ------------------------------------ | --------------------- | --------------------- | --------------------- |
| Frames with poses in both / only one | 1158 / 0              | 1158 / 0              | 1158 / 0              |
| Max disagreement with recording      | 0.01 mm / 0.001°      | 0.01 mm / 0.001°      | 0.01 mm / 0.001°      |
| Own / carried / hidden / skipped     | 1114 / 181 / 277 / 27 | 1114 / 181 / 277 / 27 | 1114 / 181 / 277 / 27 |
| Spike rejections                     | 20                    | 20                    | 20                    |
| Drawn differently from recording     | 40                    | 40                    | 40                    |

Keep `7008f49`. A full count fixes every entry of the mask to one.
Only that mask and count reach the pose fit, which recomputes the pose
from the selected corners. Clean main, exhaustive and early-exit replays gave
identical SHA-256 digests of the JSON arrays of all frame poses and of all
drawn results, including hidden and skipped frames.

For the synthetic comparison, a temporary wrapper ran each Vitest
`estimatePose` call again with the parent of `7008f49` supplying consensus.
It compared the JSON of the complete return values, including matrices,
errors, tag IDs and nulls. No mismatch occurred. The instrumented run
exceeded the synthetic rendering and shutter pipeline time limits. The
wrapper and reference copies were removed before the normal checks.

## Review fixes through `2d37ace`

### Motion messages

For both `fee5430` and the revised tracker, enable both cues and fill the
ring. Push 0, 1, 2, 3, 4 and 39 new events at 60 Hz between calls to
`read`, each with a numeric capture time. Measure the backing store of
`structuredClone(batch).data` and the length of Node's
`v8.serialize(batch)`. The latter includes the motion fields and is a
proxy for message size. Browser serialization can differ.

| New events | Old data bytes | New data bytes | Old serialized bytes | New serialized bytes |
| ---------- | -------------- | -------------- | -------------------- | -------------------- |
| 0          | 1792           | 0              | 1862                 | 88                   |
| 1          | 1792           | 56             | 1862                 | 144                  |
| 2          | 1792           | 112            | 1862                 | 200                  |
| 3          | 1792           | 168            | 1862                 | 257                  |
| 4          | 1792           | 224            | 1862                 | 313                  |
| 39         | 1792           | 1792           | 1862                 | 1881                 |

At 60 sensor events and 30 camera frames per second, two readings per
frame reduce cloned sample bytes by 93.75%. Only the latest 32 survive a
backlog. Exact-sized buffers reserve 29,568 bytes per enabled tracker.
The tracker and worker each keep a 1,792-byte ring. With no readings yet,
the batch is absent. A 128-byte carry or blend result transfers ownership
once. The host test detaches two successive result buffers and checks
both ages. A consumer may keep either result.

### Visual equivalence

Compared `2d37ace` with main (`f354bf7`) in Node via tsx. All 1,599
complete replay frames passed `deepStrictEqual`, including raw and
smoothed poses, intrinsics, shutter data and drawing. The replay still
has 1,158 poses and 20 spike rejections. The recording has no gyro rates.
Another 1,000 calls to `estimatePose` matched main exactly with seed 158,
alternating a 20 mm single tag and a 15-tag board, 300 to 700 mm views,
0 to 65° tilt and 0 to 0.45 px noise. Every fifth view with more than
three tags had one corner displaced by 12 px.

### Paired benchmarks

Vitest ran the reference and revised benchmarks together on the same
shared host. All eight tests passed. Pose figures are mean / p99 / max
in ms. The unchanged detector rows are median / p99 in ms.

| Stage                | `fee5430`                 | `2d37ace`                 |
| -------------------- | ------------------------- | ------------------------- |
| estimatePose 1 tag   | 0.0692 / 0.1185 / 1.5012  | 0.0595 / 0.1041 / 1.5856  |
| estimatePose 15 tags | 0.2373 / 0.4815 / 2.1516  | 0.1813 / 0.4061 / 1.5909 |
| estimatePose 40 tags | 0.4797 / 1.2714 / 3.4702 | 0.3242 / 0.5689 / 0.9582  |
| detect auto clean    | 10.17 / 18.27             | 15.96 / 25.64             |
| detect auto noise    | 11.24 / 23.17             | 13.42 / 21.33             |
| detect auto close    | 15.44 / 19.18             | 13.91 / 24.27             |

All three pose means and p99s fell. The one-tag maximum rose by 0.0844 ms.
The detector medians varied in both directions despite identical detector
code. Live camera smoothness and sensor alignment still require phone testing.
