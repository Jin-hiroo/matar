/**
 * Several boards in `MatarThree` (ARCHITECTURE.md §7.4): the reference board
 * whose frame is the world (`reference: 'first' | 'most-tags'`, with
 * hysteresis per challenger), the motion restarting on a change of
 * reference, on a gap and on a dropped result, boards followed by identity
 * through `setBoards` (removed, replaced, reordered), and the boards'
 * placements (`referenceFromBoard`, metres, smoothed, robust to bad
 * samples). Poses are `boardFromCamera` (GL, mm, column-major).
 */
import { Matrix4, PerspectiveCamera, Quaternion, Scene, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import type { CameraIntrinsics, Mat4 } from '../types.js';
import { FAKE_BOARDS, FakeTracker, fakeBoard } from './__tests__/fake-tracker.js';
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

/** `boardFromCamera` (mm) of a camera at `b0FromCamera` for a board lying at `b0FromB` */
function poseIn(b0FromB: Matrix4, b0FromCamera: Matrix4): Mat4 {
  return new Float64Array(b0FromB.clone().invert().multiply(b0FromCamera).elements) as Mat4;
}

/** camera position (metres) for a `boardFromCamera` in mm */
function positionOf(m: Mat4): Vector3 {
  return new Vector3().setFromMatrixPosition(new Matrix4().fromArray(m)).multiplyScalar(0.001);
}

const DT = 1000 / 30;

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

  it('an older frame shown after a newer event changed the reference keeps its own reference', () => {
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
    tracker.grab(1, null);
    feed(tracker, 1, [9, 2], 10);
    // frame 2's event switches to board 1 (board 0 lost), but its texture never came
    feed(tracker, 2, [0, 2], 10, [0]);
    const u = ar.update();
    expect(u.frameId).toBe(1);
    expect(u.reference).toBe(0);
    expect(u.tracking).toBe(true);
    expect(u.placements[0]?.equals(new Matrix4())).toBe(true);
    expect(camera.position.distanceTo(positionOf(posesFor(cameraAt(10))[0]!))).toBeLessThan(1e-9);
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
  it("average noisy relative poses: RMS error after warm-up ≥ 3× below a single frame's", () => {
    const { tracker, ar } = setup();
    // board 1's pose off by up to ±3 mm and ±0.6° each frame
    let rng = 7;
    const rand = () => {
      rng = (rng * 16807) % 2147483647;
      return rng / 2147483647 - 0.5;
    };
    const truth = new Vector3().setFromMatrixPosition(B0_FROM_B1).multiplyScalar(0.001);
    const b0 = new Matrix4();
    let raw2 = 0;
    let placed2 = 0;
    let n = 0;
    for (let f = 1; f <= 150; f++) {
      const cam = cameraAt(f % 40); // moving: the relative pose is what stays still
      const ps = posesFor(cam);
      const noise = rigid(6 * rand(), 6 * rand(), 6 * rand(), 1.2 * rand());
      const b1 = new Float64Array(noise.multiply(new Matrix4().fromArray(ps[1]!)).elements) as Mat4;
      tracker.poseBoards(f, K, [
        { raw: ps[0]!, smoothed: ps[0]!, usedTagIds: tags(8) },
        { raw: b1, smoothed: b1, usedTagIds: tags(2) },
      ]);
      const m = ar.update().placements[1];
      expect(m).toBeTruthy();
      if (f <= 30) continue; // warm-up: the running mean fills
      // this frame's own relative pose, as one frame would place the board
      const one = b0.fromArray(ps[0]!).multiply(new Matrix4().fromArray(b1).invert());
      raw2 += new Vector3()
        .setFromMatrixPosition(one)
        .multiplyScalar(0.001)
        .distanceToSquared(truth);
      placed2 += new Vector3().setFromMatrixPosition(m!).distanceToSquared(truth); // `!`: checked
      n++;
    }
    const rawRms = Math.sqrt(raw2 / n);
    const placedRms = Math.sqrt(placed2 / n);
    expect(rawRms).toBeGreaterThan(1e-3); // the noise is there
    expect(placedRms).toBeLessThan(rawRms / 3);
  });

  it('a non-finite or non-rigid sample is ignored: it never poisons the mean', () => {
    const { tracker, ar } = setup();
    const cam = cameraAt(0);
    const ps = posesFor(cam);
    const bad = new Float64Array(ps[1]!) as Mat4;
    bad[12] = NaN;
    const scaled = new Float64Array(ps[1]!) as Mat4;
    scaled[0] = 1.5;
    const step = (f: number, b1: Mat4, lost1 = false) => {
      tracker.poseBoards(f, K, [
        { raw: ps[0]!, smoothed: ps[0]!, usedTagIds: tags(8) },
        lost1 ? { raw: null, smoothed: null } : { raw: b1, smoothed: ps[1]!, usedTagIds: tags(4) },
      ]);
      return ar.update().placements[1];
    };
    expect(step(1, bad)).toBeNull(); // the first sample: nothing to show yet
    expect(step(2, scaled)).toBeNull();
    expectPlacement(step(3, ps[1]!), B0_FROM_B1);
    expectPlacement(step(4, bad), B0_FROM_B1);
    expectPlacement(step(5, ps[1]!), B0_FROM_B1);
    expect(step(6, ps[1]!, true)).toBeNull(); // lost, then seen again
    expectPlacement(step(7, ps[1]!), B0_FROM_B1);
  });

  it('a small shear is not rigid either: columns of length ~1 that are not at right angles', () => {
    const { tracker, ar } = setup();
    const id = new Float64Array(new Matrix4().elements) as Mat4;
    // the other board's pose with element 4 at 0.04: its inverse has
    // determinant 1 and column lengths within 0.1 %, but columns 0.04 apart
    const sheared = new Float64Array(id) as Mat4;
    sheared[4] = 0.04;
    const scaled = new Float64Array(id) as Mat4;
    scaled[0] = 1.5;
    const step = (f: number, b1: Mat4) => {
      tracker.poseBoards(f, K, [
        { raw: id, smoothed: id, usedTagIds: tags(8) },
        { raw: b1, smoothed: b1, usedTagIds: tags(4) },
      ]);
      return ar.update().placements[1];
    };
    expect(step(1, sheared)).toBeNull();
    expect(step(2, scaled)).toBeNull();
    expectPlacement(step(3, id), new Matrix4());
    expectPlacement(step(4, sheared), new Matrix4()); // ignored, the mean stays
  });

  it('a rotation-only jump over 5° restarts after 3 frames', () => {
    const { tracker, ar } = setup();
    const turned = B0_FROM_B1.clone().multiply(rigid(0, 0, 0, 8)); // the sheet turned 8° in place
    const step = (f: number, b0FromB1: Matrix4) => {
      const cam = cameraAt(f);
      tracker.poseBoards(f, K, [
        { raw: posesFor(cam)[0]!, smoothed: posesFor(cam)[0]!, usedTagIds: tags(8) },
        { raw: poseIn(b0FromB1, cam), smoothed: poseIn(b0FromB1, cam), usedTagIds: tags(4) },
      ]);
      return ar.update().placements[1];
    };
    for (let f = 1; f <= 5; f++) expectPlacement(step(f, B0_FROM_B1), B0_FROM_B1);
    expectPlacement(step(6, turned), B0_FROM_B1);
    expectPlacement(step(7, turned), B0_FROM_B1);
    expectPlacement(step(8, turned), turned);
  });

  it('a jump must last 3 frames with both raw poses in a row: a frame without either breaks the row', () => {
    for (const missing of [1, 0]) {
      const { tracker, ar } = setup();
      const moved = B0_FROM_B1.clone().premultiply(rigid(40, 0, 0));
      const step = (f: number, b0FromB1: Matrix4, hold = false) => {
        const cam = cameraAt(f);
        const p0 = posesFor(cam)[0]!;
        const p1 = poseIn(b0FromB1, cam);
        tracker.poseBoards(f, K, [
          { raw: hold && missing === 0 ? null : p0, smoothed: p0, usedTagIds: tags(8) },
          { raw: hold && missing === 1 ? null : p1, smoothed: p1, usedTagIds: tags(4) },
        ]);
        return ar.update().placements[1];
      };
      for (let f = 1; f <= 5; f++) step(f, B0_FROM_B1);
      // jump, held frame, jump, held frame, jump: never 3 in a row
      expectPlacement(step(6, moved), B0_FROM_B1);
      expectPlacement(step(7, moved, true), B0_FROM_B1);
      expectPlacement(step(8, moved), B0_FROM_B1);
      expectPlacement(step(9, moved, true), B0_FROM_B1);
      expectPlacement(step(10, moved), B0_FROM_B1);
      expectPlacement(step(11, moved), B0_FROM_B1);
      expectPlacement(step(12, moved), moved); // 10, 11, 12 in a row
    }
  });

  it('a gap of more than 250 ms starts the placements afresh (the sheet may have moved meanwhile)', () => {
    const { tracker, ar } = setup();
    const moved = B0_FROM_B1.clone().premultiply(rigid(300, 0, 0)); // 300 → 600 mm
    const step = (f: number, b0FromB1: Matrix4, dtMs: number, t: number) => {
      const cam = cameraAt(0);
      const p0 = posesFor(cam)[0]!;
      const p1 = poseIn(b0FromB1, cam);
      tracker.poseBoards(
        f,
        K,
        [
          { raw: p0, smoothed: p0, usedTagIds: tags(8) },
          { raw: p1, smoothed: p1, usedTagIds: tags(4) },
        ],
        { dtMs, timestampMs: t },
      );
      return ar.update().placements[1];
    };
    for (let f = 1; f <= 5; f++) expectPlacement(step(f, B0_FROM_B1, DT, f * DT), B0_FROM_B1);
    // a 500 ms stall, no event between: both boards back, the sheet moved
    expectPlacement(step(6, moved, 500, 5 * DT + 500), moved);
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

describe('events without boards (hand-built, or a tracker before 0.4)', () => {
  it('a tracker without `boards` and an event without `boards`: board 0 is the reference', () => {
    const { tracker, camera, ar } = setup();
    // a 0.3 tracker (or a test double) has no `boards`
    Object.defineProperty(tracker, 'boards', { value: undefined });
    const ps = posesFor(cameraAt(10));
    tracker.poseBoards(1, K, [{ raw: ps[0]!, smoothed: ps[0]!, usedTagIds: tags(4) }], {
      noBoards: true,
    });
    const u = ar.update();
    expect(u.reference).toBe(0);
    expect(u.tracking).toBe(true);
    expect(camera.position.x).toBeCloseTo(0.01, 12);
    // and rows without `board`
    tracker.poseBoards(
      2,
      K,
      ps.map((p) => ({ raw: p, smoothed: p, usedTagIds: tags(4) })),
      { anonymous: [0, 1, 2] },
    );
    const v = ar.update();
    expect(v.reference).toBe(0);
    expectPlacement(v.placements[1], B0_FROM_B1);
    expectPlacement(v.placements[2], B0_FROM_B2);
  });

  it('rows without a board are followed by index: they never trade placements', () => {
    const { tracker, ar } = setup();
    const a = fakeBoard(0);
    tracker.setBoards([a]); // the tracker knows board 0 only
    const ps = posesFor(cameraAt(0));
    for (let f = 1; f <= 3; f++) {
      // [A, anonymous, anonymous]
      tracker.poseBoards(
        f,
        K,
        ps.map((p) => ({ raw: p, smoothed: p, usedTagIds: tags(4) })),
        { anonymous: [1, 2] },
      );
      ar.update();
    }
    // [A, B, anonymous], row 2 held without a raw pose
    tracker.poseBoards(
      4,
      K,
      [
        { raw: ps[0]!, smoothed: ps[0]!, usedTagIds: tags(4) },
        { raw: null, smoothed: ps[1]! },
        { raw: null, smoothed: ps[2]! },
      ],
      { boards: [a, fakeBoard(5)], anonymous: [2] },
    );
    const u = ar.update();
    expect(u.placements[1]).toBeNull(); // B is new: no history
    expectPlacement(u.placements[2], B0_FROM_B2); // row 2 keeps its own
  });
});

describe('boards followed by identity through setBoards', () => {
  it("'first': another board at index 0 is a new reference (no spike gate, no motion across)", () => {
    const { tracker, camera, ar } = setup();
    const [a, b] = FAKE_BOARDS;
    const ps = posesFor(cameraAt(0));
    for (let f = 1; f <= 3; f++) {
      tracker.poseBoards(
        f,
        K,
        ps.slice(0, 2).map((p) => ({ raw: p, smoothed: p, usedTagIds: tags(1) })),
        { dtMs: DT },
      );
      ar.update();
    }
    tracker.setBoards([b!]); // a removed: b is board 0 now
    tracker.poseBoards(4, K, [{ raw: ps[1]!, smoothed: ps[1]!, usedTagIds: tags(1) }], {
      dtMs: DT,
    });
    const u = ar.update();
    expect(u.reference).toBe(0);
    expect(u.boards).toEqual([b]);
    expect(u.carriedMs).toBe(0);
    expect(camera.position.distanceTo(positionOf(ps[1]!))).toBeLessThan(1e-9); // in b's frame at once
    expect(a).not.toBe(b);
  });

  it("'most-tags': the reference removed while every other board is lost gives null, and one placement per board", () => {
    const { tracker, ar } = setup('most-tags');
    const [a] = FAKE_BOARDS;
    const ps = posesFor(cameraAt(0));
    tracker.poseBoards(1, K, [
      { raw: ps[0]!, smoothed: ps[0]!, usedTagIds: tags(2) },
      { raw: ps[1]!, smoothed: ps[1]!, usedTagIds: tags(9) },
    ]);
    expect(ar.update().reference).toBe(1);
    tracker.poseBoards(2, K, [
      { raw: null, smoothed: null },
      { raw: ps[1]!, smoothed: ps[1]!, usedTagIds: tags(9) },
    ]);
    expect(ar.update().reference).toBe(1);
    tracker.setBoards([a!]); // b, the reference, removed
    tracker.poseBoards(3, K, [{ raw: null, smoothed: null }]);
    const u = ar.update();
    expect(u.reference).toBeNull();
    expect(u.boards).toEqual([a]);
    expect(u.placements).toEqual([null]);
    expect(u.tracking).toBe(false);
  });

  it("a replacement board of the same length starts without the old board's placement", () => {
    const { tracker, ar } = setup();
    const [a] = FAKE_BOARDS;
    const c = fakeBoard(5);
    const cAt = rigid(600, 0, 40, 30); // c lies 600 mm right, b lay 300 mm right
    const cam = cameraAt(0);
    const p0 = posesFor(cam)[0]!;
    for (let f = 1; f <= 10; f++) {
      tracker.poseBoards(f, K, [
        { raw: p0, smoothed: p0, usedTagIds: tags(8) },
        { raw: posesFor(cam)[1]!, smoothed: posesFor(cam)[1]!, usedTagIds: tags(4) },
      ]);
      ar.update();
    }
    tracker.setBoards([a!, c]);
    tracker.poseBoards(11, K, [
      { raw: p0, smoothed: p0, usedTagIds: tags(8) },
      { raw: poseIn(cAt, cam), smoothed: poseIn(cAt, cam), usedTagIds: tags(4) },
    ]);
    const u = ar.update();
    expect(u.boards).toEqual([a, c]);
    expectPlacement(u.placements[1], cAt);
  });

  it('reordered boards keep their own placements, also while held without raw poses', () => {
    const { tracker, ar } = setup();
    const [a, b, c] = FAKE_BOARDS;
    const cam = cameraAt(0);
    const ps = posesFor(cam);
    for (let f = 1; f <= 5; f++) {
      tracker.poseBoards(
        f,
        K,
        ps.map((p) => ({ raw: p, smoothed: p, usedTagIds: tags(4) })),
      );
      ar.update();
    }
    // equal copies, b and c swapped
    const copy = (x: typeof a) => ({ family: x!.family, tags: x!.tags.map((t) => ({ ...t })) });
    tracker.setBoards([copy(a), copy(c), copy(b)]);
    tracker.poseBoards(6, K, [
      { raw: ps[0]!, smoothed: ps[0]!, usedTagIds: tags(4) },
      { raw: null, smoothed: ps[2]! },
      { raw: null, smoothed: ps[1]! },
    ]);
    const u = ar.update();
    expect(u.reference).toBe(0);
    expectPlacement(u.placements[1], B0_FROM_B2);
    expectPlacement(u.placements[2], B0_FROM_B1);
  });

  it("'most-tags': the reference keeps its board when it moves to another index (no restart)", () => {
    const { tracker, ar } = setup('most-tags');
    const [a, b] = FAKE_BOARDS;
    const ps = posesFor(cameraAt(0));
    for (let f = 1; f <= 3; f++) {
      tracker.poseBoards(f, K, [
        { raw: ps[0]!, smoothed: ps[0]!, usedTagIds: tags(2) },
        { raw: ps[1]!, smoothed: ps[1]!, usedTagIds: tags(9) },
      ]);
      expect(ar.update().reference).toBe(1);
    }
    tracker.setBoards([b!, a!]);
    tracker.poseBoards(4, K, [
      { raw: ps[1]!, smoothed: ps[1]!, usedTagIds: tags(9) },
      { raw: ps[0]!, smoothed: ps[0]!, usedTagIds: tags(2) },
    ]);
    const u = ar.update();
    expect(u.reference).toBe(0);
    expect(u.boards).toEqual([b, a]);
    // a's placement in b's frame carried over (B1_FROM_B0)
    expectPlacement(u.placements[1], B0_FROM_B1.clone().invert());
  });
});

describe('motion across dropped results and gaps', () => {
  it('a result the tracker dropped (a gap in frame IDs) restarts the prediction', () => {
    const { tracker, camera, ar } = setup();
    // 10 mm per 33 ms; frame 3 is dropped (e.g. solved for the boards before setBoards)
    const at = (x: number) => posesFor(cameraAt(x))[0]!;
    tracker.pose(1, at(0), K, at(0), 0, DT);
    ar.update();
    tracker.pose(2, at(10), K, at(10), DT, DT);
    ar.update();
    tracker.pose(4, at(30), K, at(30), 3 * DT, DT); // dtMs is only the last interval
    ar.update();
    tracker.pose(5, at(30), K, null, 4 * DT, DT); // no pose: carried on?
    ar.update();
    // with the 33 ms between 10 and 30 taken as the interval the camera ran on to
    // 50 mm; restarted, it stays at the last own pose
    expect(camera.position.distanceTo(positionOf(at(30)))).toBeLessThan(1e-9);
  });

  it('without a gap the same frames are carried on at the measured velocity', () => {
    const { tracker, camera, ar } = setup();
    const at = (x: number) => posesFor(cameraAt(x))[0]!;
    tracker.pose(1, at(0), K, at(0), 0, DT);
    ar.update();
    tracker.pose(2, at(10), K, at(10), DT, DT);
    ar.update();
    tracker.pose(3, at(20), K, at(20), 2 * DT, DT);
    ar.update();
    tracker.pose(4, at(20), K, null, 3 * DT, DT);
    ar.update();
    expect(camera.position.distanceTo(positionOf(at(30)))).toBeLessThan(1e-9);
  });
});

describe("'most-tags' hysteresis is per challenger", () => {
  /** counts per board, all tracked with raw poses */
  function feed(tracker: FakeTracker, f: number, counts: number[]) {
    const ps = posesFor(cameraAt(0));
    tracker.poseBoards(
      f,
      K,
      counts.map((n, i) => ({ raw: ps[i]!, smoothed: ps[i]!, usedTagIds: tags(n) })),
      { dtMs: DT },
    );
  }

  it('alternating challengers never switch; one challenger 3 times in a row does', () => {
    const { tracker, ar } = setup('most-tags');
    let f = 0;
    feed(tracker, ++f, [9, 2, 2]);
    expect(ar.update().reference).toBe(0);
    for (const counts of [
      [4, 6, 3],
      [4, 3, 6],
      [4, 6, 3],
      [4, 3, 6],
      [4, 6, 3],
    ]) {
      feed(tracker, ++f, counts);
      expect(ar.update().reference).toBe(0);
    }
    feed(tracker, ++f, [4, 6, 3]); // board 1: 2 in a row
    expect(ar.update().reference).toBe(0);
    feed(tracker, f + 1, [4, 6, 3]); // 3 in a row
    expect(ar.update().reference).toBe(1);
  });

  it('a restart (state event) starts the count again', () => {
    const { tracker, ar } = setup('most-tags');
    let f = 0;
    feed(tracker, ++f, [9, 2]);
    feed(tracker, ++f, [4, 6]);
    feed(tracker, ++f, [4, 6]);
    tracker.dispatchEvent(
      Object.assign(new Event('state'), { state: 'paused', previous: 'running' }),
    );
    feed(tracker, ++f, [4, 6]);
    expect(ar.update().reference).toBe(0);
    feed(tracker, ++f, [4, 6]);
    expect(ar.update().reference).toBe(0);
    feed(tracker, f + 1, [4, 6]);
    expect(ar.update().reference).toBe(1);
  });
});
