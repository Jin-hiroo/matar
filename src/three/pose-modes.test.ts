/**
 * Which pose drives the camera (ARCHITECTURE.md §7.1–7.2): the raw pose of the
 * shown frame by default (no filter lag over the frame it was fitted to), the
 * smoothed one on request or when a frame has no pose; and the `'live'`
 * background, where the newest pose is extrapolated to the newest video frame.
 */
import { Euler, PerspectiveCamera, Quaternion, Scene, VideoTexture } from 'three';
import { describe, expect, it } from 'vitest';
import type { CameraIntrinsics, Mat4, TagDetection } from '../types.js';
import { FakeTracker } from './__tests__/fake-tracker.js';
import { trustedPose } from './trust.js';
import { MatarThree, type MatarThreeRenderer } from './matar-three.js';

const K: CameraIntrinsics = { width: 640, height: 480, fx: 500, fy: 500, cx: 319.5, cy: 239.5 };
const DEG = Math.PI / 180;

/** boardFromCamera (column-major, mm): rotation about +Y by `yawDeg`, translation (x, 400, 300). */
function pose(x: number, yawDeg = 0): Mat4 {
  const c = Math.cos(yawDeg * DEG);
  const s = Math.sin(yawDeg * DEG);
  // prettier-ignore
  return new Float64Array([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, x, 400, 300, 1]) as Mat4;
}

const renderer: MatarThreeRenderer = {
  domElement: {
    width: 640,
    height: 480,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 480 }),
  } as unknown as HTMLCanvasElement,
  initTexture: () => {},
};

/** A `<video>` stand-in whose frame callbacks the test fires. */
function fakeVideo() {
  const cbs: ((now: number, meta: { expectedDisplayTime: number }) => void)[] = [];
  return {
    videoWidth: 640,
    videoHeight: 480,
    requestVideoFrameCallback(cb: (now: number, meta: { expectedDisplayTime: number }) => void) {
      cbs.push(cb);
      return cbs.length;
    },
    cancelVideoFrameCallback() {},
    /** presents a frame at `t` ms */
    present(t: number) {
      for (const cb of cbs.splice(0)) cb(t, { expectedDisplayTime: t });
    },
  };
}

function setup(opts: { background?: 'synced' | 'live' | 'none'; pose?: 'raw' | 'smoothed' }) {
  const video = fakeVideo();
  const tracker = new FakeTracker(video as unknown as HTMLVideoElement);
  const camera = new PerspectiveCamera();
  const scene = new Scene();
  const ar = new MatarThree({ tracker, renderer, camera, scene, ...opts });
  return { video, tracker, camera, scene, ar };
}

const yaw = (q: Quaternion) => new Euler().setFromQuaternion(q, 'YXZ').y / DEG;

/**
 * `n` detected tags of 40 px, 100 px apart: two to a row (so 4 or more aren't
 * along one line), or all in one row with `line`.
 */
function tagsSeen(n: number, line = false): TagDetection[] {
  return Array.from({ length: n }, (_, i) => {
    const x = 100 * (line ? i : i % 2);
    const y = 100 * (line ? 0 : Math.floor(i / 2));
    return {
      id: i,
      corners: [
        [x, y],
        [x + 40, y],
        [x + 40, y + 40],
        [x, y + 40],
      ],
      hammingBits: 0,
      margin: 60,
    };
  });
}

