/**
 * Several boards in one rendered frame (ARCHITECTURE.md §6.5, §9.1): boards
 * lying on one table, each placed in a common table frame by an in-plane
 * transform `tableFromBoard` (a rotation about +Y and a shift on the paper
 * plane, mm). `tableBoard` gathers every board's tags into one board in the
 * table frame for `renderBoard`; `boardFromCameraOf` gives each board's true
 * `boardFromCamera` (GL, mm, column-major) for a camera in the table frame.
 *
 * In-plane rotations follow the tags' own sense (§2.3): positive = clockwise
 * on the printed page, seen from above (+Y), so a tag's `rotationDeg` adds
 * up. The matrix maths here is independent of src/math (test oracle).
 */
import { createBoard, layoutBorderTags, pickTagIds } from '../../src/board/index.js';
import type { Board, Mat4 } from '../../src/types.js';

const DEG = Math.PI / 180;

/** Where a board lies on the table: its origin at (xMm, zMm), turned `rotationDeg` clockwise. */
export interface Placement {
  xMm: number;
  zMm: number;
  rotationDeg: number;
}

/** `tableFromBoard` (column-major, mm) of a placement. */
export function tableFromBoard(p: Placement): Mat4 {
  const c = Math.cos(p.rotationDeg * DEG);
  const s = Math.sin(p.rotationDeg * DEG);
  // board (x, z) → table (c·x − s·z + X, s·x + c·z + Z): clockwise on the page (z down)
  // prettier-ignore
  return Float64Array.of(c, 0, s, 0, 0, 1, 0, 0, -s, 0, c, 0, p.xMm, 0, p.zMm, 1) as Mat4;
}

/** a · b, column-major 4 × 4. */
export function mul(a: Mat4, b: Mat4): Mat4 {
  const out = new Float64Array(16) as Mat4;
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      let v = 0;
      for (let k = 0; k < 4; k++) v += a[k * 4 + r]! * b[c * 4 + k]!;
      out[c * 4 + r] = v;
    }
  }
  return out;
}

/** Inverse of a rigid transform (column-major). */
export function invRigid(m: Mat4): Mat4 {
  const out = new Float64Array(16) as Mat4;
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) out[c * 4 + r] = m[r * 4 + c]!;
  for (let r = 0; r < 3; r++) {
    out[12 + r] = -(out[r]! * m[12]! + out[4 + r]! * m[13]! + out[8 + r]! * m[14]!);
  }
  out[15] = 1;
  return out;
}

/** Every board's tags in the table frame, as one board (IDs are disjoint). */
export function tableBoard(boards: readonly Board[], places: readonly Placement[]): Board {
  const tags = boards.flatMap((b, i) => {
    const p = places[i]!;
    const c = Math.cos(p.rotationDeg * DEG);
    const s = Math.sin(p.rotationDeg * DEG);
    return b.tags.map((t) => ({
      ...t,
      centerMm: [
        c * t.centerMm[0] - s * t.centerMm[1] + p.xMm,
        s * t.centerMm[0] + c * t.centerMm[1] + p.zMm,
      ] as [number, number],
      rotationDeg: t.rotationDeg + p.rotationDeg,
    }));
  });
  return { family: boards[0]!.family, tags };
}

/** Each board's `boardFromCamera` for a camera at `tableFromCamera`. */
export function boardFromCameraOf(places: readonly Placement[], tableFromCamera: Mat4): Mat4[] {
  return places.map((p) => mul(invRigid(tableFromBoard(p)), tableFromCamera));
}

/**
 * `count` small boards (an A5 ring of 14 tags of 24 mm each), with
 * disjoint IDs picked as an app would: each with `pickTagIds(…, exclude)` of
 * the IDs taken before it.
 */
export function smallBoards(count: number, seed: string): Board[] {
  const taken: number[] = [];
  const out: Board[] = [];
  for (let i = 0; i < count; i++) {
    const ids = pickTagIds('tag36h11', 14, `${seed}-${i}`, taken);
    const tags = layoutBorderTags({
      areaMm: { x: 0, y: 0, width: 210, height: 148 },
      originMm: [105, 74],
      sizeMm: 24,
      ids,
    });
    const b = createBoard({ tags });
    taken.push(...b.tags.map((t) => t.id));
    out.push(b);
  }
  return out;
}

/** Camera position (mm) and rotation (degrees) between two `boardFromCamera` poses. */
export function poseError(a: Mat4, b: Mat4): { mm: number; deg: number } {
  const mm = Math.hypot(a[12]! - b[12]!, a[13]! - b[13]!, a[14]! - b[14]!);
  let tr = 0;
  for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) tr += a[c * 4 + r]! * b[c * 4 + r]!;
  const deg = (Math.acos(Math.min(1, Math.max(-1, (tr - 1) / 2))) * 180) / Math.PI;
  return { mm, deg };
}
