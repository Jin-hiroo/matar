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
 * Several boards (§6.5): the detector decodes the union of their IDs; the
 * (corrected) detections are grouped by board, and each board with tags in
 * the frame gets its own pose, from its own tags and with its own `previous`
 * for the IPPE choice. The rolling-shutter estimate and the focal
 * self-calibration are fed the pose of the board with the most inlier tags in
 * the frame (the first such board on a tie). The focal estimate is shared;
 * its viewing-direction rule compares keyframes of one board only
 * (src/pose/focal.ts). `setBoards` keeps the state of a board that is the
 * same as before (`sameBoard`), and the focal keyframes while any board is
 * kept; `setBoard` starts everything afresh, as in matar 0.3.0. The boards
 * are checked again here (`checkBoards`), also before the first frame has
 * made a detector: a message that didn't come through the tracker's checks
 * throws (the host answers it with an `error`) and changes nothing.
 *
 * The stages are injected (`Stages`) so tests can use fakes; the defaults are
 * in `./stages.ts`.
 */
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
import { checkBoards, matchBoards } from '../board/boards.js';
import { readFrameIndex } from './gray.js';

export interface Stages {
  createDetector(opts: DetectorOptions): Detector;
  estimatePose(
    detections: readonly TagDetection[],
    board: Board,
    intrinsics: CameraIntrinsics,
    previous?: Mat4,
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
  private boards: readonly Board[] = [];
  /** board index of each tag ID of the boards */
  private boardOf = new Map<number, number>();
  /** per board: this frame's (corrected) detections of its tags; reused */
  private groups: TagDetection[][] = [];
  /** per board: its last pose, for the IPPE choice (§5.2) */
  private previous: (Mat4 | undefined)[] = [];
  private detector: Detector | null = null;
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
  private previousKey = '';

  /** `boards`: one board, or the boards tracked together (§6.5, checked by the tracker) */
  constructor(
    private readonly stages: Stages,
    boards: Board | readonly Board[],
    intrinsics: CameraIntrinsics | null,
    private readonly options: WorkerOptions,
  ) {
    this.provided = intrinsics;
    this.applyBoards(isBoardList(boards) ? boards : [boards], false);
  }

  /**
   * One new board, as in matar 0.3.0: its `previous` and the focal keyframes
   * start afresh even if it is the same board as before.
   */
  setBoard(board: Board): void {
    this.applyBoards([board], false);
    for (const s of this.sizes.values()) s.focal.reset();
    this.shutterKey = '';
  }

  /**
   * New boards. A board the same as one before (`sameBoard`, any index) keeps
   * its `previous`; the focal keyframes are kept while any board is kept.
   */
  setBoards(boards: readonly Board[]): void {
    const kept = this.applyBoards(boards, true);
    if (!kept) for (const s of this.sizes.values()) s.focal.reset();
    // the readout is the camera's, not the board's: keep it, forget the last frame's corners
    this.shutterKey = '';
  }

  /**
   * Takes the boards (`keep`: a board the same as before keeps its state);
   * returns whether any board was kept. The detector takes the new IDs first:
   * if it throws, nothing has changed. A kept board stays the same object, so
   * the focal estimator, which tells boards apart by object, sees one board.
   */
  private applyBoards(boards: readonly Board[], keep: boolean): boolean {
    checkBoards(boards); // may throw: nothing changed yet
    const old = this.boards;
    const match = keep ? matchBoards(old, boards) : boards.map(() => -1);
    const boardOf = new Map<number, number>();
    boards.forEach((b, i) => {
      for (const t of b.tags) boardOf.set(t.id, i);
    });
    // another family needs another detector (made for the next frame)
    if (this.detector && old[0]?.family !== boards[0]?.family) this.detector = null;
    this.detector?.setIds([...boardOf.keys()]); // may throw: nothing changed yet
    const before = this.previous;
    this.previous = match.map((m) => (m >= 0 ? before[m] : undefined));
    // `!`: m is an index of old
    this.boards = boards.map((b, i) => (match[i]! >= 0 ? old[match[i]!]! : b));
    this.boardOf = boardOf;
    this.groups = boards.map(() => []);
    return match.some((m) => m >= 0);
  }

  /** New provided (or reset-to-prior) intrinsics; applies to their own frame size. */
  setIntrinsics(k: CameraIntrinsics, source: 'provided' | 'prior'): void {
    const key = sizeKey(k.width, k.height);
    if (source === 'provided') this.provided = k;
    else if (this.provided && sizeKey(this.provided.width, this.provided.height) === key) {
      this.provided = null;
    }
    this.sizes.delete(key);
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
  ): { result: ResultMessage; intrinsics: IntrinsicsMessage | null } {
    const t0 = now();
    const { width, height } = gray;
    const key = sizeKey(width, height);
    const state = this.stateFor(width, height);
    if (key !== this.previousKey) {
      this.previous.fill(undefined); // a pose from another orientation is no hint
      this.previousKey = key;
    }

    const detector = this.detectorFor(width, height);
    const detections = detector.detect(gray);
    const t1 = now();

    const k = state.focal.intrinsics;
    const focalSource = state.focal.source;
    const shutter = this.shutterFor(`${key}@${screenAngleDeg}`);
    const readoutMs = shutter.readoutMs;
    const motionMs = this.tick(timestampMs, captureMs);
    const moved = shutter.correct(detections, motionMs, width, height);
    const corrects = this.options.rollingShutter !== false;
    const tags = corrects ? moved : detections;
    const { boards, groups, boardOf, previous } = this;
    for (const g of groups) g.length = 0;
    for (const d of tags) {
      const b = boardOf.get(d.id);
      if (b !== undefined) groups[b]?.push(d);
    }
    // one pose per board with tags in view; `best`: the one from the most
    // inlier tags. `poses` (a new array: it goes out with the result) only
    // with several boards
    const poses: (BoardPose | null)[] | null = boards.length > 1 ? [] : null;
    let pose0: BoardPose | null = null;
    let pose: BoardPose | null = null;
    let best = -1;
    for (let i = 0; i < boards.length; i++) {
      const g = groups[i]!; // `!`: groups has one entry per board
      const p = g.length ? this.stages.estimatePose(g, boards[i]!, k, previous[i]) : null;
      poses?.push(p);
      if (i === 0) pose0 = p;
      if (!p) continue;
      previous[i] = p.boardFromCamera;
      if (!pose || p.usedTagIds.length > pose.usedTagIds.length) {
        best = i;
        pose = p;
      }
    }
    const poseBoard = best >= 0 ? boards[best]! : null;
    if (pose && poseBoard && corrects) shutter.add(pose, poseBoard, k);
    const t2 = now();

    let intrinsicsMsg: IntrinsicsMessage | null = null;
    const skew = shutter.skewPx;
    const still = skew !== null && skew <= STILL_SKEW_SIDES * Math.max(width, height);
    if (pose && poseBoard && still && this.options.autoFocal) {
      // `!`: best is a board index (poseBoard is set)
      const est = state.focal.add(pose, groups[best]!, poseBoard);
      if (est) {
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
      pose: pose0,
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
    if (poses) result.poses = poses;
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

  private detectorFor(width: number, height: number): Detector {
    if (!this.detector) {
      const o = this.options;
      const opts: DetectorOptions = {
        width,
        height,
        family: this.boards[0]!.family, // `!`: there is always a board (checked by the tracker)
        ids: [...this.boardOf.keys()],
      };
      if (o.decimate !== undefined) opts.decimate = o.decimate;
      if (o.maxCorrectedBits !== undefined) opts.maxCorrectedBits = o.maxCorrectedBits;
      if (o.minContrast !== undefined) opts.minContrast = o.minContrast;
      if (o.edgeGamma !== undefined) opts.edgeGamma = o.edgeGamma;
      this.detector = this.stages.createDetector(opts);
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

function isBoardList(b: Board | readonly Board[]): b is readonly Board[] {
  return Array.isArray(b);
}
