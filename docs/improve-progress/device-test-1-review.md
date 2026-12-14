# Review: gyro timing fix (be62a3e..b1a971a)

Reviewed commits 01ee4d4, 14a4f9f, 63f68df and b1a971a on improve/2026-12,
against CLAUDE.md, ARCHITECTURE.md §5.8 and device-test-1.md. Review only:
no source was changed.

No high-severity defect found. With the gyro off the change is inert, and
the estimator does what the doc says. The findings below are about state
lifetime, test strength and replay fidelity.

## Findings

### 1. Medium: the fitted offset and gain survive every reset, including a clock source switch

`src/pose/motion.ts:111` (`reset`) clears the ring, the anchor and the
clock, but not `offsetMs`, `gain`, `#sums` or `#fittedSum`. `reset()` runs
on a board change, new intrinsics, a frame path change
(`src/worker/process.ts:179`, `restart`), an orientation change, a new ring
generation and a non-continuous clock (`process.ts:195-196`).

The offset is measured relative to the prediction clock, and that clock
changes origin when the source of the time changes. `PredictionClock.tick`
uses rVFC `captureTime` when it exists and `shownMs - captureLagMs`
otherwise. The device note puts the two 30 to 40 ms apart on Android, and
the sensor matched the fits about 90 ms before display time.

Failure scenario: a phone delivers `captureTime` on the VideoFrame path,
and the estimator settles on, say, 45 ms. The tracker then falls back to
the canvas path (`opaque-frame`, which the tracker test covers). The worker
restarts, and the clock now runs on display time with lag 0. The right
offset there is about 90 ms, but carries keep reading the samples 45 ms
early. That is the timing error this change set out to remove. The decayed
sums still hold the old pairs, so it takes on the order of 10 to 20 moving
anchor pairs (0.5 to 1 s of decoded motion) to flip. A gain of 0 learned
while the sheet moved with the phone also carries over to a new board or a
new session after `Tracker` reset, so the first carries there hold still.

Suggested fix: add `resetTiming()` (offset 0, gain 1, sums and
`#fittedSum` 0). Call it from `FrameProcessor.restart()` (frame path
change) and from `setBoard`, and when `PredictionClock` switches between
`captureTime` and the display estimate. `#hasCapture` flips there; expose
the flip as a return value or flag. Keep the estimate across ordinary
non-continuous clock resets and orientation changes, where the device
timing stays the same. Add a test: learn 90 ms on one clock, switch the
source and assert offset 0 (or relearned) before the first carry.

### 2. Medium: the new tests only exercise roll about the camera axis; two code mutations survive

`tests/synthetic/pose-motion.test.ts:797-851` drives only `gamma` at
screen angle 0, so `#compare` only ever sees the z component of
`turnVector` (`src/pose/motion.ts:280-288`). I ran two mutations of
`motion.ts` against `tests/synthetic`, `src/tracker`, `src/worker` and
`tests/replay` (204 tests). Both passed every test (the file was restored
afterwards):

- negating `out[0]` and `out[1]` in `turnVector` (a sign error on pitch and
  yaw);
- dropping the `!this.ageMs` gate at `motion.ts:179`, so a carried pose
  would act as the first fit of a pair.

I checked `turnVector` by hand: it takes vee((aᵀb − bᵀa)/2) from the
column-major poses, which matches the right-multiplied Rodrigues step in
`#turn`. So the current code is right, but nothing guards it.

Failure scenario: a later edit swaps a sign or an axis in `turnVector`, or
mishandles the screen rotation for x and y. For real pitch and yaw the
sensed and fitted turns then point opposite ways, `sums[j]` goes negative
and the gain drops to 0. Every carry becomes a hold, and CI stays green.

Suggested fix: run `lateSensor` with an angular velocity that has x, y and
z parts (alpha, beta, gamma) and a nonzero screen angle (90°). Add a case
where the fit after a carry would teach the wrong offset if it were
compared.

### 3. Low to medium: a fit the tracker later rejects has already been used to learn timing

