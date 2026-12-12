/**
 * Static and motion fixtures shared by the guided worker tests and benches.
 * Camera poses are GL boardFromCamera, column-major in mm.
 */
import { lookAtPose, renderBoard } from '../../src/synth/index.js';
import type { Board } from '../../src/types.js';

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
