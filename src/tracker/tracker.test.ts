/**
 * Tracker unit tests with fakes for the camera, the video element, the worker
 * and the frame source (TASKS.md C2, C3). Node has `EventTarget`, `Event` and
 * `MessageEvent`; everything else is faked.
 */
import { PerspectiveCamera, Scene } from 'three';
import { MatarThree } from '../three/matar-three.js';
import { describe, expect, it } from 'vitest';
import { FakeMediaDevices, domError } from '../camera/__tests__/fake-media.js';
import { mulberry32 } from '../synth/index.js';
import { FrameProcessor } from '../worker/process.js';
import { defaultStages } from '../worker/stages.js';
import type {
  Board,
  BoardPose,
  CameraIntrinsics,
  FocalSource,
  GrabEvent,
  MainToWorker,
  Mat4,
  PoseEvent,
  StateEvent,
  TrackerErrorEvent,
  TrackerOptions,
  WorkerToMain,
} from '../types.js';
import type { WorkerPort } from '../worker/port.js';
import type { FrameSource } from './grab.js';
import {
  createTracker,
  EXPOSURE_CONFIRM_MS,
  EXPOSURE_SETTLE_MS,
  type TrackerEnv,
} from './tracker.js';

const BOARD: Board = {
  family: 'tag36h11',
  tags: [{ id: 0, centerMm: [0, 0], sizeMm: 32, rotationDeg: 0 }],
};
const K: CameraIntrinsics = { width: 640, height: 480, fx: 500, fy: 500, cx: 319.5, cy: 239.5 };

class FakeVideo {
  videoWidth = 640;
  videoHeight = 480;
  srcObject: unknown = null;
  playsInline = false;
  muted = false;
  autoplay = false;
  isConnected = false;
  style: Record<string, string> = {};
  /** media time of the current frame, s */
  mediaTime = 0;
  private cbs = new Map<
    number,
    (
      now: number,
      meta: { expectedDisplayTime: number; mediaTime: number; captureTime?: number },
    ) => void
  >();
  private next = 1;
  setAttribute(): void {}
  play(): Promise<void> {
    return Promise.resolve();
  }
  requestVideoFrameCallback(
    cb: (
      now: number,
      meta: { expectedDisplayTime: number; mediaTime: number; captureTime?: number },
    ) => void,
  ) {
    const h = this.next++;
    this.cbs.set(h, cb);
    return h;
  }
  cancelVideoFrameCallback(h: number): void {
    this.cbs.delete(h);
  }
  /** a new video frame (media time `mediaTime` s) is presented and its callbacks run */
  tick(t: number, mediaTime = t / 1000, captureTime?: number): void {
    this.mediaTime = mediaTime;
    const cbs = [...this.cbs.values()];
    this.cbs.clear();
    for (const cb of cbs) cb(t, { expectedDisplayTime: t, mediaTime, captureTime });
  }
}

/** A worker that answers `init` with `ready` and records frames; results are sent by the test. */
class FakePort extends EventTarget implements WorkerPort {
  readonly sent: MainToWorker[] = [];
  terminated = false;
  constructor(
    readonly kind: 'module' | 'inline',
    private readonly behaviour: 'ok' | 'error' | 'silent' = 'ok',
  ) {
    super();
  }
  postMessage(msg: MainToWorker): void {
    this.sent.push(msg);
    if (msg.type === 'init') {
      setTimeout(() => {
        if (this.behaviour === 'ok') this.reply({ type: 'ready' });
        if (this.behaviour === 'error') this.dispatchEvent(new Event('error'));
      }, 0);
    }
  }
  override addEventListener(type: string, fn: (e: Event) => void): void {
    super.addEventListener(type, fn);
  }
  override removeEventListener(type: string, fn: (e: Event) => void): void {
    super.removeEventListener(type, fn);
  }
  terminate(): void {
    this.terminated = true;
  }
  reply(msg: WorkerToMain): void {
    this.dispatchEvent(new MessageEvent('message', { data: msg }));
  }
  frames(): Extract<MainToWorker, { type: 'frame' }>[] {
    return this.sent.filter(
      (m): m is Extract<MainToWorker, { type: 'frame' }> => m.type === 'frame',
    );
  }
  /**
   * answers frame `frameId` with a result carrying `pose`, solved with `k` from
   * `focalSource`; `brightness`: the frame's mean gray value, if measured
   */
  result(
    frameId: number,
    timestampMs: number,
    pose: BoardPose | null,
    k: CameraIntrinsics = K,
    focalSource: FocalSource = 'prior',
    brightness?: number,
    gyroPose?: Mat4 | null,
    carriedMs?: number,
  ): void {
    this.reply({
      type: 'result',
      frameId,
      timestampMs,
      width: 640,
      height: 480,
      detections: [],
      pose,
      gyroPose,
      carriedMs,
      intrinsics: k,
      focalSource,
      ...(brightness === undefined ? {} : { brightness }),
      timingsMs: { gray: 0, detect: 1, pose: 1, focal: 0, total: 2 },
      frame: { path: 'gray', format: null, codedWidth: 640, codedHeight: 480, rotationDeg: 0 },
    });
  }
}

function grayFrameSource(): FrameSource & { grabs: number } {
  return {
    path: 'canvas',
    grabs: 0,
    grab() {
      this.grabs++;
      return { frame: null, gray: { width: 640, height: 480, data: new ArrayBuffer(640 * 480) } };
    },
    recycle() {},
  };
}

/** `new VideoFrame(video)` stand-in: frames carry the video's current media time. */
function videoFrameSource(video: FakeVideo): FrameSource & { closed: number } {
  return {
    path: 'videoframe',
    closed: 0,
    grab() {
      const close = () => this.closed++;
      const frame = { timestamp: Math.round(video.mediaTime * 1e6), close };
      return { frame: frame as unknown as VideoFrame, gray: null };
    },
    recycle() {},
  };
}

