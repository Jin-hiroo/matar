# Re-review: gyro timing review fixes (aa41aaf..585af99)

Reviewed 0123fd6, 6ddc278 and 585af99 on improve/2026-12 against the seven
findings in `device-test-1-review.md`, the "Review fixes" section of
`device-test-1.md`, CLAUDE.md and ARCHITECTURE.md §5.8. Review only: no
source was changed. Mutations were applied one at a time and the files
restored; `git status` was clean afterwards.

All seven findings are fixed. No high or medium defect found. The findings
below are low: one documentation gap about when the timing resets, one bias
that remains in how uncovered offsets are scored, and tests that leave a
few of the new branches unguarded.

## Findings

### 1. Low: the timing also resets on pause, resume, a worker error and a camera reopen, which the docs do not say

`src/worker/process.ts:158-163` (`restart`) now calls `resetTiming()`.
`restart()` is not only the frame path change: the worker runs it for every
frame message with `resetPrediction` (`src/worker/host.ts:41`), and the
tracker sets that flag in `#resetSource` (`src/tracker/tracker.ts:778-787`).
That covers a pause (page hidden, track muted), `stop`, a `fallback`, any
frame `error`, and a reacquired camera, as well as the path change.
ARCHITECTURE.md §5.8 says the offset and gain restart "on a frame path
change or camera restart, and on a new board".

Failure scenario: the user switches apps for a moment (page hidden, then
visible) on the Android phone from the device test. The camera stream may
keep the same timing, but the first frame after resume restarts with
offset 0 and gain 1. Until a moving pair of fits is learned, a loss is
carried with the samples about 90 ms late, which is the error the original
fix removed. A single transient frame `error` does the same. The cost is
small (one moving pair relearns most of it), so this is about the doc, not
the code.

