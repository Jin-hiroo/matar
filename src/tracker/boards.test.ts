/**
 * The tracker with several boards (ARCHITECTURE.md §6.5): the rules a list of
 * boards must meet (`BoardsError`), the worker messages, one pose filter per
 * board in `PoseEvent.boards`, `setBoards` keeping the filters of boards
 * that didn't change (R5), `setBoard` resetting as in matar 0.3.0, and a
 * board change that fails changing nothing.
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
  TrackerOptions,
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
    // the count is checked first: a bad board inside a list too long is still too many
    const tooManyWithNull = [...many];
    tooManyWithNull[1] = null as unknown as Board;
    const first = thrown(() => checkBoards(tooManyWithNull));
    expect(first.code).toBe('too-many-boards');
    expect(first.boards).toEqual([8]);
    expect(thrown(() => checkBoards([])).code).toBe('invalid-boards');
  });

  it('a board may repeat an ID within itself (createBoard checks that), and may be empty', () => {
    expect(() => checkBoards([board(1, 1), board(2), board()])).not.toThrow();
  });

  it('a family that is not a string, or tags without a finite geometry, are rejected', () => {
    const notString = thrown(() =>
      checkBoards([{ family: ['tag36h11'], tags: [] } as unknown as Board]),
    );
    expect(notString.code).toBe('invalid-boards');
    expect(notString.boards).toEqual([0]);
    expect(thrown(() => checkBoards([board(1), null as unknown as Board])).boards).toEqual([1]);
    const bad = (tag: object) => ({ ...board(9), tags: [{ ...board(9).tags[0]!, ...tag }] });
    for (const tag of [
      { sizeMm: 0 },
      { sizeMm: NaN },
      { centerMm: [1] },
      { rotationDeg: Infinity },
    ]) {
      const e = thrown(() => checkBoards([board(1), bad(tag) as Board]));
      expect(e.code).toBe('invalid-boards');
      expect(e.boards).toEqual([1]);
    }
  });

  it('tag IDs outside the family and unknown families are rejected before the worker sees them', () => {
    const bad = thrown(() => checkBoards([board(1, 2), board(587, 3), board(-1, 1.5)]));
    expect(bad.code).toBe('invalid-boards');
    expect(bad.ids).toEqual([-1, 1.5, 587]);
    expect(bad.boards).toEqual([1, 2]);
    expect(bad.message).toMatch(/0…586/);
    expect(() => checkBoards([board(0, 586)])).not.toThrow();
    const unknown = thrown(() => checkBoards([{ ...board(1), family: 'tag99h1' }]));
    expect(unknown.code).toBe('invalid-boards');
    expect(unknown.message).toMatch(/tag99h1/);
    const noList = thrown(() =>
      checkBoards([board(1), { family: 'tag36h11' } as unknown as Board]),
    );
    expect(noList.code).toBe('invalid-boards');
    expect(noList.boards).toEqual([1]);
  });

  it('a missing board or tag slot, and a tag ID that is not a number, are invalid-boards', () => {
    // eslint-disable-next-line no-sparse-arrays
    const missingBoard = thrown(() => checkBoards([board(1), , board(2)] as Board[]));
    expect(missingBoard.code).toBe('invalid-boards');
    expect(missingBoard.boards).toEqual([1]);
    const missingTag = thrown(() =>
      checkBoards([board(1), { family: 'tag36h11', tags: new Array(1) } as Board]),
    );
    expect(missingTag.code).toBe('invalid-boards');
    expect(missingTag.boards).toEqual([1]);
    // an object ID that can't even be turned into a string
    const odd = { ...board(9).tags[0]!, id: { toString: null } as unknown as number };
    const notNumber = thrown(() => checkBoards([board(1), { family: 'tag36h11', tags: [odd] }]));
    expect(notNumber.code).toBe('invalid-boards');
    expect(notNumber.boards).toEqual([1]);
    expect(notNumber.ids).toEqual([]);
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
  /** `board` messages throw, as a structured clone of a board it can't copy does */
  failBoards = false;
  postMessage(msg: MainToWorker): void {
    if (this.failBoards && msg.type === 'board') throw new Error('DataCloneError');
    structuredClone(msg); // what a worker port does with it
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
    expect(thrown(() => createTracker({} as unknown as TrackerOptions, env)).code).toBe(
      'invalid-boards',
    );
    expect(
      thrown(() =>
        createTracker({ board: board(1), boards: [board(2)] } as unknown as TrackerOptions, env),
      ).code,
    ).toBe('invalid-boards');
    const e = thrown(() => createTracker({ boards: [board(1, 2), board(2, 3)] }, env));
    expect(e.code).toBe('overlapping-ids');
    expect(e.ids).toEqual([2]);
    expect(e.boards).toEqual([0, 1]);
    const t = createTracker({ boards: [board(1), board(2)] }, env);
    expect(t.boards.map((b) => b.tags[0]?.id)).toEqual([1, 2]);
  });

  it('sends the boards to the worker: setBoards with boards, setBoard (a reset) with board only', async () => {
    const h = harness();
    const a = board(1);
    const b = board(2);
    const t = createTracker({ boards: [a, b] }, h.env);
    await t.start();
    expect(h.worker.sent[0]).toMatchObject({ type: 'init', board: a, boards: [a, b] });
    t.setBoards([b]);
    expect(h.worker.sent.at(-1)).toEqual({ type: 'board', board: b, boards: [b] });
    t.setBoard(a);
    expect(h.worker.sent.at(-1)).toEqual({ type: 'board', board: a });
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
    // distinct histories: a at x = 0, b at x = 100
    for (let i = 0; i < 10; i++) step([pose(0, [1]), pose(100, [2])]);
    // a frame goes out; then b moves to index 0 (an equal copy), a is replaced by c
    frame++;
    h.video.tick(frame * 33);
    t.setBoards([board(2), board(7)]);
    // the frame in flight was solved for the old boards: dropped
    h.worker.result(frame, frame * 33, [pose(5, [1]), pose(5, [2])]);
    expect(events).toHaveLength(10);
    // b has no pose in this frame: its own filter holds 100 (a's would hold 0, a new one null)
    let e = step([null, pose(10, [7])]);
    expect(e.boards[0]?.smoothed?.[12]).toBe(100);
    expect(e.boards[0]?.board).toBe(t.boards[0]);
    expect(e.boards[1]?.smoothed?.[12]).toBe(10); // c's is new: no lag
    e = step([pose(110, [2]), pose(10, [7])]);
    expect(e.boards[0]?.smoothed?.[12]).toBeGreaterThan(100); // b's history: lags the step
    expect(e.boards[0]?.smoothed?.[12]).toBeLessThan(110);
    t.stop();
  });

  it('setBoard resets as in matar 0.3.0, even for the same board; setBoards([same]) keeps it', async () => {
    for (const reset of [true, false]) {
      const h = harness();
      const a = board(1, 2);
      const t = createTracker({ board: a }, h.env);
      const events: PoseEvent[] = [];
      t.addEventListener('pose', (e) => events.push(e));
      await t.start();
      for (let f = 1; f <= 5; f++) {
        h.video.tick(f * 33);
        h.worker.result(f, f * 33, [pose(5, [1, 2])]);
      }
      expect(events.at(-1)?.smoothed?.[12]).toBe(5);
      const copy: Board = { family: a.family, tags: a.tags.map((tag) => ({ ...tag })) };
      if (reset) t.setBoard(copy);
      else t.setBoards([copy]);
      expect(h.worker.sent.at(-1)).toEqual(
        reset ? { type: 'board', board: copy } : { type: 'board', board: copy, boards: [copy] },
      );
      h.video.tick(6 * 33);
      h.worker.result(6, 6 * 33, [null]);
      // reset: a new filter has nothing to hold; kept: it holds the last pose
      expect(events.at(-1)?.smoothed?.[12] ?? null).toBe(reset ? null : 5);
      t.stop();
    }
  });

  it('a board change the port rejects changes nothing: boards, filters, the frame in flight', async () => {
    const h = harness();
    const a = board(1);
    const b = board(2);
    const t = createTracker({ boards: [a, b] }, h.env);
    const events: PoseEvent[] = [];
    t.addEventListener('pose', (e) => events.push(e));
    await t.start();
    for (let f = 1; f <= 5; f++) {
      h.video.tick(f * 33);
      h.worker.result(f, f * 33, [pose(0, [1]), pose(100, [2])]);
    }
    h.video.tick(6 * 33); // frame 6 in flight
    h.worker.failBoards = true;
    const before = t.boards;
    const sent = h.worker.sent.length;
    expect(() => t.setBoards([board(3), a])).toThrow(/DataCloneError/);
    expect(() => t.setBoard(board(3))).toThrow(/DataCloneError/);
    expect(t.boards).toBe(before);
    expect(h.worker.sent).toHaveLength(sent);
    // the frame in flight is still for these boards: delivered, each to its own filter
    h.worker.result(6, 6 * 33, [null, null]);
    const e = events.at(-1)!;
    expect(e.frameId).toBe(6);
    expect(e.boards.map((x) => x.board)).toEqual([a, b]);
    expect(e.boards.map((x) => x.smoothed?.[12])).toEqual([0, 100]);
    t.stop();
  });

  it("only the boards' data goes to the worker (an app's extra fields could not be cloned)", async () => {
    const h = harness();
    const a = Object.assign(board(1), { label: 'mat', onTap: () => undefined });
    const t = createTracker({ board: a }, h.env);
    await t.start();
    expect(h.worker.sent[0]).toMatchObject({ type: 'init', board: board(1) });
    expect(Object.keys((h.worker.sent[0] as { board: Board }).board)).toEqual(['family', 'tags']);
    const b = Object.assign(board(2), { render() {} });
    t.setBoards([b, board(3)]);
    expect(h.worker.sent.at(-1)).toEqual({
      type: 'board',
      board: board(2),
      boards: [board(2), board(3)],
    });
    // the tracker keeps copies of the data, not the app's objects
    expect(t.boards[0]).not.toBe(b);
    expect(t.boards[0]).toEqual(board(2));
    t.stop();
  });

  it('boards are copied when given: editing them afterwards changes nothing', async () => {
    const h = harness();
    const a = board(1, 2);
    const t = createTracker({ board: a }, h.env);
    const events: PoseEvent[] = [];
    t.addEventListener('pose', (e) => events.push(e));
    // deep-frozen copies
    const copy = t.boards[0]!;
    expect(copy).not.toBe(a);
    expect(Object.isFrozen(copy) && Object.isFrozen(copy.tags)).toBe(true);
    expect(copy.tags.every((tag) => Object.isFrozen(tag) && Object.isFrozen(tag.centerMm))).toBe(
      true,
    );
    // an edit before start reaches neither the tracker nor the worker
    (a.tags[0] as { id: number }).id = 7;
    await t.start();
    expect((h.worker.sent[0] as { board: Board }).board.tags.map((tag) => tag.id)).toEqual([1, 2]);
    expect(t.boards[0]?.tags.map((tag) => tag.id)).toEqual([1, 2]);
    for (let f = 1; f <= 5; f++) {
      h.video.tick(f * 33);
      h.worker.result(f, f * 33, [pose(5, [1, 2])]);
    }
    const first = events[0]!;
    expect(first.boards[0]?.board).toBe(t.boards[0]);
    // the app edits its object in place and gives it again: it is another
    // board now (ID 7), so it starts afresh; old events still name the old one
    t.setBoards([a]);
    expect(t.boards[0]?.tags.map((tag) => tag.id)).toEqual([7, 2]);
    expect(first.boards[0]?.board.tags.map((tag) => tag.id)).toEqual([1, 2]);
    h.video.tick(6 * 33);
    h.worker.result(6, 6 * 33, [null]);
    expect(events.at(-1)?.smoothed ?? null).toBeNull(); // a new filter: nothing to hold
    // geometry too: a moved tag is another board
    for (let f = 7; f <= 9; f++) {
      h.video.tick(f * 33);
      h.worker.result(f, f * 33, [pose(5, [7, 2])]);
    }
    (a.tags[1] as { centerMm: [number, number] }).centerMm = [41, 0];
    t.setBoards([a]);
    h.video.tick(10 * 33);
    h.worker.result(10, 10 * 33, [null]);
    expect(events.at(-1)?.smoothed ?? null).toBeNull();
    // an equal copy is the same board, and stays the same object
    const before = t.boards[0];
    t.setBoards([{ family: a.family, tags: a.tags.map((tag) => ({ ...tag })) }]);
    expect(t.boards[0]).toBe(before);
    t.stop();
  });

  it('boards changed in a grab listener: the frame grabbed goes out after the change and is kept', async () => {
    const h = harness();
    const a = board(1);
    const b = board(2);
    const t = createTracker({ boards: [a, b] }, h.env);
    const events: PoseEvent[] = [];
    t.addEventListener('pose', (e) => events.push(e));
    await t.start();
    let changes = 0;
    t.addEventListener('grab', () => {
      changes++;
      t.setBoards(changes % 2 ? [b, a] : [a, b]); // every grab
    });
    for (let f = 1; f <= 3; f++) {
      h.video.tick(f * 33);
      const types = h.worker.sent.slice(-2).map((m) => m.type);
      expect(types).toEqual(['board', 'frame']); // the change, then the frame
      h.worker.result(f, f * 33, [pose(f, [f % 2 ? 2 : 1]), null]);
      expect(events).toHaveLength(f); // none dropped
      expect(events.at(-1)?.frameId).toBe(f);
    }
    // a frame in flight when the boards change is still dropped
    h.video.tick(4 * 33);
    t.setBoards([a]);
    h.worker.result(4, 4 * 33, [pose(4, [1]), null]);
    expect(events).toHaveLength(3);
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

  it('a missing board slot ([a, , b]) is rejected when created and while running, changing nothing', async () => {
    const h = harness();
    const a = board(1);
    const b = board(2);
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [a, , b] as Board[];
    const created = thrown(() => createTracker({ boards: sparse }, h.env));
    expect(created.code).toBe('invalid-boards');
    expect(created.boards).toEqual([1]);
    const t = createTracker({ boards: [a, b] }, h.env);
    const events: PoseEvent[] = [];
    t.addEventListener('pose', (e) => events.push(e));
    await t.start();
    h.video.tick(33);
    h.worker.result(1, 33, [pose(0, [1]), pose(100, [2])]);
    h.video.tick(2 * 33); // frame 2 in flight
    const before = t.boards;
    const sent = h.worker.sent.length;
    const e = thrown(() => t.setBoards(sparse));
    expect(e.code).toBe('invalid-boards');
    expect(e.boards).toEqual([1]);
    expect(t.boards).toBe(before);
    expect(t.boards).toHaveLength(2);
    expect(h.worker.sent).toHaveLength(sent);
    // the frame in flight is still for these boards, and is delivered
    h.worker.result(2, 2 * 33, [pose(1, [1]), pose(101, [2])]);
    expect(events.at(-1)?.frameId).toBe(2);
    expect(events.at(-1)?.boards.map((x) => x.pose?.boardFromCamera[12])).toEqual([1, 101]);
    t.stop();
  });

  it('a centre that is not exactly [x, z] is rejected, not cut down to two values', () => {
    const { env } = harness();
    const withCentre = (centerMm: unknown) =>
      ({
        family: 'tag36h11',
        tags: [{ id: 5, centerMm, sizeMm: 32, rotationDeg: 0 }],
      }) as unknown as Board;
    for (const centre of [[10, 20, 30], { 0: 10, 1: 20 }, [10]]) {
      const created = thrown(() => createTracker({ boards: [board(1), withCentre(centre)] }, env));
      expect(created.code).toBe('invalid-boards');
      expect(created.boards).toEqual([1]);
    }
    const t = createTracker({ board: board(1) }, env);
    const set = thrown(() => t.setBoards([board(1), withCentre([10, 20, 30])]));
    expect(set.code).toBe('invalid-boards');
    expect(thrown(() => t.setBoard(withCentre({ 0: 10, 1: 20 }))).code).toBe('invalid-boards');
    expect(t.boards.map((x) => x.tags[0]?.id)).toEqual([1]);
  });

  it('tags with a missing slot or an ID that is not a number throw invalid-boards, not a TypeError', () => {
    const { env } = harness();
    const holey = { family: 'tag36h11', tags: new Array(1) } as Board;
    expect(thrown(() => createTracker({ boards: [board(1), holey] }, env)).code).toBe(
      'invalid-boards',
    );
    const odd = {
      family: 'tag36h11',
      tags: [{ id: { toString: null }, centerMm: [0, 0], sizeMm: 32, rotationDeg: 0 }],
    } as unknown as Board;
    expect(thrown(() => createTracker({ board: odd }, env)).code).toBe('invalid-boards');
    // a large preallocated tag list is rejected without copying every slot:
    // the copy stops at the first hole, so a slot after it is never read
    const tags = new Array<unknown>(1_000_000);
    let reads = 0;
    Object.defineProperty(tags, 1, {
      get() {
        reads++;
        return board(9).tags[0];
      },
    });
    const big = { family: 'tag36h11', tags } as Board;
    const e = thrown(() => createTracker({ boards: [board(1), big] }, env));
    expect(reads).toBe(0);
    expect(e.code).toBe('invalid-boards');
    expect(e.boards).toEqual([1]);
  });

  it("a tag list with its own `map` is copied as data, not through that `map`", () => {
    const { env } = harness();
    const b = board(1, 2);
    Object.defineProperty(b.tags, 'map', { value: null });
    const t = createTracker({ board: b }, env);
    const copy = t.boards[0]!;
    expect(copy.tags).toEqual(board(1, 2).tags);
    expect(Object.isFrozen(copy.tags)).toBe(true);
  });
});
