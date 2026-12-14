# Review: the clip replay fix (device test 2)

Reviewed `git diff df788f0 bc0fa4e`: `baf2a51` fix(scripts): run clips with
the session's detector switches and clock (`scripts/clip-to-recording.ts`)
and `bc0fa4e` (`docs/improve-progress/device-test-2.md`). Code review only;
no source changed. The clips and session recordings were read from outside
the repo and every output went to a scratch folder outside the repo.

Verdict: the switches are passed correctly, the clock alignment has the
right sign and lands on the real plateau for both of the maintainer's clips,
and the doc's numbers reproduce. The weak point is that the corner match has
no quality gate, so it fails silently (reports a confident shift) for a
wrong session or a still clip, and the new "only clip" fallback makes the
wrong-session case easier to hit.

## Findings

### 1. Medium: the corner match accepts any minimum, however bad

`scripts/clip-to-recording.ts:175-219` (`clockShiftMs`), with the fallback
at `scripts/clip-to-recording.ts:86-88`.

**Defect.** `clockShiftMs` returns the arg-min shift whenever 30 or more
frames were comparable at it. There is no check that the best cost means
the corners actually match (it is capped at 30 px per frame, and any shift
where 30 frames share 4 tag IDs with a session frame within 16 ms gives a
finite cost). With the same board in every session, a wrong pairing always
produces a finite minimum. The script then moves the frames and prints
"frames moved N ms ... to match the session's tag corners".

**Failure scenario.** Measured: clip 1's frames placed on session B's clock
(what happens when a renamed clip is run against another session that has a
single clip, which the new fallback now accepts as "taken") give a best
cost of **27.2 px** at **-530 ms**, against 0.04 px for the right pairing.
The script would apply -530 ms, attach session B's motion sensor to clip 1
and report a match. Before this commit the same mistake printed "does not
list this clip: times start at 0, no motion sensor". The same silent
failure happens if the session's analysed size or orientation differs from
the clip's (the corners are compared in raw pixels, while
`startIntrinsics` at line 234 already allows a scaled size).

**Suggested fix.** Reject the match when the best mean corner difference is
above about 1 px (or when under half of the comparable frames are below
1 px), return null and say why; print the best cost and frame count in
`shiftNote`; when `taken` came from the single-clip fallback, say so in the
output ("assumed to be the session's only clip, <file>"), and on a rejected
match drop the motion sensor instead of attaching it.

### 2. Low: a still clip gives an arbitrary shift

`scripts/clip-to-recording.ts:201-219`.

**Defect.** The match has no contrast test. When the camera barely moves,
every shift within ±1 s pairs frames with nearly the same corners, so the
cost curve is flat and the minimum is set by noise.

**Failure scenario.** Synthetic test: every clip frame and session frame
given the same tag corners plus 0.05 px noise (a phone held still) picks
**-182 ms** (true -323 ms), reported as a match. Real gentle motion is
enough: clip 1's first 40 frames (about 1 px per frame) still give a clear
minimum (0.52 px at -350 against 2.75 px at -500), and every 60-frame window
of both clips with a finite cost picked a shift inside the true plateau. So
this only bites on a take that is still for its whole length, where a wrong
gyro alignment also matters least; the output is still misleading.

**Suggested fix.** Require the best cost to be clearly below the cost at,
say, ±50 ms and ±100 ms from it (for example under half), else return null
("too little motion to align").

### 3. Low: "the middle of the best run" is the middle of an exact tie, biased to the plateau edge

`scripts/clip-to-recording.ts:213` (and the doc comment at 168-173, the
doc's Changes section).

**Defect.** The run is extended only when `c === best` exactly. Shifts on
the plateau compare slightly different frame sets (`n` changes as frames
near the 16 ms edge fall in or out), so their costs are never exactly equal
across the whole plateau, and dropping a frame with a larger error lowers
the per-frame mean. The minimum therefore sits where a frame or two drops
out, at the plateau edge, and the "run" collapses to one or a few shifts.

**Failure scenario.** Clip B: the plateau of correct pairings is -334 to
-320 ms (0.057 px, 212 or 213 frames); the pick is -320, its last shift
(centre -327). Clip A: plateau -334 to -320, pick -323 with the session's
switches but -320 with ROI off or `--decimate 2` (a different set of frames
with 4 or more tags). The bias is under 8 ms, a quarter of a frame, so it
does not change the doc's conclusions, but the reported shift moves with
unrelated detector switches.

**Previous reviewer's point, checked.** "Shift 0 with only one pair can
score lower than the plateau" does not hold for this code: at shift 0 clip
A compares 201 frames at 24.0 px. A frame needs 4 shared tags (`m < 32`) and
a shift needs 30 frames, and over the whole ±1 s range the curve has one
clean basin (A: 25.9 px at -1000, 4.6 at -350, 0.04 on the plateau, 5.4 at
-300, 24.0 at 0). The underlying concern, that the frame set is not fixed
across shifts, is what causes this edge bias.

**Suggested fix.** Treat shifts within a small tolerance of the best (for
example 0.01 px or 5 %) as one run and take its middle, or score every shift
on a fixed set of frames (those comparable at the best shift) and count a
missing pairing as the cap.

### 4. Low: `--decimate` is not recorded in the output

`scripts/clip-to-recording.ts:127-138`.

**Defect.** `roi`, `quickPan` and the deadline are written into the output
recording's options, but `decimate` is not (`Recording.options` has no
field for it), so a recording made with `--decimate 1` or `2` looks the same
as one made with auto. Only the console line says which was used.

