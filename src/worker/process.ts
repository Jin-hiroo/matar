/**
 * `FrameProcessor`: the per-frame pipeline shared by the worker and the inline
 * path (ARCHITECTURE.md §1, §6.3): gray image → detect (§4) → rolling-shutter
 * correction of the corners (§5.7) → pose (§5) → focal self-calibration
 * (§5.5) → a `result` message.
 *
 * Input: a gray image (analysis resolution, already in display orientation),
 * the frame ID and timestamp (ms), the screen angle. Output: `WorkerToMain`
 * messages (`result`, and `intrinsics` when the estimate changes). The
 * result's detections are the corners as detected; the pose is fitted to the
 * corrected ones.
 *
 * Intrinsics are kept **per frame size** (`w×h`): a rotation to landscape gets
 * its own prior/estimate, and turning back finds the old one again (§5.5 step
 * 7: intrinsics are reused only for the same size and orientation). Provided
 * intrinsics apply to their own size only. The readout is kept per frame size
 * **and screen angle**: the sensor's rows run another way through the frame
 * in each orientation.
 *
 * The focal self-calibration is only offered frames whose corners the readout
 * can leave less than STILL_SKEW_SIDES apart (§5.5 step 2, `skewPx`): a moving
 * frame's skew reads as another focal length, and the jump rule followed it
 * back and forth. Before the readout is measured (and with
 * `rollingShutter: false`) those are frames held nearly still, 77 px/s at
 * 1280 px; once it is, also frames moving slightly.
 *
 * Motion is timed on the camera's capture clock where the frame carries one
 * (`captureMs`, from `VideoFrame.timestamp`): `timestampMs` is the expected
 * display time, which a 60 Hz screen moves to 16.7, 33 or 50 ms after the
 * frame before for a camera that delivers one every 33 ms. A capture interval
 * that isn't 0.4–2.5 × the display interval (a browser whose frames carry no
 * usable timestamp) is not believed, and the display interval is used.
 *
 * The stages are injected (`Stages`) so tests can use fakes; the defaults are
 * in `./stages.ts`.
 */
import { TagDetector } from '../detect/detector.js';
import { Regions } from '../detect/regions.js';
import type { AmbiguityHistory, PoseOptions } from '../pose/estimate.js';
import { PoseMotion, PredictionClock, type MotionBatch } from '../pose/motion.js';
import type {
  Board,
  BoardPose,
  CameraIntrinsics,
  Detector,
  DetectorOptions,
  FocalEstimator,
  FocalSource,
  FrameInfo,
  GrayImage,
  Mat4,
  ShutterEstimator,
  TagDetection,
  WorkerOptions,
  WorkerToMain,
} from '../types.js';
import { readFrameIndex } from './gray.js';

export interface Stages {
  createDetector(opts: DetectorOptions): Detector;
  estimatePose(
    detections: readonly TagDetection[],
    board: Board,
    intrinsics: CameraIntrinsics,
    previous?: Mat4,
    options?: PoseOptions,
    history?: AmbiguityHistory,
  ): BoardPose | null;
  createFocalEstimator(initial: {
    intrinsics: CameraIntrinsics;
    source: 'prior' | 'provided';
  }): FocalEstimator;
  createShutterEstimator(): ShutterEstimator;
  focalPrior(width: number, height: number, fovPriorDeg?: number): CameraIntrinsics;
}

type ResultMessage = Extract<WorkerToMain, { type: 'result' }>;
type IntrinsicsMessage = Extract<WorkerToMain, { type: 'intrinsics' }>;

interface SizeState {
  focal: FocalEstimator;
}

const THUMB_MAX_W = 160;
/** Skip optional outline recovery after the target worker time (§4.3), ms. */
const RECOVERY_LIMIT_MS = 12;
/**
 * A frame is offered to the focal self-calibration when the readout leaves its
 * corners at most this many long sides apart (2.3 px at 1280 px: 77 px/s under
 * an unknown readout of up to 30 ms, which moves a frame's own focal length by
 * about 1 %).
 */