`src/pose/motion.ts:179` calls `#compare(raw)` while finishing frame N. The
tracker's spike veto for that same fit (`rejectPrevious`, set when the One
Euro filter refuses it) only reaches the worker with frame N+1
(`begin`, `motion.ts:145`). By then the pair is already in `#sums` and
`#fittedSum`. Only jumps over 10° are excluded (`SPIKE`).

Failure scenario: a bad fit 6° off (a near-ambiguous single-tag flip that
`history.resolved` still passes, or a corner mismatch) between two good
ones adds 36°² to `#fittedSum`. Normal pairs add 1 to 4°². Decaying by
0.9 per pair, that dominates the ratio for about 20 pairs, so the gain
reads 1 even while the sheet moves with the phone. It also biases the
offset toward wherever the sensed turn happens to be large.

Suggested fix: keep the pair in a pending slot and add it to the sums at
the next `begin` unless `rejectedPrevious` is set (no allocation, one more
Float64Array of 3 × 13 values). Or drop pairs whose fitted turn exceeds,
for example, 3 times the largest sensed turn.

### 4. Low: gain 0 turns a carry into a hold that expires and hides the content

`src/pose/motion.ts:189` still carries with `gain` 0, which returns the
anchor unchanged as `'carried'`, and expires it after `maxCarryMs`
(150 ms by default). After expiry the tracker keeps `smoothed` null until
a fit. With the gyro off the filter would hold the last pose for
`lostAfterMs` (300 ms by default).

Failure scenario: the sheet is held and moved with the phone, so the gain
drops to 0 (it reached p10 0.32 in the shake, and 0 whenever
`sums[j] <= 0`). A 200 ms loss then hides the cube at 150 ms. With the
gyro off it would have stayed on screen as a hold. The sensor adds nothing
in this case but still shortens the hold.

Suggested fix: below a small gain (for example 0.1), return `undefined`
from `finish` so the visual hold applies, or document that gain 0 still
limits the hold to `maxCarryMs`.

### 5. Low: offset choice at full gain is biased when the gain is small; fit noise inflates the gain

`src/pose/motion.ts:232` picks the offset by the error at gain 1:
Σ|v − g_i|². For a stationary signal the minimum still sits at the true
offset, but as the true gain approaches 0 the error tends to Σ|g_i|². The
choice then goes to the offset with the least sensor energy, which is
arbitrary. The gain at `motion.ts:235` divides by that smallest sensed
energy, so it is biased upward. Separately, `#fittedSum` includes the
squared noise of the visual fits. A ratio of sizes is not shrunk by noise,
as ARCHITECTURE.md §5.8 says, but it is inflated by it.

Failure scenario: the sheet moves with the phone (true gain about 0.1).
The offset jumps between candidates from pair to pair, the gain reads
0.3 to 0.5, and when the sheet is put down the carries start at a wrong
offset until enough still-sheet pairs pass. The device numbers (median
0.51 in the shake) may include some of this.

Suggested fix: rank offsets by normalised correlation
Σg·v / √(Σg² Σv²), or by the error at each offset's own best gain. Then
correct the "isn't shrunk by timing noise" sentence in §5.8 to say the
ratio is inflated by fit noise.

### 6. Low: the sample ring can be too short for the largest offsets at high sensor rates

`MOTION_ROWS` is 32 (`src/pose/motion.ts:23`). `#compare` needs samples
back to `timeMs − offset − dtMs` (up to 150 + 100 ms), within 40 ms of the
oldest row. At 60 Hz (iOS Safari, Chrome) 32 rows cover about 530 ms,
which is enough. At 200 Hz they cover 155 ms, and for 66 to 100 ms pairs
offsets above about 90 to 110 ms fail. Those trials score `SPIKE` and add 0
to the sensed sum.

Failure scenario: a browser or device that fires `devicemotion` at
100 to 200 Hz with a real 120 ms offset. Pairs that span a dropped frame
penalise the right offset, and the estimate settles lower.

Suggested fix: size the ring from the maximum window ((150 + 100 + 40) ms
at the highest expected rate), or skip a pair for every offset when any
offset lacks coverage, rather than penalising only that offset.

