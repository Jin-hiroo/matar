# Detect lane measurements

Windows, Node 24.18.0, pnpm 10.27.0 via Corepack. Clean main f354bf7.
These measurements are from a shared server. Phone timing is still open.

In the [interleaved worker runs](#worker-total), ROI alone and ROI plus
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
