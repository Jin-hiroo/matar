/**
 * The demo report's `shutter` line end to end (demo/report.ts): 5 s of pose
 * events from a camera shaken at 3 Hz over the demo board, its corners read
 * out across the width over 20 ms, solved by `estimatePose` as the tracker
 * would. The line must give the readout and its direction, also when the
 * analysed frame changes size halfway, when the display times jitter against
 * the capture clock, and when the phone is turned 180° (same size, reversed
 * readout), and leave out a focal length that straight-down views can't pin
 * down.
 */
import { describe, expect, it } from 'vitest';
import { Report, type ReportContext } from '../../demo/report.js';
import { estimatePose } from '../../src/pose/index.js';
import { lookAtPose, mulberry32, normalSampler } from '../../src/synth/index.js';
import type { CameraIntrinsics, Mat4, PoseEvent, TagDetection, Vec3 } from '../../src/types.js';
import { board, detect, FRAME_MS, K, turn } from './rolling-shutter.js';

/** a hand shaking the phone: turning ±3.4° and ±2.3° about the camera's y and x axes, moving ±8 mm */
function shaken(m0: Mat4) {
  const [ax, ay] = [0, 1].map((c) => [m0[4 * c]!, m0[4 * c + 1]!, m0[4 * c + 2]!] as Vec3);
  return (tMs: number): Mat4 => {
    const w = (2 * Math.PI * 3 * tMs) / 1000;
    const [a, b] = [0.06 * Math.sin(w), 0.04 * Math.sin(w + 1)];
    const m = new Float64Array(16) as Mat4;
    for (let c = 0; c < 3; c++) {
      const axis = [m0[4 * c]!, m0[4 * c + 1]!, m0[4 * c + 2]!] as Vec3;
      m.set(turn(turn(axis, ay!, a), ax!, b), 4 * c);
    }
    m.set([m0[12]! + 8 * Math.sin(w + 2), m0[13]!, m0[14]! + 8 * Math.cos(w)], 12);
    m[15] = 1;
    return m;
  };
}

const CONTEXT: ReportContext = {
  bg: 'frame',
  pose: 'raw',
  query: '',
  calibration: 'none',
  device: 'test',
  screen: 'test',
  exposure: '-',
  exposureMs: null,
  history: '',
  edgeGamma: null,
  rollingShutter: true,
};

/** `k` and `detections` for a frame `factor` × the size (pixel centres at integers) */
function scaled(
  k: CameraIntrinsics,
  detections: TagDetection[],
  factor: number,
): [CameraIntrinsics, TagDetection[]] {
  const s = (v: number) => (v + 0.5) * factor - 0.5;
  return [
    {
      width: k.width * factor,
      height: k.height * factor,
      fx: k.fx * factor,
      fy: k.fy * factor,
      cx: s(k.cx),
      cy: s(k.cy),
    },
    detections.map((d) => ({
      ...d,
      corners: d.corners.map(([x, y]) => [s(x), s(y)]) as TagDetection['corners'],
    })),
  ];
}

/**
 * The `shutter` line of 5 s of `pose` read out across the width over
 * `readoutMs`. From frame `resizeAt` on, frames twice the size; from frame
 * `turnAt` on, the screen turned 180° (the readout reversed in the image);
 * `jitterMs` delays every other frame's display time, not its capture.
 */
