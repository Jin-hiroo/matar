# Detect lane measurements

Windows, Node 24.18.0, pnpm 10.27.0 via Corepack. Clean main f354bf7.
These measurements are from a shared server. Phone timing is still open.

See the [final run](#final-run-on-5119198) and [review verification](#review-verification) for the fixes, including
failed decodes, the image edge, occlusion and repeat timing runs.

In the original [interleaved worker runs](#worker-total), ROI alone and ROI plus
quick pan each reduced median, p95 and maximum detection and total time
against both switches off in all nine cases. Quick pan alone cost time on
some frames, including a 60.926 ms maximum against 46.408 ms for Close 1.
No speedup is claimed for blur recovery. Neither feature is on by default.
The original standalone measurements varied substantially between runs.

## Standalone timings

`pnpm bench` passed all four tests. Vitest 5 suppressed the table, so a
second run used a temporary reporter reading `onTestCaseBenchmark`.
Milliseconds, median / p99 / max. All detector cases found 15 tags.
The final run included nine additional worker cases, all passing.

| Case         | Main                  | Initial branch        | Final branch             |
| ------------ | --------------------- | --------------------- | ------------------------ |
| Clean 1      | 16.02 / 27.53 / 27.84 | 16.63 / 23.23 / 24.50 | 15.319 / 20.908 / 21.299 |
| Clean 2      | 8.15 / 14.06 / 14.21  | 9.79 / 16.25 / 20.83  | 7.649 / 13.028 / 13.173  |
| Clean auto   | 12.24 / 21.33 / 23.73 | 15.42 / 20.94 / 21.75 | 11.347 / 19.656 / 20.038 |
| Clutter 1    | 14.95 / 21.41 / 21.42 | 13.78 / 23.38 / 23.39 | 20.729 / 37.587 / 38.137 |
| Clutter 2    | 8.91 / 14.26 / 14.28  | 9.34 / 15.78 / 16.19  | 15.369 / 28.174 / 35.630 |
| Clutter auto | 12.84 / 20.43 / 20.58 | 21.30 / 27.69 / 27.96 | 17.634 / 28.393 / 29.168 |
| Close 1      | 17.89 / 27.86 / 29.06 | 16.98 / 29.40 / 30.47 | 20.763 / 34.868 / 36.256 |
| Close 2      | 14.76 / 21.90 / 22.39 | 11.86 / 18.91 / 18.93 | 14.660 / 27.196 / 27.207 |
| Close auto   | 13.74 / 21.56 / 24.16 | 16.72 / 20.68 / 20.70 | 15.572 / 25.268 / 27.542 |
| Pose 1       | 0.099 / 0.141 / 0.644 | 0.070 / 0.123 / 0.595 | 0.080 / 0.150 / 2.177    |
| Pose 15      | 0.950 / 1.411 / 1.899 | 0.617 / 1.053 / 1.330 | 0.673 / 2.080 / 7.089    |
| Pose 40      | 4.758 / 7.911 / 8.862 | 4.644 / 7.798 / 8.686 | 7.258 / 11.065 / 13.274  |

Vitest did not expose p95 or samples. A separate Node run with tsx loaded
the same two bench files, replacing just the Vitest fixture with a timing
loop in a temporary file. Per callback, 50 warmups then 240 individual
performance.now() intervals, sorted positions 120 / 228 / 240 (one-based).
Milliseconds, median / p95 / max.

| Case         | Main                     | Initial branch           | Final branch             |
| ------------ | ------------------------ | ------------------------ | ------------------------ |
| Clean 1      | 13.149 / 21.373 / 23.544 | 14.794 / 22.907 / 25.656 | 17.085 / 23.963 / 44.751 |
| Clean 2      | 9.354 / 15.044 / 23.112  | 8.123 / 13.105 / 13.622  | 9.469 / 14.095 / 23.707  |
| Clean auto   | 12.747 / 21.642 / 23.700 | 14.339 / 22.320 / 24.069 | 17.793 / 24.800 / 38.876 |
| Clutter 1    | 14.263 / 22.754 / 25.431 | 14.410 / 23.429 / 24.677 | 23.170 / 32.790 / 51.349 |
| Clutter 2    | 9.112 / 14.143 / 17.496  | 9.323 / 15.048 / 16.517  | 14.095 / 20.790 / 48.576 |
| Clutter auto | 12.954 / 22.596 / 27.514 | 14.879 / 24.416 / 28.669 | 23.613 / 32.406 / 50.751 |
| Close 1      | 14.188 / 19.917 / 24.417 | 17.224 / 28.549 / 29.636 | 30.173 / 42.326 / 63.692 |
| Close 2      | 11.285 / 18.472 / 28.334 | 13.280 / 20.469 / 22.296 | 12.082 / 20.268 / 27.368 |
| Close auto   | 9.791 / 10.575 / 15.984  | 20.185 / 25.142 / 38.218 | 13.460 / 20.036 / 27.600 |
| Pose 1       | 0.074 / 0.209 / 0.471    | 0.139 / 0.259 / 0.690    | 0.076 / 0.235 / 0.681    |
| Pose 15      | 0.478 / 0.852 / 1.079    | 0.606 / 0.960 / 1.287    | 0.601 / 0.927 / 1.156    |
| Pose 40      | 4.315 / 7.186 / 23.764   | 7.010 / 7.985 / 11.524   | 7.471 / 9.652 / 23.136   |

`pnpm replay tests/recordings/matar-recording-20261113-080939.json`
and the same with `--pose raw` to show the replay's own spike count.
Main retained 1158/1599 poses, 0 differing presence, at most 0.01 mm
and 0.001° difference, 40 drawn differently. Raw replay drew 1114 with
their own pose and rejected 20 spikes (52 in the original recording).
The file has corners only and bypasses image detection.

Branch replay matched main on both commands. There were 1158 poses in
1599 frames, zero different presence, at most 0.01 mm and 0.001 degrees difference
and 40 different draws. Raw replay drew 1114 own poses with 20 spikes.
These counts check the unchanged pose and spike path only. Neither switch
can act on a file without images.

The initial branch columns used fc68c79. The final columns used 1ab9e70
including the result slot change in 781533e. Both ran on the shared host.
The original standalone detector and pose callbacks, their implementations
and all three input images are unchanged. The proposed float32 renderer
comparison was dropped before running them. Some standalone measurements
exceeded the historical numbers, including the unchanged pose-only cases.
The historical timings alone therefore do not establish a no-slowdown
result. Both worker changes stay opt-in.

## Synthetic renderer

The uncommitted change that rounded the centre to float32 was discarded.
That test can miss narrow ink between matching probes. The replacement
(1ab9e70) skips only regions outside every projected patch on endless
paper fully below the horizon. It leaves the original sample comparison,
noise and blur unchanged and reuses the output bytes for the mask. A new
test checks a quarter-pixel stripe and compares a noisy two-pose render
against a finite sheet that bypasses the shortcut.

A temporary `pnpm bench` case alternated the original f354bf7 renderer
and the branch on the existing 1280 x 720 cluttered synth timing fixture.
All five image pairs were byte-identical. Main took 4707, 4453, 4221,
4275 and 4361 ms. Branch took 1140, 1057, 1108, 964 and 1070 ms.
Median / p95 / max (nearest rank, only five renders) was
4361 / 4707 / 4707 ms on main and 1070 / 1140 / 1140 ms on the branch.
This is test image generation time, outside per-frame detector timing.

The same run checked all three detector fixtures byte for byte against
main. **No bench image changed.** SHA-256 prefixes were `8c8f5a4c75bf`
(clean), `f89ee869ae6e` (clutter) and `61fd37312614` (close).
All use finite paper. Replay reads saved corners and uses no renderer.

## Module worker timings

With `MATAR_ROI=1`, `pnpm bench --silent=false` also runs the four
switch combinations through FrameProcessor. Each row uses the same image,
48 warmups and 240 measured frames per mode, alternating order, with all
15 IDs and a pose required on every frame. These are static images. The
quick-pan-only column measures the cost of enabling prediction on decodable
frames. The pan test separately checks recovery on blurred images.

Milliseconds, median / p95 / max. Total is the worker timing from gray
input to the end of focal processing, with known intrinsics and no focal
updates. It includes 15 scheduled full searches per ROI run. Off is the
branch with both switches disabled. The original main benches above
measure separate stages, without this pipeline.

### Worker total

| Case         | Off                      | ROI                     | Quick pan                | Both                    |
| ------------ | ------------------------ | ----------------------- | ------------------------ | ----------------------- |
| Clean 1      | 13.805 / 22.372 / 27.883 | 1.445 / 12.348 / 21.163 | 13.948 / 22.427 / 28.012 | 1.490 / 12.288 / 21.856 |
| Clean 2      | 8.392 / 14.112 / 16.145  | 1.327 / 7.820 / 14.124  | 8.465 / 14.162 / 16.080  | 1.359 / 7.798 / 12.092  |
| Clean auto   | 15.632 / 22.574 / 48.568 | 1.885 / 12.084 / 27.879 | 17.139 / 22.794 / 39.728 | 1.852 / 12.198 / 22.681 |
| Clutter 1    | 14.166 / 22.738 / 24.088 | 1.342 / 13.191 / 20.761 | 14.063 / 23.555 / 26.019 | 1.336 / 13.196 / 23.987 |
| Clutter 2    | 9.788 / 16.047 / 18.889  | 1.328 / 9.291 / 15.802  | 9.761 / 16.204 / 16.893  | 1.310 / 9.248 / 16.499  |
| Clutter auto | 13.933 / 23.531 / 24.030 | 1.304 / 13.361 / 18.352 | 13.869 / 23.412 / 24.968 | 1.316 / 13.164 / 22.729 |
| Close 1      | 23.860 / 32.355 / 46.408 | 1.925 / 17.421 / 40.828 | 23.599 / 31.310 / 60.926 | 1.880 / 20.499 / 32.878 |
| Close 2      | 14.118 / 22.465 / 38.796 | 1.457 / 12.371 / 22.210 | 14.884 / 23.681 / 38.052 | 1.432 / 12.458 / 22.745 |
| Close auto   | 17.869 / 26.219 / 90.150 | 1.950 / 12.788 / 23.812 | 18.448 / 24.387 / 48.701 | 1.956 / 13.070 / 23.115 |

### Detection only

| Case         | Off                      | ROI                     | Quick pan                | Both                    |
| ------------ | ------------------------ | ----------------------- | ------------------------ | ----------------------- |
| Clean 1      | 12.872 / 21.210 / 26.765 | 0.712 / 11.530 / 20.059 | 13.174 / 21.221 / 24.777 | 0.739 / 11.644 / 20.725 |
| Clean 2      | 7.682 / 12.999 / 15.077  | 0.663 / 7.139 / 12.942  | 7.733 / 13.044 / 14.833  | 0.672 / 7.169 / 11.298  |
| Clean auto   | 14.646 / 21.349 / 47.337 | 0.858 / 11.435 / 26.309 | 16.115 / 21.631 / 38.784 | 0.870 / 11.479 / 21.507 |
| Clutter 1    | 13.339 / 21.998 / 22.988 | 0.675 / 12.542 / 19.669 | 13.283 / 22.463 / 24.910 | 0.665 / 12.493 / 22.970 |
| Clutter 2    | 9.093 / 14.964 / 17.359  | 0.665 / 8.649 / 14.688  | 9.072 / 15.074 / 16.223  | 0.661 / 8.593 / 15.380  |
| Clutter auto | 13.199 / 22.451 / 22.934 | 0.660 / 12.693 / 17.276 | 13.158 / 22.354 / 23.691 | 0.663 / 12.523 / 21.673 |
| Close 1      | 22.901 / 31.277 / 45.284 | 0.924 / 16.731 / 39.411 | 22.847 / 30.104 / 41.996 | 0.897 / 19.543 / 31.520 |
| Close 2      | 13.295 / 21.321 / 37.723 | 0.782 / 11.669 / 20.986 | 14.122 / 22.266 / 36.664 | 0.740 / 11.789 / 21.564 |
| Close auto   | 17.060 / 24.727 / 89.025 | 0.936 / 12.130 / 22.621 | 17.550 / 23.204 / 47.641 | 0.932 / 12.346 / 21.951 |

### Before overwriting result slots

The same worker run used fc68c79 before 781533e changed scratch storage.
Compare within a run given the changing host load. This change avoids
discarding array storage at constant tag count. It applies only to the
opt-in paths.

| Case         | Off                      | ROI                     | Quick pan                | Both                    |
| ------------ | ------------------------ | ----------------------- | ------------------------ | ----------------------- |
| Clean 1      | 15.469 / 24.277 / 29.340 | 1.668 / 12.163 / 23.252 | 14.782 / 24.842 / 32.611 | 1.702 / 11.654 / 25.530 |
| Clean 2      | 11.214 / 15.620 / 18.619 | 1.930 / 8.353 / 16.482  | 11.172 / 15.257 / 21.824 | 1.908 / 8.314 / 14.184  |
| Clean auto   | 16.057 / 22.307 / 25.836 | 1.431 / 11.757 / 20.006 | 13.542 / 22.446 / 27.067 | 1.782 / 12.096 / 22.790 |
| Clutter 1    | 14.343 / 24.631 / 25.969 | 1.365 / 13.456 / 23.345 | 14.548 / 24.778 / 26.846 | 1.373 / 13.868 / 25.126 |
| Clutter 2    | 14.341 / 17.340 / 22.466 | 1.953 / 10.815 / 17.084 | 14.615 / 17.514 / 22.918 | 1.948 / 10.228 / 17.965 |
| Clutter auto | 14.065 / 23.804 / 30.635 | 1.330 / 13.318 / 23.202 | 14.253 / 23.605 / 27.518 | 1.342 / 13.085 / 23.759 |
| Close 1      | 19.174 / 29.924 / 48.669 | 1.407 / 16.753 / 29.687 | 20.346 / 29.837 / 32.589 | 1.465 / 16.818 / 29.375 |
| Close 2      | 18.281 / 23.294 / 34.750 | 1.957 / 16.347 / 23.384 | 18.172 / 22.910 / 32.859 | 1.923 / 13.896 / 23.283 |
| Close auto   | 15.001 / 22.274 / 28.859 | 1.473 / 12.552 / 22.651 | 14.092 / 22.115 / 26.150 | 1.527 / 12.279 / 22.130 |

## Review verification

Rechecked the worker fixes in 308106c with the 492ba73 fixtures. With
both options disabled a temporary tsx comparison loaded the processor
and full detector from f354bf7 and used the same image buffers and
remaining stages for both versions. All 132 result and intrinsics
messages were deeply equal after removing timings. Each of ?1, ?2 and
auto saw 33 edge frames, five pan frames and the full and cropped slip
sequences (three frames each). Debug thumbnails and auto focal were on.

Both replay commands still gave 1158/1599 poses, no presence changes,
at most 0.01 mm and 0.001? difference, and 40 different draws. With
`--pose raw` the replay drew 1114 own poses and counted 20 spikes.
The recording has no pixels. The new synthetic tests reject both the
10/16 and 8/8 row slips with quick pan alone and together with ROI.
The original pan recovers all three blurred frames.

### Failed decodes

After two sharp locks, time only the third frame with no decoded IDs.
ROI was off. Alternate order, 12 warmup pairs and 80 measured pairs
per scene. The median of paired differences (on minus off, before
sorting) was **+1.837 ms** for the first recovered pan frame and
**+0.754 ms** for the rejected full-board slip. The latter fails
the coverage gate before fitting. Values include the full detector.

| Scene   | Worker off             | Worker with quick pan   | Detection off          | Detection with quick pan |
| ------- | ---------------------- | ----------------------- | ---------------------- | ------------------------ |
| Recover | 6.219 / 9.036 / 15.386 | 8.085 / 14.041 / 17.811 | 6.197 / 9.015 / 15.364 | 7.196 / 12.585 / 16.361  |
| Reject  | 3.942 / 7.071 / 8.477  | 4.867 / 7.985 / 16.328  | 3.928 / 7.055 / 8.458  | 4.852 / 7.971 / 16.305   |

### Paired worker runs

All tables give median / p95 / maximum in ms, nearest rank. On this
shared Windows host each mode runs in rotation with 48 warmups. All
observations include scheduled searches. The original nine cases
still require 15 detections and a pose on every frame. The new 320 ? 252
edge view has 20 tags, five of them too close to the edge to sample
all strips. ROI tracks 15 and refreshes all 20. Covering one column
leaves 12 readable and 16 on refresh. Covering two columns forces
full detection on every frame (12 tags) and exercises retry backoff.
This last case measures the cost of fallback, with no ROI hits.

`MATAR_ROI=1 pnpm bench --silent=false` passed all 15 tests.
The 240 measured frames per mode included 15 scheduled scans.
The first run improved median and p95 for every tracking scene.
There were two maximum regressions against Off on the original scenes.
Close 1 with ROI reached 55.245 ms against 54.728 ms and Clean 1
with both reached 24.543 ms against 23.672 ms. The edge and one-column
cases improved on all three measures. With two columns covered, ROI
raised p95 by 0.173 ms and maximum by 2.960 ms.

#### First run, worker total

| Scene        | Off                      | ROI                     | Quick pan                | Both                    |
| ------------ | ------------------------ | ----------------------- | ------------------------ | ----------------------- |
| Clean 1      | 15.026 / 21.087 / 23.672 | 1.705 / 11.854 / 22.370 | 14.753 / 20.830 / 23.315 | 1.631 / 11.917 / 24.543 |
| Clean 2      | 8.714 / 12.702 / 14.814  | 1.419 / 8.229 / 12.607  | 8.969 / 12.684 / 13.822  | 1.421 / 7.898 / 13.043  |
| Clean auto   | 13.678 / 20.619 / 24.314 | 1.521 / 11.502 / 20.213 | 13.671 / 19.749 / 33.409 | 1.506 / 11.106 / 19.911 |
| Clutter 1    | 17.599 / 25.475 / 30.733 | 1.822 / 12.698 / 25.613 | 18.729 / 24.732 / 36.519 | 1.787 / 13.417 / 27.650 |
| Clutter 2    | 9.436 / 16.661 / 33.707  | 1.302 / 8.264 / 14.369  | 9.499 / 17.057 / 22.164  | 1.298 / 8.812 / 18.887  |
| Clutter auto | 14.008 / 23.668 / 31.641 | 1.268 / 11.579 / 24.674 | 13.820 / 23.765 / 33.397 | 1.266 / 11.529 / 21.781 |
| Close 1      | 20.265 / 32.623 / 54.728 | 1.547 / 16.622 / 55.245 | 20.176 / 31.607 / 44.898 | 1.512 / 17.095 / 30.316 |
| Close 2      | 12.131 / 19.265 / 31.790 | 1.250 / 11.006 / 18.533 | 12.112 / 19.417 / 31.206 | 1.284 / 10.889 / 21.778 |
| Close auto   | 14.037 / 20.959 / 48.497 | 1.448 / 12.330 / 34.299 | 13.922 / 20.435 / 32.412 | 1.394 / 12.407 / 29.943 |
| edge auto    | 6.892 / 9.106 / 27.168   | 1.925 / 5.632 / 9.550   | 6.573 / 8.998 / 17.102   | 1.787 / 5.550 / 12.118  |
| partial auto | 5.026 / 7.331 / 12.408   | 1.316 / 4.166 / 10.254  | 5.011 / 7.029 / 16.254   | 1.320 / 3.712 / 6.553   |
| backoff auto | 2.893 / 4.619 / 7.875    | 2.861 / 4.792 / 10.835  | 2.886 / 4.657 / 7.583    | 2.891 / 4.860 / 7.235   |

#### Longer repeat, worker total

With `MATAR_LONG=1` in addition to `MATAR_ROI=1`, the ten static
tests selected by `-t 'regions, (clean|clutter|close-up|edge)'` passed
(720 samples, 45 scheduled scans). The two earlier maximum regressions
did not repeat. Other maxima exceeded Off under varying server load,
including Close auto with ROI and Clutter 2 with both. In both runs
the edge view beat Off on all three measures. Repeated full-frame
fallback can add overhead, particularly on the retry frames.

| Scene        | Off                       | ROI                      | Quick pan                 | Both                     |
| ------------ | ------------------------- | ------------------------ | ------------------------- | ------------------------ |
| Clean 1      | 13.625 / 21.407 / 38.960  | 1.491 / 11.679 / 34.812  | 14.013 / 20.893 / 47.973  | 1.456 / 11.591 / 23.464  |
| Clean 2      | 12.962 / 17.672 / 66.049  | 2.072 / 8.687 / 22.676   | 13.126 / 18.151 / 38.964  | 2.074 / 9.132 / 22.316   |
| Clean auto   | 20.974 / 30.911 / 63.083  | 2.132 / 17.456 / 41.906  | 20.819 / 28.521 / 57.842  | 2.124 / 16.893 / 34.212  |
| Clutter 1    | 22.211 / 31.890 / 59.111  | 2.101 / 18.101 / 47.194  | 22.519 / 31.006 / 53.795  | 2.104 / 16.623 / 41.883  |
| Clutter 2    | 15.172 / 23.957 / 39.097  | 2.107 / 12.088 / 38.217  | 15.360 / 23.877 / 42.832  | 2.106 / 10.856 / 39.561  |
| Clutter auto | 25.405 / 42.915 / 130.156 | 2.140 / 17.851 / 54.590  | 25.109 / 43.280 / 82.630  | 2.155 / 15.813 / 45.869  |
| Close 1      | 34.495 / 76.773 / 130.767 | 2.208 / 32.401 / 87.875  | 34.979 / 75.547 / 120.314 | 2.200 / 33.974 / 103.092 |
| Close 2      | 25.207 / 67.134 / 135.467 | 2.238 / 24.074 / 115.014 | 26.125 / 68.829 / 121.684 | 2.235 / 24.261 / 105.581 |
| Close auto   | 24.140 / 41.931 / 84.761  | 2.230 / 22.380 / 90.496  | 24.252 / 46.935 / 80.746  | 2.245 / 22.064 / 70.766  |
| edge auto    | 6.951 / 9.013 / 19.390    | 1.852 / 4.895 / 9.386    | 6.957 / 8.712 / 27.396    | 1.854 / 4.783 / 8.475    |
| partial auto | 6.205 / 8.693 / 23.032    | 1.534 / 5.326 / 20.692   | 6.225 / 8.543 / 53.547    | 1.534 / 5.094 / 17.390   |
| backoff auto | 5.237 / 9.920 / 27.877    | 5.335 / 10.561 / 56.337  | 5.261 / 8.936 / 41.858    | 5.280 / 10.089 / 34.431  |

### Final run on 5119198

Full scans now defer prediction until a failed decode needs it. With
`MATAR_ROI=1 pnpm bench --silent=false`, all 15 tests passed. At 240
samples per mode ROI alone reduced median, p95 and maximum for both
detection and total worker time in all nine original cases, the edge
view and one-column occlusion. Edge total fell from 4.273 / 7.165 /
14.101 ms to 1.166 / 3.898 / 7.238 ms. The preceding runs show why
one maximum on this machine cannot predict phone latency.

With both options the Close 2 maximum was higher than Off (43.153 vs
35.272 ms total). With two columns covered every frame required a full
scan. ROI backoff kept the median within 0.002 ms of Off but cost
0.053 ms at p95 and 3.709 ms at maximum. Neither feature is enabled
by default. Real-device latency and real blurred video remain untested.

#### Worker total

| Scene        | Off                      | ROI                     | Quick pan                | Both                    |
| ------------ | ------------------------ | ----------------------- | ------------------------ | ----------------------- |
| Clean 1      | 12.941 / 23.063 / 33.828 | 1.463 / 10.514 / 25.037 | 13.043 / 22.920 / 40.649 | 1.409 / 11.290 / 21.302 |
| Clean 2      | 11.677 / 16.658 / 29.259 | 1.958 / 8.218 / 16.262  | 11.171 / 17.543 / 27.023 | 1.854 / 8.017 / 17.650  |
| Clean auto   | 13.115 / 21.021 / 27.359 | 1.381 / 11.485 / 19.088 | 12.753 / 21.565 / 38.045 | 1.459 / 11.261 / 26.254 |
| Clutter 1    | 17.614 / 25.898 / 42.494 | 1.839 / 12.778 / 27.546 | 17.321 / 25.140 / 48.383 | 1.789 / 13.702 / 23.615 |
| Clutter 2    | 12.777 / 20.030 / 37.860 | 1.783 / 9.150 / 19.711  | 12.632 / 19.290 / 29.521 | 1.817 / 9.719 / 22.150  |
| Clutter auto | 13.646 / 23.010 / 32.834 | 1.295 / 11.942 / 23.034 | 13.571 / 23.505 / 30.510 | 1.306 / 11.789 / 30.458 |
| Close 1      | 21.375 / 34.065 / 45.395 | 1.657 / 16.359 / 32.175 | 21.853 / 34.626 / 50.193 | 1.744 / 16.315 / 40.789 |
| Close 2      | 17.199 / 27.622 / 35.272 | 1.933 / 11.616 / 25.161 | 17.151 / 26.973 / 35.254 | 1.881 / 11.656 / 43.153 |
| Close auto   | 12.431 / 19.700 / 24.909 | 1.268 / 10.963 / 23.271 | 12.161 / 21.179 / 33.785 | 1.296 / 10.976 / 23.827 |
| edge auto    | 4.273 / 7.165 / 14.101   | 1.166 / 3.898 / 7.238   | 4.273 / 6.973 / 10.419   | 1.171 / 3.847 / 7.240   |
| partial auto | 3.526 / 6.299 / 11.489   | 0.917 / 3.220 / 7.662   | 3.541 / 6.168 / 8.637    | 0.904 / 3.241 / 6.125   |
| backoff auto | 2.640 / 4.425 / 6.376    | 2.638 / 4.478 / 10.085  | 2.640 / 4.413 / 6.039    | 2.646 / 4.408 / 9.119   |

#### Detection only

| Scene        | Off                      | ROI                     | Quick pan                | Both                    |
| ------------ | ------------------------ | ----------------------- | ------------------------ | ----------------------- |
| Clean 1      | 12.171 / 21.803 / 32.457 | 0.717 / 9.892 / 23.835  | 12.239 / 21.679 / 30.322 | 0.691 / 10.598 / 20.096 |
| Clean 2      | 10.865 / 15.185 / 28.146 | 0.929 / 7.563 / 14.805  | 10.176 / 15.912 / 24.904 | 0.887 / 7.312 / 15.947  |
| Clean auto   | 12.263 / 19.931 / 25.486 | 0.692 / 10.804 / 17.888 | 11.968 / 20.375 / 36.372 | 0.720 / 10.404 / 24.983 |
| Clutter 1    | 16.701 / 24.745 / 41.449 | 0.873 / 12.116 / 26.412 | 16.422 / 24.050 / 47.123 | 0.842 / 13.014 / 22.335 |
| Clutter 2    | 11.900 / 17.958 / 36.694 | 0.844 / 8.531 / 18.461  | 11.681 / 17.991 / 28.299 | 0.825 / 8.124 / 18.480  |
| Clutter auto | 12.879 / 21.915 / 31.653 | 0.640 / 11.359 / 22.030 | 12.880 / 21.968 / 29.137 | 0.652 / 11.216 / 29.173 |
| Close 1      | 20.526 / 32.715 / 41.786 | 0.867 / 15.733 / 31.153 | 20.735 / 33.433 / 48.883 | 0.862 / 15.692 / 39.675 |
| Close 2      | 16.402 / 26.422 / 33.781 | 0.955 / 11.020 / 24.395 | 16.305 / 25.968 / 33.699 | 0.924 / 11.063 / 41.824 |
| Close auto   | 11.768 / 18.605 / 23.897 | 0.666 / 10.409 / 21.293 | 11.481 / 19.914 / 31.777 | 0.662 / 10.421 / 22.712 |
| edge auto    | 3.332 / 5.538 / 12.897   | 0.593 / 3.074 / 5.627   | 3.341 / 5.417 / 8.596    | 0.595 / 3.036 / 6.172   |
| partial auto | 2.899 / 4.997 / 9.658    | 0.510 / 2.659 / 5.590   | 2.902 / 4.945 / 7.369    | 0.504 / 2.604 / 5.000   |
| backoff auto | 2.233 / 3.726 / 5.687    | 2.240 / 3.739 / 7.428   | 2.237 / 3.714 / 5.287    | 2.245 / 3.727 / 8.379   |

#### Failed decodes on 5119198

Using the same pairs as above, the median extra time per failed decode
with quick pan was **1.477 ms for recovery** and **0.856 ms for rejection**.

| Scene   | Worker off            | Worker with quick pan  | Detection off         | Detection with quick pan |
| ------- | --------------------- | ---------------------- | --------------------- | ------------------------ |
| Recover | 4.731 / 7.895 / 9.989 | 6.260 / 9.503 / 10.571 | 4.722 / 7.799 / 9.925 | 5.454 / 8.349 / 9.195    |
| Reject  | 3.903 / 6.164 / 7.263 | 4.841 / 7.958 / 10.321 | 3.889 / 6.130 / 7.249 | 4.825 / 7.941 / 10.298   |