### 7. Low: replay does not mirror the tracker on two points (test tool only)

- `tests/replay/replay.ts:166-168` pushes samples with column 0 (recorder
  arrival `performance.now()`). The live tracker pushes `e.timeStamp`
  (`src/tracker/tracker.ts:795`), which recordings from 63f68df store as
  column 7. Suggested fix: use `row[7]` when present so replays of new
  recordings time samples the way the tracker does.
- `tests/replay/replay.ts:194` calls `filter.update(raw, f.t)`. The comment
  says it mirrors `Tracker.onResult`, but the tracker passes
  `gap` as `reuseHold` (`tracker.ts:589`). In gaps the replayed
  `visualHold` is then `#output()` rather than the last accepted pose.
  Suggested fix: pass `gap` as the third argument.

## Checked and found fine

- **Gyro off, gravity only, defaults:** `#limitMs` is 0, so `finish` returns
  before `#compare`. With the gyro on and nothing fitted yet, offset 0 and
  gain 1 make `timeMs - 0` and `x * 1` exact identities in IEEE, so the
  output is bit-identical.
- **`turnVector` sign and frame:** checked by hand against
  `mat3Mul(rotation, delta, rotation)` (right-multiplied, in camera axes,
  column-major Mat4 in, row-major Mat3 scratch). The comment states both
  layouts.
- **Gain range and division:** `sums[j] > 0` implies `sums[j + 1] > 0` (same
  decayed weights, Cauchy-Schwarz), so there is no division by zero. The
  gain is in [0, 1]. NaN rates (missing gyro) fail
  `!(max <= 2000)` in `#turn`, and `!(dtMs > 0 && dtMs <= 100)` excludes NaN
  `#lastMs`.
- **Gain 0 recovers:** it is recomputed on every moving pair. Quiet pairs
  leave it unchanged, and the next moving pairs on a still sheet push
  `sums[j]` positive within a few pairs.
- **Anchor pairing:** the compare runs only for a resolved fit following a
  resolved fit that was not carried. A failed fit after a decode, a
  `rejectedPrevious` and a carry all break the pair.
- **Carry with an offset:** the windows [T(k−1) − offset, T(k) − offset]
  chain correctly from the anchor, and a positive offset only reads older
  samples that are already in the ring. A negative offset that lacks
  future samples fails coverage, so it cannot win.
- **Hot path:** no allocation or closures in `#compare` or `#turn`; fixed
  scratch (`#pair`, `#sums`, `#trial`, `#fitted`, `#sensed`). The cost is
  13 integrations per decoded pair (the doc measured about 8 µs). No
  change to worker messages.
- **No browser globals** at module top level in the changed library code.
  Units in names (`offsetMs`, `dtMs`), `aFromB` names kept.
- **Recording format:** `cameraClocks` is optional and `isRecording`
  accepts it absent. The eighth motion column is ignored by the replay
  (destructures seven) and by `analyse.ts`/`Gyro`. Older recordings still
  load. `captureTime` and `receiveTime` exist in the TypeScript DOM lib
  typings. The per-frame closure and `shift()` in `demo/record.ts` are
  demo-only.
- **Clocks:** the ring uses `e.timeStamp`, and both `captureTime` and the
  display estimate use the `performance.now()` timeline. The fitted offset
  absorbs the remaining difference, apart from finding 1.
- **Tests fail on the old code:** with `be62a3e`'s `motion.ts` both new
  `pose-motion` tests fail. The old tracker fixture (125 °/s against still
  fits) still passes on the new code, so the fixture change is a semantic
  cleanup, not something the change needed to pass.
- **Runs:** `npx vitest run`: 41 files, 489 tests passed.
  `npx tsc --noEmit -p .`: clean. `npx tsx scripts/replay.ts <device
  recording> --gyro on --lag 30` runs and prints the per-second summary.
- **No U+2014, U+2015 or HTML dash entity** in any file the commits touch (two
  existing title dashes were replaced).
