/**
 * Rolling-shutter self-calibration and correction (ARCHITECTURE.md §5.7):
 * `createShutterEstimator` on tag corners as a hand-held rolling-shutter
 * camera sees them (shutter-helpers.ts), with the pose solved the way the
 * worker does.
 */
import { describe, expect, it } from 'vitest';
import { createShutterEstimator, estimatePose } from '../../src/pose/index.js';
import { lookAtPose, rollPose } from '../../src/synth/camera.js';
import { mulberry32, normalSampler } from '../../src/synth/random.js';
import type { CameraIntrinsics, Mat4, Vec2, Vec3 } from '../../src/types.js';
import { fmt } from './pose-helpers.js';
import {
  BOARD,
  cubeTopError,
  FRAME_MS,
  H,
  handHeld,
  intrinsics,
  K_TRUE,
  QUICK,
  type Motion,
  type Readout,
  rms2,
  rollingDetections,
  SLIGHT,
  STILL,
  W,
} from './shutter-helpers.js';

interface Run {
  /** the estimate at the end, ms */
  readoutMs: Vec2;
  /** the cube's top against the frame, px RMS, over the second half of the run */
  topPx: number;
}

/** `seconds` of `motion` through correct → estimatePose → add (or the plain pose with `correct` false). */
function run(
  motion: Motion,
  readout: Readout,
  k: CameraIntrinsics,
  seed: number,
  correct = true,
  seconds = 12,
): Run {
  const pose = handHeld(motion, seed);
  const noise = normalSampler(mulberry32(seed * 104729 + 7));
  const rng = mulberry32(seed * 7919 + 13);
  const shutter = createShutterEstimator();
  let prev: Mat4 | undefined;
  const errs: Vec2[] = [];
  for (let t = 0; t < seconds * 1000; t += FRAME_MS) {
    const seen = rollingDetections(pose, t, readout, noise, 0.2, rng, 0.03);
    const tags = correct ? shutter.correct(seen, t, W, H) : seen;
    const p = tags.length ? estimatePose(tags, BOARD, k, prev) : null;
    if (!p) continue;
    prev = p.boardFromCamera;
    if (correct) shutter.add(p, BOARD, k);
    if (t >= seconds * 500) errs.push(cubeTopError(pose, t, readout, p.boardFromCamera, k));
  }
  return { readoutMs: shutter.readoutMs, topPx: rms2(errs) };
}

