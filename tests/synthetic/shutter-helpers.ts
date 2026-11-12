/**
 * Shared helpers for the rolling-shutter tests: a hand-held camera path over
 * the demo's board layout, tag corners as a rolling-shutter camera sees them,
 * and where content above the paper ought to appear in such a frame.
 *
 * Poses are `boardFromCamera` (GL, mm, column-major); corners px (pixel
 * centres at integers); times ms. The projection is the synthetic oracle
 * (src/synth/camera.ts), independent of src/pose.
 */
import { boardTagCornersMm } from '../../src/board/corners.js';
import { createBoard, layoutBorderTags, pickTagIds } from '../../src/board/index.js';
import { lookAtPose, projectBoardPoint } from '../../src/synth/camera.js';
import { mulberry32 } from '../../src/synth/random.js';
import type { Board, CameraIntrinsics, Mat4, TagDetection, Vec2, Vec3 } from '../../src/types.js';
import { DEG } from './pose-helpers.js';

export const W = 720;
export const H = 1280;
export const FRAME_MS = 1000 / 30;

/** The demo's board layout: 16 tags of 32 mm round an A4 portrait page. */
export const BOARD: Board = createBoard({
  tags: layoutBorderTags({
    areaMm: { x: 0, y: 0, width: 210, height: 297 },
    originMm: [105, 148.5],
    sizeMm: 32,
    ids: pickTagIds('tag36h11', 16, 'shutter-tests'),
  }),
});

/** Pinhole intrinsics of a W × H frame; the lens centre `dc` px from the image centre. */
export function intrinsics(f: number, dc: Vec2 = [0, 0]): CameraIntrinsics {
  return { width: W, height: H, fx: f, fy: f, cx: (W - 1) / 2 + dc[0], cy: (H - 1) / 2 + dc[1] };
}

/** The test camera: the focal length and lens centre measured on a phone (DEVICE-TESTS.md, 2026-10-25). */
export const K_TRUE = intrinsics(1105, [-1.3, 18.7]);

/** A hand-held camera path: sways of the camera and of the point it looks at, plus tremor. */
export interface Motion {
  distMm: number;
  /** from straight down, degrees */
  tiltDeg: number;
  /** where the camera stands, turned about the board's up axis, degrees (0: the page's bottom edge) */
  azDeg: number;
  /** sway of the camera, mm, at about this frequency, Hz */
  eyeMm: number;
  eyeHz: number;
  /** sway of the point looked at on the paper (the phone turning), mm, at about this frequency, Hz */
  aimMm: number;
  aimHz: number;
  /** tremor at about 8 Hz: camera mm and aim mm */
  tremorEyeMm: number;
  tremorAimMm: number;
}

const base = { distMm: 520, tiltDeg: 33, azDeg: 0 };
/** held as still as a hand does (median 20 px/s in the image); moved slightly (220 px/s); moved quickly (800 px/s) */
export const STILL: Motion = { ...base, eyeMm: 1, eyeHz: 0.4, aimMm: 1, aimHz: 0.5, tremorEyeMm: 0.1, tremorAimMm: 0.15 }; // prettier-ignore
export const SLIGHT: Motion = { ...base, eyeMm: 25, eyeHz: 0.5, aimMm: 25, aimHz: 0.7, tremorEyeMm: 0.5, tremorAimMm: 1 }; // prettier-ignore
export const QUICK: Motion = { ...base, eyeMm: 40, eyeHz: 1, aimMm: 45, aimHz: 1.5, tremorEyeMm: 0.5, tremorAimMm: 1 }; // prettier-ignore

