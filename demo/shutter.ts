/**
 * The readout fit behind the demo report's `shutter` line (DEVICE-TESTS.md).
 * A camera that reads its rows out one after another over T ms (rolling
 * shutter) captures each part of a moving board at a different time, so the
 * board comes out skewed. The pose takes most of the skew up by moving the
 * camera, which puts content above the paper off while the paper's outline
 * still fits.
 *
 * Model: a corner at image coordinate a along the readout axis (x or y,
 * analysed-frame px, pixel centres at integers) is captured
 * T · ((a + 0.5) / size − 0.5) ms after the frame's middle. Moving at v px/ms
 * (the slope at this frame of the parabola through the same tag corner in it
 * and the neighbouring frames, which may be unevenly spaced), it was at
 * c − v · that at the middle. T > 0: the readout runs towards +x (+y).
 *
 * `fitShutter` finds, for one axis, the T and the focal-length scale that
 * minimise the pose's reprojection error over the frames given: coordinate
 * descent of golden-section searches, each evaluation refitting every frame's
 * pose by LM (`refinePose`) from the tracker's. The focal length is fitted
 * along with T because a wrong one also leaves a tilted pose's corners off,
 * whatever the motion, while the readout's error follows the motion. Without a
 * rolling shutter, T comes out near 0 and the error doesn't drop.
 *
 * Inputs and outputs: corners px, velocities px/ms, poses `boardFromCamera`
 * (GL, mm, column-major) in, `cameraFromBoard` (CV, R row-major) inside.
 */
import { boardFromCameraGl, cameraFromBoardCv } from '../src/pose/frames.js';
import { PoseProblem, refinePose } from '../src/pose/refine.js';
import type { CameraIntrinsics, Mat3, Mat4, TagDetection, Vec2 } from '../src/types.js';

export type ShutterAxis = 'x' | 'y';

/** One frame for the fit: the corners of tags also found in both neighbouring frames. */
export interface ShutterFrame {
  /** board [x, z] mm per corner, interleaved */
  boardXz: Float64Array;
  /** detected corners, px, interleaved */
  px: Float64Array;
  /** their image velocities, px/ms, interleaved */
  vel: Float64Array;
  n: number;
  k: CameraIntrinsics;
  /** the tracker's pose as `cameraFromBoard` (CV): R row-major, t mm */
  r: Mat3;
  t: Float64Array;
}

/** golden-section steps per search, coordinate-descent rounds, LM iterations per refit */
const GOLDEN_STEPS = 16;
const ROUNDS = 2;
const LM_ITERATIONS = 8;
/** focal-length scale searched, either way */
const F_SCALE_RANGE = 1.15;

/**
 * A frame for the fit from its detections and its neighbours': the `used`
 * tags also found in `prev` (`beforeMs` earlier) and `next` (`afterMs`
 * later), with each corner's velocity at this frame. `corners`: board [x, z]
 * mm per tag ID (TL, TR, BR, BL). Null with fewer than `minTags` such tags.
 */
export function shutterFrame(
  corners: ReadonlyMap<number, readonly Vec2[]>,
  prev: readonly TagDetection[],
  cur: readonly TagDetection[],
  next: readonly TagDetection[],
  used: readonly number[],
  beforeMs: number,
  afterMs: number,
  k: CameraIntrinsics,
  boardFromCamera: Mat4,
  minTags = 4,
): ShutterFrame | null {
  const byId = (ds: readonly TagDetection[]) => new Map(ds.map((d) => [d.id, d]));
  const [p, q] = [byId(prev), byId(next)];
  const tags = cur.filter((d) => used.includes(d.id) && p.has(d.id) && q.has(d.id));
  if (tags.length < minTags || !(beforeMs > 0) || !(afterMs > 0)) return null;
  // the parabola's slope at this frame: with even spacing, (next − prev) / span;
  // otherwise (next − prev) / span would be the velocity halfway between them
  const wNext = beforeMs / (afterMs * (beforeMs + afterMs));
  const wPrev = afterMs / (beforeMs * (beforeMs + afterMs));
  const n = 4 * tags.length;
  const f: ShutterFrame = {
    boardXz: new Float64Array(2 * n),
    px: new Float64Array(2 * n),
    vel: new Float64Array(2 * n),
    n,
    k,
    r: new Float64Array(9),
    t: new Float64Array(3),
  };
  let i = 0;
  for (const d of tags) {
    const bc = corners.get(d.id);
    if (!bc) return null;
    // `!` below: the maps hold every tag in `tags`, 4 corners each
    const [a, b] = [p.get(d.id)!, q.get(d.id)!];
    for (let c = 0; c < 4; c++, i++) {
      const [x, y] = d.corners[c]!;
      f.boardXz[2 * i] = bc[c]![0];
      f.boardXz[2 * i + 1] = bc[c]![1];
      f.px[2 * i] = x;
      f.px[2 * i + 1] = y;
      f.vel[2 * i] = wNext * (b.corners[c]![0] - x) + wPrev * (x - a.corners[c]![0]);
      f.vel[2 * i + 1] = wNext * (b.corners[c]![1] - y) + wPrev * (y - a.corners[c]![1]);
    }
  }
  cameraFromBoardCv(boardFromCamera, f.r, f.t);
  return f;
}

const problem = new PoseProblem();
let moved = new Float64Array(0);

function scaled(k: CameraIntrinsics, fScale: number): CameraIntrinsics {
  return { ...k, fx: k.fx * fScale, fy: k.fy * fScale };
}

