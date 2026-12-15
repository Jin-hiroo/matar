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
- **"Same board" (R5)** means the same family and the same tag list (IDs,
  centres, sizes, rotations, in order), matched at any index: removing a
  board keeps the others' filters even though their indices shift. A board
  with the same IDs but moved tags is a new board.
- **Behaviour change**: `setBoard(b)` with a board equal to the current one
  now keeps the filter, `previous` and focal keyframes (R5 applied to one
  board). It still drops the result of a frame in flight and restarts the
  rolling-shutter motion (keeps the readout), as before. In the CHANGELOG
  under Changed.
- **Focal / shutter feed (item 3)**: the pose fitted to the most tags; the
  first board on a tie.
- **R1 hysteresis** counts pose events (every event, shown or not) in which
  any other tracked board has strictly more `usedTagIds` than the reference;
  the third in a row switches to the one with the most then. "The reference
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
