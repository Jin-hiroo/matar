/**
 * Synthetic rear camera (§5.8). Poses are GL boardFromCamera (column-major,
 * mm), the shutter clock has an arbitrary origin, and the display is jittered.
 * Non-null assertions refer to the fixed pose entries and expected results.
 */
import { describe, expect, it } from 'vitest';
import { PoseMotion, PredictionClock, type MotionBatch } from '../../src/pose/motion.js';
import { intrinsicsFromFov, lookAtPose, rollPose } from '../../src/synth/camera.js';
import { mulberry32, normalSampler } from '../../src/synth/random.js';
import { MotionRing } from '../../src/tracker/motion.js';
import type { Mat4, MotionOptions, TagDetection, Vec3 } from '../../src/types.js';
import { FrameProcessor } from '../../src/worker/process.js';
import { defaultStages } from '../../src/worker/stages.js';
import { panPath, trueTurnRate } from '../replay/synthetic.js';
import { a4Ring12, observe, poseError, singleTag } from './pose-helpers.js';

const DEG = Math.PI / 180;
const board = a4Ring12();
const k = intrinsicsFromFov(1280, 720, 65);
const start = lookAtPose([40, 400, 150], [0, 0, 0]);
const gray = { width: k.width, height: k.height, data: new Uint8Array(0) };
const info = { path: 'gray' as const, format: null, codedWidth: 0, codedHeight: 0, rotationDeg: 0 };

function sample(alpha: number | null, beta = 0, gamma = 0, x = 0, y = 0, z = 9.81) {
  return {
    rotationRate: { alpha, beta, gamma },
    accelerationIncludingGravity: { x, y, z },
  } as DeviceMotionEvent;
}

function timedMotion(options: MotionOptions) {
  const motion = new PoseMotion(options);
  motion.history.resolved = true; // Direct integration tests supply known poses.
  const clock = new PredictionClock();
  return {
    begin(batch: MotionBatch | undefined, angle: number, shownMs: number, dtMs: number | null) {
      if (!clock.tick(shownMs, dtMs, batch?.captureTimeMs, options.captureLagMs)) motion.reset();
      return motion.begin(batch, angle, clock.timeMs);
    },
    finish: motion.finish.bind(motion),
    motion,
  };
}

function sequence(motion?: MotionOptions, intervalMs = 32, layout = board) {
  const ring = new MotionRing(motion ?? {});
  let detections: TagDetection[] = [];
  const processor = new FrameProcessor(
    {
      ...defaultStages,
      createDetector: () => ({ detect: () => detections, setIds() {} }),
    },
    layout,
    k,
    { motion, fovPriorDeg: 65, autoFocal: false, debug: false, rollingShutter: false },
  );
  let i = 0;
  return {
    processor,
    ring,
    frame(pose?: Mat4, event?: DeviceMotionEvent, angleDeg = 0, canvasDisplayMs?: number) {
      const capture = 1000 + intervalMs * i;
      if (event) {
        for (let t = capture - intervalMs; t <= capture; t += 4) ring.push(event, t);
      }
      detections = pose ? observe(layout, k, pose, null, 0) : [];
      const shown = canvasDisplayMs ?? capture + (i % 2 ? 64 : 80);
      return processor.process(
        gray,
        ++i,
        shown,
        info,
        0,
        angleDeg,
        canvasDisplayMs === undefined ? capture + 123456 : undefined,
        ring.read(capture),
      ).result;
    },
  };
}

