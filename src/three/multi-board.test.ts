/**
 * Several boards in `MatarThree` (ARCHITECTURE.md §7.4): the reference board
 * whose frame is the world (`reference: 'first' | 'most-tags'`, with
 * hysteresis), the motion restarting on a change of reference, and the
 * boards' placements (`referenceFromBoard`, metres, smoothed). Poses are
 * `boardFromCamera` (GL, mm, column-major).
 */
import { Matrix4, PerspectiveCamera, Quaternion, Scene, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import type { CameraIntrinsics, Mat4 } from '../types.js';
import { FakeTracker } from './__tests__/fake-tracker.js';
import { MatarThree, type MatarThreeRenderer } from './matar-three.js';

const K: CameraIntrinsics = { width: 640, height: 480, fx: 500, fy: 500, cx: 319.5, cy: 239.5 };
const DEG = Math.PI / 180;

const renderer: MatarThreeRenderer = {
  domElement: {
    width: 640,
    height: 480,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 480 }),
  } as unknown as HTMLCanvasElement,
  initTexture: () => {},
};

function setup(reference?: 'first' | 'most-tags') {
  const video = { videoWidth: 640, videoHeight: 480 } as unknown as HTMLVideoElement;
  const tracker = new FakeTracker(video);
  const camera = new PerspectiveCamera();
  const scene = new Scene();
  const ar = new MatarThree({
    tracker,
    renderer,
    camera,
    scene,
    background: 'none',
    ...(reference ? { reference } : {}),
  });
  return { tracker, camera, ar };
}

/** A rigid transform (mm): rotation about +Y by `yawDeg`, then translation. */
function rigid(x: number, y: number, z: number, yawDeg = 0): Matrix4 {
  return new Matrix4().makeRotationY(yawDeg * DEG).setPosition(x, y, z);
}

/** where board 1 lies in board 0's frame (mm): 300 mm to the right, turned 30° */
const B0_FROM_B1 = rigid(300, 0, 40, 30);
/** board 2: 250 mm towards the front, turned −50° */
const B0_FROM_B2 = rigid(-20, 0, 250, -50);
const PLACED = [new Matrix4(), B0_FROM_B1, B0_FROM_B2];

/** each board's `boardFromCamera` for a camera at `b0FromCamera` (mm) */
function posesFor(b0FromCamera: Matrix4): Mat4[] {
  return PLACED.map(
    (b0FromB) => new Float64Array(b0FromB.clone().invert().multiply(b0FromCamera).elements) as Mat4,
  );
}

/** the camera over board 0, moving along x by `x` mm, looking down */
function cameraAt(x: number): Matrix4 {
  return new Matrix4().makeRotationX(-60 * DEG).setPosition(x, 400, 300);
}

/** `ref` (×1000 for metres) expressed in board `i`'s frame vs PLACED */
function expectPlacement(m: Matrix4 | null | undefined, refFromBoard: Matrix4, tolMm = 1e-6): void {
  expect(m).toBeTruthy();
  const p = new Vector3().setFromMatrixPosition(m!); // `!`: checked above
  const q = new Quaternion().setFromRotationMatrix(m!);
  const pt = new Vector3().setFromMatrixPosition(refFromBoard).multiplyScalar(0.001);
  const qt = new Quaternion().setFromRotationMatrix(refFromBoard);
  expect(p.distanceTo(pt)).toBeLessThan(tolMm * 0.001);
  expect(q.angleTo(qt)).toBeLessThan(1e-6 + tolMm * 1e-4);
}

type Entry = { raw: Mat4 | null; smoothed: Mat4 | null; usedTagIds?: number[] };

/** n tag IDs, for `usedTagIds` */
const tags = (n: number) => Array.from({ length: n }, (_, i) => i);

describe("reference 'first' (default)", () => {
  it('one board: reference 0, the identity while tracked, null when lost, nothing before a pose', () => {
    const { tracker, ar } = setup();
    const before = ar.update();
    expect(before.reference).toBeNull();
    expect(before.placements).toEqual([]);
    const [p0] = posesFor(cameraAt(0));
    tracker.pose(1, p0!, K, p0!, undefined, null, tags(4));
    const u = ar.update();
    expect(u.reference).toBe(0);
    expect(u.placements).toHaveLength(1);
    expect(u.placements[0]?.equals(new Matrix4())).toBe(true);
    tracker.pose(2, null, K, null);
    const lost = ar.update();
    expect(lost.tracking).toBe(false);
    expect(lost.reference).toBe(0);
    expect(lost.placements).toEqual([null]);
  });

  it('several boards: the camera stays in board 0, the others are placed in it (metres)', () => {
    const { tracker, camera, ar } = setup();
    const ps = posesFor(cameraAt(10));
    tracker.poseBoards(
      1,
      K,
      ps.map((p) => ({ raw: p, smoothed: p, usedTagIds: tags(4) })),
    );
    const u = ar.update();
    expect(u.reference).toBe(0);
    expect(camera.position.x).toBeCloseTo(0.01, 12);
    expect(u.placements[0]?.equals(new Matrix4())).toBe(true);
    expectPlacement(u.placements[1], B0_FROM_B1);
    expectPlacement(u.placements[2], B0_FROM_B2);
  });

  it('board 0 out of view: the camera is lost even with another board tracked', () => {
    const { tracker, ar } = setup();
    const ps = posesFor(cameraAt(0));
    tracker.poseBoards(1, K, [
      { raw: null, smoothed: null },
      { raw: ps[1]!, smoothed: ps[1]!, usedTagIds: tags(8) },
    ]);
    const u = ar.update();
    expect(u.tracking).toBe(false);
    expect(u.reference).toBe(0);
    expect(u.placements).toEqual([null, null]);
  });
});