interface Harness {
  env: TrackerEnv;
  video: FakeVideo;
  md: FakeMediaDevices;
  worker: FakePort;
  inline: FakePort;
  setHidden(h: boolean): void;
}

function harness(
  over: Partial<TrackerEnv> = {},
  worker = new FakePort('module'),
  inline = new FakePort('inline'),
): Harness {
  const video = new FakeVideo();
  const md = new FakeMediaDevices([{ deviceId: 'cam0', label: 'camera2 0, facing back' }], 'cam0');
  let hidden = false;
  const listeners: (() => void)[] = [];
  const env: TrackerEnv = {
    mediaDevices: () => md,
    platform: () => 'android',
    isSecureContext: () => true,
    createVideo: () => video as unknown as HTMLVideoElement,
    attachVideo: () => {
      video.isConnected = true;
    },
    removeVideo: () => {
      video.isConnected = false;
    },
    spawnWorker: () => worker,
    inlinePort: () => inline,
    frameSource: grayFrameSource,
    canvasSource: grayFrameSource,
    hidden: () => hidden,
    onVisibilityChange(cb) {
      listeners.push(cb);
      return () => listeners.splice(listeners.indexOf(cb), 1);
    },
    screenAngleDeg: () => 0,
    now: () => 0,
    sleep: () => Promise.resolve(),
    readyTimeoutMs: 50,
    ...over,
  };
  return {
    env,
    video,
    md,
    worker,
    inline,
    setHidden(h) {
      hidden = h;
      for (const l of [...listeners]) l();
    },
  };
}

