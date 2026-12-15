/**
 * `FrameProcessor` with several boards (ARCHITECTURE.md §6.5), on fake
 * stages: the detector decodes the union of the boards' IDs, each board is
 * solved from its own tags with its own `previous`, the focal and shutter
 * estimators get the pose with the most tags, and `setBoards` keeps what it
 * can (R5).
 */
import { describe, expect, it } from 'vitest';
import type {
  Board,
  BoardPose,
  CameraIntrinsics,
  Detector,
  FocalEstimator,
  FrameInfo,
  GrayImage,
  Mat4,
  ShutterEstimator,
  TagDetection,
} from '../types.js';
import { FrameProcessor, type Stages } from './process.js';

const K: CameraIntrinsics = { width: 64, height: 48, fx: 50, fy: 50, cx: 31.5, cy: 23.5 };
const GRAY: GrayImage = { width: 64, height: 48, data: new Uint8Array(64 * 48) };
const INFO: FrameInfo = {
  path: 'gray',
  format: null,
  codedWidth: 64,
  codedHeight: 48,
  rotationDeg: 0,
};

function board(...ids: number[]): Board {
  return {
    family: 'tag36h11',
    tags: ids.map((id, i) => ({ id, centerMm: [50 * i, 0], sizeMm: 30, rotationDeg: 0 })),
  };
}

function det(id: number): TagDetection {
  return {
    id,
    corners: [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ],
    hammingBits: 0,
    margin: 50,
  };
}

/** A pose marked with the first ID it was solved from (in the translation's x). */
function mark(x: number): Mat4 {
  const m = new Float64Array(16) as Mat4;
  m[0] = m[5] = m[10] = m[15] = 1;
  m[12] = x;
  return m;
}

function fakes() {
  const calls = {
    ids: [] as (readonly number[] | 'all')[],
    poses: [] as { ids: number[]; board: Board; previous: Mat4 | undefined }[],
    focal: [] as { pose: BoardPose; ids: number[]; board: Board }[],
    focalResets: 0,
    shutter: [] as { pose: BoardPose; board: Board }[],
  };
  let seen: TagDetection[] = [];
  const detector: Detector = {
    detect: () => seen,
    setIds: (ids) => calls.ids.push([...(ids as number[])]),
  };
  const focal: FocalEstimator = {
    add: (pose, detections, b) => {
      calls.focal.push({ pose, ids: detections.map((d) => d.id), board: b });
      return null;
    },
    reset: () => {
      calls.focalResets++;
    },
    intrinsics: K,
    source: 'provided',
    stdDevPct: null,
  };
  const shutter: ShutterEstimator = {
    correct: (d) => d,
    add: (pose, b) => calls.shutter.push({ pose, board: b }),
    readoutMs: [0, 0],
    speedPxS: 0,
    skewPx: 0,
    restart: () => undefined,
    reset: () => undefined,
  };
  const stages: Stages = {
    createDetector: (opts) => {
      calls.ids.push(opts.ids);
      return detector;
    },
    estimatePose: (detections, b, _k, previous) => {
      const ids = detections.map((d) => d.id);
      calls.poses.push({ ids, board: b, previous });
      return {
        boardFromCamera: mark(ids[0] ?? -1),
        rmsErrPx: 0.1,
        usedTagIds: ids,
        rejectedTagIds: [],
      };
    },
    createFocalEstimator: () => focal,
    createShutterEstimator: () => shutter,
    focalPrior: () => K,
  };
  return {
    stages,
    calls,
    see: (ids: number[]) => {
      seen = ids.map(det);
    },
  };
}

const OPTIONS = { fovPriorDeg: 68, autoFocal: true, debug: false };

describe('FrameProcessor with several boards', () => {
  it('decodes the union, solves each board from its own tags, feeds focal and shutter the best', () => {
    const f = fakes();
    const a = board(1, 2);
    const b = board(10, 11, 12);
    const c = board(20);
    const p = new FrameProcessor(f.stages, [a, b, c], K, OPTIONS);
    f.see([1, 10, 2, 11, 12]);
    const { result } = p.process(GRAY, 1, 0, INFO, 0);
    expect(f.calls.ids[0]).toEqual([1, 2, 10, 11, 12, 20]);
    expect(f.calls.poses.map((c) => c.ids)).toEqual([
      [1, 2],
      [10, 11, 12],
    ]);
    expect(f.calls.poses[1]?.board).toBe(b);
    expect(result.pose?.usedTagIds).toEqual([1, 2]);
    expect(result.poses?.map((x) => x?.usedTagIds ?? null)).toEqual([[1, 2], [10, 11, 12], null]);
    // the board with the most tags feeds the focal length and the readout
    expect(f.calls.focal).toHaveLength(1);
    expect(f.calls.focal[0]?.board).toBe(b);
    expect(f.calls.focal[0]?.ids).toEqual([10, 11, 12]);
    expect(f.calls.shutter[0]?.board).toBe(b);
    // detections stay the union, as detected
    expect(result.detections.map((d) => d.id)).toEqual([1, 10, 2, 11, 12]);
  });

  it('keeps one previous pose per board for the IPPE choice', () => {
    const f = fakes();
    const p = new FrameProcessor(f.stages, [board(1), board(10)], K, OPTIONS);
    f.see([1, 10]);
    p.process(GRAY, 1, 0, INFO, 0);
    f.see([10]);
    p.process(GRAY, 2, 33, INFO, 0);
    f.see([1, 10]);
    p.process(GRAY, 3, 66, INFO, 0);
    const prev = f.calls.poses.map((c) => [c.ids[0], c.previous?.[12] ?? null]);
    expect(prev).toEqual([
      [1, null],
      [10, null],
      [10, 10],
      [1, 1],
      [10, 10],
    ]);
  });

  it('one board: no `poses` in the result, as before', () => {
    const f = fakes();
    const p = new FrameProcessor(f.stages, board(1, 2), K, OPTIONS);
    f.see([2, 1]);
    const { result } = p.process(GRAY, 1, 0, INFO, 0);
    expect(result.poses).toBeUndefined();
    expect(result.pose?.usedTagIds).toEqual([2, 1]);
  });

  it('setBoards keeps the previous pose of a board kept (any index) and the focal keyframes while one is kept', () => {
    const f = fakes();
    const a = board(1);
    const b = board(10);
    const p = new FrameProcessor(f.stages, [a, b], K, OPTIONS);
    f.see([1, 10]);
    p.process(GRAY, 1, 0, INFO, 0);
    // b kept (now at index 0, an equal copy), a replaced by c
    p.setBoards([{ family: 'tag36h11', tags: [...b.tags] }, board(20)]);
    expect(f.calls.focalResets).toBe(0);
    expect(f.calls.ids.at(-1)).toEqual([10, 20]);
    f.see([10, 20]);
    p.process(GRAY, 2, 33, INFO, 0);
    const last = f.calls.poses.slice(-2).map((c) => [c.ids[0], c.previous?.[12] ?? null]);
    expect(last).toEqual([
      [10, 10],
      [20, null],
    ]);
    // nothing kept: the focal keyframes go too
    p.setBoards([board(30)]);
    expect(f.calls.focalResets).toBe(1);
    // a board with the same IDs but moved tags is another board
    p.setBoards([{ family: 'tag36h11', tags: [{ ...board(30).tags[0]!, centerMm: [1, 0] }] }]);
    expect(f.calls.focalResets).toBe(2);
  });
});