**Failure scenario.** Two output files from an A/B run, re-read later with
`pnpm replay`, cannot be told apart except by file name.

**Suggested fix.** Put it in the `page` string (for example
`clip x.mp4 of /?fast&clip, decimate 2`) without changing `src/types.ts` or
the recording format, or add an optional `decimate` field to
`Recording.options` in `demo/recording.ts`.

### 5. Low: on a failed match the motion sensor is still attached at the recorder's clock

`scripts/clip-to-recording.ts:151-159`.

**Defect.** When `clockShiftMs` returns null, the motion rows are attached
anyway, on the recorder's start, which on this phone is known to be about
320 ms off. The note says the times are from the recorder's start, but a
later `pnpm replay` reads the sensor table as if aligned.

**Suggested fix.** Leave `motion` empty and set `motionSensor` to a reason
("not aligned: too few frames to match"), or keep it but mark the reason in
`motionSensor`.

### 6. Low (pre-existing, not changed here): frame times by index

`scripts/clip-to-recording.ts:254-269` and `src/worker/process.ts:209`.

- `framePtsMs` drops lines that do not parse (`pts_time` of `N/A`, which
  some WebM files give), which would shift every later frame onto the wrong
  time. Not triggered here: ffprobe and the decoder both give 295 (A) and
  298 (B) frames. The ffmpeg warning "non monotonically increasing dts to
  muxer" printed for both clips comes from the `image2pipe` muxer and drops
  nothing (counts match). Suggest using `best_effort_timestamp_time` and
  keeping a placeholder for unparsable lines, or failing when the count
  differs from the decoded frames.
- The quickPan deadline is measured with this PC's wall clock, so a replay
  with quickPan on does not reproduce the phone's deadline cut-offs. No
  effect on this test (quickPan made 0 poses in every configuration, and the
  doc's tally ran with the deadline off), but worth a line in the header
  comment.

## What I checked and found fine

- **Switch precedence.** `--roi`, `--quickpan`, `--decimate` override the
  session; without them the session's `roi`/`quickPan` are used, and a
  session without the fields (older recordings) or no session gives off,
  which matches the old behaviour. `on|off` and `1|2|auto` are validated.
  The deadline comes only from the session and only when quickPan is on;
  session A records none, so the processor's 12 ms default applies, as on
  the phone. The demo records `roi`/`quickPan` only when the module worker
  ran them (`demo/main.ts:724-726`), so the script does not turn on switches
  the phone did not use. `decimate` 'auto' is the detector default and the
  demo never sets it.
- **Clock maths and sign.** The search pairs `f.t + shift` with session
  frames and `shiftTimes` adds the same `shift` to `t`, `at`, renders,
  `cameraFrames`, `cameraClocks` and `savedAt`; `exposures` is empty in a
  clip recording. The motion window now uses the shifted first and last
  frame times (A: sensor rows 30,992.6 to 41,926.9 ms around frames 31,480.1
  to 41,430.25). The pipeline runs on unshifted times, which is harmless
  since it is given no motion samples. Session and clip frames are in time
  order (no backward steps), as the merge pointer needs.
- **Frame matching.** The decoder and ffprobe agree on frame counts, the
  clip and session sizes are both 720 × 1280, and both clips are variable
  frame rate (17 to 44 ms frame durations), which the PTS-based times
  handle.
- **The user's clips.** Clip A with session A: 295 frames, 254 with a pose
  (roi on, quickPan on), -323 ms. Clip B with session B: 298 frames, 230
  with a pose (both off), -320 ms. Both shifts lie on the true plateau
  (finding 3). A: 254 poses with both off, ROI only, quickPan only and
  decimate 2, 252 with decimate 1; the lost frame IDs are identical across
  the four switch combinations, and B is identical with both on. B with
  decimate 2: 235. All match the doc's tables (41, 43, 41 lost; 68, 63
  lost).
- **The doc's replay claim.** `pnpm replay` on clip B's output: 0 to
  20 °/s bin 25 frames, 100 % with a pose; the same file moved back 320 ms:
  13 frames, 85 %. Clip A: 100 %. As the doc says. (The doc's 0.08 px mean
  corner difference for A is 0.043 px with the script's per-coordinate
  measure; a different metric in the scratch script, not a contradiction.)
- **Doc conclusions** that depend on the script (identical lost sets,
  decimation counts, the 320 ms shift) follow from what the script now
  does. The ROI argument (`decoded ?? detector.detect`) matches
  `src/worker/process.ts:204-205`.
- **Checks.** `npx tsc --noEmit -p .`: clean. `npx vitest run`: 496 tests
  in 41 files passed.
- **CLAUDE.md.** No em dash, U+2015 or HTML mdash entity in either changed
  file. No network use (ffmpeg and ffprobe run locally). `git show --stat`:
  `baf2a51` touches only `scripts/clip-to-recording.ts`, `bc0fa4e` only the
  doc; no clip, session recording or attachment path is in git or named in
  the doc. Every new `!` has a comment saying why it holds; the header
  comment documents the new flags and the fallback.
