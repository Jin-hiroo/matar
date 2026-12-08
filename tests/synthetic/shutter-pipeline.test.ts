/**
 * The frame pipeline over a hand-held session of a rolling-shutter camera
 * (ARCHITECTURE.md §5.5, §5.7): `FrameProcessor` with the real pose, focal and
 * shutter stages and a detector that returns the corners of shutter-helpers.ts.
 *
 * What it pins down: the focal length in use doesn't follow the skew of
 * moving frames (the jump rule did: 949 → 1333 → 1002 → … px in this session),
 * the readout is measured along the way, and content above the paper slides
 * less than without the correction.
 */
import { describe, expect, it } from 'vitest';
import { lookAtPose, rollPose } from '../../src/synth/camera.js';
import { mulberry32, normalSampler } from '../../src/synth/random.js';
import type {
  CameraIntrinsics,
  Detector,
  FrameInfo,
  Mat4,
  TagDetection,
  Vec2,
  WorkerOptions,
} from '../../src/types.js';
import { FrameProcessor } from '../../src/worker/process.js';
import { defaultStages } from '../../src/worker/stages.js';
import { fmt } from './pose-helpers.js';
import {
  BOARD,
  cubeTopError,
  FRAME_MS,
  H,
  handHeld,
  intrinsics,
  K_TRUE,
  type Motion,
  QUICK,
  type Readout,
  rms2,
  rollingDetections,
  SLIGHT,
  STILL,
  W,
} from './shutter-helpers.js';

const GRAY = { width: W, height: H, data: new Uint8Array(0) };
const INFO: FrameInfo = { path: 'gray', format: null, codedWidth: W, codedHeight: H, rotationDeg: 0 }; // prettier-ignore
const OPTIONS: WorkerOptions = { fovPriorDeg: 68, autoFocal: true, debug: false };

/** still, moving and quick stretches, seen from four sides */
const SESSION: [Motion, number][] = [
  [STILL, 4],
  [SLIGHT, 8],
  [{ ...STILL, azDeg: 40, tiltDeg: 38 }, 3],
  [{ ...SLIGHT, azDeg: 40, tiltDeg: 38 }, 8],
  [{ ...QUICK, azDeg: -35, tiltDeg: 30 }, 8],
  [{ ...STILL, azDeg: -35, tiltDeg: 30 }, 3],
  [{ ...SLIGHT, azDeg: 90, tiltDeg: 42 }, 8],
  [{ ...STILL, azDeg: 90, tiltDeg: 42 }, 4],
];

interface Outcome {
  /** every focal length in use, in order */
  focals: number[];
  readoutMs: Vec2;
  /** cube top against the frame over the moving stretches, px RMS */
  movingPx: number;
}

function session(
  readout: Readout,
  options: WorkerOptions,
  provided: CameraIntrinsics | null,
  seed: number,
): Outcome {
  let seen: TagDetection[] = [];
  const detector: Detector = { detect: () => seen, setIds: () => undefined };
  const p = new FrameProcessor(
    { ...defaultStages, createDetector: () => detector },
    BOARD,
    provided,
    options,
  );
  const noise = normalSampler(mulberry32(seed * 104729 + 7));
  const rng = mulberry32(seed * 7919 + 13);
  const focals: number[] = [];
  const errs: Vec2[] = [];
  let readoutMs: Vec2 = [0, 0];
  let t0 = 0;
  let id = 0;
  SESSION.forEach(([motion, seconds], i) => {
    const pose = handHeld(motion, seed + i);
    for (let t = 0; t < seconds * 1000; t += FRAME_MS) {
      seen = rollingDetections(pose, t, readout, noise, 0.2, rng, 0.03);
      const { result } = p.process(GRAY, ++id, t0 + t, INFO, 0);
      const f = result.intrinsics.fx;
      if (focals.at(-1) !== f) focals.push(f);
      readoutMs = result.readoutMs ?? [0, 0];
      if (result.pose && motion.eyeMm > 5 && i > 1) {
        errs.push(cubeTopError(pose, t, readout, result.pose.boardFromCamera, result.intrinsics));
      }
    }
    t0 += seconds * 1000;
  });
  return { focals, readoutMs, movingPx: rms2(errs) };
}