Suggested fix: either document it in §5.8 ("on any prediction reset the
tracker requests: a pause, a worker error, a frame path change or a camera
restart, and on a new board"), or carry a reason with `resetPrediction`
and call `resetTiming()` only on a path change or a reopened camera.

### 2. Low: offsets are still scored on different sets of pairs, which biases both the choice and the gain

`src/pose/motion.ts:236-247` and `:255-271`. An offset without samples
counts as zero sensed turn, so it adds 0 to Σ g·v and Σ g², while the
fitted sum `sums[2 * OFFSETS]` includes every learned pair. Two effects:

- The correlation of an offset covered in a fraction c of the pairs is
  scaled by about √c against the same offset fully covered. A fully
  covered neighbour 15 ms away wins whenever its correlation with the truth
  exceeds √c.
- The gain √(Σ fitted² / Σ sensed²) at the winner is inflated by about
  1/√c, since the fitted sum has pairs the winner never sensed.

Measured on the device recording (instrumented replay, gyro and gravity on,
1,070 candidate pairs): with `captureLagMs` 0, offset 0 lacked samples in
118 pairs (11 %), because the display-estimate clock runs ahead of the
newest reading at grab time; offset 90 in 8 (0.7 %) and 150 in 24 (2 %),
mostly the first pair after each of the 16 `PoseMotion.reset()` calls,
which empties the history. With lag 30: offset 90 in 17 of 1,076 (1.6 %).
So on this phone, where the winner is 90 ms, the effect is under 1 % of
gain. It matters on a device whose true offset is near the uncovered edge:
at c = 0.89, a 2.5 Hz shake and a true offset of 0, the 15 ms neighbour
(correlation cos 13.5° = 0.97 > √0.89 = 0.94) wins.

Failure scenario: a browser whose sensor timestamps line up with the
display estimate (true offset 0 on the display clock). About 11 % of pairs
lack the newest readings for offset 0, so the estimator settles on 15 ms
with a gain about 6 % high, and carries turn 15 ms late and slightly too
far.

Suggested fix: keep a fitted sum per offset (13 more doubles in `#pair`
and `#sums`, added only where the offset was covered), and rank by
Σ g·v / √(Σ g² · Σ v²ⱼ) and compute the gain as √(Σ v²ⱼ / Σ g²ⱼ), so each
offset is judged on the pairs it covered. Or skip a pair for every offset
when any offset from 0 to 150 ms lacks samples (keeping the negative ones
optional). Either needs a few bytes of the 0.12 kB left in the worker
budget.

### 3. Low: four of the new branches survive mutation

Run against `tests/synthetic/{detect-quickpan,detect-refresh,pan,pose-motion,pose-shutter}.test.ts`,
`src/tracker`, `src/worker` and `tests/replay` (136 tests); each passed
every test:

- `binary search one too far`: starting the scan one reading after the
  last one at or before `start` (`motion.ts:291`). The first partial
  interval then uses the next reading's rate. The 200 Hz test tolerates it.
- `uncovered pair learned`: dropping `loudest >= 0` from the pending
  condition (`motion.ts:247`), so a pair no offset covers decays the sums
  and adds its fitted turn, which raises the gain.
- `no gg > SPIKE skip`: dropping `if (gg > SPIKE) continue` (`motion.ts:242`).
- `rank by error at full gain` (the aa41aaf metric on the new sums) fails
  only "scales a carry by how much of the sensed turn the fits show". The
  new test at `tests/synthetic/pose-motion.test.ts:586` ("times a sensor
  whose turns the sheet mostly shares by correlation") passes with the old
  metric. Its failure on aa41aaf comes from the other changes (coverage
  scoring), not from the ranking it is named after.

Failure scenario: a later edit reintroduces one of these and CI stays
green. The code is right today (the binary search was checked against the
linear scan below).

Suggested fix: a pair test with a reading exactly at the window start and
a rate step between readings, compared against a hand-integrated turn at
1e-9; a pair with no coverage asserting `gain` and `offsetMs` unchanged; a
sensed turn over 10° at one offset; and a variant of the line 586 test
where the shake does not grow, or a direct comparison of the two metrics,
so the correlation itself decides.

### 4. Low (doc): the size note is slightly stale

`device-test-1.md` gives core plus worker as 45.53 / 50 kB. A fresh build
of 585af99 measures 45.58 kB (worker 29.88 / 30 kB and three 3.24 / 8 kB
match). The worker chunk has 0.12 kB left, so finding 2's fix, or the next
change to the worker, will need the budget looked at.

## Checked and found fine

1. **Timing resets.** `PredictionClock.switched` is computed on every tick
   as `direct !== #hasCapture` before `#hasCapture` updates. First frame:
   `#hasCapture` starts false, so a first frame with `captureTime` sets
   `switched` and calls `resetTiming()` on defaults (a no-op); without it,
   no switch. Alternating presence switches, and also breaks the clock, on
   every flip; that is the intent (the two clocks need different offsets),
   but a browser that drops `captureTime` on odd frames would never learn.
   Nothing suggests one does (the source is fixed per browser:
   rVFC metadata or the rAF fallback without it). `restart()` does not
   touch the clock, so `switched` stays correct after it. In `process`
   the order is `restart()` (path change), `tick`, `resetTiming()` on a
   switch, then `begin`, so a pending pair from the old source is dropped
   before `begin` could learn it. Non-continuous ticks of the same source
   and orientation changes call only `reset()`, which keeps `#sums`,
   `offsetMs` and `gain`. `setBoard` clears both. Mutations: removing the
   `switched` call, `restart`'s call, `setBoard`'s call, the sums fill or
   the pending clear in `resetTiming` each fail the new test.
2. **Equivalent mutant claim.** Correct. `turnVector` feeds only
   `dot(g, v)`, `dot(g, g)` and `dot(v, v)`, and both g and v go through
   it, so any orthogonal change applied inside it (sign flips, axis swaps)
   leaves every dot product unchanged. Both negating x and y and swapping
   x and y pass all 136 tests, as they must. The `#turn` mapping is
   guarded: reversing the screen rotation fails 6 tests, negating y only
   8, negating x only 4, including the new landscape test each time.
3. **Pending pair.** Learned only at the next `begin` with a batch that is
   not `rejectedPrevious`, and cleared there in every case. No other
   frame can come between: one frame is in flight, `begin` is the first
   motion call of the next frame, and the ring's `rejected` flag is read
   into that frame's batch after `onResult` set it. Every path that drops
   the next batch also drops the pair: `read()` returns undefined only
   after a ring reset (`begin(undefined)` clears it); an `opaque-frame`
   fallback or a frame `error` makes the tracker request `resetPrediction`
   (`restart`, `resetTiming`); `Tracker.setBoard` posts `board`, and
   `FrameProcessor.setBoard` clears it whether it runs before or after the
   in-flight frame (the async `reader.read` can let it run first; then
   `reset()` breaks `#lastMs` and the stale result is ignored by
   `staleUpTo`). A pair pending over `setIntrinsics`, an auto-focal reset,
   a clock break or an orientation change is learned, which is correct:
   both fits and the samples belong to one clock source. A carry cannot
   intervene: `ageMs > 0` blocks the compare, and the frame after a pair
   is decoded. Mutations: learning despite the veto, learning at compare
   time, and not clearing `#pending` in `begin` each fail the rejection
   test.
4. **MIN_GAIN.** `gain` changes only in `#learn`, at a `begin` after a
   decoded frame, which set `ageMs` to 0. So `gain < 0.1` is only ever
   seen with `ageMs === 0`, and `finish` returns `undefined`, not `null`.
   In the tracker that gives `#carrying` false and `#gyroLost` false, so
   `gap` is false and `filter.update(raw, t, false)` holds as with the
   gyro off. No display-loss latch, and `visualHold` is undefined. A carry
   in progress cannot see its gain change. Removing the check fails the
   moving-sheet test.
5. **Correlation arithmetic.** `sums[j + 1] === 0` implies
   `sums[j] === 0`, so the ratio is 0/0 = NaN, and `NaN > score` is false:
   the offset is skipped. Nonzero over zero cannot happen (g = 0 gives
   g·v = 0). If every offset is NaN, `best` stays 0 and `sums[0] > 0` is
   false, so the gain is 0 (correct: fits turned, the sensor saw nothing).
   Strict `>` keeps offset 0 on ties. A NaN fit makes `Math.max(loudest,
vv)` NaN and blocks the pending flag, so NaN cannot enter the sums.
   Sums only decay when a new pair of at least 0.3° is added, so they do
   not shrink towards denormals. The gain stays in [0, 1].
6. **History and binary search.** Batches stay at most 32 rows
   (`MotionRing` is still sized by `MOTION_ROWS`), so messages are
   unchanged; only the worker's copy grows to 64 rows. `row()` wraps by
   `data.length`, which is 64 × 7 for the history. The ring timestamps are
   strictly increasing within a generation (`MotionRing.push` drops
   non-increasing ones, and the worker clears its history on a new
   generation), which the binary search needs. It returns the last
   reading at or before `start`, or 0. Every earlier reading k has
   `t_k ≤ t_{k+1} ≤ start`, so its interval ends at or before `start` and
   the old scan would have skipped it before any coverage check. Whole
   replays of the device recording with gyro on (lag 0 and 30, with and
   without masked frames) give identical hashes of every replayed frame
   with the binary search and with the linear scan. The 200 Hz test fails
   with 32 rows.
7. **Replay timing.** Column 0 still gates availability
   (`t > f.at - f.ms`, the arrival time, as the tracker sees an event when
   it arrives) and column 7 times the reading (`eventMs ?? t`, as the
   tracker pushes `e.timeStamp`). `MotionRing.push` drops non-increasing
   stamps in both. The test fails when the replay times by column 0. The
   device recording has 7 columns, so its replays are unchanged. The
   `gap` argument: with a pose, `reuseHold` is ignored; without one,
   `#hold` is the last accepted output and `#output()` rebuilds the same
   unchanged state, so the values match, as the fix note says.

Also:

- **Gyro off and gravity only are bit-identical** to aa41aaf: hashes of
  every replayed frame of the device recording match with no motion and
  with gravity only, plain and with every 12th decoded frame masked
  (aa41aaf's `motion.ts`, `process.ts` and `replay.ts` swapped in, then
  restored). With the gyro off `#limitMs` is 0, so `finish` returns before
  `#compare` and nothing is ever pending.
- **Hot path:** `#learn`, the binary search and the new branches allocate
  nothing and create no closures. `resetTiming`'s `fill` runs only on a
  reset. The carried `slice()` is unchanged.
- **CLAUDE.md:** no browser globals at module top level, units in names,
  header comment updated, Mat3 and Mat4 layouts stated.
- **No U+2014, U+2015 or HTML dash entity** in any file the three commits
  touch, nor in this file.
- **Runs:** `npx vitest run`: 41 files, 496 tests passed.
  `npx tsc --noEmit -p .`: clean. `npx prettier --check` on the changed
  files: clean. Build and `size-limit`: worker 29.88 / 30 kB, core plus
  worker 45.58 / 50 kB, three 3.24 / 8 kB, all within budget.