/** The camera pose over time (ms) for a motion: sums of sines with seeded phases and frequencies. */
export function handHeld(m: Motion, seed: number): (tMs: number) => Mat4 {
  const rng = mulberry32(seed);
  const phase = Array.from({ length: 12 }, () => rng() * 2 * Math.PI);
  const rate = Array.from({ length: 12 }, () => 0.7 + 0.6 * rng());
  const s = (i: number, hz: number, t: number) =>
    Math.sin(2 * Math.PI * hz * rate[i]! * t + phase[i]!); // `!`: i < 12
  const tilt = m.tiltDeg * DEG;
  const [ca, sa] = [Math.cos(m.azDeg * DEG), Math.sin(m.azDeg * DEG)];
  const turn = (p: Vec3): Vec3 => [ca * p[0] + sa * p[2], p[1], -sa * p[0] + ca * p[2]];
  return (tMs) => {
    const t = tMs / 1000;
    const eye: Vec3 = [
      m.eyeMm * s(0, m.eyeHz, t) + m.tremorEyeMm * s(6, 8, t),
      m.distMm * Math.cos(tilt) + 0.5 * m.eyeMm * s(1, m.eyeHz, t) + m.tremorEyeMm * s(7, 8, t),
      m.distMm * Math.sin(tilt) + m.eyeMm * s(2, m.eyeHz, t) + m.tremorEyeMm * s(8, 8, t),
    ];
    const aim: Vec3 = [
      m.aimMm * s(3, m.aimHz, t) + m.tremorAimMm * s(9, 8, t),
      0,
      m.aimMm * s(4, m.aimHz, t) + m.tremorAimMm * s(10, 8, t),
    ];
    return lookAtPose(turn(eye), turn(aim), turn([0.03 * s(5, m.aimHz, t), 0, -1]));
  };
}

/** A sensor's readout: `readoutMs` across the frame along `axis`, + = towards +x / +y. */
export interface Readout {
  axis: 'x' | 'y';
  readoutMs: number;
}

/**
 * Where a board-frame point (mm) appears in the frame whose middle is read out
 * at `frameMs`: projected at the time its own image position is read.
 */
export function projectRolling(
  pose: (tMs: number) => Mat4,
  frameMs: number,
  readout: Readout,
  k: CameraIntrinsics,
  p: Vec3,
): Vec2 {
  const size = readout.axis === 'x' ? W : H;
  let t = frameMs;
  let q: Vec2 = [0, 0];
  for (let i = 0; i < 6; i++) {
    q = projectBoardPoint(k, pose(t), p)!; // `!`: the camera is above the board, looking at it
    t = frameMs + readout.readoutMs * ((q[readout.axis === 'x' ? 0 : 1] + 0.5) / size - 0.5);
  }
  return q;
}

/**
 * The board's tags in one frame of the rolling-shutter camera `K_TRUE`, with
 * Gaussian corner noise (σ px per coordinate). Tags not fully inside the
 * frame are left out, and each tag with probability `missP`.
 */
export function rollingDetections(
  pose: (tMs: number) => Mat4,
  frameMs: number,
  readout: Readout,
  noise: () => number,
  sigmaPx: number,
  rng: () => number = () => 1,
  missP = 0,
): TagDetection[] {
  const out: TagDetection[] = [];
  for (const tag of BOARD.tags) {
    if (rng() < missP) continue;
    const cs = boardTagCornersMm(tag).map(([x, z]) =>
      projectRolling(pose, frameMs, readout, K_TRUE, [x, 0, z]),
    );
    if (!cs.every(([u, v]) => u > 4 && v > 4 && u < W - 5 && v < H - 5)) continue;
    const corners = cs.map(([u, v]) => [u + sigmaPx * noise(), v + sigmaPx * noise()] as Vec2);
    out.push({
      id: tag.id,
      corners: corners as TagDetection['corners'],
      hammingBits: 0,
      margin: 100,
    });
  }
  return out;
}

/** The middle of the top face of the demo's 50 mm cube. */
export const CUBE_TOP: Vec3 = [0, 50, 0];

/**
 * How far content drawn with `pose` and `k` lands from where the frame shows
 * the cube's top, px: [dx, dy].
 */
export function cubeTopError(
  truth: (tMs: number) => Mat4,
  frameMs: number,
  readout: Readout,
  pose: Mat4,
  k: CameraIntrinsics,
): Vec2 {
  const shown = projectBoardPoint(k, pose, CUBE_TOP)!; // `!`: in front of the camera
  const real = projectRolling(truth, frameMs, readout, K_TRUE, CUBE_TOP);
  return [shown[0] - real[0], shown[1] - real[1]];
}

/** RMS length of 2-vectors. */
export function rms2(v: readonly Vec2[]): number {
  return Math.sqrt(v.reduce((a, e) => a + e[0] * e[0] + e[1] * e[1], 0) / Math.max(v.length, 1));
}