describe('frame pipeline, hand-held with a rolling shutter', () => {
  const ROLLING: Readout = { axis: 'x', readoutMs: 20 };

  it('keeps the focal length once it is measured, from the prior and from a saved one', () => {
    for (const start of [null, intrinsics(1130), intrinsics(1282)]) {
      for (const seed of [1, 2]) {
        const o = session(ROLLING, OPTIONS, start, seed);
        console.log(`  from ${start ? start.fx : 'the prior'}: f ${o.focals.map((f) => f.toFixed(0)).join(' → ')}, readout ${fmt(o.readoutMs[0], 1)}, ${fmt(o.readoutMs[1], 1)} ms`); // prettier-ignore
        // the start, one jump off a focal length that is far out, then small refinements
        expect(o.focals.length).toBeLessThanOrEqual(12);
        const settled = start?.fx === 1130 ? o.focals : o.focals.slice(1);
        expect(settled.length).toBeGreaterThan(0);
        for (const f of settled) expect(Math.abs(f / K_TRUE.fx - 1)).toBeLessThan(0.04);
        expect(Math.max(...settled) / Math.min(...settled)).toBeLessThan(1.02);
      }
    }
  });

  it('measures the readout and takes most of the slide out', () => {
    const on = session(ROLLING, OPTIONS, null, 1);
    const off = session(ROLLING, { ...OPTIONS, rollingShutter: false }, null, 1);
    console.log(`  cube top while moving: ${fmt(off.movingPx, 2)} px → ${fmt(on.movingPx, 2)} px; readout ${fmt(on.readoutMs[0], 1)} ms`); // prettier-ignore
    expect(Math.abs(on.readoutMs[0] - 20)).toBeLessThan(5);
    expect(Math.abs(on.readoutMs[1])).toBeLessThan(3);
    expect(off.readoutMs).toEqual([0, 0]);
    expect(off.movingPx / on.movingPx).toBeGreaterThan(2.5);
    // without the correction the focal length is measured and holds too (only frames held still are taken)
    expect(off.focals.length).toBeGreaterThan(1);
    expect(off.focals.length).toBeLessThanOrEqual(6);
    for (const f of off.focals.slice(1)) expect(Math.abs(f / K_TRUE.fx - 1)).toBeLessThan(0.04);
  });

  it('calibrates from frames far apart in time when held still, and not from a turning phone', () => {
    const focalsOf = (pose: (tMs: number) => Mat4, stepMs: number, frames: number): number[] => {
      let seen: TagDetection[] = [];
      const detector: Detector = { detect: () => seen, setIds: () => undefined };
      const p = new FrameProcessor(
        { ...defaultStages, createDetector: () => detector },
        BOARD,
        null,
        OPTIONS,
      );
      const noise = normalSampler(mulberry32(31));
      const focals: number[] = [];
      for (let i = 0; i < frames; i++) {
        seen = rollingDetections(pose, i * stepMs, { axis: 'x', readoutMs: 30 }, noise, 0.2);
        const f = p.process(GRAY, i + 1, i * stepMs, INFO, 0).result.intrinsics.fx;
        if (focals.at(-1) !== f) focals.push(f);
      }
      return focals;
    };
    // 5 analysed frames a second (a slow or throttled device): the jump rule leaves the prior
    const slow = focalsOf(handHeld(STILL, 3), 200, 60);
    console.log(
      `  frames 200 ms apart, held still: f ${slow.map((f) => f.toFixed(0)).join(' → ')}`,
    );
    expect(slow.length).toBeGreaterThan(1);
    expect(Math.abs(slow.at(-1)! / K_TRUE.fx - 1)).toBeLessThan(0.04); // `!`: not empty
    // a turn about the view axis at 90°/s: the tags' mean position stays, the frames are skewed
    const base = lookAtPose([0, 436, 283], [0, 0, 0], [0, 0, -1]);
    const turning = focalsOf((t) => rollPose(base, 0.09 * t), FRAME_MS, 60);
    expect(turning).toHaveLength(1);
  });

  it('changes nothing to speak of without a rolling shutter', () => {
    const none: Readout = { axis: 'x', readoutMs: 0 };
    const on = session(none, OPTIONS, null, 2);
    const off = session(none, { ...OPTIONS, rollingShutter: false }, null, 2);
    expect(Math.hypot(...on.readoutMs)).toBeLessThan(1.5);
    expect(on.movingPx).toBeLessThan(off.movingPx + 0.15);
    const settled = on.focals.slice(1);
    expect(Math.max(...settled) / Math.min(...settled)).toBeLessThan(1.02);
  });

  it('times motion on the capture clock, and on the display clock when that one is useless', () => {
    // display times as a 60 Hz screen gives them (16.7, 33 or 50 ms apart) for frames captured 33.3 ms apart
    const run = (
      capture: (i: number) => number | undefined,
    ): { readoutMs: Vec2; focals: number } => {
      let seen: TagDetection[] = [];
      const detector: Detector = { detect: () => seen, setIds: () => undefined };
      const p = new FrameProcessor(
        { ...defaultStages, createDetector: () => detector },
        BOARD,
        null,
        OPTIONS,
      );
      const pose = handHeld(QUICK, 8);
      const noise = normalSampler(mulberry32(21));
      const rng = mulberry32(22);
      const focals = new Set<number>();
      let readoutMs: Vec2 = [0, 0];
      for (let i = 0; i < 300; i++) {
        seen = rollingDetections(pose, i * FRAME_MS, ROLLING, noise, 0.2);
        const shownMs = (2 * i + Math.floor(3 * rng()) - 1) * (1000 / 60);
        const { result } = p.process(GRAY, i + 1, shownMs, INFO, 0, 0, capture(i));
        readoutMs = result.readoutMs ?? [0, 0];
        focals.add(result.intrinsics.fx);
      }
      return { readoutMs, focals: focals.size };
    };
    const captured = run((i) => 5000 + i * FRAME_MS);
    const displayOnly = run(() => undefined);
    const stuck = run(() => 0); // frames that all carry the same timestamp
    console.log(`  readout 20 ms: capture clock ${fmt(captured.readoutMs[0], 1)} ms, display clock ${fmt(displayOnly.readoutMs[0], 1)} ms`); // prettier-ignore
    expect(Math.abs(captured.readoutMs[0] - 20)).toBeLessThan(3);
    // intervals off by a third either way: found, less well
    expect(Math.abs(displayOnly.readoutMs[0] - 20)).toBeLessThan(8);
    expect(stuck.readoutMs).toEqual(displayOnly.readoutMs);
    // and the focal length left the prior in each
    for (const r of [captured, displayOnly, stuck]) expect(r.focals).toBeGreaterThan(1);
  });

  it('keeps one readout per screen angle and a new board keeps the camera’s', () => {
    let seen: TagDetection[] = [];
    const detector: Detector = { detect: () => seen, setIds: () => undefined };
    const p = new FrameProcessor(
      { ...defaultStages, createDetector: () => detector },
      BOARD,
      intrinsics(1130),
      OPTIONS,
    );
    const pose = handHeld(QUICK, 4);
    const noise = normalSampler(mulberry32(11));
    let id = 0;
    const feed = (from: number, to: number, angle: number): Vec2 => {
      let r: Vec2 = [0, 0];
      for (let t = from; t < to; t += FRAME_MS) {
        seen = rollingDetections(pose, t, ROLLING, noise, 0.2);
        r = p.process(GRAY, ++id, t, INFO, 0, angle).result.readoutMs ?? [0, 0];
      }
      return r;
    };
    const upright = feed(0, 6000, 0);
    expect(Math.abs(upright[0] - 20)).toBeLessThan(4);
    // another screen angle starts from nothing…
    seen = rollingDetections(pose, 6000, ROLLING, noise, 0.2);
    expect(p.process(GRAY, ++id, 6000, INFO, 0, 180).result.readoutMs).toEqual([0, 0]);
    // …and coming back finds the old one, as does a new board
    seen = rollingDetections(pose, 6033, ROLLING, noise, 0.2);
    const back = p.process(GRAY, ++id, 6033, INFO, 0, 0).result.readoutMs ?? [0, 0];
    expect(Math.abs(back[0] - upright[0])).toBeLessThan(0.5);
    p.setBoard({ ...BOARD });
    seen = rollingDetections(pose, 6066, ROLLING, noise, 0.2);
    const kept = p.process(GRAY, ++id, 6066, INFO, 0, 0).result.readoutMs ?? [0, 0];
    expect(Math.abs(kept[0] - upright[0])).toBeLessThan(0.5);
  });
});