export const STILL_SKEW_SIDES = 0.0018;
/** a step of the motion clock that no shutter estimator takes for an interval between frames, ms */
const NO_MOTION_MS = 1e6;

export class FrameProcessor {
  private board: Board;
  private detector: Detector | null = null;
  private regions?: Regions;
  private readonly sizes = new Map<string, SizeState>();
  /** by frame size and screen angle */
  private readonly shutters = new Map<string, ShutterEstimator>();
  private shutterKey = '';
  /** the motion clock: frame intervals summed, ms */
  private motionMs = 0;
  private lastTimestampMs = NaN;
  private lastCaptureMs = NaN;
  /** the last frame's step of the motion clock, ms; null: it had none */
  private lastDtMs: number | null = null;
  private provided: CameraIntrinsics | null;
  private previous: Mat4 | undefined;
  private previousPath?: FrameInfo['path'];
  private readonly motion?: PoseMotion;
  private readonly clock?: PredictionClock;

  constructor(
    private readonly stages: Stages,
    board: Board,
    intrinsics: CameraIntrinsics | null,
    private readonly options: WorkerOptions,
  ) {
    this.board = board;
    this.provided = intrinsics;
    if (options.motion?.gyro || options.motion?.gravity)
      this.motion = new PoseMotion(options.motion);
    if (this.motion || options.roi || options.quickPan) this.clock = new PredictionClock();
  }

  setBoard(board: Board): void {
    this.board = board;
    this.detector?.setIds(board.tags.map((t) => t.id));
    this.initRegions();
    this.motion?.reset();
    this.previous = undefined;
    for (const s of this.sizes.values()) s.focal.reset();
    // the readout is the camera's, not the board's: keep it, forget the last frame's corners
    this.shutterKey = '';
  }

  /** New provided (or reset-to-prior) intrinsics; applies to their own frame size. */
  setIntrinsics(k: CameraIntrinsics, source: 'provided' | 'prior'): void {
    const key = sizeKey(k.width, k.height);
    if (source === 'provided') this.provided = k;
    else if (this.provided && sizeKey(this.provided.width, this.provided.height) === key) {
      this.provided = null;
    }
    this.sizes.delete(key);
    this.resetPrediction();
  }

  private resetPrediction(): void {
    this.regions?.reset();
    this.motion?.reset();
    this.previous = undefined;
  }

  /** Drop inter-frame state while retaining per-size calibration. */
  restart(): void {
    this.resetPrediction();
    this.shutterKey = '';
    this.lastTimestampMs = NaN;
  }

  /** Intrinsics in use for a frame size (creating the prior/provided state on first use). */
  intrinsicsFor(width: number, height: number): { k: CameraIntrinsics; source: FocalSource } {
    const s = this.stateFor(width, height);
    return { k: s.focal.intrinsics, source: s.focal.source };
  }