describe('pose source', () => {
  it.each(['drawn', 'skipped', 'queued'])('drops a diagnostic raw pose on loss (%s)', (draw) => {
    const { tracker, camera, ar } = setup({ background: 'none' });
    if (draw === 'skipped') {
      tracker.pose(1, pose(10), K, pose(10));
      ar.update();
    }
    tracker.pose(2, null, K, pose(240));
    if (draw === 'queued') tracker.dispatchEvent(new Event('state'));
    if (draw !== 'skipped') {
      expect(ar.update()).toMatchObject({ tracking: false, carriedMs: Infinity });
      expect(camera.position.x).toBe(0);
    }
    tracker.pose(3, pose(0), K, pose(0));
    ar.update();
    tracker.pose(4, pose(0), K);
    expect(ar.update().tracking).toBe(true);
    expect(camera.position.x).toBe(0);
    ar.dispose();
  });

  it.each(['none', 'live'] as const)(
    'keeps the visual spike gate across carry (%s)',
    (background) => {
      const { tracker, camera, video, ar } = setup({ background });
      for (const [i, x] of [0, 1, 2, null, 240].entries()) {
        const t = 32 * (i + 1);
        video.present(t);
        if (x === null) tracker.pose(i + 1, pose(2, 4), K, null, t, 32, [], [], 32);
        else tracker.pose(i + 1, pose(2), K, pose(x), t, 32);
        ar.update();
        if (x === null) expect(yaw(camera.quaternion)).toBeCloseTo(4);
      }
      expect(camera.position.x * 1000).toBeCloseTo(4);
      ar.dispose();
    },
  );

  it('keeps the smoothed hold interval for live velocity after carry', () => {
    const { tracker, camera, video, ar } = setup({ background: 'live', pose: 'smoothed' });
    tracker.pose(1, pose(0), K, pose(0), 32);
    ar.update();
    tracker.pose(2, pose(0, 4), K, null, 64, 32, [], [], 32, pose(0));
    video.present(80);
    expect(ar.update().carriedMs).toBe(48);
    tracker.pose(3, pose(2), K, pose(3), 96, 32);
    video.present(112);
    ar.update();
    expect(camera.position.x * 1000).toBeCloseTo(3);
    expect(yaw(camera.quaternion)).toBeCloseTo(0);
    ar.dispose();
  });

  it('keeps a gated raw return out of a queued draw after pause', () => {
    const { tracker, camera, ar } = setup({ background: 'none' });
    tracker.pose(1, pose(0, 8), K, pose(240, 60), 100, 32, [], [], 64);
    tracker.dispatchEvent(new Event('state'));
    expect(ar.update().carriedMs).toBe(64);
    expect(yaw(camera.quaternion)).toBeCloseTo(8);
    ar.dispose();
  });

  it('draws gyro carry once and keeps its capture age through a skipped render', () => {
    for (const kind of ['raw', 'smoothed'] as const) {
      const { tracker, camera, ar } = setup({ pose: kind, background: 'none' });
      tracker.pose(1, pose(0), K, pose(0));
      ar.update();
      tracker.pose(2, pose(0, 4), K, null, 50, 32, [], [], 32);
      tracker.pose(3, pose(0, 8), K, null, 100, 32, [], [], 64);
      expect(ar.update().carriedMs).toBe(64);
      expect(yaw(camera.quaternion)).toBeCloseTo(8);
      tracker.pose(4, pose(0, 10), K, pose(0, 12), 133, 32);
      expect(ar.update().carriedMs).toBe(0);
      expect(yaw(camera.quaternion)).toBeCloseTo(kind === 'raw' ? 12 : 10);
      tracker.pose(5, null, K);
      expect(ar.update().tracking).toBe(false);
      ar.dispose();
    }
  });

  it('synced: the raw pose of the shown frame by default, the smoothed one on request', () => {
    for (const kind of ['raw', 'smoothed'] as const) {
      const { tracker, camera, ar } = setup(kind === 'raw' ? {} : { pose: 'smoothed' });
      tracker.grab(1, null);
      tracker.pose(1, pose(10), K, pose(25));
      expect(ar.update().tracking).toBe(true);
      expect(camera.position.x).toBeCloseTo(kind === 'raw' ? 0.025 : 0.01, 12);
    }
  });

  it('falls back to the smoothed (held) pose when no frame had a pose yet', () => {
    const { tracker, camera, ar } = setup({});
    tracker.grab(1, null);
    tracker.pose(1, pose(10), K, null);
    ar.update();
    expect(camera.position.x).toBeCloseTo(0.01, 12);
  });

  it('synced: a frame without a pose gets the raw poses extrapolated to its time', () => {
    const { tracker, camera, ar } = setup({});
    // 1 mm and 1° per 33.3 ms frame; the held smoothed pose lags at 0
    for (const [id, raw] of [
      [1, pose(0, 0)],
      [2, pose(1, 1)],
      [3, null],
    ] as const) {
      tracker.grab(id, null);
      tracker.pose(id, pose(0, 0), K, raw);
      ar.update();
    }
    expect(camera.position.x * 1000).toBeCloseTo(2, 6);
    expect(yaw(camera.quaternion)).toBeCloseTo(2, 6);
    expect(camera.position.y).toBeCloseTo(0.4, 12);
    // a longer dropout: at most 3 intervals (and 100 ms) ahead of the last pose
    tracker.grab(9, null);
    tracker.pose(9, pose(0, 0), K, null);
    ar.update();
    expect(camera.position.x * 1000).toBeCloseTo(4, 6);
  });

  it('synced: a loss clears the velocity even if update() never shows it', () => {
    const { tracker, camera, ar } = setup({});
    const step = (id: number, t: number, smoothed: Mat4 | null, raw: Mat4 | null, show = true) => {
      tracker.grab(id, null);
      tracker.pose(id, smoothed, K, raw, t);
      if (show) ar.update();
    };
    step(1, 0, pose(0), pose(0));
    step(2, 33, pose(10), pose(10));
    step(3, 100, null, null, false); // lost, then overwritten by the next pose
    step(4, 133, pose(100), pose(100));
    step(5, 166, pose(100), null);
    expect(camera.position.x * 1000).toBeCloseTo(100, 6);
  });

  it('synced: a tracker restart (frame IDs going back) clears the velocity', () => {
    const { tracker, camera, ar } = setup({});
    for (const [id, t, raw] of [
      [10, 0, pose(0)],
      [11, 33, pose(10)],
      [1, 66, pose(100)],
      [2, 99, null],
    ] as const) {
      tracker.grab(id, null);
      tracker.pose(id, pose(0), K, raw, t);
      ar.update();
    }
    expect(camera.position.x * 1000).toBeCloseTo(100, 6);
  });

  it('synced: no extrapolation from poses before a loss', () => {
    const { tracker, camera, ar } = setup({});
    for (const [id, smoothed, raw] of [
      [1, pose(0), pose(0)],
      [2, pose(1), pose(1)],
      [3, null, null], // lost
      [4, pose(5), pose(5)],
      [5, pose(5), null],
    ] as const) {
      tracker.grab(id, null);
      tracker.pose(id, smoothed, K, raw);
      ar.update();
    }
    expect(camera.position.x * 1000).toBeCloseTo(5, 6); // held, no velocity across the loss
  });
});

