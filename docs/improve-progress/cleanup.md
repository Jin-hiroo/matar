# December cleanup

Measured on 2026-12-13 on the shared Windows host (Core i5-10210U, Node
24.18.0, pnpm 10.27.0 via Corepack). The baseline is `22e8bb8` on
`improve/2026-12`. The measured cleanup is `7a58a13`. Main is `f354bf7`.

## What changed

- The TypeScript compiler with `--noUnusedLocals --noUnusedParameters`
  found one unused replay callback argument. The index is needed, so the
  ignored argument is now named `_`. A separate compiler API scan followed
  imports and re-exports through the entry points and checked references
  in src, demo, scripts and tests. A text search confirmed that
  `mat3Create`, `mat3Copy`, `hartleyNormalisation`, `errorMessage` and
  `FrameProcessor.intrinsicsFor` had no callers. Removed them and the
  unused normalisation scratch. Kept the math helpers with test callers.
- Made declarations with only local uses private to their modules,
  including the demo and test helpers. Compared names, signatures and
  member types of all 66 core, 15 testing and 5 three exports with
  TypeScript, normalising dependency paths and compiler symbol IDs.
  All matched.
- The worker host and processor now use the same clock helper. The
  detector buffer test checks label and scratch identity across calls
  and resizes directly. This removes a production counter while preserving
  the debug frame index, thumbnail, HUD data and demo flags.
- A temporary esbuild metafile for the minified ESM worker identified
  the generated tag table as the biggest input (6.0 KiB of 69.9 KiB
  before gzip). Removed the spaces between nine-digit hex codes and the
  intermediate word array. The family still decodes once, on first use.
  Regenerated from the pinned AprilTag source with the generator's SHA-256
  check. The complete family definition matched by deep equality, including
  all 587 high/low pairs and both bit-position arrays. The BSD license
  header and `THIRD_PARTY_NOTICES` are unchanged.

The reverted detector, scoring and solver changes in `e2bf611` and
`78bf9d1` stay out. This pass leaves the tested math operations and the
remaining stage wrappers as they were at `22e8bb8`. The revert of
`5627312` and the other changes together does not isolate a cause for
the phone slowdown.

## Package and checks

`pnpm size`, minified gzip kB. The worker now has 0.66 kB of headroom.

| Target                    | Limit | Before | After |
| ------------------------- | ----: | -----: | ----: |
| Worker alone              |    30 |  29.83 | 29.34 |
| Core plus worker          |    50 |  45.54 | 45.06 |
| Three, excluding three.js |     8 |   3.27 |  3.27 |

- `pnpm lint`, `pnpm typecheck`, both unused checks, `pnpm test`
  (463 tests in 41 files), `pnpm test:e2e` (17 tests) and `pnpm bench`
  (four tests in two files) passed. The Chromium accuracy check had 63/63
  late frames with a pose, worst 0.50 mm and 0.077°, focal length 474.8 px.
- Stock `pnpm smoke` failed before building on Windows with
  `spawnSync pnpm ENOENT`. A temporary copy invoked the same pnpm CLI
  through Node, used forward slashes in the tarball path in JSON and
  stopped each child process tree with Windows taskkill. Next.js
  Turbopack, webpack, dev and Vite each returned 30 module-worker poses
  with no errors or foreign requests. No launcher or dependency changes
  ship with the cleanup.

## Recording

Ran `pnpm replay tests/recordings/matar-recording-20261113-080939.json --pose raw`.
A temporary tsx harness also compared the complete replay arrays with
Node's `deepStrictEqual` in default, raw and smoothed display modes.
With all four options off, every frame matched main and `22e8bb8`.
With ROI, quickPan, gyro and gravity enabled, every frame matched
`22e8bb8` with the same settings.

Default and raw replay gave 1,158 poses in 1,599 frames, 20 spike
rejections, 1,114 measured draws, 181 predicted, 277 hidden and 27
skipped. SHA-256 of the JSON frame array was
`0df4e9de9162ec123e8c6e4414bcacd545b7364b1febe50d3cdc6efc5c2558a0`.
The recording contains decoded corners, no images and zero motion
samples. For enabled replay the harness set the four options on the
replay processor and kept the recording's detector stub. This exercises
fallback. The image comparison below covers actual searches and motion.