  process(
    gray: GrayImage,
    frameId: number,
    timestampMs: number,
    frame: FrameInfo,
    grayMs: number,
    screenAngleDeg = 0,
    captureMs?: number,
    samples?: MotionBatch,
    captureTimeMs = samples?.captureTimeMs,
  ): { result: ResultMessage; intrinsics: IntrinsicsMessage | null } {
    const t0 = now();
    const { width, height } = gray;
    const key = sizeKey(width, height);
    const state = this.stateFor(width, height);
    if (frame.path !== this.previousPath) {
      this.restart();
      this.previousPath = frame.path;
    }

    const detector = this.detectorFor(width, height);
    const k = state.focal.intrinsics;
    const motionMs = this.tick(timestampMs, captureMs);
    const shutterKey = `${key}@${screenAngleDeg}`;
    const clock = this.clock;
    if (
      (clock &&
        !clock.tick(
          timestampMs,
          this.lastDtMs,
          captureTimeMs,
          this.options.motion?.captureLagMs,
        )) ||
      shutterKey !== this.shutterKey
    )
      this.resetPrediction();
    const predictionMs = clock?.timeMs ?? motionMs;
    const hint = this.motion?.begin(samples, screenAngleDeg, predictionMs);
    if (samples && this.motion && (!this.motion.recentPose || samples.rejectedPrevious)) {
      this.previous = undefined;
      this.regions?.reset();
    }
    const decoded = this.regions?.detect(gray, k, predictionMs);
    const detections = decoded ?? detector.detect(gray);
    const outlines =
      !detections.length && this.regions && now() - t0 < RECOVERY_LIMIT_MS
        ? this.regions.outlines(gray, k, predictionMs)
        : null;
    const t1 = now();

    const focalSource = state.focal.source;
    const shutter = this.shutterFor(shutterKey);
    const readoutMs = shutter.readoutMs;
    const moved = shutter.correct(detections, motionMs, width, height);
    const corrects = this.options.rollingShutter !== false;
    const tags = outlines ?? (corrects ? moved : detections);
    let pose = tags.length
      ? this.stages.estimatePose(
          tags,
          this.board,
          k,
          this.previous,
          hint,
          samples && this.motion?.history,
        )
      : null;
    if (outlines && pose && !this.regions?.agrees(pose)) pose = null;
    // A gated outline can extend visual tracking, but cannot renew gyro carry.
    const gyroPose = outlines && pose ? undefined : this.motion?.finish(pose?.boardFromCamera);
    // Keep the raw event for diagnostics, but a gated return is still a loss.
    const measured = pose;
    if (gyroPose !== undefined && this.motion?.ageMs) pose = null;
    this.previous = pose?.boardFromCamera ?? this.previous;
    this.regions?.remember(pose, predictionMs, !outlines);
    if (pose && !outlines && corrects) shutter.add(pose, this.board, k);
    const t2 = now();

    let intrinsicsMsg: IntrinsicsMessage | null = null;
    const skew = shutter.skewPx;
    const still = skew !== null && skew <= STILL_SKEW_SIDES * Math.max(width, height);
    if (pose && !outlines && still && this.options.autoFocal) {
      const est = state.focal.add(pose, tags, this.board);
      if (est) {
        this.resetPrediction();
        intrinsicsMsg = {
          type: 'intrinsics',
          intrinsics: est.intrinsics,
          source: 'estimated',
          stdDevPct: est.stdDevPct,
        };
      }
    }
    const t3 = now();

    const result: ResultMessage = {
      type: 'result',
      frameId,
      timestampMs,
      width,
      height,
      detections,
      pose: measured,
      intrinsics: k,
      focalSource,
      readoutMs,
      motionDtMs: this.lastDtMs,
      speedPxS: shutter.speedPxS,
      brightness: meanGray(gray),
      timingsMs: {
        gray: grayMs,
        detect: t1 - t0,
        pose: t2 - t1,
        focal: t3 - t2,
        total: grayMs + (t3 - t0),
      },
      frame,
    };
    if (gyroPose !== undefined) {
      result.gyroPose = gyroPose;
      if (gyroPose) result.carriedMs = this.motion?.ageMs;
    }
    if (this.options.debug) {
      result.debugFrameIndex = readFrameIndex(gray.data, width, height);
      result.thumbnail = thumbnail(gray);
    }
    return { result, intrinsics: intrinsicsMsg };
  }

  private stateFor(width: number, height: number): SizeState {
    const key = sizeKey(width, height);
    let s = this.sizes.get(key);
    if (!s) {
      const p = this.provided;
      const initial =
        p && p.width === width && p.height === height
          ? { intrinsics: p, source: 'provided' as const }
          : {
              intrinsics: this.stages.focalPrior(width, height, this.options.fovPriorDeg),
              source: 'prior' as const,
            };
      s = { focal: this.stages.createFocalEstimator(initial) };
      this.sizes.set(key, s);
    }
    return s;
  }

