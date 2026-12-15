# Several boards (v0.4): progress notes

Branch `feat/multi-board`, from `origin/main` at 9354aec. Approved by the
maintainer on 2026-12-15. The design: "The API" items 1 to 5 and refinements
R1 to R7 of the multi-board proposal (kept outside this repo). Tasks M1 to M6
in [TASKS.md](../TASKS.md); normative text in ARCHITECTURE.md §6.5 and §7.4.

## Done

- M1 `pickTagIds(family, count, seed, exclude = [])` (src/board/ids.ts). An
  empty `exclude` is pinned against 0.3.0's output (4 seeds + a checksum of a
  whole-family permutation, printed by the 0.3.0 code before the change).
- M2 `checkBoards`, `sameBoard`, `matchBoards`, `MAX_BOARDS`, `BoardsError`
  (src/board/boards.ts); `createTracker({ boards })`, `tracker.boards`,
  `setBoards` (src/tracker/tracker.ts); one filter per board.
- M3 `FrameProcessor` groups detections by board (src/worker/process.ts).
- M4 `MatarThree` `reference`, `update().reference` / `.placements`
  (src/three/matar-three.ts).
- M5 docs (SPEC F13 and §4, §7, §8; ARCHITECTURE §6.3, §6.5, §7.4, §8; README;
  CHANGELOG 0.4.0; TASKS), `package.json` 0.4.0, demo `?boards=2`.
- Tests: src/board/ids.test.ts, src/tracker/boards.test.ts,
  src/worker/process-boards.test.ts, src/three/multi-board.test.ts,
  tests/synthetic/multi-board.test.ts (+ multi-board-helpers.ts).

Not done (by instruction): no `npm publish`, no tag, no GitHub release, no
merge, no PR (the parent thread opens it after a review).

## Decisions

- **Errors.** `BoardsError` is a separate `Error` subclass with
  `name: 'MatarError'`, `code`, `ids`, `boards`, not a `MatarError`
  (src/camera/errors.ts): `MatarError.code` is a `TrackerErrorCode`, which
  tracker error events carry, and board errors never become those events.
  Neither class is exported; apps check `e.code`. Codes: `'overlapping-ids'`,
  `'mixed-families'`, `'too-many-boards'`, `'invalid-boards'` (none, or both
  `board` and `boards`).
- **R7 "union at most the family size"** follows from disjoint IDs of the
  family, so it isn't checked separately. Repeated IDs within one board are
  `createBoard`'s business and aren't flagged as overlaps.
