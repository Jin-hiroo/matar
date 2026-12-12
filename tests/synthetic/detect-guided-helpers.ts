/**
 * Static and motion fixtures shared by the guided worker tests and benches.
 * Camera poses are GL boardFromCamera, column-major in mm.
 */
import { lookAtPose, renderBoard } from '../../src/synth/index.js';
import { BOARD, FRAME_MS, K_TRUE } from './shutter-helpers.js';
import type { Board, CameraIntrinsics } from '../../src/types.js';

export function squareGrid(cols: number, rows: number): Board {
  return {
    family: 'tag36h11',
    tags: Array.from({ length: cols * rows }, (_, id) => ({
      id,
      centerMm: [
        60 * ((id % cols) - (cols - 1) / 2),
        60 * (Math.floor(id / cols) - (rows - 1) / 2),
      ],
      sizeMm: 40,
      rotationDeg: 0,
    })),
  };
}

export function edgeView() {
  const board = squareGrid(5, 4);
  const k = { width: 320, height: 252, fx: 400, fy: 400, cx: 159.5, cy: 125.5 };
  // 1 px/mm, top row at v = 5.5 px and bottom row ending at v = 225.5 px.
  const image = renderBoard({
    board,
    intrinsics: k,
    boardFromCamera: lookAtPose([0, 400, 10], [0, 0, 10]),
    blurSigmaPx: 0.8,
  });
  return { board, k, image };
}

const tilt = (35 * Math.PI) / 180;
const base = lookAtPose([0, 540 * Math.cos(tilt), 540 * Math.sin(tilt)], [0, 0, 0]);

export function pan(ms: number) {
  const a = ms * 0.0023;
  const m = base.slice(); // non-null reads below index the fixed 4x4 matrix
  for (let i = 0; i < 3; i++) {
    m[i] = base[i]! * Math.cos(a) - base[i + 8]! * Math.sin(a);
    m[i + 8] = base[i]! * Math.sin(a) + base[i + 8]! * Math.cos(a);
  }
  return m;
}

export function panImage(f: number) {
  const ms = (f - 1.5) * FRAME_MS;
  // Two sharp locks, then 25 equal samples centred in a 10 ms shutter.
  return renderBoard({
    board: BOARD,
    intrinsics: K_TRUE,
    boardFromCamera:
      f < 2 ? pan(ms) : Array.from({ length: 25 }, (_, i) => pan(ms + (i - 12) * 0.4)),
    blurSigmaPx: 0.8,
    noiseSigma: 2,
    supersample: 2,
    seed: 7 + f,
    pageMm: { min: [-105, -148.5], max: [105, 148.5] },
  });
}

export function rowSlip(k: CameraIntrinsics = K_TRUE) {
  const sharp = (pitchRad: number) => lookAtPose([0, 500, 0], [0, 0, -500 * Math.tan(pitchRad)]);
  // The exposure is centred a whole row away from the predicted camera.
  const blurred = Array.from({ length: 25 }, (_, i) => {
    const z = 48.2 + (i - 12) * 0.44;
    return lookAtPose([0, 500, z], [0, 0, z]);
  });
  return [sharp(-0.15), sharp(-0.075), blurred].map((boardFromCamera) =>
    renderBoard({ board: BOARD, intrinsics: k, boardFromCamera, blurSigmaPx: 0.8, supersample: 2 }),
  );
}
