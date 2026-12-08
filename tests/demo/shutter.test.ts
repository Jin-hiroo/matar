/**
 * The demo report's readout fit (demo/shutter.ts) on synthetic rolling-shutter
 * corners: a camera moving and turning over a demo board, each tag corner
 * projected at the time its row (or column) is read out, plus noise. The fit
 * must find the readout time and the focal length, and its poses must put a
 * point 50 mm above the paper where the true pose at the frame's middle does.
 */
import { describe, expect, it } from 'vitest';
import {
  fitShutter,
  shutterErrPx,
  shutterFrame,
  shutterPose,
  type ShutterAxis,
  type ShutterFrame,
} from '../../demo/shutter.js';
import { boardTagCornersMm } from '../../src/board/index.js';
import { estimatePose } from '../../src/pose/index.js';
import {
  lookAtPose,
  mulberry32,
  normalSampler,
  projectBoardPoint,
  uniform,
} from '../../src/synth/index.js';
import type { CameraIntrinsics, Mat4, Vec3 } from '../../src/types.js';
import { board, detect, FRAME_MS, K, turn } from './rolling-shutter.js';

const corners = new Map(board.tags.map((t) => [t.id, boardTagCornersMm(t)]));
const TOP_MM = 50;

/** A camera moving at `velMmMs` (board frame) and turning at `spinRadMs` (camera GL axes, rad/ms) from `m0` at t = 0. */
function motion(m0: Mat4, velMmMs: Vec3, spinRadMs: Vec3) {
  const axes = [0, 1, 2].map((c) => [m0[4 * c]!, m0[4 * c + 1]!, m0[4 * c + 2]!] as Vec3);
  // the spin's axis in the board frame
  const w = [0, 1, 2].map(
    (i) => axes[0]![i]! * spinRadMs[0] + axes[1]![i]! * spinRadMs[1] + axes[2]![i]! * spinRadMs[2],
  ) as Vec3;
  const rate = Math.hypot(...w);
  return (tMs: number): Mat4 => {
    const turned = rate
      ? axes.map((a) => turn(a, [w[0] / rate, w[1] / rate, w[2] / rate], rate * tMs))
      : axes;
    const m = new Float64Array(16) as Mat4;
    for (let c = 0; c < 3; c++) m.set(turned[c]!, 4 * c);
    m.set([m0[12]! + velMmMs[0] * tMs, m0[13]! + velMmMs[1] * tMs, m0[14]! + velMmMs[2] * tMs], 12);
    m[15] = 1;
    return m;
  };
}

interface Sample {
  frame: ShutterFrame;
  /** the true pose at the frame's middle */
  truth: Mat4;
  /** the tracker's pose from the skewed corners */
  tracked: Mat4;
}

/**
 * `moving` frames with the camera turning at 0.3–1.5 rad/s and moving at up to
 * 0.3 m/s, and `still` ones, from 380–520 mm at 15–40° tilt, read out along
 * `axis` over `readoutMs`; the tracker's focal length is `fScale` × the true one.
 * The neighbouring frames are `beforeMs` and `afterMs` away; `speedUp`: the
 * motion's rate grows by this fraction per ms (1 at the frame).
 */
function samples(
  axis: ShutterAxis,
  readoutMs: number,
  fScale = 1,
  moving = 16,
  still = 6,
  seed = 7,
  [beforeMs, afterMs, speedUp] = [FRAME_MS, FRAME_MS, 0],
): Sample[] {
  const rng = mulberry32(seed);
  const noise = normalSampler(rng);
  const k: CameraIntrinsics = { ...K, fx: K.fx * fScale, fy: K.fy * fScale };
  const out: Sample[] = [];
  for (let i = 0; i < moving + still; i++) {
    const dist = uniform(rng, 380, 520);
    const tilt = (uniform(rng, 15, 40) * Math.PI) / 180;
    const yaw = uniform(rng, -0.4, 0.4);
    const eye: Vec3 = [
      dist * Math.sin(tilt) * Math.sin(yaw),
      dist * Math.cos(tilt),
      dist * Math.sin(tilt) * Math.cos(yaw),
    ];
    const m0 = lookAtPose(eye, [uniform(rng, -10, 10), 0, uniform(rng, -10, 10)]);
    const dir = uniform(rng, 0, 2 * Math.PI);
    const spin = i < moving ? uniform(rng, 0.3, 1.5) / 1000 : 0;
    const speed = i < moving ? uniform(rng, 0, 0.3) : 0;
    const steady = motion(
      m0,
      [speed * Math.cos(dir + 1), 0, speed * Math.sin(dir + 1)],
      [spin * Math.cos(dir), spin * Math.sin(dir), 0],
    );
    const pose = (t: number) => steady(t + (speedUp * t * t) / 2);
    const [prev, cur, next] = [-beforeMs, 0, afterMs].map((t) =>
      detect(pose, t, axis, readoutMs, noise),
    );
    const est = estimatePose(cur!, board, k);
    if (!est) throw new Error('no pose');
    const frame = shutterFrame(
      corners,
      prev!,
      cur!,
      next!,
      est.usedTagIds,
      beforeMs,
      afterMs,
      k,
      est.boardFromCamera,
    );
    if (!frame) throw new Error('no frame');
    out.push({ frame, truth: pose(0), tracked: est.boardFromCamera });
  }
  return out;
}