/**
 * Refits a frame's pose with its corners moved back to the frame's middle for
 * readout `readoutMs` along `axis` and the focal length × `fScale`. Returns
 * the sum of squared errors (px²); the pose stays in `problem`.
 */
function refit(f: ShutterFrame, axis: ShutterAxis, readoutMs: number, fScale: number): number {
  if (moved.length < 2 * f.n) moved = new Float64Array(2 * f.n);
  const o = axis === 'x' ? 0 : 1;
  const size = axis === 'x' ? f.k.width : f.k.height;
  // `!` below: i < n, buffers hold 2n
  for (let i = 0; i < f.n; i++) {
    const dt = readoutMs * ((f.px[2 * i + o]! + 0.5) / size - 0.5);
    moved[2 * i] = f.px[2 * i]! - f.vel[2 * i]! * dt;
    moved[2 * i + 1] = f.px[2 * i + 1]! - f.vel[2 * i + 1]! * dt;
  }
  problem.set(f.boardXz, moved, f.n, scaled(f.k, fScale), f.r, f.t);
  refinePose(problem, { maxIterations: LM_ITERATIONS });
  return problem.squaredErrors();
}

/** Minimum of `f` on [lo, hi] by golden-section search. */
function golden(lo: number, hi: number, f: (x: number) => number): number {
  const g = (Math.sqrt(5) - 1) / 2;
  let [a, b] = [lo, hi];
  let c = b - g * (b - a);
  let d = a + g * (b - a);
  let fc = f(c);
  let fd = f(d);
  for (let i = 0; i < GOLDEN_STEPS; i++) {
    if (fc < fd) {
      [b, d, fd] = [d, c, fc];
      c = b - g * (b - a);
      fc = f(c);
    } else {
      [a, c, fc] = [c, d, fd];
      d = a + g * (b - a);
      fd = f(d);
    }
  }
  return (a + b) / 2;
}

/** RMS reprojection error over `frames` (px) for readout `readoutMs` along `axis` and focal length × `fScale`. */
export function shutterErrPx(
  frames: readonly ShutterFrame[],
  axis: ShutterAxis,
  readoutMs: number,
  fScale: number,
): number {
  let ss = 0;
  let n = 0;
  for (const f of frames) {
    ss += refit(f, axis, readoutMs, fScale);
    n += f.n;
  }
  return n ? Math.sqrt(ss / n) : NaN;
}

/**
 * The readout (ms, within ±`maxMs`) and focal-length scale that fit `frames`
 * best along `axis`; null without frames or when a refit doesn't converge (a
 * non-finite error would steer every golden-section step the same way).
 */
export function fitShutter(
  frames: readonly ShutterFrame[],
  axis: ShutterAxis,
  maxMs = 50,
): { readoutMs: number; fScale: number } | null {
  if (!frames.length) return null;
  let readoutMs = 0;
  let fScale = 1;
  for (let round = 0; round < ROUNDS; round++) {
    readoutMs = golden(-maxMs, maxMs, (t) => shutterErrPx(frames, axis, t, fScale));
    const s = Math.log(F_SCALE_RANGE);
    fScale = Math.exp(golden(-s, s, (l) => shutterErrPx(frames, axis, readoutMs, Math.exp(l))));
  }
  if (![0, readoutMs].every((t) => Number.isFinite(shutterErrPx(frames, axis, t, fScale))))
    return null;
  return { readoutMs, fScale };
}

/** The pose `refit` gives a frame for (`readoutMs`, `fScale`), as `boardFromCamera` (GL, mm, column-major). */
export function shutterPose(
  f: ShutterFrame,
  axis: ShutterAxis,
  readoutMs: number,
  fScale: number,
): Mat4 {
  refit(f, axis, readoutMs, fScale);
  return boardFromCameraGl(problem.r, problem.t);
}

/**
 * How far the readout moves a frame's content in the image: the point
 * `heightMm` above the board origin and the origin itself, each projected with
 * the pose fitted for (`readoutMs`, `fScale`) and for (0, `fScale`), px apart.
 */
export function shutterShiftPx(
  f: ShutterFrame,
  axis: ShutterAxis,
  readoutMs: number,
  fScale: number,
  heightMm: number,
): { topPx: number; basePx: number } {
  const k = scaled(f.k, fScale);
  const [m1, m0] = [shutterPose(f, axis, readoutMs, fScale), shutterPose(f, axis, 0, fScale)];
  const apart = (h: number) => {
    const [a, b] = [projectGl(m1, k, h), projectGl(m0, k, h)];
    return Math.hypot(a[0] - b[0], a[1] - b[1]);
  };
  return { topPx: apart(heightMm), basePx: apart(0) };
}

/** The board point (0, h, 0) mm in the image through `boardFromCamera` (GL, mm, column-major), px. */
function projectGl(m: Mat4, k: CameraIntrinsics, h: number): Vec2 {
  // `!` below: 16 entries. Camera (GL) = Rᵀ (p − c): rows of Rᵀ are m's columns 0–2
  const [dx, dy, dz] = [-m[12]!, h - m[13]!, -m[14]!];
  const x = m[0]! * dx + m[1]! * dy + m[2]! * dz;
  const y = m[4]! * dx + m[5]! * dy + m[6]! * dz;
  const z = m[8]! * dx + m[9]! * dy + m[10]! * dz;
  return [k.cx - (k.fx * x) / z, k.cy + (k.fy * y) / z];
}