## Detector and pose benchmarks

Ran three pairs in baseline, cleanup order, using `pnpm bench --silent=false --no-file-parallelism`
on temporary git archives in this worktree.
The same benchmark bodies retained Tinybench samples and logged p95
and maximum for both stages. The timing columns show the
median of the three run medians, median of the three p95s and **worst
individual sample** across runs, in ms. All detector cases found 15 tags.

| Case         | 22e8bb8                  | 7a58a13                  |
| ------------ | ------------------------ | ------------------------ |
| Clean ×1     | 7.301 / 8.854 / 14.723   | 8.132 / 14.348 / 57.173  |
| Clean ×2     | 4.814 / 5.902 / 10.510   | 6.113 / 9.844 / 22.204   |
| Clean auto   | 7.309 / 9.849 / 18.212   | 8.922 / 14.932 / 27.034  |
| Clutter ×1   | 8.512 / 11.831 / 21.725  | 8.855 / 12.228 / 28.841  |
| Clutter ×2   | 6.062 / 7.273 / 40.596   | 6.177 / 8.471 / 14.189   |
| Clutter auto | 8.567 / 11.457 / 17.729  | 8.575 / 11.996 / 21.097  |
| Close ×1     | 10.338 / 13.772 / 21.924 | 10.369 / 14.727 / 29.887 |
| Close ×2     | 7.686 / 10.442 / 15.031  | 8.455 / 10.866 / 19.439  |
| Close auto   | 7.471 / 10.430 / 17.126  | 7.411 / 10.085 / 17.034  |
| Pose 1       | 0.0485 / 0.0859 / 7.944  | 0.0405 / 0.0496 / 2.256  |
| Pose 15      | 0.1188 / 0.2039 / 2.908  | 0.1192 / 0.1610 / 1.616  |
| Pose 40      | 0.2261 / 0.3297 / 3.807  | 0.2251 / 0.3758 / 5.086  |

The separate processes showed higher clean-image times after cleanup.
To compare under closer load, a second temporary `pnpm bench` case used
the same seeds, images, boards and detections. It alternated first
position on **each call** and reversed the starting version per repeat.
Three repeats of 32 warmups and 120 measured calls per detector case,
300 warmups and 2,400 calls per pose case. Each cell below gives pooled
median / p95 / worst ms. The final column gives the median difference
within a pair, cleanup minus baseline.

| Case         | 22e8bb8                     | 7a58a13                     | Paired ms |
| ------------ | --------------------------- | --------------------------- | --------: |
| Clean ×1     | 7.6258 / 11.2108 / 18.1350  | 7.6269 / 10.5237 / 26.8515  |   -0.0075 |
| Clean ×2     | 4.8433 / 6.4726 / 13.4809   | 4.8761 / 7.6538 / 12.5811   |   +0.0055 |
| Clean auto   | 7.7799 / 23.5192 / 55.5684  | 7.7175 / 24.2126 / 36.2255  |   -0.0060 |
| Clutter ×1   | 8.8531 / 12.5732 / 17.6458  | 8.8787 / 12.3141 / 26.1457  |   -0.0008 |
| Clutter ×2   | 5.6978 / 7.7466 / 15.9861   | 5.7639 / 7.1624 / 11.5756   |   +0.0011 |
| Clutter auto | 8.2980 / 10.8162 / 15.8677  | 8.2964 / 11.0299 / 16.2660  |   -0.0017 |
| Close ×1     | 10.5388 / 15.6255 / 53.8433 | 10.5649 / 15.5921 / 46.1652 |   +0.0015 |
| Close ×2     | 7.8879 / 10.5129 / 16.3677  | 7.9003 / 10.8421 / 15.9573  |   +0.0194 |
| Close auto   | 7.6718 / 11.4266 / 16.5313  | 7.6934 / 10.1457 / 14.0964  |   +0.0173 |
| Pose 1       | 0.0395 / 0.0501 / 0.3938    | 0.0395 / 0.0487 / 0.4855    |   +0.0001 |
| Pose 15      | 0.1174 / 0.2014 / 1.3974    | 0.1184 / 0.2032 / 0.9900    |   +0.0011 |
| Pose 40      | 0.2352 / 0.3750 / 2.7734    | 0.2371 / 0.3675 / 1.3808    |   +0.0019 |