describe("reference 'most-tags'", () => {
  /** frames with these tag counts per board (0 = no raw pose, still tracked), camera at x */
  function feed(
    tracker: FakeTracker,
    frameId: number,
    counts: number[],
    x = 0,
    lost: number[] = [],
  ) {
    const ps = posesFor(cameraAt(x));
    const entries: Entry[] = counts.map((n, i) => {
      const p = ps[i]!; // `!`: at most 3 boards
      if (lost.includes(i)) return { raw: null, smoothed: null };
      return n > 0 ? { raw: p, smoothed: p, usedTagIds: tags(n) } : { raw: null, smoothed: p };
    });
    tracker.poseBoards(frameId, K, entries, { dtMs: 1000 / 30 });
  }

  it('starts on the board with the most tags and switches only after 3 frames of more tags elsewhere', () => {
    const { tracker, ar } = setup('most-tags');
    feed(tracker, 1, [3, 6]);
    expect(ar.update().reference).toBe(1);
    // board 0 has more tags for 2 frames, then not: no switch
    feed(tracker, 2, [8, 6]);
    expect(ar.update().reference).toBe(1);
    feed(tracker, 3, [8, 6]);
    expect(ar.update().reference).toBe(1);
    feed(tracker, 4, [6, 6]); // a tie is no reason to switch
    expect(ar.update().reference).toBe(1);
    // three frames in a row: switch on the third
    feed(tracker, 5, [8, 6]);
    feed(tracker, 6, [8, 6]);
    expect(ar.update().reference).toBe(1);
    feed(tracker, 7, [8, 6]);
    const u = ar.update();
    expect(u.reference).toBe(0);
    expect(u.placements[0]?.equals(new Matrix4())).toBe(true);
  });

  it('switches at once when the reference is lost, and keeps it while every board is lost', () => {
    const { tracker, ar } = setup('most-tags');
    feed(tracker, 1, [2, 9, 4]);
    expect(ar.update().reference).toBe(1);
    // a frame without board 1's raw pose (still tracked): no switch
    feed(tracker, 2, [2, 0, 4]);
    expect(ar.update().reference).toBe(1);
    feed(tracker, 3, [2, 0, 4], 0, [1]);
    expect(ar.update().reference).toBe(2);
    feed(tracker, 4, [0, 0, 0], 0, [0, 1, 2]);
    const lost = ar.update();
    expect(lost.reference).toBe(2);
    expect(lost.tracking).toBe(false);
    expect(lost.placements).toEqual([null, null, null]);
    feed(tracker, 5, [5, 0, 0], 0, [1, 2]);
    expect(ar.update().reference).toBe(0);
  });

  it('frames on screen keep the reference they were solved with (synced ring)', () => {
    const video = { videoWidth: 640, videoHeight: 480 } as unknown as HTMLVideoElement;
    const tracker = new FakeTracker(video);
    const camera = new PerspectiveCamera();
    const ar = new MatarThree({
      tracker,
      renderer,
      camera,
      scene: new Scene(),
      reference: 'most-tags',
      textureSource: 'video',
    });
    for (let f = 1; f <= 3; f++) {
      tracker.grab(f, null);
      feed(tracker, f, f < 3 ? [9, 2] : [0, 2], 10, f < 3 ? [] : [0]);
    }
    // frames 1 and 2 were in board 0's frame; 3 switched to board 1
    const u = ar.update();
    expect(u.frameId).toBe(3);
    expect(u.reference).toBe(1);
    const inB1 = new Matrix4().fromArray(posesFor(cameraAt(10))[1]!);
    expect(camera.position.x).toBeCloseTo(inB1.elements[12]! * 0.001, 9);
  });

  it('a change of reference ends the motion: no extrapolation across the two frames', () => {
    const { tracker, camera, ar } = setup('most-tags');
    // moving 5 mm a frame in board 0's frame
    feed(tracker, 1, [9, 2], 0);
    ar.update();
    feed(tracker, 2, [9, 2], 5);
    ar.update();
    // board 0 lost: board 1 becomes the reference at frame 3 (x = 10)
    feed(tracker, 3, [0, 2], 10, [0]);
    expect(ar.update().reference).toBe(1);
    // frame 4: board 1 tracked without a raw pose of its own: held at frame 3's
    // pose (one sample, no velocity), not carried on by board 0's motion
    feed(tracker, 4, [0, 0], 15, [0]);
    const u = ar.update();
    expect(u.reference).toBe(1);
    const at3 = new Matrix4().fromArray(posesFor(cameraAt(10))[1]!);
    const p = new Vector3().setFromMatrixPosition(at3).multiplyScalar(0.001);
    expect(camera.position.distanceTo(p)).toBeLessThan(1e-9);
  });
});

