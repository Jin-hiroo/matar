/**
 * Synthetic rolling-shutter detections for the demo's readout tests: the demo
 * board seen by a moving camera, each tag corner projected at the time its
 * coordinate along the readout axis is read out, plus noise.
 */
import { demoBoard } from '../../demo/board.js';
import type { ShutterAxis } from '../../demo/shutter.js';
import { boardTagCornersMm } from '../../src/board/index.js';
import { intrinsicsFromFov, projectBoardPoint } from '../../src/synth/index.js';
import type { Mat4, TagDetection, Vec2, Vec3 } from '../../src/types.js';

export const board = demoBoard();
/** the true camera: 720 × 1280 portrait, f ≈ 1100 px */
export const K = intrinsicsFromFov(720, 1280, 36.2);
export const FRAME_MS = 1000 / 30;
const NOISE_PX = 0.15;

/** `v` turned by `angle` (rad) about the unit `axis` (Rodrigues). */
export function turn(v: Vec3, axis: Vec3, angle: number): Vec3 {
  const [c, s] = [Math.cos(angle), Math.sin(angle)];
  const d = axis[0] * v[0] + axis[1] * v[1] + axis[2] * v[2];
  const x: Vec3 = [
    axis[1] * v[2] - axis[2] * v[1],
    axis[2] * v[0] - axis[0] * v[2],
    axis[0] * v[1] - axis[1] * v[0],
  ];
  return [0, 1, 2].map((i) => v[i]! * c + x[i]! * s + axis[i]! * d * (1 - c)) as Vec3;
}

/**
 * Every tag's corners in the frame at `frameMs`, each at the time its
 * coordinate along `axis` is read out (`readoutMs` across the frame, + =
 * towards +x / +y), with noise.
 */
export function detect(
  pose: (tMs: number) => Mat4,
  frameMs: number,
  axis: ShutterAxis,
  readoutMs: number,
  noise: () => number,
): TagDetection[] {
  const size = axis === 'x' ? K.width : K.height;
  return board.tags.map((tag) => {
    const cs = boardTagCornersMm(tag).map(([x, z]) => {
      let t = frameMs;
      let p: Vec2 = [0, 0];
      for (let i = 0; i < 5; i++) {
        p = projectBoardPoint(K, pose(t), [x, 0, z])!; // `!`: the camera is above the board
        t = frameMs + readoutMs * ((p[axis === 'x' ? 0 : 1] + 0.5) / size - 0.5);
      }
      return [p[0] + NOISE_PX * noise(), p[1] + NOISE_PX * noise()] as Vec2;
    });
    return { id: tag.id, corners: cs as TagDetection['corners'], hammingBits: 0, margin: 100 };
  });
}
