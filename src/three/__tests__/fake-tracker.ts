/**
 * Test double of the `Tracker` interface (src/types.ts) for `matar/three`
 * tests, in Node (vitest) and in the browser fixture (tests/e2e/three). It
 * dispatches `grab` and `pose` events shaped like `GrabEvent` / `PoseEvent`;
 * poses are `boardFromCamera` (GL, mm, column-major). Its boards start as
 * FAKE_BOARDS (one tag each, ID = index); `setBoard`/`setBoards` replace
 * them, and each event's `PoseEventBoard.board` is the board at that index
 * when it is dispatched (or the one given). Not part of the build.
 */
import type {
  Board,
  CameraIntrinsics,
  GrabEvent,
  Mat4,
  PoseEvent,
  PoseEventBoard,
  TagDetection,
  Tracker,
  TrackerState,
  TrackerStats,
} from '../../types.js';

/** Board i: one 40 mm tag with ID i (so boards made the same way are the same board). */
export function fakeBoard(i: number, xMm = 0): Board {
  return {
    family: 'tag36h11',
    tags: [{ id: i, centerMm: [xMm, 0], sizeMm: 40, rotationDeg: 0 }],
  };
}

/** The fake tracker's boards until `setBoards` */
export const FAKE_BOARDS: readonly Board[] = Array.from({ length: 8 }, (_, i) => fakeBoard(i));

const STATS: TrackerStats = {
  fps: 30,
  workerMs: 0,
  timingsMs: { gray: 0, detect: 0, pose: 0, focal: 0, total: 0 },
  camera: {
    label: 'fake',
    lens: 'unknown',
    devices: [],
    exposure: { state: 'off', timeMs: null, iso: null, attempts: 0, asking: false },
    brightness: null,
  },
  focal: { fx: 0, source: 'provided', stdDevPct: null },
  shutter: { readoutMs: [0, 0], dtMs: null, speedPxS: null },
  worker: 'inline',
  frame: { path: 'gray', format: null, codedWidth: 0, codedHeight: 0, rotationDeg: 0 },
};

export class FakeTracker extends EventTarget implements Tracker {
  state: TrackerState = 'running';
  intrinsics: CameraIntrinsics | null = null;

  constructor(readonly video: HTMLVideoElement) {
    super();
  }

  async start(): Promise<void> {}
  stop(): void {}
  boards: readonly Board[] = FAKE_BOARDS;
  setBoard(board: Board): void {
    this.boards = [board];
  }
  setBoards(boards: readonly Board[]): void {
    this.boards = [...boards];
  }

  /** Number of listeners per type (to check `dispose`). */
  readonly listeners = new Map<string, number>();

  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    this.listeners.set(type, (this.listeners.get(type) ?? 0) + 1);
    super.addEventListener(type, listener, options);
  }

  override removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void {
    this.listeners.set(type, (this.listeners.get(type) ?? 0) - 1);
    super.removeEventListener(type, listener, options);
  }

  grab(frameId: number, frame: VideoFrame | null): void {
    const e: GrabEvent = Object.assign(new Event('grab'), { frameId, video: this.video, frame });
    this.dispatchEvent(e);
  }

  /**
   * a pose event; `raw` becomes `pose.boardFromCamera` (null: the frame had no
   * pose), `dtMs` its `stats.shutter.dtMs` (the capture interval; null: none
   * given), `usedTagIds` the tags it was fitted to (`pose.usedTagIds`),
   * `detections` the frame's tags
   */
  pose(
    frameId: number,
    smoothed: Mat4 | null,
    intrinsics: CameraIntrinsics,
    raw: Mat4 | null = null,
    timestampMs = frameId * (1000 / 30),
    dtMs: number | null = null,
    usedTagIds: readonly number[] = [],
    detections: readonly TagDetection[] = [],
  ): void {
    this.poseBoards(frameId, intrinsics, [{ raw, smoothed, usedTagIds }], {
      timestampMs,
      dtMs,
      detections,
    });
  }

  /**
   * a pose event with several boards: one entry per board, as in `pose`
   * (`raw`: the board's raw pose or null, `usedTagIds` its tags); board 0's
   * become the event's `pose` and `smoothed`
   */
  poseBoards(
    frameId: number,
    intrinsics: CameraIntrinsics,
    entries: readonly {
      raw: Mat4 | null;
      smoothed: Mat4 | null;
      usedTagIds?: readonly number[];
    }[],
    opts: {
      timestampMs?: number;
      dtMs?: number | null;
      detections?: readonly TagDetection[];
      /** the entries' boards (default: `this.boards`, then FAKE_BOARDS) */
      boards?: readonly Board[];
    } = {},
  ): void {
    this.intrinsics = intrinsics;
    const timestampMs = opts.timestampMs ?? frameId * (1000 / 30);
    const dtMs = opts.dtMs ?? null;
    const list = opts.boards ?? this.boards;
    const boards: PoseEventBoard[] = entries.map((b, index) => ({
      index,
      // `!`: FAKE_BOARDS has 8, as many as a tracker's boards
      board: list[index] ?? FAKE_BOARDS[index]!,
      pose: b.raw
        ? {
            boardFromCamera: b.raw,
            rmsErrPx: 0.1,
            usedTagIds: [...(b.usedTagIds ?? [])],
            rejectedTagIds: [],
          }
        : null,
      smoothed: b.smoothed,
    }));
    const e: PoseEvent = Object.assign(new Event('pose'), {
      frameId,
      timestampMs,
      pose: boards[0]?.pose ?? null,
      smoothed: boards[0]?.smoothed ?? null,
      boards,
      detections: [...(opts.detections ?? [])],
      intrinsics,
      stats: dtMs === null ? STATS : { ...STATS, shutter: { ...STATS.shutter, dtMs } },
      debugFrameIndex: null,
      thumbnail: null,
    });
    this.dispatchEvent(e);
  }
}