- **Worker protocol stays compatible**: `init` and `board` keep `board`
  (board 0) and add `boards` only with several boards; `result` keeps `pose`
  (board 0's) and adds `poses` only with several. So no existing test changed.
  (Round 1: a `board` message from `setBoards` now always has `boards`;
  one without is `setBoard`'s reset, as 0.3.0 sent it.)
- **"Same board" (R5)** means the same family and the same tag list (IDs,
  centres, sizes, rotations, in order), matched at any index: removing a
  board keeps the others' filters even though their indices shift. A board
  with the same IDs but moved tags is a new board.
- **~~Behaviour change~~ (reverted in round 1, review #5)**: `setBoard(b)`
  resets the filter, `previous` and the focal keyframes even for an equal
  board, exactly as 0.3.0; only `setBoards` keeps equal boards (R5).
- **Focal / shutter feed (item 3)**: the pose fitted to the most tags; the
  first board on a tie.
- **R1 hysteresis** counts pose events (every event, shown or not) in which
  another tracked board has strictly more `usedTagIds` than the reference.
  (Round 1, review #10: per challenger; the same board must lead 3 in a row,
  see below.) "The reference
  has no pose" is read as "not tracked" (`smoothed === null`): a frame without
  a raw pose but within the loss hold doesn't switch, or the reference would
  flicker on every frame missing a pose. With every board lost the reference
  stays (and `tracking` is false) until a board is seen again.
- **R2 placements**: a running mean over up to 30 frames, then exponential
  with weight 1/30 (position lerp, rotation slerp), in mm, output in metres.
  A sample more than 20 mm or 5° off is ignored unless 3 come in a row, then
  the mean restarts there (one blurred frame mustn't restart the mean). A
  placement starts afresh when its board or the reference is lost, on a
  change of reference, and on every other end of motion (tracker restart,
  state change, new orientation). A board tracked by the filter's hold (no
  raw pose that frame) keeps its placement.
- **Per-event views**: each pose event's reference and placements are copied
  into its ring slot (or the pending slot) when it arrives, so `update()`
  shows a frame with the reference it was solved in; `placements` is a reused
  array of reused matrices, valid until the next `update()`.
- **Synthetic tolerances**: the pipeline test's 1 mm / 0.2° holds for boards
  at 46–53 cm. Three A5 boards in one 1280 × 720 frame need the camera at
  75–85 cm, where the 24 mm tags are 30 px wide; there the worst was 1.49 mm,
  so that test uses TASKS I2's 2 mm / 0.5°.

## Checks (2026-12-15, this Windows machine)

- `pnpm lint`: clean.
- `pnpm typecheck`: clean.
- `pnpm test`: 440 passed, 2 failed (442 tests, 41 files). Both failures
  are timing limits on this machine, not caused by this branch (see below).
- `pnpm build`: ok.
- `pnpm size`: core entry + module worker 41.36 kB / 50 kB; `matar/three`
  4.15 kB / 8 kB; worker chunk alone 25.68 kB / 30 kB. No budget changed.
- `pnpm test:e2e`: 16 passed, 1 failed. Ports 5180/5191 were taken by
  another worktree's dev server, so it ran with a copy of the config on free
  ports (not committed), after `pnpm fake-video` (global setup can't spawn
  `pnpm` here). The failure is "Mode switches the background ...; Copy
  report copies the timings": the Windows clipboard returns `\r\n`, and the
  test's pattern ends in `\n`. With `\r?\n` it passes; the test was left
  unchanged.
- `pnpm demo:build`: ok (only Vite's chunk-size warning).

## Open questions / follow-ups

- Device test M6 (two printed boards) is open.
- The demo HUD, report and recording follow board 0 only with `?boards=`.
- `src/synth/synth.test.ts` "renders 1280 × 720 with clutter in reasonable
  time" fails on this machine (3.8 s alone, limit 3 s); `src/synth` isn't
  touched by this branch. Under the full parallel run
  `tests/synthetic/shutter-pipeline.test.ts` "keeps the focal length …" can
  time out at 30 s; it passes alone.
- No Codex review was run from this thread (children start no subagents);
  the parent thread does it before opening the PR.

## Review fixes, round 1 (Codex review of c1b4942, 2026-12-15)

The review is `matar-v04-codex-review-1.md` in the thread-batch folder; the
parent's decisions were followed. Each finding, and where it was fixed:

| #   | Finding                                          | Fixed in                        | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --- | ------------------------------------------------ | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | another board inherits motion/reference by index | 29d736a                         | Boards followed by identity: `PoseEventBoard.board` (b4bda38) per event, remapped with `matchBoards`; another board at the reference index is a change of reference; a removed reference with nothing tracked gives `reference: null`. `MatarThreeUpdate.boards` added so apps know what the indices mean.                                                                                                                                                                                              |
| 2   | replacement drawn on the old sheet               | 29d736a                         | Placement histories move with their board; unmatched (replacement) boards start empty. Matched boards that only moved index keep their history (see "Differs" below).                                                                                                                                                                                                                                                                                                                                   |
| 3   | throwing setBoards splits main and worker        | b4bda38                         | Check, build filters and message (data fields only, `boardData`), post, then commit. Tested with a port that throws, a frame in flight, the getter and filter history.                                                                                                                                                                                                                                                                                                                                  |
| 4   | dropped stale result shortens the motion clock   | 29d736a                         | Chosen: restart prediction on a sequence gap (frame ID > last + 1 while `dtMs` is given). Why: `stats.shutter.dtMs` keeps its documented meaning (the worker's own step); a gap only happens on a dropped stale result, a worker `error` or a `fallback`, all rare; the restart costs one frame of extrapolation; carrying the interval would need the tracker to rewrite a camera statistic or a new field. Without `dtMs` the timestamp step already spans the gap. Tested with real non-null `dtMs`. |
| 5   | equal-board setBoard no longer resets            | 0c2e60c, b4bda38                | `setBoard` = 0.3.0 reset in tracker and worker (a `board` message without `boards`); `setBoards` keeps. Both pinned on populated histories (tracker filter hold; worker `previous` and focal reset). Docs no longer call it an alias.                                                                                                                                                                                                                                                                   |
| 6   | motion gap leaves the old placement mean         | 29d736a                         | A step over 250 ms ends the motion before `place`: samples, hysteresis and placement means cleared. Tested with a 500 ms stall and a moved sheet.                                                                                                                                                                                                                                                                                                                                                       |
| 7   | demo recordings mix coordinate systems           | 706cd29                         | Cheap fix: board 0's tags only, board 0's own visibility, camera = inverse(placements[0]) times the camera (held while board 0 isn't placed). Unit test for the tag filter.                                                                                                                                                                                                                                                                                                                             |
| 8   | focal directions compared across board frames    | 8601816                         | Shared estimate; separation rule within one board (object or `sameBoard`); acceptance needs 3 keyframes of one board. The worker keeps a kept board's object. Fixed-camera, turned-boards test (fails without the fix).                                                                                                                                                                                                                                                                                 |
| 9   | malformed ID can stop the worker                 | 0c2e60c, b4bda38                | `checkBoards` checks the family and ID range synchronously; the worker's detector takes the IDs before anything changes; the host answers failed control messages with `error` and never rejects; `main.ts` also catches. Test: a valid frame after a rejected change, through a promise-chained host.                                                                                                                                                                                                  |
| 10  | alternating challengers switch after one win     | 29d736a                         | Per-challenger streak, reset on a new leader, on a switch and at every end of motion (restart, pause, gap, loss). Stated in the option's doc comment and §7.4.                                                                                                                                                                                                                                                                                                                                          |
| 11  | non-finite sample poisons a placement            | 29d736a                         | Non-finite or non-rigid samples ignored (and break a jump run); the first sample is copied. Tests: invalid first samples, recovery, loss and reacquisition, a rotation-only 8° jump.                                                                                                                                                                                                                                                                                                                    |
| 12  | jump counter spans missing observations          | 29d736a                         | A frame without either raw pose clears the jump run, keeps the mean. Tested with the gap on either side.                                                                                                                                                                                                                                                                                                                                                                                                |
| 13  | single-board TS consumers                        | b4bda38, docs                   | Accepted break, CHANGELOG "Migration from 0.3". `TrackerOptions` = `SingleBoardOptions` or `MultiBoardOptions`; both/neither is a type error. Fixtures in `src/tracker/options-types.test.ts` (`@ts-expect-error`, run by `pnpm typecheck`).                                                                                                                                                                                                                                                            |
| 14  | tests that pass with the behaviour removed       | b4bda38, 29d736a, a4dbcdb       | Distinct filter histories with a retained hold; an older ring slot shown after a newer reference-changing event; placement noise as RMS over 120 frames after warm-up; the pan requires placements whenever both raw poses exist, on both sides of the switch.                                                                                                                                                                                                                                          |
| 15  | worker test can't tell detections from inliers   | 0c2e60c, a4dbcdb                | Fake with rejected IDs, failed solves and corner-moving correction: best by inliers, the exact pose, board and corrected tags, a tie, a null solve. The synthetic test checks each board's used + rejected IDs are exactly its decoded tags (a rejection itself is pinned in the unit test).                                                                                                                                                                                                            |
| 16  | decoder cost text, singleton arrays              | 0c2e60c, b4bda38, 29d736a, docs | ARCHITECTURE §6.5 now says decoding scans 4 codes per ID per quad (64 for one 16-tag board, 512 for eight). Worker and tracker no longer build singleton arrays for one board; the trust check takes the event for board 0. Published arrays stay new per event. No benchmark added.                                                                                                                                                                                                                    |

**Differs from the decisions given:**

- "Replacement or reordered boards start with empty placement history": a
  replacement board starts empty, but a board that only moved to another
  index keeps its own history (it is the same board, matched by tag list).
  Starting it empty would also be safe, but would throw away a converged
  mean for no reason, and "track boards by identity" is the stated goal; no
  board ever inherits another board's history. Easy to change in
  `MatarThree.follow` if wanted.
- #4: restart on a gap, not carrying the interval (see the table).
- `checkBoards` still accepts a board with an empty tag list (0.3.0 did, and
  tracker tests build one); it rejects a `tags` that isn't an array.
- `PoseEventBoard.board` and `MatarThreeUpdate.boards` are new public fields,
  added for #1/#2 (the event-level snapshot the review suggested).

**Checks after round 1** (2026-12-15, this Windows machine):

- `pnpm lint`, `pnpm typecheck` (with the type fixtures), `pnpm build`,
  `pnpm demo:build`: ok.
- `pnpm test`: 467 passed, 2 failed (469 tests, 43 files): the same two
  timing failures as before (synth render 7.5 s under the parallel run
  against a 3 s limit; shutter-pipeline "keeps the focal length" 30 s
  timeout under load, 6/6 passed when run alone in 21 s).
- `pnpm size`: core + module worker 41.83 kB / 50 kB (was 41.36),
  `matar/three` 4.80 kB / 8 kB (was 4.15), worker chunk 25.82 kB / 30 kB
  (was 25.68). No budget changed.
- `pnpm test:e2e` (copy of the config on free ports 5287/5297, deleted
  after): 16 passed, 1 failed, the same Windows clipboard `\r\n` case
  as before ("Copy report copies the timings").

## Review fixes, round 2 (Codex review of c1b4942..d954685, 2026-12-15)

The review is `matar-v04-codex-review-2.md` in the thread-batch folder; the
parent's decisions were followed. Every new test below fails on the code
before its fix (checked by running it against the old source files).

| Item   | Finding                                         | Fixed in         | Notes                                                                                                                                                                                                                                                                                                                                                                                  |
| ------ | ----------------------------------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bug 1  | three.js fallback throws without tracker.boards | 8020a2a          | `boardOf` reads `tracker.boards?.[i]`. Test: a fake tracker with `boards` removed, an event without `boards`, then rows without `board`: no throw, reference 0, camera at the pose, placements right.                                                                                                                                                                                  |
| Bug 2  | mutable boards relabel events, wrong history    | 8e6d387, 8ef99eb | `snapshotBoard` (8e6d387) makes a deep-frozen copy of the data fields; `createTracker`, `setBoard` and `setBoards` copy first and use only the copies (checks, worker messages, `Tracker.boards`, `PoseEventBoard.board`, so the adapter's identity). Tests: in-place ID and geometry edits after the call, deep freeze, an old event keeps its board, equal data keeps the same copy. |
| Risk 1 | grab-listener change drops the grabbed frame    | 9ae4883          | The stale cutoff moves only to the frame in flight (`inFlight`, non-null) and never back. Test: setters called from a `grab` listener on 3 frames (message order board, frame; every result kept), plus a frame in flight still dropped.                                                                                                                                               |
| Risk 2 | malformed family / boards reach the worker      | 8e6d387          | `checkBoards` requires an object with a string `family`, and tags with a finite geometry (`centerMm` 2 finite numbers, `sizeMm` > 0, finite `rotationDeg`). The worker runs `checkBoards` before installing boards, also before the first detector. Host test: two invalid changes between init and frame 1 get `error`s, frames 1 and 2 are solved for the old board.                 |
| Risk 3 | anonymous stand-ins trade histories             | 8020a2a          | `followBoards`: the same object first (any index), then `sameBoard` for real boards only; a stand-in matches only itself, so strictly by index. `boards.ts` now says empty tag lists are all equal. Test: [A, anon, anon] then [A, B, anon] with row 2 held keeps row 2's placement; B starts empty.                                                                                   |
| Risk 4 | a small shear passes the rigid check            | 7c6e53a          | `isRigid` also bounds the three pairwise column dot products by the same 1e-3. Test: element 4 = 0.04 with an identity reference, next to the 1.5 scale case; neither is taken, and a later shear leaves the mean alone.                                                                                                                                                               |
| Docs   | types, ARCHITECTURE, CHANGELOG, README          | dd82965          | `src/types.ts` docs went with the code commits (8e6d387, 8ef99eb). CHANGELOG 0.4.0: boards are copied (Changed), stricter checks, the grab-listener fix (Fixed), and a migration line for identity comparisons.                                                                                                                                                                        |

**Choices made where the decisions left room:**

- A board passed to `setBoards` whose data equals a tracked board's keeps that
  board's existing copy, so `PoseEventBoard.board` stays the same object
  across the change (the adapter's identity shortcut then sees no change).
  `setBoard` always makes a fresh copy (it is the 0.3.0 reset).
- `snapshotBoard` never throws: a malformed board gives a malformed copy,
  which `checkBoards` then rejects with a `BoardsError`. A `boards` value
  that isn't an array is passed on unchanged for the same reason.
- The worker drops its detector when a change brings another family (it is
  made again for the next frame). Only reachable past the tracker's checks
  or through `setBoard`, but cheap to get right.
- The worker unit test's fake detector now refuses IDs from 500 on (inside
  tag36h11), so the detector's own refusal is still tested now that the
  worker's check catches IDs outside the family first.

**Checks after round 2** (2026-12-15, this Windows machine):

- `pnpm lint`, `pnpm typecheck`, `pnpm build`: ok. Each intermediate commit
  also typechecks, and the touched unit tests pass at 8e6d387, 8ef99eb and
  8020a2a.
- `pnpm test`: 474 passed, 2 failed (476 tests, 43 files): the same two
  timing failures as before (synth render 6.6 s against a 3 s limit;
  shutter-pipeline "keeps the focal length" 30 s timeout under load).
- `pnpm size`: core + module worker 42.06 kB / 50 kB (was 41.83),
  `matar/three` 4.91 kB / 8 kB (was 4.80), worker chunk 26.62 kB / 30 kB
  (was 25.82). No budget changed.
- `pnpm test:e2e` (copy of the config on free ports 5287/5297, deleted
  after): 16 passed, 1 failed, the same Windows clipboard `\r\n` case
  ("Copy report copies the timings").
- No Codex re-review from this thread (a child starts no subagents): left to
  the parent.

## Review fixes, round 3 (Codex review of d954685..38cfab5, 2026-12-15)

Fixed by the parent thread (all small, in the board check). Round 4 (Codex,
review of 38cfab5..5db4d79): the four findings fixed, no regression, ready
for a PR; its one low note is fixed in the commit after.

| Finding | Fix |
| --- | --- |
| 1. Bug (blocking): a sparse list `[a, , b]` passed `checkBoards` (forEach skips holes) and broke every later frame in the worker | `checkBoards` visits every index (boards and tags); the tracker copies every index; `too-many-boards` is checked first |
| 2. Risk: the copy turned a `[x, y, z]` or `{0: x, 1: z}` centre into a valid pair | a centre is copied only when it is an array of exactly two values, else NaN (rejected) |
| 3. Risk: a tag hole or an object ID threw a TypeError, not `invalid-boards` | tags checked by index; a tag ID must be a number before the range check; the copy no longer calls the list's own `map` |
| 4. Nit: migration note | CHANGELOG "Migration from 0.3" has a run-time section on board identity |
| Round 4, low: a large sparse tag list made a copy per slot before rejection | the copy stops at the first missing or non-object tag (`INVALID_TAGS`) |

**Checks after round 3** (2026-12-15, this Windows machine): `pnpm lint`,
`pnpm typecheck`, `pnpm build` ok. `pnpm test`: 479 passed, 1 failed (480):
the known synth render time limit (3.95 s against 3 s). size (size-limit
run directly; the `size` script calls `pnpm`, not on this shell's PATH):
core 42.15 kB / 50, `matar/three` 4.91 kB / 8, worker chunk 26.68 kB / 30.
e2e not rerun (no change outside the board check).