  /** Advances the motion clock by this frame's interval (see the header) and returns it, ms. */
  private tick(timestampMs: number, captureMs: number | undefined): number {
    const shown = timestampMs - this.lastTimestampMs;
    const captured = captureMs === undefined ? NaN : captureMs - this.lastCaptureMs;
    this.lastTimestampMs = timestampMs;
    this.lastCaptureMs = captureMs ?? NaN;
    const dt = captured > 0.4 * shown && captured < 2.5 * shown ? captured : shown;
    // no interval (the first frame, a clock running backwards): further than any motion spans
    this.lastDtMs = dt > 0 ? dt : null;
    this.motionMs += this.lastDtMs ?? NO_MOTION_MS;
    return this.motionMs;
  }

  /**
   * The shutter estimator of a frame size and screen angle. Coming back to one
   * (or to a new board) starts from its readout but not from its last frame.
   */
  private shutterFor(key: string): ShutterEstimator {
    let s = this.shutters.get(key);
    if (!s) {
      s = this.stages.createShutterEstimator();
      this.shutters.set(key, s);
    } else if (key !== this.shutterKey) {
      s.restart();
    }
    this.shutterKey = key;
    return s;
  }

  private initRegions(): void {
    const o = this.options;
    if ((o.roi || o.quickPan) && this.detector instanceof TagDetector)
      this.regions = new Regions(this.board, o, this.detector);
  }

  private detectorFor(width: number, height: number): Detector {
    if (!this.detector) {
      const o = this.options;
      const opts: DetectorOptions = {
        width,
        height,
        family: this.board.family,
        ids: this.board.tags.map((t) => t.id),
      };
      if (o.decimate !== undefined) opts.decimate = o.decimate;
      if (o.maxCorrectedBits !== undefined) opts.maxCorrectedBits = o.maxCorrectedBits;
      if (o.minContrast !== undefined) opts.minContrast = o.minContrast;
      if (o.edgeGamma !== undefined) opts.edgeGamma = o.edgeGamma;
      this.detector = this.stages.createDetector(opts);
      this.initRegions();
    }
    return this.detector; // it reallocates by itself when the frame size changes (§4)
  }
}

function sizeKey(w: number, h: number): string {
  return `${w}x${h}`;
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/** Point-sampled copy of `gray`, at most THUMB_MAX_W wide (debug HUD only). */
function thumbnail(gray: GrayImage): { width: number; height: number; data: ArrayBuffer } {
  const step = Math.max(1, Math.ceil(gray.width / THUMB_MAX_W));
  const w = Math.floor(gray.width / step);
  const h = Math.floor(gray.height / step);
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * step * gray.width;
    for (let x = 0; x < w; x++) out[y * w + x] = gray.data[row + x * step]!; // `!`: in range
  }
  return { width: w, height: h, data: out.buffer };
}

/** `meanGray` reads every this many pixels each way */
const GRAY_STEP = 8;

/**
 * Mean gray value of the image, 0–255, from every GRAY_STEP-th pixel each
 * way (what `camera.maxExposureMs` holds steady, src/camera/exposure.ts);
 * null for an image without pixels.
 */
export function meanGray(gray: GrayImage): number | null {
  const { width, height, data } = gray;
  if (!(width > 0 && height > 0) || data.length < width * height) return null;
  let sum = 0;
  let n = 0;
  // from the middle of the first step, or of an image smaller than one
  const x0 = Math.min(GRAY_STEP, width) >> 1;
  for (let y = Math.min(GRAY_STEP, height) >> 1; y < height; y += GRAY_STEP) {
    const row = y * width;
    for (let x = x0; x < width; x += GRAY_STEP) {
      sum += data[row + x]!; // `!`: x < width, y < height
      n++;
    }
  }
  return n ? sum / n : null;
}
