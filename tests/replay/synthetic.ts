/**
 * A simulated demo session for the replay tests: a camera path with a rolling
 * shutter (tests/synthetic/shutter-helpers.ts) goes through the library the
 * way the demo runs it (frame pipeline, pose filter, the camera `MatarThree`
 * draws with) and into the demo's own `Recorder`, with the motion sensor a
 * phone on that path would report. The result is a recording like a phone
 * saves, of a motion whose truth is known.
 *
 * Poses are `boardFromCamera` (GL, mm, column-major); times ms. Frames are
 * captured every FRAME_MS from 0 on the motion's clock and stamped about
 * `latencyMs` later, on the next 60 Hz screen refresh, like a browser does
 * (`expectedDisplayTime`): the camera and the screen aren't in step, so
 * stamps come 16.7, 33.3 or 50 ms apart for frames captured 33.3 ms apart
 * (in Chrome with a 30 fps camera about one interval in nine each way).
 */
import type { Recording } from '../../demo/recording.js';
import { lookAtPose } from '../../src/synth/camera.js';
import { mulberry32, normalSampler } from '../../src/synth/random.js';
import type { CameraIntrinsics, Mat4 } from '../../src/types.js';
import { FrameProcessor } from '../../src/worker/process.js';
import { defaultStages } from '../../src/worker/stages.js';
import {
  BOARD,
  FRAME_MS,
  H,
  rollingDetections,
  W,
  type Readout,
} from '../synthetic/shutter-helpers.js';
import { turnRate } from './analyse.js';
import { SessionRun } from './session.js';

const DEG = Math.PI / 180;
/** the session's clock at the first capture, ms */
/** the motion clock at the first capture, ms */
export const SESSION_T0 = 1000;
const REFRESH_MS = 1000 / 60;

interface SessionOptions {
  /** the true camera pose at a time on the motion's clock, ms */
  pose: (tMs: number) => Mat4;
  seconds: number;
  /** the sensor's readout; default 20 ms along y */
  readout?: Readout;
  /** how long after its capture a frame reaches the screen's next refresh, ms; default 70 */
  latencyMs?: number;
  /** that delay varies by up to this much either way, ms; default 5 (0: stamps evenly 33.3 ms apart) */
  latencyJitterMs?: number;
  /** corner noise σ, px; default 0.1 */
  noisePx?: number;
  seed?: number;
  /** frames find no tag while the phone turns faster than this, °/s (blur); default: never */
  blurLossDegS?: number;
  rollingShutter?: boolean;
  /** intrinsics to start from, like a calibration the demo saved; default: the 68° prior */
  intrinsics?: CameraIntrinsics;
  /** exposure time written into the recording, ms */
  exposureMs?: number | null;
}

export interface Session {
  rec: Recording;
  /** the motion's time a frame was captured at, from its timestamp's index in `rec.frames`, ms */
  capturedAt: (frameIndex: number) => number;
}

/**
 * A camera at `distMm`, `tiltDeg` from straight down, panning left and right
 * where it stands: yaw `yawDeg`·sin over `periodS`, from `startS` on (still before).
 */
export function panPath(
  distMm: number,
  tiltDeg: number,
  yawDeg: number,
  periodS: number,
  startS = 0,
) {
  const tilt = tiltDeg * DEG;
  const base = lookAtPose([0, distMm * Math.cos(tilt), distMm * Math.sin(tilt)], [0, 0, 0]);
  return (tMs: number): Mat4 => {
    const s = Math.max(0, tMs / 1000 - startS);
    const a = yawDeg * DEG * Math.sin((2 * Math.PI * s) / periodS);
    const [c, sn] = [Math.cos(a), Math.sin(a)];
    const m = Float64Array.from(base);
    // the camera's axes turned about the board's up axis; its position stays
    for (const col of [0, 4, 8]) {
      const [x, z] = [base[col]!, base[col + 2]!]; // `!`: Mat4 has 16 entries
      m[col] = c * x + sn * z;
      m[col + 2] = -sn * x + c * z;
    }
    return m;
  };
}

/** The turn rate of `pose` at `tMs` in the camera's axes, °/s. */
export function trueTurnRate(pose: (tMs: number) => Mat4, tMs: number): [number, number, number] {
  return turnRate(pose(tMs - 2), pose(tMs + 2), 4);
}

/** Runs the session and returns its recording. */
export function simulateSession(o: SessionOptions): Session {
  const readout = o.readout ?? { axis: 'y', readoutMs: 20 };
  const latencyMs = o.latencyMs ?? 70;
  const rollingShutter = o.rollingShutter ?? true;
  const noise = normalSampler(mulberry32(o.seed ?? 1));
  const delay = mulberry32((o.seed ?? 1) + 7919);
  const jitterMs = o.latencyJitterMs ?? 5;
  let current: ReturnType<typeof rollingDetections> = [];
  const processor = new FrameProcessor(
    {
      ...defaultStages,
      createDetector: () => ({ detect: () => current, setIds: () => {} }),
    },
    BOARD,
    o.intrinsics ?? null,
    { fovPriorDeg: 68, autoFocal: true, rollingShutter, debug: false },
  );
  const run = new SessionRun(processor, BOARD);
  const gray = { width: W, height: H, data: new Uint8Array(0) };
  const captured: number[] = [];
  const n = Math.round((o.seconds * 1000) / FRAME_MS);
  for (let i = 0; i < n; i++) {
    const tau = i * FRAME_MS;
    const late = latencyMs + jitterMs * (2 * delay() - 1);
    const t = SESSION_T0 + Math.ceil((tau + late) / REFRESH_MS) * REFRESH_MS;
    captured.push(tau);
    const w = trueTurnRate(o.pose, tau);
    const blurred = o.blurLossDegS !== undefined && Math.hypot(w[0], w[1], w[2]) > o.blurLossDegS;
    current = blurred ? [] : rollingDetections(o.pose, tau, readout, noise, o.noisePx ?? 0.1);
    run.frame(gray, i, t, SESSION_T0 + tau);
  }
  const rec = run.recorder.build(
    {
      page: '/?simulated',
      device: 'simulated',
      screen: `${W}×${H}`,
      options: {
        bg: 'frame',
        pose: 'raw',
        rollingShutter,
        fovDeg: null,
        exposureMs: null,
        edgeGamma: null,
        inline: true,
      },
      camera: {
        label: 'simulated',
        lens: 'pinned',
        exposure: '-',
        exposureMs: o.exposureMs ?? null,
      },
      calibration: '-',
      history: '-',
    },
    SESSION_T0 + n * FRAME_MS + latencyMs,
  );
  // the motion sensor: the true turn rate about the device's axes, 100 a second,
  // on the motion's own clock (alpha about x, beta about y, gamma about z)
  for (let tau = -100; tau <= n * FRAME_MS + 100; tau += 10) {
    const w = trueTurnRate(o.pose, tau);
    rec.motion.push([SESSION_T0 + tau, w[0], w[1], w[2], 0, -9.81, 0]);
  }
  rec.motionSensor = 'on';
  return { rec, capturedAt: (i) => captured[i]! }; // `!`: one per frame
}
