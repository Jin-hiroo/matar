/**
 * The tracker with several boards (ARCHITECTURE.md §6.5): the rules a list of
 * boards must meet (`BoardsError`), the worker messages, one pose filter per
 * board in `PoseEvent.boards`, and `setBoards` keeping the filters of boards
 * that didn't change (R5).
 */
import { describe, expect, it } from 'vitest';
import { FakeMediaDevices } from '../camera/__tests__/fake-media.js';
import { checkBoards, matchBoards, MAX_BOARDS, sameBoard } from '../board/boards.js';
import type {
  Board,
  BoardPose,
  BoardsError,
  CameraIntrinsics,
  Mat4,
  MainToWorker,
  PoseEvent,
  WorkerToMain,
} from '../types.js';
import type { WorkerPort } from '../worker/port.js';
import type { FrameSource } from './grab.js';
import { createTracker, type TrackerEnv } from './tracker.js';

const K: CameraIntrinsics = { width: 640, height: 480, fx: 500, fy: 500, cx: 319.5, cy: 239.5 };

function board(...ids: number[]): Board {
  return {
    family: 'tag36h11',
    tags: ids.map((id, i) => ({ id, centerMm: [40 * i, 0], sizeMm: 32, rotationDeg: 0 })),
  };
}

function pose(x: number, ids: number[]): BoardPose {
  const m = new Float64Array(16) as Mat4;
  m[0] = m[5] = m[10] = m[15] = 1;
  m[12] = x;
  m[13] = 400;
  return { boardFromCamera: m, rmsErrPx: 0.2, usedTagIds: ids, rejectedTagIds: [] };
}

/** what a function throws */
function thrown(fn: () => unknown): BoardsError {
  try {
    fn();
  } catch (e) {
    return e as BoardsError;
  }
  throw new Error('did not throw');
}

describe('checkBoards', () => {
  it('overlapping IDs: code, the shared IDs and the boards involved', () => {
    const e = thrown(() => checkBoards([board(1, 2, 3), board(4, 5), board(6, 3, 2), board(7)]));
    expect(e.name).toBe('MatarError');
    expect(e.code).toBe('overlapping-ids');
    expect(e.ids).toEqual([2, 3]);
    expect(e.boards).toEqual([0, 2]);
    expect(e.message).toMatch(/2, 3/);
  });

  it('mixed families, too many boards, none', () => {
    const other = { ...board(9), family: 'tag25h9' };
    const mixed = thrown(() => checkBoards([board(1), other, board(2)]));
    expect(mixed.code).toBe('mixed-families');
    expect(mixed.boards).toEqual([1]);
    const many = Array.from({ length: MAX_BOARDS + 1 }, (_, i) => board(i));
    const tooMany = thrown(() => checkBoards(many));
    expect(tooMany.code).toBe('too-many-boards');
    expect(tooMany.boards).toEqual([8]);
    expect(() => checkBoards(many.slice(0, MAX_BOARDS))).not.toThrow();
    expect(thrown(() => checkBoards([])).code).toBe('invalid-boards');
  });

  it('a board may repeat an ID within itself (createBoard checks that), and may be empty', () => {
    expect(() => checkBoards([board(1, 1), board(2), board()])).not.toThrow();
  });

  it('sameBoard / matchBoards compare family and the whole tag list', () => {
    const a = board(1, 2);
    expect(sameBoard(a, { family: 'tag36h11', tags: a.tags.map((t) => ({ ...t })) })).toBe(true);
    expect(sameBoard(a, board(1, 3))).toBe(false);
    expect(sameBoard(a, { ...a, tags: [a.tags[0]!, { ...a.tags[1]!, sizeMm: 30 }] })).toBe(false);
    expect(sameBoard(a, { ...a, tags: [a.tags[0]!, { ...a.tags[1]!, rotationDeg: 90 }] })).toBe(
      false,
    );
    expect(sameBoard(a, { ...a, family: 'x' })).toBe(false);
    expect(matchBoards([board(1), board(2), board(3)], [board(3), board(4), board(1)])).toEqual([
      2, -1, 0,
    ]);
  });
});

class FakePort extends EventTarget implements WorkerPort {
  readonly kind = 'module' as const;
  readonly sent: MainToWorker[] = [];
  postMessage(msg: MainToWorker): void {
    this.sent.push(msg);
    if (msg.type === 'init') queueMicrotask(() => this.reply({ type: 'ready' }));
  }
  terminate(): void {}
  reply(msg: WorkerToMain): void {
    this.dispatchEvent(new MessageEvent('message', { data: msg }));
  }
  /** answers frame `frameId` with one raw pose per board */
  result(frameId: number, timestampMs: number, poses: (BoardPose | null)[]): void {
    this.reply({
      type: 'result',
      frameId,
      timestampMs,
      width: 640,
      height: 480,
      detections: [],
      pose: poses[0] ?? null,
      ...(poses.length > 1 ? { poses } : {}),
      intrinsics: K,
      focalSource: 'prior',
      timingsMs: { gray: 0, detect: 1, pose: 1, focal: 0, total: 2 },
      frame: { path: 'gray', format: null, codedWidth: 640, codedHeight: 480, rotationDeg: 0 },
    });
  }
}