describe('raw pose spikes', () => {
  /**
   * synced frames 1, 2, … each with this raw pose (null: none); the smoothed
   * one is not used. `tags[i]`: how many tags frame i's pose was fitted to
   * (default: none listed, like a pose from a tag or two), two to a row or,
   * with `line`, all in one row
   */
  function run(
    raws: (Mat4 | null)[],
    opts: { pose?: 'raw' | 'smoothed'; tags?: number[]; line?: boolean } = {},
  ) {
    const { tracker, camera, ar } = setup(opts);
    const xs: number[] = [];
    raws.forEach((raw, i) => {
      tracker.grab(i + 1, null);
      const seen = tagsSeen(opts.tags?.[i] ?? 0, opts.line);
      const used = seen.map((d) => d.id);
      const smoothed = opts.pose === 'smoothed' ? raw : pose(0);
      tracker.pose(i + 1, smoothed, K, raw, (i + 1) * (1000 / 30), null, used, seen);
      ar.update();
      xs.push(Math.round(camera.position.x * 1e6) / 1e3); // mm, 3 decimals
    });
    return { camera, xs };
  }

  it('a raw pose > 20 mm from the extrapolated motion is drawn like a frame without a pose', () => {
    // 1 mm per frame, then a frame whose few blurred tags put the camera 60 mm off
    const { xs } = run([pose(0), pose(1), pose(2), pose(60), pose(4), pose(5)]);
    expect(xs).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('so is one > 5° off, and the spike adds nothing to the velocity', () => {
    const { camera, xs } = run([pose(0, 0), pose(1, 1), pose(2, 12), pose(3, 3), null]);
    expect(xs).toEqual([0, 1, 2, 3, 4]);
    expect(yaw(camera.quaternion)).toBeCloseTo(4, 6);
  });

  it('three in a row: the motion restarts at the third', () => {
    const { xs } = run([pose(0), pose(1), pose(100), pose(100), pose(100), pose(101), null]);
    expect(xs).toEqual([0, 1, 2, 3, 100, 101, 102]);
  });

  it('not where the prediction does not reach: after a dropout, or with one pose', () => {
    // 10 mm per frame (300 mm/s), 5 frames without a pose: extrapolation stops
    // 100 ms after the last pose, the motion doesn't
    const after = run([pose(0), pose(10), null, null, null, null, null, pose(70), pose(80)]);
    expect(after.xs.slice(-2)).toEqual([70, 80]);
    // one pose (no velocity yet): nothing to compare with
    expect(run([pose(0), pose(60)]).xs).toEqual([0, 60]);
    // a spike, a dropout, then the pose beyond reach: the motion restarts there
    const spike = run([pose(0), pose(1), pose(60), null, null, pose(60), pose(61), null]);
    expect(spike.xs).toEqual([0, 1, 2, 3, 4, 60, 61, 62]);
  });

  it('a wrong first or second pose does not set the velocity that judges the next ones', () => {
    // the first pose: the next two set a velocity of −60 mm per frame, the third is near the last one
    expect(run([pose(60), pose(0), pose(0), pose(0), pose(0)]).xs).toEqual([60, 0, 0, 0, 0]);
    // the second: the third is near the first, so the second is dropped from the velocity
    expect(run([pose(0), pose(60), pose(0), pose(0), null]).xs).toEqual([0, 60, 0, 0, 0]);
    // once a pose matched the prediction, a spike near an older pose is still a spike
    const moving = run([pose(0), pose(10), pose(20), pose(-9), pose(40), pose(50), pose(60)]);
    expect(moving.xs).toEqual([0, 10, 20, 30, 40, 50, 60]);
  });

  it('a pose fitted to 4 tags or more that are not along one line is taken, however far from the prediction', () => {
    // a quick turn back: 30 mm a frame one way, then the other. From 3 tags the first two are spikes
    const turn = [pose(0), pose(30), pose(60), pose(55), pose(25), pose(-5), null];
    expect(run(turn, { tags: [3, 3, 3, 3, 3, 3] }).xs).toEqual([0, 30, 60, 90, 120, -5, -5]);
    // from 4 every frame is drawn where it is, and the velocity follows the turn
    expect(run(turn, { tags: [4, 4, 4, 4, 4, 4] }).xs).toEqual([0, 30, 60, 55, 25, -5, -35]);
    // 6 tags in one row are judged like 3: the tilt about that row is held by the tags' own width
    const row = run(turn, { tags: [6, 6, 6, 6, 6, 6], line: true });
    expect(row.xs).toEqual([0, 30, 60, 90, 120, -5, -5]);
    // 5° is no limit either
    const { camera } = run([pose(0, 0), pose(0, 4), pose(0, 8), pose(0, 30)], {
      tags: [9, 9, 9, 9],
    });
    expect(yaw(camera.quaternion)).toBeCloseTo(30, 6);
    // the smoothed pose is the filter's business, whatever the tags
    const smoothed = run([pose(0), pose(1), pose(60)], { pose: 'smoothed', tags: [1, 1, 1] });
    expect(smoothed.xs).toEqual([0, 1, 60]);
  });

  it('trustedPose: 4 used tags with their corners, not along one line', () => {
    const event = (seen: TagDetection[], used = seen.map((d) => d.id)) => ({
      pose: { boardFromCamera: pose(0), rmsErrPx: 0.5, usedTagIds: used, rejectedTagIds: [] },
      detections: seen,
    });
    expect(trustedPose(event(tagsSeen(4)))).toBe(true);
    expect(trustedPose(event(tagsSeen(3)))).toBe(false);
    expect(trustedPose(event(tagsSeen(8, true)))).toBe(false);
    expect(trustedPose({ pose: null, detections: tagsSeen(8) })).toBe(false);
    // 8 seen, 3 used; and 4 used of which the event has the corners of 3
    expect(trustedPose(event(tagsSeen(8), [0, 1, 2]))).toBe(false);
    expect(trustedPose(event(tagsSeen(3), [0, 1, 2, 7]))).toBe(false);
    // a tag listed twice is one tag, and tags without a size say nothing
    const twice = tagsSeen(4).map((d, i) => ({ ...d, id: i % 2 }));
    expect(trustedPose(event(twice, [0, 1, 2, 3]))).toBe(false);
    const points = tagsSeen(4).map((d) => ({ ...d, corners: [d.corners[0], d.corners[0], d.corners[0], d.corners[0]] as TagDetection['corners'] })); // prettier-ignore
    expect(trustedPose(event(points))).toBe(false);
    // 5 in a row and the last one off it: the limit is 0.5 tag sides (RMS) from the best-fit line,
    // which tilts towards that tag (about 0.28 px off per px it is moved: 71 px here)
    const bent = (dy: number) => {
      const seen = tagsSeen(6, true);
      for (const c of seen[5]!.corners) c[1] += dy; // `!`: 6 tags
      return event(seen);
    };
    expect(trustedPose(bent(66))).toBe(false);
    expect(trustedPose(bent(76))).toBe(true);
  });

  it('a trusted pose off the prediction: the poses after it are not judged by its velocity alone', () => {
    // still, then a pose from 4 tags 28 mm off (the noise of a poor view): the next ones, from
    // 1 tag and right, are near the poses before it and are taken; the 28 mm leave the velocity
    const noisy = run([pose(0), pose(0), pose(0), pose(28), pose(0), pose(0), null], {
      tags: [1, 1, 1, 4, 1, 1],
    });
    expect(noisy.xs).toEqual([0, 0, 0, 28, 0, 0, 0]);
    // a real change of speed: the next pose from 1 tag goes on from the trusted one, and is taken
    const real = run([pose(0), pose(10), pose(20), pose(30), pose(80), pose(90), null], {
      tags: [1, 1, 1, 1, 4, 1],
    });
    expect(real.xs).toEqual([0, 10, 20, 30, 80, 90, 100]);
    // a pose from 1 tag that is near neither is still a spike; the one after it, near the trusted pose, is taken
    const spike = run([pose(0), pose(10), pose(20), pose(30), pose(80), pose(200), pose(95)], {
      tags: [1, 1, 1, 1, 4, 1, 1],
    });
    expect(spike.xs).toEqual([0, 10, 20, 30, 80, 130, 95]);
    // a trusted pose after a spike: drawn, and the count of spikes in a row starts again
    const after = run([pose(0), pose(1), pose(60), pose(61), pose(62), null], {
      tags: [1, 1, 1, 4, 1],
    });
    expect(after.xs).toEqual([0, 1, 2, 61, 62, 63]);
  });

  it('a trusted pose off an unconfirmed velocity: near only the pose before the last, it drops the last', () => {
    // the second pose is wrong; the third, from 6 tags, is back at the first: nothing is carried on from the second
    for (const tags of [
      [1, 1, 6],
      [6, 1, 6],
      [6, 6, 6],
    ]) {
      expect(run([pose(0), pose(60), pose(2), null], { tags }).xs).toEqual([0, 60, 2, 3]);
    }
    // near neither: both stay, and a pose from 1 tag after it is still held against them
    const far = run([pose(0), pose(0), pose(0), pose(28), pose(0), pose(60), pose(200)], {
      tags: [1, 1, 1, 4, 1, 4, 1],
    });
    expect(far.xs).toEqual([0, 0, 0, 28, 0, 60, 120]);
  });

  it('a new orientation or a tracker stop/restart starts a new motion', () => {
    const K2: CameraIntrinsics = { ...K, width: 480, height: 640, cx: 239.5, cy: 319.5 };
    const turned = setup({});
    for (const [id, k, raw] of [
      [1, K, pose(0, 0)],
      [2, K, pose(0, 0)],
      [3, K2, pose(0, 90)], // portrait: the camera frame turned 90°
    ] as const) {
      turned.tracker.grab(id, null);
      turned.tracker.pose(id, pose(0), k, raw);
      turned.ar.update();
    }
    expect(yaw(turned.camera.quaternion)).toBeCloseTo(90, 6);
    // frame IDs keep counting across stop() / start(); the state events mark
    // it. A pose queued before (not shown yet) doesn't carry the old motion over.
    for (const background of ['synced', 'live'] as const) {
      const { video, tracker, camera, ar } = setup({ background });
      const step = (id: number, t: number, raw: Mat4 | null, show = true) => {
        if (background === 'synced') tracker.grab(id, null);
        tracker.pose(id, pose(100), K, raw, t);
        if (background === 'live') video.present(t);
        if (show) ar.update();
      };
      step(1, 0, pose(0));
      step(2, 33, pose(10));
      step(3, 66, pose(20), false);
      for (const [state, previous] of [
        ['stopped', 'running'],
        ['starting', 'stopped'],
        ['running', 'starting'],
      ] as const) {
        tracker.dispatchEvent(Object.assign(new Event('state'), { state, previous }));
      }
      ar.update();
      step(4, 99, pose(100));
      step(5, 132, null);
      expect(camera.position.x * 1000, background).toBeCloseTo(100, 6);
    }
  });

  it('is not applied to the smoothed pose (the filter gates it)', () => {
    const { xs } = run([pose(0), pose(1), pose(60)], { pose: 'smoothed' });
    expect(xs).toEqual([0, 1, 60]);
  });
});

describe('motion is timed on the capture intervals, not on the timestamps', () => {
  // a camera frame every 33.3 ms, moving 12 mm each; the screen shows some 16.7 and then 50 ms apart
  const STEP_MS = 1000 / 30;
  const stamps = [0, 33.3, 66.7, 83.4, 133.4, 166.7, 183.4, 233.4];

  it('synced: a steady motion on uneven timestamps is no spike', () => {
    const { tracker, camera, ar } = setup({});
    stamps.forEach((t, i) => {
      tracker.grab(i + 1, null);
      tracker.pose(i + 1, pose(12 * i), K, pose(12 * i), t, i ? STEP_MS : null);
      ar.update();
      expect(camera.position.x * 1000).toBeCloseTo(12 * i, 6);
    });
  });

  it('timed on the timestamps (a tracker that gives no interval) the same poses are taken for spikes', () => {
    const { tracker, camera, ar } = setup({});
    const drawn: number[] = [];
    stamps.forEach((t, i) => {
      tracker.grab(i + 1, null);
      tracker.pose(i + 1, pose(12 * i), K, pose(12 * i), t);
      ar.update();
      drawn.push(camera.position.x * 1000);
    });
    // 12 mm in 16.7 ms carried over the next 50 ms: 36 mm on, 24 mm past the pose
    expect(drawn[3]).toBeCloseTo(36, 6);
    expect(drawn[4]).toBeCloseTo(72, 0);
  });

  it('synced: a frame without a pose is carried one capture interval on, whatever its timestamp', () => {
    const { tracker, camera, ar } = setup({});
    for (const [id, t, raw] of [
      [1, 0, pose(0)],
      [2, 16.7, pose(12)],
      [3, 66.7, null],
    ] as const) {
      tracker.grab(id, null);
      tracker.pose(id, pose(0), K, raw, t, id > 1 ? STEP_MS : null);
      ar.update();
    }
    expect(camera.position.x * 1000).toBeCloseTo(24, 6);
  });

  it('a timestamp that runs backwards ends the motion: a frame without a pose is not carried on', () => {
    const { tracker, camera, ar } = setup({});
    for (const [id, t, raw] of [
      [1, 100, pose(0)],
      [2, 133, pose(12)],
      [3, 120, null],
    ] as const) {
      tracker.grab(id, null);
      tracker.pose(id, pose(12), K, raw, t);
      ar.update();
    }
    expect(camera.position.x * 1000).toBeCloseTo(12, 6);
  });

  it('live: the velocity is over the capture interval, the reach ahead over the timestamps', () => {
    const { video, tracker, camera, ar } = setup({ background: 'live' });
    tracker.pose(1, pose(0), K, pose(0), 0);
    ar.update();
    tracker.pose(2, pose(12), K, pose(12), 16.7, STEP_MS);
    video.present(50); // 33.3 ms after the newest pose's timestamp: one more step
    ar.update();
    expect(camera.position.x * 1000).toBeCloseTo(24, 1);
  });
});

describe('carriedMs: how long the drawn camera has gone without a pose of its own', () => {
  const STEP_MS = 1000 / 30;

  it('0 on a frame with its own pose, the time since the last such frame on the ones between', () => {
    const { tracker, ar } = setup({});
    expect(ar.update().carriedMs).toBe(Infinity);
    const got: number[] = [];
    for (const [id, raw] of [
      [1, pose(0)],
      [2, pose(10)],
      [3, null],
      [4, null],
      [5, pose(40)],
    ] as const) {
      tracker.grab(id, null);
      // stamped unevenly: the capture intervals count
      tracker.pose(id, pose(0), K, raw, id * 40 + (id % 2) * 10, id > 1 ? STEP_MS : null);
      got.push(ar.update().carriedMs);
    }
    expect(got[0]).toBe(0);
    expect(got[1]).toBe(0);
    expect(got[2]).toBeCloseTo(STEP_MS, 6);
    expect(got[3]).toBeCloseTo(2 * STEP_MS, 6);
    expect(got[4]).toBe(0);
  });

  it('a pose taken for a spike counts as carried', () => {
    const { tracker, camera, ar } = setup({});
    const got: number[] = [];
    [pose(0), pose(1), pose(2), pose(200), pose(4)].forEach((raw, i) => {
      tracker.grab(i + 1, null);
      tracker.pose(i + 1, pose(0), K, raw);
      got.push(ar.update().carriedMs);
      if (i === 3) expect(camera.position.x * 1000).toBeCloseTo(3, 6);
    });
    expect(got.slice(0, 3)).toEqual([0, 0, 0]);
    expect(got[3]).toBeCloseTo(STEP_MS, 6);
    expect(got[4]).toBe(0);
  });

  it('a trusted pose far from the prediction is the frame’s own: not carried, synced or live', () => {
    const seen = tagsSeen(4);
    const used = seen.map((d) => d.id);
    const synced = setup({});
    const got: number[] = [];
    [pose(0), pose(1), pose(2), pose(200)].forEach((raw, i) => {
      synced.tracker.grab(i + 1, null);
      synced.tracker.pose(i + 1, pose(0), K, raw, i * STEP_MS, i ? STEP_MS : null, used, seen);
      got.push(synced.ar.update().carriedMs);
    });
    expect(got).toEqual([0, 0, 0, 0]);
    expect(synced.camera.position.x * 1000).toBeCloseTo(200, 6);

    const live = setup({ background: 'live' });
    [pose(0), pose(1), pose(2), pose(200)].forEach((raw, i) => {
      live.tracker.pose(i + 1, pose(0), K, raw, i * STEP_MS, i ? STEP_MS : null, used, seen);
      live.ar.update();
    });
    // the frame on screen is the pose's own: the camera is at it, carried 0 ms
    live.video.present(3 * STEP_MS);
    expect(live.ar.update().carriedMs).toBeCloseTo(0, 6);
    expect(live.camera.position.x * 1000).toBeCloseTo(200, 6);
  });

  it('Infinity on a hold pose with no frame to count from, and after a loss', () => {
    const { tracker, ar } = setup({});
    tracker.grab(1, null);
    tracker.pose(1, pose(10), K, null);
    expect(ar.update()).toMatchObject({ tracking: true, carriedMs: Infinity });
    tracker.grab(2, null);
    tracker.pose(2, pose(10), K, pose(10));
    expect(ar.update().carriedMs).toBe(0);
    tracker.grab(3, null);
    tracker.pose(3, null, K, null); // lost
    expect(ar.update()).toMatchObject({ tracking: false, carriedMs: Infinity });
    tracker.grab(4, null);
    tracker.pose(4, pose(10), K, null);
    expect(ar.update().carriedMs).toBe(Infinity);
  });

  it("pose: 'smoothed': a pose the filter rejected as a jump is carried too (its output held)", () => {
    const { tracker, ar } = setup({ pose: 'smoothed' });
    const got: number[] = [];
    // the smoothed pose stays at 0 while the frames' own poses are 100 mm away, then follows
    for (const [id, smoothed, raw] of [
      [1, pose(0), pose(0)],
      [2, pose(0), pose(100)],
      [3, pose(0), pose(100)],
      [4, pose(0), null],
      [5, pose(98), pose(100)],
    ] as const) {
      tracker.grab(id, null);
      tracker.pose(id, smoothed, K, raw);
      got.push(ar.update().carriedMs);
    }
    expect(got[0]).toBe(0);
    expect(got[1]).toBeCloseTo(STEP_MS, 6);
    expect(got[2]).toBeCloseTo(2 * STEP_MS, 6);
    expect(got[3]).toBeCloseTo(3 * STEP_MS, 6);
    expect(got[4]).toBe(0);
  });

  it('live: counts to the video frame the camera is carried on to, also when no pose event comes', () => {
    const { video, tracker, ar } = setup({ background: 'live' });
    tracker.pose(1, pose(0), K, pose(0), 0);
    ar.update();
    tracker.pose(2, pose(1), K, pose(1), STEP_MS, STEP_MS);
    video.present(50);
    expect(ar.update().carriedMs).toBeCloseTo(50 - STEP_MS, 6);
    video.present(150); // the worker stalls: the same pose, an older and older one
    expect(ar.update().carriedMs).toBeCloseTo(150 - STEP_MS, 6);
    tracker.pose(3, pose(1), K, null, 166.7, STEP_MS); // a frame without a pose
    video.present(183.3);
    expect(ar.update().carriedMs).toBeCloseTo(150, 0);
  });

  it("pose: 'smoothed': the filter's hold counts as carried", () => {
    const { tracker, ar } = setup({ pose: 'smoothed' });
    const got: number[] = [];
    for (const [id, raw] of [
      [1, pose(0)],
      [2, null],
      [3, pose(2)],
    ] as const) {
      tracker.grab(id, null);
      tracker.pose(id, pose(id), K, raw);
      got.push(ar.update().carriedMs);
    }
    expect(got[0]).toBe(0);
    expect(got[1]).toBeCloseTo(STEP_MS, 6);
    expect(got[2]).toBe(0);
  });
});

describe("background: 'live'", () => {
  it('shows the video texture and extrapolates the newest pose to the newest frame', () => {
    const { video, tracker, camera, scene, ar } = setup({ background: 'live' });
    ar.update();
    expect(scene.background).toBeInstanceOf(VideoTexture);
    // 1 mm and 1° per 33.3 ms frame
    tracker.pose(1, pose(0, 0), K, pose(0, 0), 0);
    ar.update();
    tracker.pose(2, pose(1, 1), K, pose(1, 1), 100 / 3);
    video.present(50); // the frame on screen is 16.7 ms newer than the last pose
    ar.update();
    expect(camera.position.x * 1000).toBeCloseTo(1.5, 6);
    expect(yaw(camera.quaternion)).toBeCloseTo(1.5, 6);
    expect(camera.position.y).toBeCloseTo(0.4, 12);
  });

  it('extrapolates at most 100 ms (and 3 pose intervals) ahead', () => {
    const { video, tracker, camera, ar } = setup({ background: 'live' });
    tracker.pose(1, pose(0, 0), K, pose(0, 0), 0);
    ar.update();
    tracker.pose(2, pose(1, 1), K, pose(1, 1), 100 / 3);
    video.present(5000);
    ar.update();
    expect(camera.position.x * 1000).toBeCloseTo(4, 6); // 1 + 3 × 1
    expect(yaw(camera.quaternion)).toBeCloseTo(4, 6);
  });

  it('a frame without a pose adds nothing to the velocity (the hold pose lags)', () => {
    const { video, tracker, camera, ar } = setup({ background: 'live' });
    tracker.pose(1, pose(0, 0), K, pose(0, 0), 0);
    ar.update();
    tracker.pose(2, pose(0, 0), K, pose(1, 1), 100 / 3);
    ar.update();
    tracker.pose(3, pose(0, 0), K, null, 200 / 3);
    video.present(75);
    ar.update();
    expect(camera.position.x * 1000).toBeCloseTo(2.25, 6); // 1 mm/frame from the raw poses
    expect(yaw(camera.quaternion)).toBeCloseTo(2.25, 6);
  });

  it('a raw pose taken for a spike adds nothing to the velocity', () => {
    const { video, tracker, camera, ar } = setup({ background: 'live' });
    tracker.pose(1, pose(0), K, pose(0, 0), 0);
    ar.update();
    tracker.pose(2, pose(0), K, pose(1, 1), 100 / 3);
    ar.update();
    tracker.pose(3, pose(0), K, pose(50, 0), 200 / 3);
    video.present(75);
    ar.update();
    expect(camera.position.x * 1000).toBeCloseTo(2.25, 6); // 1 mm/frame from the first two
    expect(yaw(camera.quaternion)).toBeCloseTo(2.25, 6);
  });

  it('built during a loss hold: the hold pose until a raw one arrives', () => {
    const { video, tracker, camera, ar } = setup({ background: 'live' });
    tracker.pose(1, pose(40), K, null, 0);
    video.present(10);
    expect(ar.update().tracking).toBe(true);
    expect(camera.position.x * 1000).toBeCloseTo(40, 6);
  });

  it('does not extrapolate across a gap or a restart', () => {
    const { video, tracker, camera, ar } = setup({ background: 'live' });
    tracker.pose(1, pose(0, 0), K, pose(0, 0), 0);
    ar.update();
    tracker.pose(2, pose(50, 0), K, pose(50, 0), 1000); // 1 s later: no velocity from that
    video.present(1050);
    ar.update();
    expect(camera.position.x * 1000).toBeCloseTo(50, 6);
  });

  it('dispose removes the video texture', () => {
    const { scene, ar } = setup({ background: 'live' });
    ar.update();
    ar.dispose();
    expect(scene.background).toBeNull();
  });
});
