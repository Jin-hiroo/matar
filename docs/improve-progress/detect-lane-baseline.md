# Detect lane measurements

Windows, Node 24.18.0, pnpm 10.27.0 via Corepack. Clean main f354bf7.
These are shared server timings, not phone results.

`pnpm bench` passed all four tests. Vitest 5 suppressed the table, so a
second run used a temporary reporter reading `onTestCaseBenchmark`.
Milliseconds, median / p99 / max. All detector cases found 15 tags.

| Case | Main | Branch |
| --- | --- | --- |
| Clean 1 | 16.02 / 27.53 / 27.84 | |
| Clean 2 | 8.15 / 14.06 / 14.21 | |
| Clean auto | 12.24 / 21.33 / 23.73 | |
| Clutter 1 | 14.95 / 21.41 / 21.42 | |
| Clutter 2 | 8.91 / 14.26 / 14.28 | |
| Clutter auto | 12.84 / 20.43 / 20.58 | |
| Close 1 | 17.89 / 27.86 / 29.06 | |
| Close 2 | 14.76 / 21.90 / 22.39 | |
| Close auto | 13.74 / 21.56 / 24.16 | |
| Pose 1 | 0.099 / 0.141 / 0.644 | |
| Pose 15 | 0.950 / 1.411 / 1.899 | |
| Pose 40 | 4.758 / 7.911 / 8.862 | |

Vitest did not expose p95 or samples. A separate Node run with tsx loaded
the same two bench files, replacing just the Vitest fixture with a timing
loop outside the checkout. Per callback, 50 warmups then 240 individual
performance.now() intervals, sorted positions 120 / 228 / 240 (one-based).
Milliseconds, median / p95 / max.

| Case | Main | Branch |
| --- | --- | --- |
| Clean 1 | 13.149 / 21.373 / 23.544 | |
| Clean 2 | 9.354 / 15.044 / 23.112 | |
| Clean auto | 12.747 / 21.642 / 23.700 | |
| Clutter 1 | 14.263 / 22.754 / 25.431 | |
| Clutter 2 | 9.112 / 14.143 / 17.496 | |
| Clutter auto | 12.954 / 22.596 / 27.514 | |
| Close 1 | 14.188 / 19.917 / 24.417 | |
| Close 2 | 11.285 / 18.472 / 28.334 | |
| Close auto | 9.791 / 10.575 / 15.984 | |
| Pose 1 | 0.074 / 0.209 / 0.471 | |
| Pose 15 | 0.478 / 0.852 / 1.079 | |
| Pose 40 | 4.315 / 7.186 / 23.764 | |

`pnpm replay tests/recordings/matar-recording-20261113-080939.json`
and the same with `--pose raw` to show the replay's own spike count.
Main retained 1158/1599 poses, 0 differing presence, at most 0.01 mm
and 0.001° difference, 40 drawn differently. Raw replay drew 1114 with
their own pose and rejected 20 spikes (52 in the original recording).
The file has corners only and bypasses image detection.