function shutterText(
  pose: (tMs: number) => Mat4,
  readoutMs: number,
  { resizeAt = Infinity, turnAt = Infinity, jitterMs = 0 } = {},
): string {
  const noise = normalSampler(mulberry32(3));
  const report = new Report(board);
  let now = 0;
  for (let i = 0; i < 150; i++) {
    const t = i * FRAME_MS;
    const turned = i >= turnAt;
    const dets = detect(pose, t, 'x', turned ? -readoutMs : readoutMs, noise);
    const [k, detections] = scaled(K, dets, i < resizeAt ? 1 : 2);
    const est = estimatePose(detections, board, k);
    now = 1000 + t + (i % 2 ? jitterMs : 0);
    const e = {
      frameId: i,
      timestampMs: now,
      pose: est,
      smoothed: est?.boardFromCamera ?? null,
      detections,
      intrinsics: k,
      stats: {
        fps: 30,
        workerMs: 10,
        timingsMs: { gray: 1, detect: 8, pose: 1, focal: 0, total: 10 },
        camera: {
          label: 'synthetic',
          lens: 'unknown',
          devices: [],
          exposure: { state: 'off', timeMs: null, iso: null },
        },
        focal: { fx: k.fx, source: 'provided', stdDevPct: null },
        shutter: { readoutMs: [0, 0], dtMs: i ? FRAME_MS : null, speedPxS: null },
        worker: 'inline',
        frame: {
          path: 'gray',
          format: null,
          codedWidth: k.width,
          codedHeight: k.height,
          rotationDeg: 0,
        },
      },
      debugFrameIndex: null,
      thumbnail: null,
    } as unknown as PoseEvent;
    report.addPose(e, now, turned ? 180 : 0);
  }
  return /shutter {2}(.*)/.exec(report.text(CONTEXT, now))?.[1] ?? '';
}

/** the readout (ms) and how far it moves the cube top (median px) in a `shutter` line */
function readout(line: string): { ms: number; topPx: number } | null {
  const m = /^readout (−?[\d.]+) ms across the width.*it moves the cube top ([\d.]+) \//.exec(line);
  return m ? { ms: Number(m[1]!.replace('−', '-')), topPx: Number(m[2]) } : null;
}

describe('Report: shutter line', () => {
  it('gives the readout of shaken frames, across the width, and the focal length', () => {
    const line = shutterText(shaken(lookAtPose([0, 390, 225], [0, 0, 0])), 20);
    const r = readout(line);
    expect(r, line).not.toBeNull();
    expect(Math.abs(r!.ms - 20), line).toBeLessThan(1.5);
    expect(r!.topPx, line).toBeGreaterThan(1);
    const f = /f (\d+) px fitted with it/.exec(line);
    expect(f, line).not.toBeNull();
    expect(Math.abs(Number(f![1]) / K.fx - 1), line).toBeLessThan(0.01);
  });

  it('pairs no frames across a change of frame size', () => {
    // twice the size from frame 76 on: velocities across it would mix two pixel grids
    const line = shutterText(shaken(lookAtPose([0, 390, 225], [0, 0, 0])), 20, { resizeAt: 76 });
    const r = readout(line);
    expect(r, line).not.toBeNull();
    expect(Math.abs(r!.ms - 20), line).toBeLessThan(1.5);
  });

  it('times the motion on the capture clock when the display times jitter', () => {
    // every other frame shown 16 ms late: display-time gaps alternate 49 / 17 ms, captures stay 33 ms apart
    const line = shutterText(shaken(lookAtPose([0, 390, 225], [0, 0, 0])), 20, { jitterMs: 16 });
    const r = readout(line);
    expect(r, line).not.toBeNull();
    expect(Math.abs(r!.ms - 20), line).toBeLessThan(1.5);
  });

  it('fits one screen orientation: a 180° turn reverses the readout in the image', () => {
    // a third of the frames upside down, read out the other way across the same 720 × 1280
    const line = shutterText(shaken(lookAtPose([0, 390, 225], [0, 0, 0])), 20, { turnAt: 100 });
    const r = readout(line);
    expect(r, line).not.toBeNull();
    expect(Math.abs(r!.ms - 20), line).toBeLessThan(1.5);
    expect(line).toMatch(/\d+ more in other orientations or sizes left out/);
  });

  it('leaves out the focal length when the views are straight down', () => {
    const above = lookAtPose([0, 450, 0], [0, 0, 0]);
    const sideways = (tMs: number): Mat4 => {
      const m = Float64Array.from(above) as Mat4;
      m[12] = m[12]! + 30 * Math.sin((2 * Math.PI * 3 * tMs) / 1000);
      return m;
    };
    const line = shutterText(sideways, 20);
    expect(readout(line), line).not.toBeNull();
    expect(line).toContain('f not fitted');
  });
});