/** px between where two poses put the point `TOP_MM` above the board origin (through the true camera). */
function topApartPx(a: Mat4, b: Mat4): number {
  const [p, q] = [a, b].map((m) => projectBoardPoint(K, m, [0, TOP_MM, 0])!); // `!`: in front
  return Math.hypot(p![0] - q![0], p![1] - q![1]);
}

function median(v: number[]): number {
  const s = [...v].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

/** `fitShutter` on frames it must fit */
function fitOf(frames: ShutterFrame[], axis: ShutterAxis): { readoutMs: number; fScale: number } {
  const fit = fitShutter(frames, axis);
  if (!fit) throw new Error('no fit');
  return fit;
}

describe('fitShutter', () => {
  it('gives no fit without frames', () => {
    expect(fitShutter([], 'x')).toBeNull();
  });

  it('finds a 20 ms readout across the width, and the poses it gives put content back', () => {
    const ss = samples('x', 20);
    const frames = ss.map((s) => s.frame);
    const fit = fitOf(frames, 'x');
    expect(fit.readoutMs).toBeGreaterThan(18.5);
    expect(fit.readoutMs).toBeLessThan(21.5);
    expect(Math.abs(fit.fScale - 1)).toBeLessThan(0.01);
    const before = shutterErrPx(frames, 'x', 0, fit.fScale);
    const after = shutterErrPx(frames, 'x', fit.readoutMs, fit.fScale);
    expect(after).toBeLessThan(0.3);
    expect(after).toBeLessThan(before / 2);
    // along the other axis it explains less
    const other = fitOf(frames, 'y');
    expect(shutterErrPx(frames, 'y', other.readoutMs, other.fScale)).toBeGreaterThan(after * 1.5);
    // the content above the paper: off by px with the tracker's pose, within a fraction of that after
    const moving = ss.slice(0, 16);
    const off = moving.map((s) => topApartPx(s.tracked, s.truth));
    const fixed = moving.map((s) =>
      topApartPx(shutterPose(s.frame, 'x', fit.readoutMs, fit.fScale), s.truth),
    );
    expect(median(off)).toBeGreaterThan(2);
    expect(median(fixed)).toBeLessThan(median(off) / 4);
  });

  it('a reversed readout down the height, with the focal length 4 % off', () => {
    const frames = samples('y', -16, 1.04).map((s) => s.frame);
    const fit = fitOf(frames, 'y');
    expect(fit.readoutMs).toBeGreaterThan(-17.5);
    expect(fit.readoutMs).toBeLessThan(-14.5);
    expect(fit.fScale * 1.04).toBeGreaterThan(0.99);
    expect(fit.fScale * 1.04).toBeLessThan(1.01);
  });

  it('neighbours unevenly spaced (a dropped frame) while the motion speeds up', () => {
    // the rate grows 2 % per ms: (next − prev) / span would be the velocity 16 ms after the frame
    const frames = samples('x', 20, 1, 30, 10, 7, [16, 48, 0.02]).map((s) => s.frame);
    const fit = fitOf(frames, 'x');
    expect(fit.readoutMs).toBeGreaterThan(18.5);
    expect(fit.readoutMs).toBeLessThan(21.5);
  });

  it('without a rolling shutter: about 0 ms, and the error stays the noise', () => {
    const frames = samples('x', 0).map((s) => s.frame);
    const fit = fitOf(frames, 'x');
    expect(Math.abs(fit.readoutMs)).toBeLessThan(1.5);
    expect(shutterErrPx(frames, 'x', fit.readoutMs, fit.fScale)).toBeLessThan(0.25);
  });
});
