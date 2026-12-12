# Detect lane

Branch `feat/detect-roi-quickpan` from f354bf7. See the
[measurements](detect-lane-baseline.md) for main, the initial implementation
and the final worker comparisons. Neither option is enabled by default.

- 7a40a22 adds `detector.roi` for module workers. It scans the full image on
  the same frame when support drops and refreshes every 16th attempt.
  781533e overwrites reusable result slots. In 450 seeded observations,
  all IDs matched full detection. Clean/noisy corner RMS was 0.033/0.137 px
  against truth and 0.030/0.112 px against full detection.
- fc68c79 adds independent `detector.quickPan`. The synthetic 132 degree/s
  pan recovered all three blurred frames lost by full detection, within
  0.5 mm and 0.1 degree. A wrong frame, blank image, stale prediction,
  excess residual and camera jump were rejected. Inferred IDs do not
  grant C10 trust or enter calibration. No new per-frame message fields
  or main-thread processing are needed. Both options are additive changes
  to TrackerOptions.detector and WorkerOptions.
- 09044cf measures all four modes on identical images with periodic scans.
  ROI improved median, p95 and maximum in all nine paired worker cases.
  Quick pan alone sometimes cost time. Some unmodified standalone detector
  and pose cases ran slower than the historical baseline. Phone latency
  and real blurred frames still need a device clip. The replay matched
  main at 1158/1599 poses and 20 raw spikes. It contains no pixels.
- Dropped the uncommitted float32 comparison. The original renderer missed
  its 3 s test budget under load. 1ab9e70 skips provably empty paper and
  preserves subpixel strokes. All three bench images matched main byte
  for byte. The timing fixture fell from 4361 to 1070 ms median.
- 46bb54d accepts CRLF in the Windows clipboard assertion. All 17 Playwright
  tests passed with one worker. Lint, typecheck and size passed. Core plus
  worker was 42.73 kB, worker alone 27.73 kB and three 3.23 kB.
- All 415 tests in 39 files passed with
  `pnpm test --maxWorkers=4 --testTimeout=120000 --silent=false`.
  The default 30 s timeout expired on the shutter pipeline under load.
  No repository timeout, test tolerance or timing budget was relaxed.
  All 13 benchmark tests passed with `MATAR_ROI=1`.

## Review fixes on 5d1e3fb

- Reproduced all four findings before editing production code. At 500 mm
  with the demo board, a 48.2 mm Z slip gave 10 inferred IDs and 0.047 px
  RMS at Z = 0.11 mm. Cropping to the middle rows gave eight false IDs
  with every eligible prediction matched. The edge view rescanned on
  frame two, sustained occlusion attempted 567 strip searches in 64 frames,
  the retreat lost all nine IDs at refresh, and focal acceptance skipped
  reacquisition.
- 90abab5 preflights each strip and backs off repeated misses. The edge
  and partial-occlusion regression tests pass. Quick pan now checks
  solver inliers against all sampleable predictions and rejects a second
  translated layout supporting all or all but one inlier (minimum six).
  Both row slips are rejected. The original pan still recovers 3/3.
- a3992c9 covers the two slips. The refresh tests reproduced the stale
  decimation and stale focal prediction separately. Counting decoded ROI
  frames for auto decimation retains nine tags at frame 16. After a real
  focal estimate with both modes enabled the next frame scans once, then
  resumes ROI. All four refresh tests pass.
- 308106c passed typecheck, lint and size (43.23 kB core with worker,
  28.23 kB worker, 3.23 kB three). The replay retained 1158 poses and
  20 raw spikes. With both options disabled, 132 synthetic worker outputs
  matched main except timings. Added paired edge, occlusion and failed
  decode measurements and reused the same pan renders in the tests.
- 492ba73 adds the paired fixtures. The first two runs had lower ROI
  medians and p95s throughout tracking, including the edge. Maximum
  time regressed in a different scene in each run. Deferred prediction
  math during scheduled scans and backoff until needed by quick pan.
  Clock discontinuities still reset motion before any scan.
- Final run on 5119198 passed 15 benches. ROI improved median, p95 and
  maximum in the nine original scenes, edge and one-column occlusion.
  Edge total was 1.166 / 3.898 / 7.238 ms against 4.273 / 7.165 / 14.101.
  Quick pan added 1.477 ms for recovery and 0.856 ms for rejection
  (paired medians). Both options together had a higher Close 2 maximum.
  Two-column occlusion forced full scans and cost 0.053 ms at p95 and
  3.709 ms at maximum with ROI. See the baseline for all runs.
- The first overlapping runs missed the renderer budget (3948 ms) and
  demo wobble limit (1.03 px). Separate runs passed all 421 tests in
  40 files (four workers, 120 s Vitest timeout) and 17 Playwright tests
  (one worker). The prediction change landed during the full suite.
  Reran all 10 guided tests on 5119198, all passed. No tolerance or
  repository timeout changes. Lint, typecheck and size passed (43.26 kB
  with worker, 28.25 kB worker, 3.23 kB three). Both replay commands
  retained 1158 poses and raw replay counted 20 spikes.
