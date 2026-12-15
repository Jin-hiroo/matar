/**
 * `FrameProcessor` with several boards (ARCHITECTURE.md §6.5), on fake
 * stages: the detector decodes the union of the boards' IDs, each board is
 * solved from its own tags with its own `previous`, the focal and shutter
 * estimators get the pose with the most inlier tags, `setBoards` keeps what
 * it can (R5), `setBoard` resets as in matar 0.3.0, and a change the
 * detector rejects changes nothing (nor stops the host).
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
import { createHost } from './host.js';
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

/**
 * Fake stages. `estimatePose` uses a board's detections except the IDs in
 * `reject` (its `rejectedTagIds`), and returns null for a board whose first
 * tag ID is in `fail`; the shutter's `correct` moves corners by +0.5 px (so
 * corrected detections can be told from detected ones); the detector throws
 * on IDs from 500 on (inside tag36h11: the worker's own check passes them, so
 * the detector's refusal is what is tested).
 */
function fakes() {
  const reject = new Set<number>();
  const fail = new Set<number>();
  const calls = {
    ids: [] as (readonly number[] | 'all')[],
    poses: [] as { ids: number[]; board: Board; previous: Mat4 | undefined }[],
    focal: [] as { pose: BoardPose; ids: number[]; board: Board }[],
    /** the first corner of the first detection each focal call got */
    focalCorners: [] as (readonly number[] | undefined)[],
    focalResets: 0,
    shutter: [] as { pose: BoardPose; board: Board }[],
  };
  let seen: TagDetection[] = [];
  const detector: Detector = {
    detect: () => seen,
    setIds: (ids) => {
      for (const id of ids as number[]) if (id >= 500) throw new Error(`tag id ${id} out of range`);
      calls.ids.push([...(ids as number[])]);
    },
  };
  const focal: FocalEstimator = {
    add: (pose, detections, b) => {
      calls.focal.push({ pose, ids: detections.map((d) => d.id), board: b });
      calls.focalCorners.push(detections[0]?.corners[0]);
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
    correct: (d) =>
      d.map((x) => ({
        ...x,
        corners: x.corners.map(([u, v]) => [u + 0.5, v + 0.5]) as typeof x.corners,
      })),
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
      if (fail.has(b.tags[0]?.id ?? -1)) return null;
      return {
        boardFromCamera: mark(ids[0] ?? -1),
        rmsErrPx: 0.1,
        usedTagIds: ids.filter((id) => !reject.has(id)),
        rejectedTagIds: ids.filter((id) => reject.has(id)),
      };
    },
    createFocalEstimator: () => focal,
    createShutterEstimator: () => shutter,
    focalPrior: () => K,
  };
  return {
    stages,
    calls,
    reject,
    fail,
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

  it('the best board is the one with the most inliers, not detections; it gets its own pose and corrected tags', () => {
    const f = fakes();
    const a = board(1, 2, 3, 4);
    const b = board(10, 11, 12);
    const p = new FrameProcessor(f.stages, [a, b], K, OPTIONS);
    f.reject.add(3).add(4); // a: 4 detections, 2 inliers; b: 3 and 3
    f.see([1, 2, 3, 4, 10, 11, 12]);
    const { result } = p.process(GRAY, 1, 0, INFO, 0);
    expect(result.poses?.[0]?.usedTagIds).toEqual([1, 2]);
    expect(result.poses?.[0]?.rejectedTagIds).toEqual([3, 4]); // only board a's IDs
    expect(result.poses?.[1]?.rejectedTagIds).toEqual([]);
    expect(f.calls.focal).toHaveLength(1);
    expect(f.calls.focal[0]?.board).toBe(b);
    expect(f.calls.focal[0]?.pose).toBe(result.poses?.[1]); // b's pose, not a's
    expect(f.calls.shutter[0]?.pose).toBe(result.poses?.[1]);
    expect(f.calls.focal[0]?.ids).toEqual([10, 11, 12]);
    expect(f.calls.focalCorners[0]).toEqual([0.5, 0.5]); // the corrected corners
    expect(result.detections[0]?.corners[0]).toEqual([0, 0]); // the result keeps them as detected
  });

  it('an inlier tie goes to the first board; a board whose solve fails is never the best', () => {
    const f = fakes();
    const p = new FrameProcessor(
      f.stages,
      [board(1, 2), board(10, 11), board(20, 21, 22)],
      K,
      OPTIONS,
    );
    f.fail.add(20);
    f.see([10, 11, 1, 2, 20, 21, 22]);
    const { result } = p.process(GRAY, 1, 0, INFO, 0);
    expect(result.poses?.map((x) => x?.usedTagIds ?? null)).toEqual([[1, 2], [10, 11], null]);
    expect(f.calls.focal[0]?.ids).toEqual([1, 2]);
    // the failed board keeps no previous pose
    f.fail.clear();
    p.process(GRAY, 2, 33, INFO, 0);
    expect(f.calls.poses.at(-1)?.previous).toBeUndefined();
  });

  it('setBoard starts afresh as in matar 0.3.0 even for the same board; setBoards([same]) keeps', () => {
    for (const reset of [true, false]) {
      const f = fakes();
      const a = board(1, 2);
      const p = new FrameProcessor(f.stages, a, K, OPTIONS);
      f.see([1, 2]);
      p.process(GRAY, 1, 0, INFO, 0);
      const copy: Board = { family: a.family, tags: a.tags.map((t) => ({ ...t })) };
      if (reset) p.setBoard(copy);
      else p.setBoards([copy]);
      expect(f.calls.focalResets).toBe(reset ? 1 : 0);
      p.process(GRAY, 2, 33, INFO, 0);
      expect(f.calls.poses.at(-1)?.previous?.[12] ?? null).toBe(reset ? null : 1);
      // a kept board stays the object the focal keyframes were made with
      expect(f.calls.focal.at(-1)?.board).toBe(reset ? copy : a);
    }
  });

  it('a board change the worker or its detector rejects changes nothing', () => {
    const f = fakes();
    const p = new FrameProcessor(f.stages, [board(1), board(10)], K, OPTIONS);
    f.see([1, 10]);
    p.process(GRAY, 1, 0, INFO, 0);
    // the worker's own check (checkBoards): not IDs of the family, not a family name
    expect(() => p.setBoards([board(1), board(587)])).toThrow(/aren't IDs of tag36h11/);
    expect(() => p.setBoard(board(600))).toThrow(/aren't IDs of tag36h11/);
    expect(() => p.setBoard({ family: ['tag36h11'], tags: [] } as unknown as Board)).toThrow(
      /aren't boards/,
    );
    // a missing slot, after a frame (the groups were built for two boards)
    // eslint-disable-next-line no-sparse-arrays
    expect(() => p.setBoards([board(1), , board(10)] as Board[])).toThrow(/boards 1 aren't boards/);
    // the detector's refusal
    expect(() => p.setBoards([board(1), board(500)])).toThrow(/out of range/);
    expect(f.calls.focalResets).toBe(0);
    const { result } = p.process(GRAY, 2, 33, INFO, 0);
    expect(result.poses?.map((x) => x?.usedTagIds ?? null)).toEqual([[1], [10]]);
    expect(f.calls.poses.slice(-2).map((c) => c.previous?.[12])).toEqual([1, 10]);
  });

  it('the host answers a failed board message with an error, and the next frame still gets a result', async () => {
    const f = fakes();
    const posted: { type: string; frameId?: number }[] = [];
    const host = createHost((m) => posted.push(m), f.stages);
    const gray = () => ({ width: 64, height: 48, data: new ArrayBuffer(64 * 48) });
    const frame = (frameId: number) =>
      ({
        type: 'frame',
        frameId,
        timestampMs: frameId * 33,
        displayWidth: 64,
        displayHeight: 48,
        screenAngleDeg: 0,
        gray: gray(),
      }) as const;
    // chained on one promise, as the module worker does
    let queue = Promise.resolve();
    const send = (m: Parameters<typeof host>[0]) => {
      queue = queue.then(() => host(m));
    };
    send({ type: 'init', board: board(1), intrinsics: K, options: OPTIONS });
    f.see([1]);
    send(frame(1));
    send({ type: 'board', board: board(1), boards: [board(1), board(587)] });
    send(frame(2));
    await queue;
    expect(posted.map((m) => m.type)).toEqual(['ready', 'result', 'error', 'result']);
    expect(posted[2]?.frameId).toBeUndefined();
    expect(posted[3]?.frameId).toBe(2);
  });

  it('a board change before the first frame (no detector yet) is checked too', async () => {
    const f = fakes();
    const posted: { type: string; frameId?: number }[] = [];
    const host = createHost((m) => posted.push(m), f.stages);
    const frame = (frameId: number) =>
      ({
        type: 'frame',
        frameId,
        timestampMs: frameId * 33,
        displayWidth: 64,
        displayHeight: 48,
        screenAngleDeg: 0,
        gray: { width: 64, height: 48, data: new ArrayBuffer(64 * 48) },
      }) as const;
    await host({ type: 'init', board: board(1), intrinsics: K, options: OPTIONS });
    // straight to the worker, past the tracker's checks: an ID outside the family
    await host({ type: 'board', board: board(587) });
    await host({ type: 'board', board: board(2), boards: [board(2), board(588)] });
    // a missing slot survives a structured clone: the worker's check rejects it too
    // eslint-disable-next-line no-sparse-arrays
    const sparse = structuredClone([board(2), , board(3)]) as Board[];
    expect(1 in sparse).toBe(false);
    await host({ type: 'board', board: board(2), boards: sparse });
    f.see([1]);
    await host(frame(1));
    await host(frame(2));
    expect(posted.map((m) => m.type)).toEqual([
      'ready',
      'error',
      'error',
      'error',
      'result',
      'result',
    ]);
    // the frames were solved for board(1), the board before the rejected changes
    expect(f.calls.ids[0]).toEqual([1]);
    expect(f.calls.poses.map((c) => c.ids)).toEqual([[1], [1]]);
  });
});