function harness() {
  const cbs: ((now: number, meta: { expectedDisplayTime: number; mediaTime: number }) => void)[] =
    [];
  const video = {
    videoWidth: 640,
    videoHeight: 480,
    srcObject: null as unknown,
    isConnected: false,
    style: {},
    setAttribute() {},
    play: () => Promise.resolve(),
    requestVideoFrameCallback(
      cb: (now: number, meta: { expectedDisplayTime: number; mediaTime: number }) => void,
    ) {
      cbs.push(cb);
      return cbs.length;
    },
    cancelVideoFrameCallback() {},
    tick(t: number) {
      for (const cb of cbs.splice(0)) cb(t, { expectedDisplayTime: t, mediaTime: t / 1000 });
    },
  };
  const source: FrameSource = {
    path: 'gray',
    grab: () => ({ frame: null, gray: { width: 2, height: 2, data: new ArrayBuffer(4) } }),
    recycle: () => undefined,
  } as unknown as FrameSource;
  const worker = new FakePort();
  const md = new FakeMediaDevices([{ deviceId: 'cam0', label: 'camera2 0, facing back' }], 'cam0');
  const env: TrackerEnv = {
    mediaDevices: () => md,
    platform: () => 'android',
    isSecureContext: () => true,
    createVideo: () => video as unknown as HTMLVideoElement,
    attachVideo: () => undefined,
    removeVideo: () => undefined,
    spawnWorker: () => worker,
    inlinePort: () => worker,
    frameSource: () => source,
    canvasSource: () => source,
    hidden: () => false,
    onVisibilityChange: () => () => undefined,
    screenAngleDeg: () => 0,
    now: () => 0,
    sleep: () => Promise.resolve(),
    readyTimeoutMs: 50,
  };
  return { env, video, worker };
}

describe('tracker with several boards', () => {
  it('createTracker takes exactly one of board and boards and checks the boards', () => {
    const { env } = harness();
    expect(thrown(() => createTracker({}, env)).code).toBe('invalid-boards');
    expect(thrown(() => createTracker({ board: board(1), boards: [board(2)] }, env)).code).toBe(
      'invalid-boards',
    );
    const e = thrown(() => createTracker({ boards: [board(1, 2), board(2, 3)] }, env));
    expect(e.code).toBe('overlapping-ids');
    expect(e.ids).toEqual([2]);
    expect(e.boards).toEqual([0, 1]);
    const t = createTracker({ boards: [board(1), board(2)] }, env);
    expect(t.boards.map((b) => b.tags[0]?.id)).toEqual([1, 2]);
  });

  it('sends the boards to the worker; one board as before', async () => {
    const h = harness();
    const a = board(1);
    const b = board(2);
    const t = createTracker({ boards: [a, b] }, h.env);
    await t.start();
    expect(h.worker.sent[0]).toMatchObject({ type: 'init', board: a, boards: [a, b] });
    t.setBoards([b]);
    expect(h.worker.sent.at(-1)).toEqual({ type: 'board', board: b });
    t.setBoard(a);
    expect(t.boards).toEqual([a]);
    t.stop();
  });

  it("a pose event carries every board, each with its own filter; pose/smoothed are board 0's", async () => {
    const h = harness();
    const t = createTracker({ boards: [board(1), board(2), board(3)] }, h.env);
    const events: PoseEvent[] = [];
    t.addEventListener('pose', (e) => events.push(e));
    await t.start();
    h.video.tick(100);
    h.worker.result(1, 100, [pose(5, [1]), null, pose(9, [3])]);
    const e = events[0]!;
    expect(e.boards.map((b) => b.index)).toEqual([0, 1, 2]);
    expect(e.boards.map((b) => b.smoothed?.[12] ?? null)).toEqual([5, null, 9]);
    expect(e.boards[2]?.pose?.usedTagIds).toEqual([3]);
    expect(e.pose).toBe(e.boards[0]?.pose);
    expect(e.smoothed).toBe(e.boards[0]?.smoothed);
    t.stop();
  });

  it('setBoards keeps the filter of a board kept (any index), and starts the others afresh', async () => {
    const h = harness();
    const a = board(1);
    const b = board(2);
    const t = createTracker({ boards: [a, b] }, h.env);
    const events: PoseEvent[] = [];
    t.addEventListener('pose', (e) => events.push(e));
    await t.start();
    let frame = 0;
    const step = (poses: (BoardPose | null)[]) => {
      frame++;
      h.video.tick(frame * 33);
      h.worker.result(frame, frame * 33, poses);
      return events.at(-1)!;
    };
    for (let i = 0; i < 10; i++) step([pose(0, [1]), pose(0, [2])]);
    // a frame goes out; then b moves to index 0 (an equal copy), a is replaced by c
    frame++;
    h.video.tick(frame * 33);
    t.setBoards([board(2), board(7)]);
    // the frame in flight was solved for the old boards: dropped
    h.worker.result(frame, frame * 33, [pose(5, [1]), pose(5, [2])]);
    expect(events).toHaveLength(10);
    const e = step([pose(10, [2]), pose(10, [7])]);
    // b's filter has history: it lags behind the 10 mm step; c's is new
    expect(e.boards[0]?.smoothed?.[12]).toBeGreaterThan(0);
    expect(e.boards[0]?.smoothed?.[12]).toBeLessThan(10);
    expect(e.boards[1]?.smoothed?.[12]).toBe(10);
    t.stop();
  });

  it("setBoards with boards that can't be tracked together throws and changes nothing", async () => {
    const h = harness();
    const t = createTracker({ boards: [board(1), board(2)] }, h.env);
    await t.start();
    const sent = h.worker.sent.length;
    const before = t.boards;
    const e = thrown(() => t.setBoards([board(1, 4), board(4)]));
    expect(e.code).toBe('overlapping-ids');
    expect(e.ids).toEqual([4]);
    expect(t.boards).toBe(before);
    expect(h.worker.sent).toHaveLength(sent);
    t.stop();
  });
});