Across 3,240 detector calls per revision the pooled median / p95 / worst
went from 7.8472 / 12.2014 / 55.5684 to 7.8475 / 12.2516 / 46.1652 ms.
The clean ×2 p95 increase of 1.1812 ms was the largest. Resampling
paired blocks of 12 calls within each repeat gave a 95% interval of
-0.295 to +1.856 ms for that difference.

The 15- and 40-tag pose medians rose by 1.0 and 1.9 microseconds.
Repeating with reversed module and call order reduced those differences
to 0.6 microseconds each. In that repeat the 15-tag worst rose from
2.939 to 5.145 ms and the 40-tag worst fell from 11.034 to 6.233 ms.
The esbuild ES2022 bundle of `estimatePose` with syntax and whitespace
minified and identifiers preserved was byte-identical after excluding
the unused module-level `scratchT` allocation from the baseline.

## Full worker comparison

A temporary `pnpm bench` case alternated which revision went first per
image, reversing the order every 16 frames and each repeat. Both used
the same rendered pixels, fixed intrinsics and automatic decimation.
Off uses default vision. On enables all four options with zero turn on
static views and the synthetic 132°/s turn on the pan, with gravity
from the known camera pose. Full scans are included.

Three repeats per condition. Each static repeat used 48 warmups and 160
timed frames. Each pan repeat used 12 warmup sequences and 48 timed
sequences of seven frames (two sharp views, blur, blank, three returns).
Both versions kept all 15 tags on every static view. With switches on,
both recovered all 144 timed blurs and carried all 144 blanks with no
recovery deadline misses. All paired result objects matched after
excluding timing fields.

Pooled median / p95 / maximum of `timingsMs.total` in ms, nearest rank.
The last column is the median of cleanup minus baseline within each pair.

| Scene            | Options | 22e8bb8                 | 7a58a13                 | Paired ms |
| ---------------- | ------- | ----------------------- | ----------------------- | --------: |
| Clean            | Off     | 7.949 / 13.092 / 21.666 | 7.898 / 12.907 / 20.241 |    -0.010 |
| Clutter          | Off     | 9.252 / 14.155 / 39.648 | 9.224 / 14.712 / 31.454 |    -0.016 |
| Close            | Off     | 8.733 / 12.483 / 18.350 | 8.475 / 12.377 / 17.573 |    -0.065 |
| Pan              | Off     | 5.678 / 8.998 / 17.136  | 5.658 / 8.956 / 14.335  |    -0.009 |
| Clean            | On      | 0.671 / 8.022 / 25.512  | 0.671 / 7.421 / 15.362  |    -0.004 |
| Clutter          | On      | 0.543 / 8.056 / 10.694  | 0.542 / 8.040 / 13.451  |    -0.002 |
| Close            | On      | 0.550 / 7.435 / 16.498  | 0.548 / 7.561 / 16.484  |    -0.005 |
| Pan              | On      | 5.384 / 9.190 / 14.288  | 5.353 / 9.225 / 30.308  |    -0.008 |
| All 4,896 frames | Both    | 5.673 / 10.469 / 39.648 | 5.656 / 10.538 / 31.454 |    -0.008 |

The pooled p95 rose 0.069 ms. The largest individual increase was the
enabled pan maximum. The three maxima were 13.661, 11.720 and 14.288 ms
before and 13.996, 30.308 and 13.016 ms after. The 30 ms stall did not
repeat. Comparing the maximum within each 16-frame static block or
seven-frame pan, 212 of 468 paired maxima increased. The median change
was -0.013 ms across blocks and -0.013 ms on enabled pans alone.

## Interpretation

For the pooled worker timings, resampling paired blocks within each scene,
mode and repeat gave 95% intervals of -0.048 to +0.024 ms for the median
change and -0.211 to +0.212 ms for p95. Both resampling checks used
1,000 bootstrap draws with replacement. The worker blocks use the
16-frame refresh period or one seven-frame pan.

The paired results show no consistent frame slowdown beyond the variation
on this host. Individual stalls still occurred on both versions. These
measurements provide no upper bound on frame time. Real-device demo
smoothness still needs the maintainer's phone checks.