function pose(x: number): BoardPose {
  const m = new Float64Array(16) as Mat4;
  m[0] = m[5] = m[10] = m[15] = 1;
  m[12] = x;
  m[13] = 400;
  return { boardFromCamera: m, rmsErrPx: 0.2, usedTagIds: [0], rejectedTagIds: [] };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

/** Exercise real worker feedback, filtering and drawing with scripted tag fits (mm). */
async function motionTracker(gyro = true, smoothing?: TrackerOptions['smoothing']) {
  let emit: (event: DeviceMotionEvent) => void = () => {};
  const h = harness({
    onMotion(cb) {
      emit = cb;
      return () => {};
    },
  });
  h.env.frameSource = () => videoFrameSource(h.video);
  const motion = gyro ? { gyro } : undefined;
  const tracker = createTracker({ board: BOARD, motion, smoothing }, h.env);
  const poses: PoseEvent[] = [];
  tracker.addEventListener('pose', (e) => poses.push(e as PoseEvent));
  await tracker.start();
  let raw: BoardPose | 'failed' | null = null;
  const processor = new FrameProcessor(
    {
      ...defaultStages,
      createDetector: () => ({
        detect: () =>
          raw
            ? (raw === 'failed' ? [0] : raw.usedTagIds).map((id) => ({
                id,
                corners: [
                  [0, 0],
                  [1, 0],
                  [1, 1],
                  [0, 1],
                ],
                hammingBits: 0,
                margin: 1,
              }))
            : [],
        setIds() {},
      }),
      estimatePose(_tags, _board, _intrinsics, _previous, _options, history) {
        if (history) history.resolved = true;
        return raw === 'failed' ? null : raw;
      },
    },
    BOARD,
    K,
    { motion, fovPriorDeg: 65, autoFocal: false, debug: false, rollingShutter: false },
  );
  const gray = { width: 640, height: 480, data: new Uint8Array(0) };
  function frame(t: number, measurement: BoardPose | 'failed' | null, shownMs = t) {
    raw = measurement;
    // Fits turn with the sensor (15°/s about the camera axis) on a still sheet.
    if (measurement && measurement !== 'failed') {
      const m = Float64Array.from(measurement.boardFromCamera) as Mat4;
      const a = (15 * Math.PI * t) / 180_000;
      m[0] = m[5] = Math.cos(a);
      m[1] = Math.sin(a);
      m[4] = -m[1];
      raw = { ...measurement, boardFromCamera: m };
    }
    emit({ timeStamp: t, rotationRate: { alpha: 0, beta: 0, gamma: 15 } } as DeviceMotionEvent);
    h.video.tick(shownMs, t / 1000, t);
    const f = h.worker.frames().at(-1);
    if (!f) throw new Error('missing frame');
    if (f.resetPrediction) processor.restart();
    const path = f.videoFrame ? 'videoframe' : 'canvas';
    const info = { path, format: null, codedWidth: 640, codedHeight: 480, rotationDeg: 0 } as const;
    h.worker.reply(processor.process(gray, f.frameId, shownMs, info, 0, 0, t, f.motion).result);
    return poses.at(-1);
  }
  return { tracker, frame, ...h };
}

async function drawSequence(
  gyro: boolean,
  xs: (number | 'failed' | null)[],
  {
    smoothing,
    live,
    skip,
    mutateFirst,
  }: {
    smoothing?: TrackerOptions['smoothing'];
    live?: boolean;
    skip?: number;
    mutateFirst?: boolean;
  },
) {
  const { tracker, frame, video } = await motionTracker(gyro, smoothing);
  const camera = new PerspectiveCamera();
  const ar = new MatarThree({
    tracker,
    camera,
    scene: new Scene(),
    background: live ? 'live' : 'none',
    pose: live ? 'smoothed' : 'raw',
    renderer: {
      domElement: {
        getBoundingClientRect: () => ({ width: 640, height: 480 }),
      } as HTMLCanvasElement,
      initTexture() {},
    },
  });
  const draws = [];
  for (const [i, x] of xs.entries()) {
    const t = 100 + i * 32;
    const e = frame(t, typeof x === 'number' ? { ...pose(x), usedTagIds: [0, 1] } : x);
    if (i === skip) continue;
    if (live && i === xs.length - 1) video.tick(t + 32);
    const update = ar.update();
    draws.push({
      ...update,
      x: camera.position.x * 1000,
      rotation: camera.quaternion.toArray(),
      smoothed: e?.smoothed,
      gyro: e?.gyro,
    });
    if (mutateFirst && i === 0 && e?.smoothed) e.smoothed[12] = 99;
  }
  ar.dispose();
  tracker.stop();
  return draws;
}

describe('tracker', () => {
  it('returns to the visual hold when a decode ends active carry without a fit', async () => {
    const draws = await drawSequence(true, [0, null, 'failed', null, 1], {});
    expect(draws.map((d) => d.tracking)).toEqual([true, true, true, true, true]);
    expect(draws.filter((d) => d.gyro).map((d) => d.frameId)).toEqual([2]);
    expect(draws[2]?.smoothed).toEqual(draws[0]?.smoothed);
  });

  it('matches visual tracking across random decodes, failed fits and blanks (seed 305)', async () => {
    const random = mulberry32(305);
    const xs = Array.from({ length: 512 }, () => {
      const r = random();
      return r < 0.4 ? r * 10 : r < 0.6 ? ('failed' as const) : null;
    });
    // Match the hold to the carry limit so expiry also agrees on long gaps.
    const options = { smoothing: { lostAfterMs: 150 } };
    const visual = await drawSequence(false, xs, options);
    const gyro = await drawSequence(true, xs, options);
    for (const [i, draw] of gyro.entries()) {
      expect(draw.tracking, `frame ${i}`).toBe(visual[i]?.tracking);
    }
  });

  it('keeps a failed fit lost after carry already expired', async () => {
    const draws = await drawSequence(
      true,
      [0, null, null, null, null, null, 'failed', null, 1],
      {},
    );
    expect(draws.slice(-4).map((d) => d.tracking)).toEqual([false, false, false, true]);
  });

  it('isolates the live hold from edits to a drawn smoothed matrix', async () => {
    const xs = [1, null, 1];
    const options = { live: true, mutateFirst: true };
    const visual = await drawSequence(false, xs, options);
    const gyro = await drawSequence(true, xs, options);
    expect(gyro[0]?.smoothed?.[12]).toBe(99);
    expect(gyro[1]?.gyro).toBe('carried');
    expect(visual.at(-1)?.x).toBeCloseTo(1);
    expect(gyro.at(-1)?.x).toBeCloseTo(1);
  });

  it.each([
    { blanks: 5, smoothing: undefined },
    { blanks: 1, smoothing: false as const },
    { blanks: 2, smoothing: { lostAfterMs: 40 } },
  ])('keeps raw spike history for exactly the visual hold (%o)', async ({ blanks, smoothing }) => {
    const xs = [0, 1, 2, ...Array<null>(blanks).fill(null), 0, 240, null];
    const visual = await drawSequence(false, xs, { smoothing });
    const gyro = await drawSequence(true, xs, { smoothing });
    expect(gyro[3]?.gyro).toBe('carried');
    expect(gyro.at(-4)?.tracking).toBe(blanks < 5);
    expect(gyro.slice(0, 3)).toEqual(visual.slice(0, 3));
    expect(gyro.slice(-3, -1)).toEqual(visual.slice(-3, -1));
    if (blanks === 5) {
      expect(visual.at(-2)?.x).toBeCloseTo(-1 / 3);
      expect(visual.at(-1)?.x).toBeCloseTo(-2 / 3);
      expect(gyro.at(-1)).toEqual(visual.at(-1));
    }
  });

  it('keeps expired carry lost across VideoFrame to canvas fallback until a fit', async () => {
    const { tracker, video, worker, frame } = await motionTracker();
    frame(100, pose(1));
    for (let i = 1; i <= 4; i++)
      expect(frame(100 + 32 * i, null)?.gyro, `gap ${i}`).toBe('carried');
    expect(frame(260, null)?.smoothed).toBeNull();
    video.tick(276);
    worker.reply({ type: 'fallback', frameId: 7, reason: 'opaque-frame' });
    expect(frame(292, null)?.smoothed).toBeNull();
    expect(worker.frames().at(-1)?.gray).toBeDefined();
    expect(frame(324, pose(1))?.smoothed?.[12]).toBe(1);
    expect(frame(356, null)?.gyro, 'after return').toBe('carried');
    tracker.stop();
  });

  it('uses the actual smoothed hold after a skipped draw with 32 ms video lead', async () => {
    const xs = [0, 1, 19, null, 19];
    const visual = await drawSequence(false, xs, { live: true, skip: 2 });
    const gyro = await drawSequence(true, xs, { live: true, skip: 2 });
    expect(gyro.at(-2)?.gyro).toBe('carried');
    expect(visual.at(-1)?.x).toBeCloseTo(22.56);
    expect(gyro.at(-1)).toEqual(visual.at(-1));
  });

  it('keeps live velocity through expired carry without drawing the hidden hold', async () => {
    const xs = [0, 1, 19, null, null, null, null, null, 19];
    const visual = await drawSequence(false, xs, { live: true });
    const gyro = await drawSequence(true, xs, { live: true });
    expect(gyro.at(-2)).toMatchObject({ tracking: false, carriedMs: Infinity });
    expect(gyro.at(-1)).toEqual(visual.at(-1));
  });

  it('cannot seed carry from a measurement held at a repeated display timestamp', async () => {
    const { tracker, frame } = await motionTracker();
    frame(100, pose(0));
    frame(132, pose(1));
    const last = frame(164, pose(2));
    const repeated = frame(196, pose(19), 164);
    expect(repeated?.smoothed).toEqual(last?.smoothed);
    const gap = frame(228, null);
    expect(gap?.gyro).toBeUndefined();
    expect(gap?.smoothed).toEqual(last?.smoothed);
    tracker.stop();
  });

  it('uses the visual jump gate through a gyro gap and discards rejected anchors', async () => {
    const { tracker, frame } = await motionTracker();
    frame(100, pose(1));
    const spike = frame(132, pose(201));
    expect(spike?.pose?.boardFromCamera[12]).toBe(201);
    expect(spike?.smoothed?.[12]).toBe(1);
    expect(frame(164, null)?.gyro).toBeUndefined();
    frame(196, pose(1));
    expect(frame(228, null)).toMatchObject({ gyro: 'carried', carriedMs: 32 });
    const rejected = frame(260, pose(201));
    expect(rejected?.gyro).toBeUndefined();
    expect(rejected?.pose?.boardFromCamera[12]).toBe(201);
    expect(rejected?.smoothed?.[12]).toBe(1);
    expect(frame(292, null)?.gyro).toBeUndefined();
    expect(frame(324, pose(201))?.smoothed?.[12]).toBe(1);
    expect(frame(356, pose(201))?.smoothed?.[12]).toBe(201);
    expect(frame(388, null)?.carriedMs).toBe(32);
    tracker.stop();
  });

  it('expires the visual hold on its own clock during carry', async () => {
    const h = harness();
    const tracker = createTracker(
      { board: BOARD, motion: { gyro: true }, smoothing: { lostAfterMs: 40 } },
      h.env,
    );
    const poses: PoseEvent[] = [];
    tracker.addEventListener('pose', (e) => poses.push(e as PoseEvent));
    await tracker.start();
    h.video.tick(100);
    h.worker.result(1, 100, pose(1));
    h.video.tick(164);
    h.worker.result(2, 164, null, K, 'prior', undefined, pose(1).boardFromCamera, 64);
    h.video.tick(196);
    h.worker.result(3, 196, pose(201));
    expect(poses[2]?.smoothed?.[12]).toBe(201);
    tracker.stop();
  });

  it('listens only while opted in and running, with no carry from a silent sensor', async () => {
    const listeners = new Set<(event: DeviceMotionEvent) => void>();
    const h = harness({
      onMotion(cb) {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    });
    const off = createTracker({ board: BOARD }, h.env);
    await off.start();
    expect(listeners.size).toBe(0);
    off.stop();
    const tracker = createTracker({ board: BOARD, motion: { gyro: true } }, h.env);
    const poses: PoseEvent[] = [];
    tracker.addEventListener('pose', (e) => poses.push(e as PoseEvent));
    await tracker.start();
    expect(listeners.size).toBe(1);
    h.video.tick(100);
    h.worker.result(1, 100, pose(1));
    for (const cb of listeners) cb({ timeStamp: 125, rotationRate: null } as DeviceMotionEvent);
    h.video.tick(133);
    expect(h.worker.frames()[1]?.motion).toBeUndefined();
    h.worker.result(2, 133, null);
    expect(poses[1]?.smoothed?.[12]).toBe(1);
    expect(poses[1]?.gyro).toBeUndefined();
    for (const cb of listeners)
      cb({ timeStamp: 154, rotationRate: { alpha: 20, beta: 0, gamma: 0 } } as DeviceMotionEvent);
    h.video.tick(166);
    expect(h.worker.frames()[2]?.motion?.data[1]).toBe(20);
    h.worker.result(3, 166, null, K, 'prior', undefined, pose(2).boardFromCamera, 64);
    expect(poses[2]).toMatchObject({ gyro: 'carried', carriedMs: 64, pose: null });
    expect(poses[2]?.smoothed?.[12]).toBe(2);
    h.video.tick(200);
    h.worker.result(4, 200, null, K, 'prior', undefined, null);
    expect(poses[3]?.smoothed).toBeNull();
    h.setHidden(true);
    expect(listeners.size).toBe(0);
    h.setHidden(false);
    expect(listeners.size).toBe(1);
    h.video.tick(233);
    expect(h.worker.frames()[4]?.motion).toBeUndefined();
    tracker.stop();
    expect(listeners.size).toBe(0);
  });

  it('starts, keeps one frame in flight, and turns results into pose events', async () => {
    const h = harness();
    const tracker = createTracker({ board: BOARD }, h.env);
    const states: string[] = [];
    tracker.addEventListener('state', (e) => states.push((e as StateEvent).state));
    const grabs: number[] = [];
    tracker.addEventListener('grab', (e) => grabs.push((e as GrabEvent).frameId));
    const poses: PoseEvent[] = [];
    tracker.addEventListener('pose', (e) => poses.push(e as PoseEvent));

    await tracker.start();
    expect(states).toEqual(['starting', 'running']);
    expect(h.video.isConnected).toBe(true);
    expect(h.worker.sent[0]?.type).toBe('init');

    h.video.tick(100);
    h.video.tick(133); // worker busy: dropped, not queued
    expect(h.worker.frames().map((f) => f.frameId)).toEqual([1]);
    expect(grabs).toEqual([1]);

    h.worker.result(1, 100, pose(5));
    expect(poses).toHaveLength(1);
    expect(poses[0]!.pose?.boardFromCamera[12]).toBe(5);
    expect(poses[0]!.smoothed?.[12]).toBeCloseTo(5, 9);
    expect(poses[0]!.stats.worker).toBe('module');
    expect(tracker.intrinsics).toEqual(K);

    h.video.tick(166);
    expect(h.worker.frames().map((f) => f.frameId)).toEqual([1, 2]);
    // the grab event fires before the frame is sent
    expect(grabs).toEqual([1, 2]);
    tracker.stop();
    expect(tracker.state).toBe('stopped');
    expect(h.worker.terminated).toBe(true);
    expect(h.video.isConnected).toBe(false);
    expect(h.md.opened[0]!.stopped).toBe(true);
  });

  it("follows the worker's focal estimates in stats.focal and tracker.intrinsics", async () => {
    const h = harness();
    const tracker = createTracker({ board: BOARD }, h.env);
    const poses: PoseEvent[] = [];
    tracker.addEventListener('pose', (e) => poses.push(e as PoseEvent));
    await tracker.start();
    const K2 = { ...K, fx: K.fx * 1.2, fy: K.fy * 1.2 };
    // as the worker host posts them: frame 1 (solved with the prior), then the
    // estimate frame 1 led to, then frame 2 (solved with it)
    h.video.tick(100);
    h.worker.result(1, 100, pose(5));
    h.worker.reply({ type: 'intrinsics', intrinsics: K2, source: 'estimated', stdDevPct: 0.5 });
    expect(tracker.intrinsics).toEqual(K2);
    h.video.tick(133);
    h.worker.result(2, 133, pose(5), K2, 'estimated');
    expect(poses.map((p) => p.stats.focal)).toEqual([
      { fx: K.fx, source: 'prior', stdDevPct: null },
      { fx: K2.fx, source: 'estimated', stdDevPct: 0.5 },
    ]);
    expect(tracker.intrinsics).toEqual(K2);
    // a reset (another frame size, new intrinsics) shows in the next result
    h.video.tick(166);
    h.worker.result(3, 166, pose(5), K, 'prior');
    expect(poses[2]!.stats.focal).toEqual({ fx: K.fx, source: 'prior', stdDevPct: null });
    tracker.stop();
  });

  it('grabs a frame that came while the worker was busy if the video still shows it', async () => {
    const h = harness();
    const source = videoFrameSource(h.video);
    h.env.frameSource = () => source;
    const tracker = createTracker({ board: BOARD }, h.env);
    const grabs: number[] = [];
    tracker.addEventListener('grab', (e) => grabs.push((e as GrabEvent).frameId));
    await tracker.start();
    const sent = () => h.worker.frames().map((f) => [f.frameId, f.timestampMs]);

    h.video.tick(100);
    h.video.tick(117); // 16.7 ms later, worker busy
    expect(sent()).toEqual([[1, 100]]);
    h.worker.result(1, 100, pose(5));
    expect(sent()).toEqual([
      [1, 100],
      [2, 117],
    ]); // grabbed late, with its own timestamp
    expect(grabs).toEqual([1, 2]);

    // the video moved on before the result: the newer frame's callback grabs it
    h.video.tick(150); // busy with 2
    h.video.mediaTime = 0.183; // presented, callback not run yet
    h.worker.result(2, 117, pose(5));
    expect(sent()).toHaveLength(2);
    expect(source.closed).toBe(1);
    expect(grabs).toEqual([1, 2]);
    h.video.tick(183);
    expect(sent().at(-1)).toEqual([3, 183]);

    // one in flight at a time, still
    h.video.tick(200);
    h.video.tick(217);
    expect(sent()).toHaveLength(3);
    tracker.stop();
  });

  it('holds the smoothed pose through short gaps and drops it after lostAfterMs', async () => {
    const h = harness();
    const tracker = createTracker({ board: BOARD, smoothing: { lostAfterMs: 300 } }, h.env);
    const smoothed: (number | null)[] = [];
    tracker.addEventListener('pose', (e) => smoothed.push((e as PoseEvent).smoothed?.[12] ?? null));
    await tracker.start();
    let t = 0;
    const step = (p: BoardPose | null) => {
      t += 33;
      h.video.tick(t);
      const id = h.worker.frames().at(-1)!.frameId;
      h.worker.result(id, t, p);
    };
    step(pose(0));
    step(null); // 33 ms gap: held
    for (let i = 0; i < 12; i++) step(null); // > 300 ms: lost
    expect(smoothed[1]).toBe(0);
    expect(smoothed.at(-1)).toBeNull();
    tracker.stop();
  });

  it('pauses when hidden or muted and resumes; re-acquires an ended track', async () => {
    const h = harness();
    const tracker = createTracker({ board: BOARD }, h.env);
    await tracker.start();
    h.setHidden(true);
    expect(tracker.state).toBe('paused');
    h.video.tick(10);
    expect(h.worker.frames()).toHaveLength(0);
    h.setHidden(false);
    expect(tracker.state).toBe('running');

    const track = h.md.opened[0]!;
    track.mute();
    expect(tracker.state).toBe('paused');
    track.unmute();
    expect(tracker.state).toBe('running');

    // iOS ends the track in the background; coming back re-opens the same device
    h.setHidden(true);
    track.end();
    expect(h.md.opened).toHaveLength(1); // not while hidden
    h.setHidden(false);
    await tick();
    await tick();
    expect(h.md.opened).toHaveLength(2);
    expect(h.md.calls.at(-1)?.video).toMatchObject({ deviceId: { exact: 'cam0' } });
    expect(tracker.state).toBe('running');
    tracker.stop();
  });

  it('falls back to inline when the worker fails, without entering the error state', async () => {
    for (const over of [
      {
        spawnWorker: () => {
          throw new Error('no module workers');
        },
      },
      {},
    ]) {
      const failing = new FakePort('module', 'error');
      const h = harness(over, failing);
      const tracker = createTracker({ board: BOARD }, h.env);
      const errors: string[] = [];
      tracker.addEventListener('error', (e) => errors.push((e as TrackerErrorEvent).code));
      await tracker.start();
      expect(errors).toEqual(['worker-failed']);
      expect(tracker.state).toBe('running');
      h.video.tick(1);
      expect(h.inline.frames()).toHaveLength(1);
      h.inline.result(1, 1, null);
      tracker.stop();
    }
  });

  it('falls back to inline when the worker never says ready', async () => {
    const h = harness({}, new FakePort('module', 'silent'));
    const tracker = createTracker({ board: BOARD }, h.env);
    const errors: string[] = [];
    tracker.addEventListener('error', (e) => errors.push((e as TrackerErrorEvent).code));
    await tracker.start();
    expect(errors).toEqual(['worker-failed']);
    expect(tracker.state).toBe('running');
    tracker.stop();
  });

  it('runs inline when asked, and maps camera errors to codes', async () => {
    const h = harness();
    const inline = createTracker(
      { board: BOARD, worker: false, detector: { roi: true, quickPan: true } },
      h.env,
    );
    await inline.start();
    expect(h.inline.sent[0]?.type).toBe('init');
    expect(h.inline.sent[0]).not.toHaveProperty('options.roi');
    expect(h.inline.sent[0]).not.toHaveProperty('options.quickPan');
    expect(h.worker.sent).toHaveLength(0);
    inline.stop();

    const denied = harness();
    denied.md.fail.push(domError('NotAllowedError'));
    const t = createTracker({ board: BOARD }, denied.env);
    const codes: string[] = [];
    t.addEventListener('error', (e) => codes.push((e as TrackerErrorEvent).code));
    await expect(t.start()).rejects.toMatchObject({ code: 'permission-denied' });
    expect(codes).toEqual(['permission-denied']);
    expect(t.state).toBe('error');

    const insecure = harness({ isSecureContext: () => false });
    const t2 = createTracker({ board: BOARD }, insecure.env);
    await expect(t2.start()).rejects.toMatchObject({ code: 'insecure-context' });
  });

  it('signals a new camera to the worker even without motion samples', async () => {
    const h = harness();
    const tracker = createTracker({ board: BOARD, detector: { roi: true } }, h.env);
    await tracker.start();
    h.video.tick(10);
    h.worker.result(1, 10, pose(0));
    h.md.opened[0]!.end(); // the only open camera
    await tick();
    await tick();
    h.video.tick(43, 0.043, 32);
    expect(h.worker.frames()[1]?.captureTimeMs).toBe(32);
    expect(h.worker.frames()[1]?.resetPrediction).toBe(true);
    h.worker.result(2, 43, pose(0));
    h.video.tick(76);
    expect(h.worker.frames()[2]?.resetPrediction).toBeFalsy();
    tracker.stop();
  });

  it('switches to the canvas source when the worker reports an opaque frame', async () => {
    let canvasMade = 0;
    const h = harness({
      canvasSource: () => {
        canvasMade++;
        return grayFrameSource();
      },
    });
    const tracker = createTracker({ board: BOARD }, h.env);
    await tracker.start();
    h.video.tick(1);
    h.worker.reply({ type: 'fallback', frameId: 1, reason: 'opaque-frame' });
    expect(canvasMade).toBe(1);
    h.video.tick(2); // in-flight cleared by the fallback
    expect(h.worker.frames()).toHaveLength(2);
    tracker.stop();
  });

  /** the harness's camera with the Android test phone's exposure controls, applying what it is asked */
  function exposureCamera(h: Harness): void {
    Object.assign(h.md.devices[0]!, {
      caps: {
        exposureMode: ['continuous', 'manual'],
        exposureTime: { min: 0, max: 1500 },
        iso: { min: 12, max: 3200 },
      },
      settings: { exposureMode: 'continuous', exposureTime: 100, iso: 250 },
      onApply: (set: Record<string, unknown>, t: { settings: Record<string, unknown> }) =>
        Object.assign(t.settings, set),
    });
  }

  it('camera.maxExposureMs: set once the camera has settled and confirmed; in stats', async () => {
    const h = harness();
    exposureCamera(h);
    const slept: number[] = [];
    h.env.sleep = (ms) => (slept.push(ms), Promise.resolve());
    const tracker = createTracker({ board: BOARD, camera: { maxExposureMs: 4 } }, h.env);
    const poses: PoseEvent[] = [];
    tracker.addEventListener('pose', (e) => poses.push(e as PoseEvent));
    await tracker.start();
    await tick();
    // not a getUserMedia constraint
    expect(JSON.stringify(h.md.calls)).not.toContain('xposure');
    expect(slept).toEqual([EXPOSURE_SETTLE_MS, EXPOSURE_CONFIRM_MS]);
    expect(h.md.opened[0]!.applied).toEqual([
      { advanced: [{ exposureMode: 'manual', exposureTime: 40, iso: 313 }] },
    ]);
    h.video.tick(100);
    h.worker.result(1, 100, pose(5));
    expect(poses[0]!.stats.camera.exposure).toEqual({
      state: 'short',
      timeMs: 4,
      iso: 313,
      attempts: 1,
      asking: false,
    });
    tracker.stop();
  });

  it('camera.maxExposureMs: the brightness of the frames under the automatic exposure is held afterwards', async () => {
    const h = harness();
    exposureCamera(h);
    const sleeps: (() => void)[] = [];
    h.env.sleep = () => new Promise<void>((r) => sleeps.push(r));
    const wake = async () => {
      for (const r of sleeps.splice(0)) r();
      await tick();
    };
    const tracker = createTracker({ board: BOARD, camera: { maxExposureMs: 4 } }, h.env);
    const poses: PoseEvent[] = [];
    tracker.addEventListener('pose', (e) => poses.push(e as PoseEvent));
    await tracker.start();
    await tick();
    let id = 0;
    let t = 100;
    const frames = (n: number, gray: number) => {
      for (let i = 0; i < n; i++) {
        h.video.tick((t += 33));
        h.worker.result(++id, t, pose(5), K, 'prior', gray);
      }
    };
    // while the camera settles: the automatic picture, mean gray 100
    frames(10, 100);
    expect(poses.at(-1)!.stats.camera).toMatchObject({
      brightness: 100,
      exposure: { state: 'pending' },
    });
    await wake(); // settled: the first step
    await wake(); // confirmed
    const track = h.md.opened[0]!;
    expect(track.applied).toEqual([
      { advanced: [{ exposureMode: 'manual', exposureTime: 40, iso: 313 }] },
    ]);
    // darker at 4 ms (the first step aims low)
    frames(20, 80);
    expect(track.applied).toHaveLength(2);
    const second = track.applied[1]!.advanced![0] as { exposureTime: number; iso: number };
    expect(second.exposureTime).toBe(40);
    // (100 / 80)^2.5 = 1.75
    expect(second.iso).toBeGreaterThan(313 * 1.7);
    expect(second.iso).toBeLessThan(313 * 1.8);
    // nothing is measured or asked while the camera hasn't confirmed
    frames(30, 80);
    expect(track.applied).toHaveLength(2);
    await tick(); // the request reaches its wait for the confirmation
    await wake();
    frames(1, 99);
    expect(poses.at(-1)!.stats.camera.exposure).toEqual({
      state: 'short',
      timeMs: 4,
      iso: second.iso,
      attempts: 1,
      asking: false,
    });
    // as bright as it was: left alone
    frames(40, 99);
    expect(track.applied).toHaveLength(2);
    tracker.stop();
    // a stopped tracker's camera is asked nothing more
    frames(40, 50);
    expect(track.applied).toHaveLength(2);
  });

  it('camera.maxExposureMs: not asked → off; stop() while it waits leaves the camera alone', async () => {
    const plain = harness();
    const t0 = createTracker({ board: BOARD }, plain.env);
    const poses: PoseEvent[] = [];
    t0.addEventListener('pose', (e) => poses.push(e as PoseEvent));
    await t0.start();
    plain.video.tick(100);
    plain.worker.result(1, 100, pose(5));
    expect(poses[0]!.stats.camera.exposure.state).toBe('off');
    t0.stop();

    const h = harness();
    exposureCamera(h);
    let settle = () => {};
    h.env.sleep = () => new Promise<void>((r) => (settle = r));
    const tracker = createTracker({ board: BOARD, camera: { maxExposureMs: 4 } }, h.env);
    await tracker.start();
    tracker.stop();
    settle();
    await tick();
    expect(h.md.opened[0]!.applied).toEqual([]);
  });

  it('camera.maxExposureMs: a reacquire while it waits leaves the old track alone', async () => {
    const h = harness();
    exposureCamera(h);
    const sleeps: (() => void)[] = [];
    h.env.sleep = () => new Promise<void>((r) => sleeps.push(r));
    const tracker = createTracker({ board: BOARD, camera: { maxExposureMs: 4 } }, h.env);
    const poses: PoseEvent[] = [];
    tracker.addEventListener('pose', (e) => poses.push(e as PoseEvent));
    await tracker.start();
    h.md.opened[0]!.end(); // e.g. Android ended the track in the background
    for (let i = 0; i < 5; i++) {
      await tick();
      for (const r of sleeps.splice(0)) r();
    }
    expect(h.md.opened).toHaveLength(2);
    expect(h.md.opened[0]!.applied).toEqual([]);
    expect(h.md.opened[1]!.applied).toEqual([
      { advanced: [{ exposureMode: 'manual', exposureTime: 40, iso: 313 }] },
    ]);
    h.video.tick(100);
    h.worker.result(1, 100, pose(5));
    const exposure = poses[0]!.stats.camera.exposure;
    expect(exposure).toEqual({ state: 'short', timeMs: 4, iso: 313, attempts: 1, asking: false });
    expect(Object.isFrozen(exposure)).toBe(true);
    tracker.stop();
  });

  it('camera.maxExposureMs: a failing timer is no unhandled rejection and changes nothing', async () => {
    const h = harness();
    exposureCamera(h);
    h.env.sleep = () => Promise.reject(new Error('timer'));
    const tracker = createTracker({ board: BOARD, camera: { maxExposureMs: 4 } }, h.env);
    const poses: PoseEvent[] = [];
    tracker.addEventListener('pose', (e) => poses.push(e as PoseEvent));
    await tracker.start();
    await tick();
    expect(h.md.opened[0]!.applied).toEqual([]);
    h.video.tick(100);
    h.worker.result(1, 100, pose(5));
    expect(poses[0]!.stats.camera.exposure.state).toBe('off');
    tracker.stop();
  });

  it('stop() during start: start settles quietly and leaves nothing running', async () => {
    // while waiting for the worker's `ready`
    const h = harness({ readyTimeoutMs: 60_000 }, new FakePort('module', 'silent'));
    const tracker = createTracker({ board: BOARD }, h.env);
    const errors: string[] = [];
    tracker.addEventListener('error', (e) => errors.push((e as TrackerErrorEvent).code));
    const started = tracker.start();
    for (let i = 0; i < 20 && !h.worker.sent.length; i++) await tick();
    expect(h.worker.sent[0]?.type).toBe('init');
    tracker.stop();
    await expect(started).resolves.toBeUndefined();
    expect(tracker.state).toBe('stopped');
    expect(h.worker.terminated).toBe(true);
    expect(h.inline.sent).toEqual([]); // no inline fallback
    expect(errors).toEqual([]);

    // while `video.play()` is pending (stop() clearing srcObject aborts it)
    let spawned = 0;
    const h2 = harness({
      spawnWorker: () => {
        spawned++;
        return new FakePort('module');
      },
    });
    let abort: ((e: unknown) => void) | null = null;
    h2.video.play = () => new Promise<void>((_, reject) => (abort = reject));
    const tracker2 = createTracker({ board: BOARD }, h2.env);
    const errors2: string[] = [];
    tracker2.addEventListener('error', (e) => errors2.push((e as TrackerErrorEvent).code));
    const started2 = tracker2.start();
    for (let i = 0; i < 20 && !abort; i++) await tick();
    expect(abort).not.toBeNull(); // play() is pending
    tracker2.stop();
    abort!(domError('AbortError')); // `!`: checked above
    await expect(started2).resolves.toBeUndefined();
    expect(tracker2.state).toBe('stopped');
    expect(spawned).toBe(0);
    expect(errors2).toEqual([]);
  });

  it('start() from the stopped event restarts cleanly', async () => {
    const h = harness();
    const tracker = createTracker({ board: BOARD }, h.env);
    await tracker.start();
    let restarted: Promise<void> | null = null;
    const onState = (e: Event) => {
      if ((e as StateEvent).state !== 'stopped') return;
      tracker.removeEventListener('state', onState);
      restarted = tracker.start();
    };
    tracker.addEventListener('state', onState);
    tracker.stop();
    expect(restarted).not.toBeNull();
    await restarted;
    expect(tracker.state).toBe('running');
    expect(h.video.isConnected).toBe(true);
    expect(h.md.opened.map((t) => t.stopped)).toEqual([true, false]);
    tracker.stop();
  });

  it('stop() from a worker-failed listener: no inline fallback starts', async () => {
    const h = harness({}, new FakePort('module', 'error'));
    const tracker = createTracker({ board: BOARD }, h.env);
    tracker.addEventListener('error', () => tracker.stop());
    await tracker.start();
    expect(tracker.state).toBe('stopped');
    expect(h.inline.sent).toEqual([]);
  });

  it('a camera reacquire still pending across stop() and start() leaves the new camera alone', async () => {
    const h = harness();
    const tracker = createTracker({ board: BOARD }, h.env);
    await tracker.start();
    // the track ends while visible; hold its reopen
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const gum = h.md.getUserMedia.bind(h.md);
    h.md.getUserMedia = (c) => gate.then(() => gum(c));
    h.md.opened[0]!.end();
    await tick();
    tracker.stop();
    h.md.getUserMedia = gum;
    await tracker.start();
    release();
    for (let i = 0; i < 5; i++) await tick();
    // opened: the first camera, the restart's, the stale reopen (stopped at once)
    expect(h.md.opened.map((t) => t.stopped)).toEqual([true, false, true]);
    expect(tracker.state).toBe('running');
    tracker.stop();
    expect(h.md.opened.every((t) => t.stopped)).toBe(true);
  });

  it('stop() from a grab listener: the frame is closed, not sent', async () => {
    const h = harness();
    const source = videoFrameSource(h.video);
    h.env.frameSource = () => source;
    const tracker = createTracker({ board: BOARD }, h.env);
    await tracker.start();
    tracker.addEventListener('grab', () => tracker.stop());
    expect(() => h.video.tick(100)).not.toThrow();
    expect(h.worker.frames()).toEqual([]);
    expect(source.closed).toBe(1);
    expect(tracker.state).toBe('stopped');
  });

  it('setBoard: the result of a frame in flight (solved for the old board) is not published', async () => {
    const h = harness();
    const tracker = createTracker({ board: BOARD }, h.env);
    const poses: PoseEvent[] = [];
    tracker.addEventListener('pose', (e) => poses.push(e as PoseEvent));
    await tracker.start();
    h.video.tick(100);
    tracker.setBoard({ ...BOARD });
    expect(h.worker.sent.at(-1)?.type).toBe('board');
    h.worker.result(1, 100, pose(5));
    expect(poses).toEqual([]);
    h.video.tick(133);
    h.worker.result(2, 133, pose(7));
    expect(poses.map((p) => p.frameId)).toEqual([2]);
    expect(poses[0]!.smoothed?.[12]).toBeCloseTo(7, 9);
    tracker.stop();
  });

  it('passes the board and settings to the worker', async () => {
    const h = harness();
    const tracker = createTracker(
      {
        board: BOARD,
        intrinsics: K,
        fovPriorDeg: 60,
        autoFocal: false,
        debug: true,
        detector: { edgeGamma: 1, roi: true, quickPan: true, quickPanDeadlineMs: 18 },
      },
      h.env,
    );
    await tracker.start();
    expect(h.worker.sent[0]).toEqual({
      type: 'init',
      board: BOARD,
      intrinsics: K,
      options: {
        fovPriorDeg: 60,
        autoFocal: false,
        rollingShutter: true,
        debug: true,
        edgeGamma: 1,
        roi: true,
        quickPan: true,
        quickPanDeadlineMs: 18,
      },
    });
    const b2: Board = { ...BOARD, tags: [] };
    tracker.setBoard(b2);
    expect(h.worker.sent.at(-1)).toEqual({ type: 'board', board: b2 });
    tracker.stop();
  });
});

describe('module hygiene', () => {
  it('importing the browser-facing modules in Node does not touch browser globals', async () => {
    const mods = await Promise.all([
      import('../camera/index.js'),
      import('./index.js'),
      import('../worker/main.js'),
      import('../worker/inline.js'),
      import('../worker/host.js'),
    ]);
    expect(mods).toHaveLength(5);
  });
});