describe('rolling-shutter estimator', () => {
  const K = intrinsics(1130); // a self-calibrated focal length: 2 % long, the lens centre taken as the image centre

  it.each<[string, Readout]>([
    ['20 ms towards +x', { axis: 'x', readoutMs: 20 }],
    ['30 ms towards −x', { axis: 'x', readoutMs: -30 }],
    ['25 ms towards +y', { axis: 'y', readoutMs: 25 }],
    ['12 ms towards −y', { axis: 'y', readoutMs: -12 }],
  ])('finds a readout of %s from quick movement', (_, readout) => {
    for (const seed of [1, 2]) {
      const r = run(QUICK, readout, K, seed);
      const [along, across] = readout.axis === 'x' ? r.readoutMs : [r.readoutMs[1], r.readoutMs[0]];
      console.log(`  ${readout.readoutMs} ms along ${readout.axis}: ${fmt(along, 1)} ms, across ${fmt(across, 1)} ms`); // prettier-ignore
      expect(Math.abs(along - readout.readoutMs)).toBeLessThan(0.15 * Math.abs(readout.readoutMs));
      expect(Math.abs(across)).toBeLessThan(3);
    }
  });

  it('takes most of the slide out of content above the paper', () => {
    const readout: Readout = { axis: 'x', readoutMs: 20 };
    for (const [name, motion, least] of [
      ['slight', SLIGHT, 2],
      ['quick', QUICK, 2.5],
    ] as const) {
      const plain = run(motion, readout, K, 1, false);
      const fixed = run(motion, readout, K, 1);
      console.log(`  ${name}: cube top ${fmt(plain.topPx, 2)} px → ${fmt(fixed.topPx, 2)} px`);
      expect(plain.topPx / fixed.topPx).toBeGreaterThan(least);
    }
  });

  it('stays near 0 without a rolling shutter and leaves the poses alone', () => {
    const readout: Readout = { axis: 'x', readoutMs: 0 };
    for (const motion of [STILL, SLIGHT, QUICK]) {
      const plain = run(motion, readout, K, 3, false);
      const fixed = run(motion, readout, K, 3);
      expect(Math.hypot(...fixed.readoutMs)).toBeLessThan(1.5);
      expect(fixed.topPx).toBeLessThan(plain.topPx + 0.15);
    }
  });

  it("doesn't take a wrong focal length for a readout, nor a readout for one", () => {
    // the 68° prior on this camera: 14 % short; and a saved calibration 16 % long
    for (const f of [948.8, 1282]) {
      const still = run(SLIGHT, { axis: 'x', readoutMs: 0 }, intrinsics(f), 2);
      expect(Math.hypot(...still.readoutMs)).toBeLessThan(3);
      const moving = run(QUICK, { axis: 'x', readoutMs: 20 }, intrinsics(f), 2);
      console.log(`  f ${f}: 0 ms → ${fmt(Math.hypot(...still.readoutMs), 1)} ms, 20 ms → ${fmt(moving.readoutMs[0], 1)} ms`); // prettier-ignore
      expect(Math.abs(moving.readoutMs[0] - 20)).toBeLessThan(5);
    }
  });

  it('is within 1 ms on clean corners, and leaves a frame that stands still alone', () => {
    // no noise, the true intrinsics: only the velocity (a backward difference) limits it
    const readout: Readout = { axis: 'x', readoutMs: 20 };
    const pose = handHeld({ ...QUICK, tremorEyeMm: 0, tremorAimMm: 0 }, 5);
    const shutter = createShutterEstimator();
    let prev: Mat4 | undefined;
    for (let t = 0; t < 8000; t += FRAME_MS) {
      const tags = shutter.correct(
        rollingDetections(pose, t, readout, () => 0, 0),
        t,
        W,
        H,
      );
      const p = estimatePose(tags, BOARD, K_TRUE, prev);
      if (!p) throw new Error('no pose');
      prev = p.boardFromCamera;
      shutter.add(p, BOARD, K_TRUE);
    }
    expect(Math.abs(shutter.readoutMs[0] - 20)).toBeLessThan(1);
    expect(Math.abs(shutter.readoutMs[1])).toBeLessThan(2.5);

    // the same frame twice: nothing moved, so nothing is corrected
    const frozen = rollingDetections(
      () => pose(1000),
      0,
      readout,
      () => 0,
      0,
    );
    shutter.correct(frozen, 9000, W, H);
    const again = shutter.correct(frozen, 9033, W, H);
    expect(shutter.speedPxS).toBe(0);
    again.forEach((d, i) =>
      d.corners.forEach((c, j) => {
        expect(c[0]).toBeCloseTo(frozen[i]!.corners[j]![0], 9); // `!`: same lengths
        expect(c[1]).toBeCloseTo(frozen[i]!.corners[j]![1], 9);
      }),
    );
  });

  it('has no motion across a gap, a restart, or without a tag in both frames', () => {
    const readout: Readout = { axis: 'x', readoutMs: 20 };
    const pose = handHeld(QUICK, 6);
    const shutter = createShutterEstimator();
    const at = (t: number) => rollingDetections(pose, t, readout, () => 0, 0);
    const first = at(0);
    expect(shutter.correct(first, 0, W, H)).toBe(first); // no frame before
    expect(shutter.speedPxS).toBeNull();
    const same = at(0);
    expect(shutter.correct(same, 0, W, H)).toBe(same); // no time since
    expect(shutter.speedPxS).toBeNull();
    shutter.correct(at(33), 33, W, H);
    expect(shutter.speedPxS).toBeGreaterThan(50);
    const late = at(400);
    expect(shutter.correct(late, 400, W, H)).toBe(late); // 367 ms later: a speed, nothing to correct with
    expect(shutter.speedPxS).toBeGreaterThan(50);
    const later = at(1500);
    expect(shutter.correct(later, 1500, W, H)).toBe(later); // 1.1 s later: not even a speed
    expect(shutter.speedPxS).toBeNull();
    shutter.correct(at(1533), 1533, W, H);
    shutter.restart();
    const next = at(1566);
    expect(shutter.correct(next, 1566, W, H)).toBe(next);
    expect(shutter.speedPxS).toBeNull();
    // other tags than in the frame before
    const half = at(1600);
    shutter.correct(half.slice(0, 8), 1600, W, H);
    const rest = at(1633).slice(8);
    expect(shutter.correct(rest, 1633, W, H)).toBe(rest);
    expect(shutter.speedPxS).toBeNull();
    expect(shutter.correct([], 1666, W, H)).toEqual([]);
    // a frame size of 0: passed through as it is
    shutter.correct(at(1700), 1700, W, H);
    const unsized = at(1733);
    expect(shutter.correct(unsized, 1733, 0, H)).toBe(unsized);
    expect(shutter.speedPxS).toBeNull();
  });

  it('knows a phone held still across frames far apart, and counts a turn or an approach as motion', () => {
    const readout: Readout = { axis: 'x', readoutMs: 30 };
    // 5 frames a second, held still: slow, though too far apart to correct with
    const still = handHeld(STILL, 6);
    const shutter = createShutterEstimator();
    for (let t = 0; t <= 2000; t += 200) {
      const seen = rollingDetections(still, t, readout, () => 0, 0);
      expect(shutter.correct(seen, t, W, H)).toBe(seen);
      if (t > 0) expect(shutter.speedPxS).toBeLessThan(40);
    }
    // a turn about the view axis and an approach don't shift the tags' mean
    // position, and skew a rolling-shutter frame all the same
    const eye = (s: number): Vec3 => [0, 436 * s, 283 * s]; // 520 mm away, 33° from straight down
    const turn = (t: number): Mat4 => rollPose(lookAtPose(eye(1), [0, 0, 0], [0, 0, -1]), 0.09 * t);
    const approach = (t: number): Mat4 => lookAtPose(eye(1 - 0.0003 * t), [0, 0, 0], [0, 0, -1]);
    for (const [name, pose, least] of [
      ['a turn at 90°/s', turn, 300],
      ['an approach at 30 %/s', approach, 60],
    ] as const) {
      const moving = createShutterEstimator();
      for (let t = 0; t < 300; t += FRAME_MS) {
        moving.correct(
          rollingDetections(pose, t, readout, () => 0, 0),
          t,
          W,
          H,
        );
      }
      console.log(`  ${name}: ${fmt(moving.speedPxS!, 0)} px/s, skew ${fmt(moving.skewPx!, 1)} px`); // `!`: frames 33 ms apart
      expect(moving.speedPxS).toBeGreaterThan(least);
    }
  });

  it('gives tags new in a frame the motion of the others', () => {
    const readout: Readout = { axis: 'x', readoutMs: 20 };
    const pose = handHeld({ ...QUICK, tremorEyeMm: 0, tremorAimMm: 0 }, 7);
    const shutter = createShutterEstimator();
    let prev: Mat4 | undefined;
    for (let t = 0; t < 6000; t += FRAME_MS) {
      const tags = shutter.correct(
        rollingDetections(pose, t, readout, () => 0, 0),
        t,
        W,
        H,
      );
      const p = estimatePose(tags, BOARD, K_TRUE, prev);
      if (p) {
        prev = p.boardFromCamera;
        shutter.add(p, BOARD, K_TRUE);
      }
    }
    // the next frame, once with all its tags known from the frame before, once with half of them new
    const before = rollingDetections(pose, 6000, readout, () => 0, 0);
    const now = rollingDetections(pose, 6000 + FRAME_MS, readout, () => 0, 0);
    const twin = createShutterEstimator();
    for (const [est, seen] of [
      [shutter, before],
      [twin, before.filter((_, i) => i % 2 === 0)],
    ] as const) {
      est.correct(seen, 6000, W, H);
    }
    // `twin` has no readout of its own: compare the velocities through `speedPxS` and the corrected corners of `shutter`
    const all = shutter
      .correct(now, 6000 + FRAME_MS, W, H)
      .map((d) => d.corners.map((c) => [...c]));
    twin.correct(now, 6000 + FRAME_MS, W, H);
    expect(twin.speedPxS! / shutter.speedPxS!).toBeCloseTo(1, 1); // `!`: both have motion
    // every corner moved back by its own motion: up to 20 ms × ±0.5 × the speed
    const moved = all.map((cs, i) => cs.map((c, j) => Math.hypot(c[0]! - now[i]!.corners[j]![0], c[1]! - now[i]!.corners[j]![1]))); // prettier-ignore
    expect(Math.max(...moved.flat())).toBeGreaterThan(1);
    expect(Math.max(...moved.flat())).toBeLessThan((shutter.speedPxS! / 1000) * 20 * 0.6 + 1);
  });
});