describe('placements', () => {
  it('average noisy relative poses (≥ 3× less scatter than one frame)', () => {
    const { tracker, ar } = setup();
    // board 1's pose off by up to ±3 mm and ±0.6° each frame
    let rng = 7;
    const rand = () => {
      rng = (rng * 16807) % 2147483647;
      return rng / 2147483647 - 0.5;
    };
    let last: Matrix4 | null = null;
    let firstErr = 0;
    for (let f = 1; f <= 60; f++) {
      const ps = posesFor(cameraAt(f));
      const noise = rigid(6 * rand(), 6 * rand(), 6 * rand(), 1.2 * rand());
      const b1 = new Float64Array(noise.multiply(new Matrix4().fromArray(ps[1]!)).elements) as Mat4;
      tracker.poseBoards(f, K, [
        { raw: ps[0]!, smoothed: ps[0]!, usedTagIds: tags(8) },
        { raw: b1, smoothed: b1, usedTagIds: tags(2) },
      ]);
      const u = ar.update();
      const m = u.placements[1];
      expect(m).toBeTruthy();
      last = m!.clone(); // `!`: checked
      if (f === 1) {
        firstErr = new Vector3()
          .setFromMatrixPosition(last)
          .distanceTo(new Vector3().setFromMatrixPosition(B0_FROM_B1).multiplyScalar(0.001));
      }
    }
    const err = new Vector3()
      .setFromMatrixPosition(last!)
      .distanceTo(new Vector3().setFromMatrixPosition(B0_FROM_B1).multiplyScalar(0.001));
    // a single frame's error is up to 5 mm (here firstErr); the mean of ~30 is ~1 mm
    expect(err).toBeLessThan(1.5e-3);
    expect(err).toBeLessThan(Math.max(firstErr, 3e-3) / 2);
  });

  it('ignore a jump for 2 frames and restart on the 3rd; a lost board has none', () => {
    const { tracker, ar } = setup();
    const moved = B0_FROM_B1.clone().premultiply(rigid(40, 0, 0)); // the sheet slid 40 mm
    const step = (f: number, b0FromB1: Matrix4, lost1 = false) => {
      const cam = cameraAt(f);
      const p0 = posesFor(cam)[0]!;
      const p1 = new Float64Array(b0FromB1.clone().invert().multiply(cam).elements) as Mat4;
      tracker.poseBoards(f, K, [
        { raw: p0, smoothed: p0, usedTagIds: tags(8) },
        lost1 ? { raw: null, smoothed: null } : { raw: p1, smoothed: p1, usedTagIds: tags(4) },
      ]);
      return ar.update();
    };
    for (let f = 1; f <= 10; f++) expectPlacement(step(f, B0_FROM_B1).placements[1], B0_FROM_B1);
    expectPlacement(step(11, moved).placements[1], B0_FROM_B1);
    expectPlacement(step(12, moved).placements[1], B0_FROM_B1);
    expectPlacement(step(13, moved).placements[1], moved);
    expectPlacement(step(14, moved).placements[1], moved);
    expect(step(15, moved, true).placements).toEqual([expect.any(Matrix4), null]);
    // seen again: starts afresh from its first pose
    expectPlacement(step(16, B0_FROM_B1).placements[1], B0_FROM_B1);
  });

  it('a board tracked without a raw pose keeps its placement; one never seen with the reference has none', () => {
    const { tracker, ar } = setup();
    const ps = posesFor(cameraAt(0));
    tracker.poseBoards(1, K, [
      { raw: ps[0]!, smoothed: ps[0]!, usedTagIds: tags(8) },
      { raw: ps[1]!, smoothed: ps[1]!, usedTagIds: tags(3) },
      { raw: null, smoothed: ps[2]! },
    ]);
    let u = ar.update();
    expectPlacement(u.placements[1], B0_FROM_B1);
    expect(u.placements[2]).toBeNull();
    tracker.poseBoards(2, K, [
      { raw: ps[0]!, smoothed: ps[0]!, usedTagIds: tags(8) },
      { raw: null, smoothed: ps[1]! },
      { raw: null, smoothed: ps[2]! },
    ]);
    u = ar.update();
    expectPlacement(u.placements[1], B0_FROM_B1);
    expect(u.placements[2]).toBeNull();
  });
});