describe('DeviceMotion cues', () => {
  it('clones only new rows, preserves the inline snapshot and caps a backlog at 32', () => {
    const ring = new MotionRing({ gyro: true });
    expect(ring.read()).toBeUndefined();
    for (let t = 1; t <= 35; t++) ring.push(sample(t), t);
    const full = structuredClone(ring.read(30)!);
    expect(full.count).toBe(32);
    expect(full.data[full.next * 7]).toBe(4);
    ring.push(sample(36), 36);
    ring.push(sample(37), 37);
    const inline = ring.read(31)!;
    ring.push(sample(38), 38);
    const batch = structuredClone(inline);
    expect(batch.data.buffer.byteLength).toBe(112);
    expect([batch.data[0], batch.data[7]]).toEqual([36, 37]);
    expect(ring.read(32)?.data.buffer.byteLength).toBe(56);
    const empty = ring.read(33)!;
    expect(empty.captureTimeMs).toBe(33);
    expect(empty.data.buffer.byteLength).toBe(0);
    ring.reset();
    expect(ring.read()).toBeUndefined();
  });

  // Positive local turns move Y towards Z (X), Z towards X (Y), X towards Y (Z).
  // Columns are the camera axes in board coordinates. Check signs independently
  // of both the screen-angle conversion and the synthetic pan generator.
  it.each([
    [0, 'alpha', 1, 2, 1],
    [0, 'beta', 2, 0, 1],
    [0, 'gamma', 0, 1, 1],
    [90, 'alpha', 2, 0, 1],
    [90, 'beta', 1, 2, -1],
    [90, 'gamma', 0, 1, 1],
    [270, 'alpha', 2, 0, -1],
    [270, 'beta', 1, 2, 1],
    [270, 'gamma', 0, 1, 1],
  ] as const)(
    'at %i degrees maps positive %s to the expected camera turn',
    (angle, axis, from, to, sign) => {
      const s = sequence({ gyro: true });
      const rate = sample(
        axis === 'alpha' ? 125 : 0,
        axis === 'beta' ? 125 : 0,
        axis === 'gamma' ? 125 : 0,
      );
      s.frame(start, rate, angle);
      const out = s.frame(undefined, rate, angle).gyroPose!;
      const turn = (sign * 4 * Math.PI) / 180;
      for (let i = 0; i < 3; i++) {
        expect(out[4 * from + i]).toBeCloseTo(
          Math.cos(turn) * start[4 * from + i]! + Math.sin(turn) * start[4 * to + i]!,
          8,
        );
      }
    },
  );

  it('follows an accelerating pan using the shutter intervals and a display lag estimate', () => {
    const path = panPath(520, 40, 17, 0.7);
    const options = { gyro: true, captureLagMs: 70 };
    const ring = new MotionRing(options);
    const motion = timedMotion(options);
    let next = 0;
    for (let i = 0; i <= 4; i++) {
      const t = 165 + 32 * i;
      const shown = t + 70 - (i % 2 ? 16 : 0);
      for (; next <= shown; next += 10) {
        const [x, y, z] = trueTurnRate(path, next);
        ring.push(sample(x, y, z), next);
      }
      const samples = ring.read();
      motion.begin(samples, 0, shown, i ? 32 : null);
      const result = motion.finish(i ? undefined : path(t));
      if (i) expect(poseError(result!, path(t)).rotDeg).toBeLessThan(0.1);
    }
  });

  it('routes gravity without a rotation rate through the worker to a lone ambiguous tag', () => {
    const tag = singleTag(20);
    const truth = lookAtPose([0, 520, 300], [0, 0, 0]);
    const noise = normalSampler(mulberry32(74));
    let detections: TagDetection[] = [];
    const motion = { gravity: true, gyro: true };
    const ring = new MotionRing(motion);
    const processor = new FrameProcessor(
      {
        ...defaultStages,
        createDetector: () => ({ detect: () => detections, setIds() {} }),
      },
      tag,
      k,
      { motion, fovPriorDeg: 65, autoFocal: false, debug: false },
    );
    for (let i = 0; i < 200; i++) {
      detections = observe(tag, k, truth, noise, 0.3);
      const visual = defaultStages.estimatePose(detections, tag, k)!;
      if (poseError(visual.boardFromCamera, truth).rotDeg < 30) continue;
      ring.push(sample(null, 0, 0, 0, -9.81 * truth[5]!, -9.81 * truth[9]!), 100);
      const { result } = processor.process(gray, 1, 100, info, 0, 0, undefined, ring.read());
      expect(poseError(result.pose!.boardFromCamera, truth).rotDeg).toBeLessThan(10);
      return;
    }
    throw new Error('seed 74 gave no mirror solution');
  });

  it.each(['visual', 'gyro', 'continuous', 'loss'])(
    'recovers from a noisy mirror initialization (%s)',
    (scenario) => {
      const tag = singleTag(20);
      const truth = lookAtPose([0, 520, 300], [0, 0, 0]);
      const noise = normalSampler(mulberry32(74));
      const motion =
        scenario === 'visual' ? undefined : { gyro: true, gravity: scenario !== 'gyro' };
      const ring = new MotionRing(motion ?? {});
      let detections: TagDetection[] = [];
      const processor = new FrameProcessor(
        { ...defaultStages, createDetector: () => ({ detect: () => detections, setIds() {} }) },
        tag,
        k,
        { motion, fovPriorDeg: 65, autoFocal: false, debug: false, rollingShutter: false },
      );
      let id = 0;
      function frame(tags: TagDetection[]) {
        detections = tags;
        const t = 32 * ++id;
        ring.push(sample(0, 0, 0, 0, 0, 0), t);
        return processor.process(gray, id, t, info, 0, 0, undefined, ring.read(t)).result.pose;
      }
      let wrong: TagDetection[] | undefined;
      for (let i = 0; i < 200; i++) {
        const noisy = observe(tag, k, truth, noise, 0.3);
        const fit = defaultStages.estimatePose(noisy, tag, k)!;
        if (poseError(fit.boardFromCamera, truth).rotDeg > 30) {
          wrong = noisy;
          break;
        }
      }
      expect(poseError(frame(wrong!)!.boardFromCamera, truth).rotDeg).toBeGreaterThan(30);
      const clean = observe(tag, k, truth, null, 0);
      if (scenario === 'loss') {
        for (let i = 0; i < 12; i++) expect(frame([])).toBeNull();
      } else if (scenario === 'continuous') {
        // A single lucky residual should not override a recent prior.
        expect(poseError(frame(clean)!.boardFromCamera, truth).rotDeg).toBeGreaterThan(30);
        frame(clean);
      }
      for (let i = 0; i < 5; i++) {
        const error = poseError(frame(clean)!.boardFromCamera, truth);
        expect(error.posMm).toBeLessThan(1e-4);
        expect(error.rotDeg).toBeLessThan(1e-4);
      }
    },
  );

  it.each([20, 50])('requires a clear single-tag fit to start carry (%i mm)', (sizeMm) => {
    const truth = lookAtPose([0, 520, 300], [0, 0, 0]);
    const s = sequence({ gyro: true }, 32, singleTag(sizeMm));
    expect(s.frame(truth, sample(0)).pose).toBeTruthy();
    expect(!!s.frame(undefined, sample(0)).gyroPose).toBe(sizeMm === 50);
  });

  it.each([1, 2])('ends carry without anchoring on %i mirrored returns (seed 74)', (count) => {
    const tag = singleTag(20);
    const truth = lookAtPose([0, 520, 300], [0, 0, 0]);
    const noise = normalSampler(mulberry32(74));
    const motion = { gyro: true, gravity: true };
    const ring = new MotionRing(motion);
    let detections: TagDetection[] = [];
    const processor = new FrameProcessor(
      { ...defaultStages, createDetector: () => ({ detect: () => detections, setIds() {} }) },
      tag,
      k,
      { motion, fovPriorDeg: 65, autoFocal: false, debug: false, rollingShutter: false },
    );
    let id = 0;
    function frame(tags: TagDetection[]) {
      detections = tags;
      const t = 32 * ++id;
      // Only the initial lock has an independent up cue.
      ring.push(
        id === 1
          ? sample(0, 0, 0, 0, 9.81 * truth[5]!, 9.81 * truth[9]!)
          : sample(0, 0, 0, 0, 0, 0),
        t,
      );
      return processor.process(gray, id, t, info, 0, 0, undefined, ring.read(t)).result;
    }
    frame(observe(tag, k, truth, null, 0));
    expect(frame([]).carriedMs).toBe(32);
    for (let i = 0; i < 7038; i++) observe(tag, k, truth, noise, 0.3);
    const noisy = observe(tag, k, truth, noise, 0.3);
    const returns = [frame(noisy)];
    if (count === 2) {
      noisy[0]!.corners[0][0] += 0.01;
      returns.push(frame(noisy));
    }
    const gap = frame([]);
    expect(gap.gyroPose).toBeUndefined();
    for (const result of returns) {
      expect(poseError(result.pose!.boardFromCamera, truth).rotDeg).toBeGreaterThan(30);
      expect(result.gyroPose).toBeUndefined();
    }
  });

  it('carries from the accepted raw return on the next gap', () => {
    const s = sequence({ gyro: true });
    const rate = sample(0);
    s.frame(start, rate);
    s.frame(undefined, rate);
    const back = rollPose(start, 4);
    expect(s.frame(back, rate).gyroPose).toBeUndefined();
    const gap = s.frame(undefined, rate);
    expect(gap.carriedMs).toBe(32);
    expect(poseError(gap.gyroPose!, back).rotDeg).toBeLessThan(1e-5);
  });

  it('carries a turn over missed tags on the capture clock and expires without refreshing the anchor', () => {
    const s = sequence({ gyro: true, maxCarryMs: 100 });
    const rate = sample(0, 0, 125);
    s.frame(start, rate);
    for (let i = 1; i <= 3; i++) {
      const f = s.frame(undefined, rate);
      expect(f.pose).toBeNull();
      expect(f.carriedMs).toBe(i * 32);
      const error = poseError(f.gyroPose!, rollPose(start, i * 4));
      expect(error.posMm).toBeLessThan(1e-5);
      expect(error.rotDeg).toBeLessThan(1e-5);
    }
    for (let i = 0; i < 5; i++) expect(s.frame(undefined, rate).gyroPose).toBeNull();
    expect(s.frame(start, rate).gyroPose).toBeUndefined();
    const short = sequence({ gyro: true, maxCarryMs: 20 });
    short.frame(start, rate);
    expect(short.frame(undefined, rate).gyroPose).toBeNull();
  });

  it('uses consecutive capture times for the turn and limit when canvas display intervals are shorter', () => {
    const s = sequence({ gyro: true, maxCarryMs: 50 });
    const rate = sample(0, 0, 125);
    const frame = (i: number, pose?: Mat4) => s.frame(pose, rate, 0, 1080 + i * 16);
    frame(0, start);
    const first = frame(1);
    expect(first.carriedMs).toBe(32);
    expect(poseError(first.gyroPose!, rollPose(start, 4)).rotDeg).toBeLessThan(1e-5);
    expect(frame(2).gyroPose).toBeNull();
    expect(frame(3).gyroPose).toBeNull();
  });

  it.each([
    { captureMs: undefined, dtMs: null },
    { captureMs: 980, dtMs: 32 },
  ])(
    'reanchors fallback timing after a restart or loss of captureTime (%o)',
    ({ captureMs, dtMs }) => {
      const clock = new PredictionClock();
      clock.tick(1000, null, captureMs, 10);
      // Both old estimates are within the 40 ms drift tolerance, but neither
      // belongs to the new source. Start at display time less the configured lag.
      expect(clock.tick(1032, dtMs, undefined, 10)).toBe(false);
      expect(clock.timeMs).toBe(1022);
      expect(clock.tick(1048, 32, undefined, 10)).toBe(true);
      expect(clock.timeMs).toBe(1054);
    },
  );

  it.each([1000, 990, undefined])(
    'breaks the chain on a discontinuous capture time (%s)',
    (capture) => {
      const options = { gyro: true };
      const ring = new MotionRing(options);
      const motion = timedMotion(options);
      for (let t = 950; t <= 1050; t += 5) ring.push(sample(0, 0, 125), t);
      const first = ring.read(1000);
      motion.begin(first, 0, 1000, null);
      motion.finish(start);
      const samples = ring.read(capture);
      motion.begin(samples, 0, 1032, 32);
      expect(motion.finish(undefined)).toBeUndefined();
    },
  );

  it('includes the last capture at the default limit and caps longer requests at 250 ms', () => {
    for (const [requested, limit] of [
      [undefined, 150],
      [1000, 250],
    ] as const) {
      const s = sequence({ gyro: true, maxCarryMs: requested }, 50);
      const rate = sample(0, 0, 125);
      s.frame(start, rate);
      for (let age = 50; age <= limit; age += 50) {
        expect(s.frame(undefined, rate).carriedMs).toBe(age);
      }
      expect(s.frame(undefined, rate).gyroPose).toBeNull();
    }
  });

  it('matches visual tracking through loss and return when both sensors stay silent', () => {
    const visual = sequence();
    const silent = sequence({ gyro: true, gravity: true });
    for (const pose of [start, undefined, undefined, rollPose(start, 3)]) {
      const expected = visual.frame(pose);
      const actual = silent.frame(pose);
      expect(actual.pose).toEqual(expected.pose);
      expect(actual.gyroPose).toBeUndefined();
      expect(actual.carriedMs).toBeUndefined();
    }
  });

  it('returns to visual poses immediately despite continuing gyro drift', () => {
    const s = sequence({ gyro: true });
    const visual = sequence();
    const rate = sample(0, 0, 125);
    for (const pose of [start, undefined, start, rollPose(start, 4), rollPose(start, 8)]) {
      const result = s.frame(pose, rate);
      const expected = visual.frame(pose);
      expect(result.pose).toEqual(expected.pose);
      if (pose) expect(result.gyroPose).toBeUndefined();
      else expect(result.carriedMs).toBe(32);
    }
  });

  it('keeps the visual path for absent, null or invalid rates and aborts on a hole or reset', () => {
    for (const event of [undefined, sample(null), sample(NaN), sample(Infinity)]) {
      const s = sequence({ gyro: true });
      s.frame(start, event);
      expect(s.frame(undefined, event).gyroPose).toBeUndefined();
    }
    const s = sequence({ gyro: true });
    const rate = sample(0, 0, 125);
    s.frame(start, rate);
    expect(s.frame(undefined, rate).gyroPose).toBeTruthy();
    s.frame();
    expect(s.frame().gyroPose).toBeNull();
    expect(s.frame(undefined, rate).gyroPose).toBeNull();
    s.frame(start, rate);
    expect(s.frame(undefined, rate, 180).gyroPose).toBeUndefined();
    s.frame(start, rate);
    s.processor.setBoard(board);
    expect(s.frame(undefined, rate).gyroPose).toBeUndefined();
    s.frame(start, rate);
    s.ring.reset();
    expect(s.frame(undefined, rate).gyroPose).toBeUndefined();
  });

  it('maps landscape device axes, aligns to captureTime, and rejects dynamic or stale gravity', () => {
    const options = { gyro: true, gravity: true };
    const ring = new MotionRing(options);
    const motion = timedMotion(options);
    for (let t = 0; t <= 200; t += 5) {
      ring.push(t <= 120 ? sample(100, 0, 0, 5.886, 0, 7.848) : sample(-100, 0, 0, 0, 0, 15), t);
    }
    const samples = ring.read(80);
    expect(motion.begin(samples, 90, 160, null)?.upCamera?.[1]).toBeCloseTo(0.6, 8);
    motion.finish(start);
    motion.begin(ring.read(120), 90, 185, 40);
    const out = motion.finish(undefined)!;
    // Device X becomes GL camera Y. A positive turn brings +Z towards +X.
    const angle = (4 * Math.PI) / 180;
    for (let i = 0; i < 3; i++) {
      expect(out[8 + i]).toBeCloseTo(
        Math.cos(angle) * start[8 + i]! + Math.sin(angle) * start[i]!,
        8,
      );
    }
    expect(motion.begin(ring.read(160), 90, 230, 40)).toBeUndefined();
    expect(motion.begin(ring.read(280), 90, 350, 120)).toBeUndefined();
  });

  /** `pose` turned by `deg` about the camera-local unit `axis` (GL camera axes). */
  function turnPose(pose: Mat4, axis: Vec3, deg: number): Mat4 {
    const [x, y, z] = axis;
    const c = Math.cos(deg * DEG);
    const s = Math.sin(deg * DEG);
    const k = 1 - c;
    // prettier-ignore
    const r = [
      c + x * x * k, x * y * k - z * s, x * z * k + y * s,
      y * x * k + z * s, c + y * y * k, y * z * k - x * s,
      z * x * k - y * s, z * y * k + x * s, c + z * z * k,
    ]; // row-major
    const out = Float64Array.from(pose) as Mat4;
    for (let col = 0; col < 3; col++) {
      for (let i = 0; i < 3; i++) {
        let v = 0;
        for (let m = 0; m < 3; m++) v += pose[4 * m + i]! * r[3 * m + col]!;
        out[4 * col + i] = v;
      }
    }
    return out;
  }

  interface SensorTiming {
    /** camera frame interval, ms */
    frameMs: number;
    /** sensor reading interval, ms */
    readingMs: number;
    /** how long after the turn a reading is stamped, ms */
    lateMs: number;
    /** display time after capture, ms (no captureTime: the clock) */
    shownMs: number;
    /** GL camera axis of the turn */
    axis: Vec3;
    angleDeg: number;
    frames: number;
  }

  /**
   * By default frames captured every 33.33 ms but stamped 120 ms later
   * (display time, no captureTime); the sensor's readings arrive 30 ms after
   * the turn they measure, so they line up 90 ms before the frame clock.
   * `turnDeg(t)` is the camera's turn about `axis` at true time t (ms);
   * `fits(i)` which turn frame i's fit shows, null if it decodes nothing and
   * 'failed' if it decodes without a fit.
   */
  function lateSensor(
    turnDeg: (t: number) => number,
    fits: (i: number, t: number) => number | null | 'failed',
    timing: Partial<SensorTiming> = {},
    rejected?: (i: number) => boolean,
  ) {
    const { frameMs, readingMs, lateMs, shownMs, axis, angleDeg, frames } = {
      frameMs: 100 / 3,
      readingMs: 10,
      lateMs: 30,
      shownMs: 120,
      axis: [0, 0, 1] as Vec3,
      angleDeg: 0,
      frames: 40,
      ...timing,
    };
    const c = Math.cos(angleDeg * DEG);
    const s = Math.sin(angleDeg * DEG);
    const motion = timedMotion({ gyro: true });
    const ring = new MotionRing({ gyro: true });
    let pushed = 0;
    const out: { carried: Mat4 | null | undefined; truth: Mat4 }[] = [];
    for (let i = 0; i < frames; i++) {
      const t = 1000 + frameMs * i;
      const shown = t + shownMs;
      // readings up to the grab 10 ms before display
      for (; 800 + pushed * readingMs + lateMs <= shown - 10; pushed++) {
        const tau = 800 + pushed * readingMs;
        const rate = (turnDeg(tau + 0.5) - turnDeg(tau - 0.5)) * 1000;
        // device axes from GL camera axes at this screen angle
        const w0 = axis[0] * rate, w1 = axis[1] * rate; // prettier-ignore
        ring.push(sample(c * w0 + s * w1, c * w1 - s * w0, axis[2] * rate), tau + lateMs);
      }
      if (rejected?.(i)) ring.rejectPrevious();
      motion.begin(ring.read(), angleDeg, shown, i ? frameMs : null);
      const fit = fits(i, t);
      const carried = motion.finish(
        typeof fit === 'number' ? turnPose(start, axis, fit) : undefined,
        fit !== null,
      );
      out.push({ carried, truth: turnPose(start, axis, turnDeg(t)) });
    }
    return { out, motion: motion.motion };
  }

  // a shake: ±10° at 2.5 Hz, so a 90 ms timing error turns the wrong way
  const shake = (t: number) => 10 * Math.sin((2 * Math.PI * (t - 1000)) / 400);

  it('times a late sensor against consecutive fits and carries at that offset', () => {
    const { out, motion } = lateSensor(shake, (i, t) => (i === 30 ? null : shake(t)));
    expect(motion.offsetMs).toBe(90);
    expect(motion.gain).toBeCloseTo(1, 2);
    const gap = out[30]!;
    if (!gap.carried) throw new Error('no carry');
    expect(poseError(gap.carried, gap.truth).rotDeg).toBeLessThan(0.2);
    // the hold it replaces
    expect(poseError(rollPose(start, shake(1000 + 2900 / 3)), gap.truth).rotDeg).toBeGreaterThan(2);
  });

  it('times pitch, yaw and roll together in landscape', () => {
    const axis: Vec3 = [0.6, -0.64, 0.48]; // unit: x and y dominate
    const { out, motion } = lateSensor(shake, (i, t) => (i === 30 ? null : shake(t)), {
      axis,
      angleDeg: 90,
    });
    expect(motion.offsetMs).toBe(90);
    expect(motion.gain).toBeCloseTo(1, 2);
    const gap = out[30]!;
    if (!gap.carried) throw new Error('no carry');
    expect(poseError(gap.carried, gap.truth).rotDeg).toBeLessThan(0.2);
  });

  it('never compares a carried pose with the next fit', () => {
    // every other frame is lost: each fit follows a carry, so no two fits pair
    const { out, motion } = lateSensor(shake, (i, t) => (i % 2 ? null : shake(t)));
    expect(out[29]!.carried).toBeTruthy();
    expect(motion.offsetMs).toBe(0);
    expect(motion.gain).toBe(1);
  });

  it('learns nothing from a fit the tracker rejects', () => {
    // the sheet turns with 80 % of the phone; frame 25's fit is 6° off
    const sheet = (t: number) => 0.2 * shake(t);
    const fit = (bad: number | 'failed') => (i: number, t: number) => (i === 25 ? bad : sheet(t));
    const vetoed = lateSensor(shake, fit(sheet(1000 + 2500 / 3) + 6), {}, (i) => i === 26);
    // as if frame 25 decoded but had no fit
    const failed = lateSensor(shake, fit('failed'));
    expect(vetoed.motion.gain).toBe(failed.motion.gain);
    expect(vetoed.motion.offsetMs).toBe(failed.motion.offsetMs);
  });

  it('times a sensor whose turns the sheet mostly shares by correlation, not sensor energy', () => {
    // the shake grows, so older sensor windows hold less energy; the fits see a fifth of it
    const growing = (t: number) => ((t - 800) / 600) * shake(t);
    const { motion } = lateSensor(growing, (i, t) => 0.2 * growing(t), { frames: 30 });
    expect(motion.offsetMs).toBe(90);
    expect(motion.gain).toBeGreaterThan(0.15);
    expect(motion.gain).toBeLessThan(0.25);
  });

  it('keeps enough readings at 200 Hz for the largest offsets over dropped frames', () => {
    // 10 fps capture (100 ms pairs), readings every 5 ms, 120 ms before the clock
    // and a gentler shake, so a pair's turn stays under the 10° bad-fit limit
    const gentle = (t: number) => 0.4 * shake(t);
    const { out, motion } = lateSensor(gentle, (i, t) => (i === 20 ? null : gentle(t)), {
      frameMs: 100,
      readingMs: 5,
      lateMs: 0,
      frames: 25,
    });
    expect(motion.offsetMs).toBe(120);
    const gap = out[20]!;
    if (!gap.carried) throw new Error('no carry');
    expect(poseError(gap.carried, gap.truth).rotDeg).toBeLessThan(0.5);
  });

  it('scales a carry by how much of the sensed turn the fits show', () => {
    const roll = (t: number) => (60 * (t - 1000)) / 1000; // the phone, 60°/s
    // until frame 20 the sheet turns with the phone; then at half its rate
    const split = 1000 + 2000 / 3;
    const sheet = (t: number) => (t < split ? 0 : (roll(t) - roll(split)) / 2);
    const { out, motion } = lateSensor(roll, (i, t) => (i === 15 || i === 35 ? null : sheet(t)));
    // gain 0 at frame 15: the visual hold applies, as with the gyro off
    expect(out[15]!.carried).toBeUndefined();
    expect(motion.gain).toBeGreaterThan(0.35);
    expect(motion.gain).toBeLessThan(0.55);
    const back = out[35]!.carried;
    if (!back) throw new Error('no carry');
    const truth = rollPose(start, sheet(1000 + 3500 / 3));
    const hold = poseError(rollPose(start, sheet(1000 + 3400 / 3)), truth).rotDeg;
    expect(poseError(back, truth).rotDeg).toBeLessThan(0.3 * hold);
  });

  it('forgets the sensor timing when the clock source, frame path or board changes', () => {
    // readings stamped at the turn; captureTime 45 ms after capture, display 90 ms after it
    const ring = new MotionRing({ gyro: true });
    let detected: TagDetection[] = [];
    const processor = new FrameProcessor(
      { ...defaultStages, createDetector: () => ({ detect: () => detected, setIds() {} }) },
      board,
      k,
      { motion: { gyro: true }, fovPriorDeg: 65, autoFocal: false, debug: false, rollingShutter: false }, // prettier-ignore
    );
    // test access to the worker's estimator
    const motion = (processor as unknown as { motion: PoseMotion }).motion;
    let pushed = 0;
    let id = 0;
    interface Frame {
      fit?: boolean;
      direct?: boolean;
      path?: 'gray' | 'canvas';
      angleDeg?: number;
      delayMs?: number;
    }
    const frame = (i: number, o: Frame = {}) => {
      const t = 1000 + (100 * i) / 3;
      const shown = t + 90;
      for (; 800 + pushed * 10 <= shown - 10; pushed++) {
        const tau = 800 + pushed * 10;
        ring.push(sample(0, 0, (shake(tau + 0.5) - shake(tau - 0.5)) * 1000), tau);
      }
      const truth = rollPose(start, shake(t));
      detected = o.fit === false ? [] : observe(board, k, truth, null, 0);
      const { result } = processor.process(
        gray,
        ++id,
        shown + (o.delayMs ?? 0),
        { ...info, path: o.path ?? 'gray' },
        0,
        o.angleDeg ?? 0,
        t,
        ring.read(o.direct ? t + 45 : undefined),
      );
      return { carried: result.gyroPose, truth };
    };
    for (let i = 0; i < 25; i++) frame(i, { direct: true });
    expect(motion.offsetMs).toBe(45);
    // the display estimate: reset at once, then relearned before the first carry
    frame(25);
    expect([motion.offsetMs, motion.gain]).toEqual([0, 1]);
    for (let i = 26; i < 30; i++) frame(i);
    const gap = frame(30, { fit: false });
    expect(motion.offsetMs).toBe(90);
    if (!gap.carried) throw new Error('no carry');
    expect(poseError(gap.carried, gap.truth).rotDeg).toBeLessThan(0.3);
    // a display hiccup breaks the clock twice, then the screen turns: all keep it
    for (let i = 31; i < 35; i++) frame(i);
    frame(35, { delayMs: 45 });
    frame(36, { angleDeg: 90 });
    frame(37);
    expect(motion.offsetMs).toBe(90);
    // a new frame path or board forgets it
    frame(38, { path: 'canvas' });
    expect([motion.offsetMs, motion.gain]).toEqual([0, 1]);
    for (let i = 39; i < 45; i++) frame(i, { path: 'canvas' });
    expect(motion.offsetMs).toBe(90);
    processor.setBoard(board);
    expect([motion.offsetMs, motion.gain]).toEqual([0, 1]);
  });
});
