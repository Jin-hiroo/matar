/**
 * Short rear-camera motion cues (§5.8). DeviceMotion rates in °/s turn a
 * column-major GL boardFromCamera (mm) in place by Rodrigues increments.
 * Gravity supplies camera up for a level mat. Only tag poses may start a
 * prediction. Capture times or shutter intervals drive the carry.
 * Consecutive tag fits time the sensor against the frames: a carry reads
 * the samples at the offset whose turns matched recent fits best, scaled by
 * how large the fitted turns were against the sensed ones (0 to 1: below 1
 * while the sheet moves with the phone, so not all the turn the sensor sees
 * is relative to the sheet).
 * Mat3 scratch is row-major. Non-null assertions index fixed-size vectors
 * and seven-number rows within the sample ring.
 */
import { mat3Mul } from '../math/mat3.js';
import { mat4GetRotation } from '../math/mat4.js';
import { rotationFromAxisAngle } from '../math/rotation.js';
import { PoseStep } from './prediction.js';
import type { Mat4, MotionOptions, MotionSamples, Vec3 } from '../types.js';
import type { AmbiguityHistory, PoseOptions } from './estimate.js';

const DEG = Math.PI / 180;
const FRESH_MS = 40;
export const MOTION_ROWS = 32;
export const MOTION_STRIDE = 7;
/** Sample offsets tried against tag fits, ms before the prediction clock. 0 first: it wins ties. */
const OFFSETS_MS = [0, 15, 30, 45, 60, 75, 90, 105, 120, 135, 150, -15, -30];
const OFFSETS = OFFSETS_MS.length;
/** Squared turns, rad²: pairs that all stay under 0.3° say nothing about timing; over 10° is a bad fit. */
const QUIET = (0.3 * DEG) ** 2;
const SPIKE = (10 * DEG) ** 2;
/** Weight of the previous pairs at each new one. */
const DECAY = 0.9;

/** Internal frame feedback. Only one measurement can await the tracker gate. */
export interface MotionBatch extends MotionSamples {
  rejectedPrevious?: boolean;
}

/** Index of the timestamp in the ith oldest row. */
function row(s: MotionSamples, i: number): number {
  return ((s.next + i - s.count) * MOTION_STRIDE + s.data.length) % s.data.length;
}

/** Shared event-clock instant for guided search and phone motion (§5.8).
 * VideoFrame timestamps have an arbitrary origin, so use only their intervals.
 * A false return breaks prediction before either stage sees the frame. */
export class PredictionClock {
  timeMs = NaN;
  #hasCapture = false;

  tick(shownMs: number, dtMs: number | null, captureMs?: number, lagMs = 0): boolean {
    const previous = this.timeMs;
    const direct = captureMs !== undefined && Number.isFinite(captureMs);
    const next = direct ? captureMs : previous + (dtMs ?? 0);
    const estimate = shownMs - lagMs;
    const continuous =
      !!dtMs &&
      direct === this.#hasCapture &&
      next > previous &&
      (direct || Math.abs(next - estimate) <= FRESH_MS);
    // A fallback clock starts at the new display estimate, even when the
    // previous source's last timestamp happens to be within the drift limit.
    this.timeMs = direct || continuous ? next : estimate;
    this.#hasCapture = direct;
    return continuous;
  }
}

export class PoseMotion {
  readonly #up: Vec3 = [0, 0, 0];
  readonly #hint: PoseOptions = { upCamera: this.#up };
  readonly #step = new PoseStep();
  readonly #limitMs: number;
  readonly #samples: MotionSamples = {
    data: new Float64Array(MOTION_ROWS * MOTION_STRIDE),
    count: 0,
    next: 0,
    generation: -1,
  };
  #angleDeg = NaN;
  #c = 1;
  #s = 0;
  #timeMs = NaN;
  #visualMs = -Infinity;
  readonly history: AmbiguityHistory;
  readonly #last = new Float64Array(16);
  #lastMs = NaN;
  ageMs = 0;
  /**
   * Per offset: this pair's sensed turn · fitted turn, sensed turn² and
   * squared difference at full gain, then their decayed sums (rad²).
   */
  readonly #pair = new Float64Array(3 * OFFSETS);
  readonly #sums = new Float64Array(3 * OFFSETS);
  /** Decayed sum of fitted turn², rad². */
  #fittedSum = 0;
  readonly #trial = new Float64Array(16);
  /** Small-angle turn vectors (rad): fitted, sensed. */
  readonly #fitted: Vec3 = [0, 0, 0];
  readonly #sensed: Vec3 = [0, 0, 0];
  /** Sample offset a carry uses, ms. */
  offsetMs = 0;
  /** Fraction of the sensed turn a carry applies, 0 to 1. */
  gain = 1;

  constructor(private readonly options: MotionOptions) {
    this.history = { disagreements: 0, useFloor: !!options.gravity, resolved: false };
    this.#limitMs = options.gyro ? Math.min(250, options.maxCarryMs ?? 150) : 0;
  }

  reset(): void {
    this.#samples.count = this.#samples.next = 0;
    this.history.disagreements = 0;
    this.#visualMs = -Infinity;
    this.#lastMs = NaN;
    this.ageMs = 0;
    this.#timeMs = NaN;
  }

  get stalePrior(): boolean {
    return this.history.useFloor && this.#timeMs - this.#visualMs > 250;
  }

  /** Align sample lookup to a capture instant on the event clock, ms. */
  begin(batch: MotionBatch | undefined, angleDeg: number, timeMs: number): PoseOptions | undefined {
    const samples = this.#samples;
    if (!batch || batch.generation !== samples.generation || angleDeg !== this.#angleDeg) {
      this.reset();
      if (!batch) return;
      samples.generation = batch.generation;
      this.#angleDeg = angleDeg;
      this.#c = Math.cos(angleDeg * DEG);
      this.#s = Math.sin(angleDeg * DEG);
    }
    // Keep the history here. A delayed capture can precede the first new
    // sample, or an entire frame can arrive between sensor events.
    for (let i = 0; i < batch.count; i++) {
      const src = row(batch, i);
      const dst = samples.next * MOTION_STRIDE;
      for (let j = 0; j < MOTION_STRIDE; j++) samples.data[dst + j] = batch.data[src + j]!;
      samples.next = (samples.next + 1) % MOTION_ROWS;
      if (samples.count < MOTION_ROWS) samples.count++;
    }
    // One frame in flight. Veto a rejected measurement before its first use.
    if (batch.rejectedPrevious) this.#lastMs = NaN;
    this.#timeMs = timeMs;
    if (!this.options.gravity) return;
    let nearest = -1;
    let distanceMs = FRESH_MS;
    const a = samples.data;
    for (let i = samples.count - 1; i >= 0; i--) {
      const j = row(samples, i);
      const d = Math.abs(a[j]! - this.#timeMs);
      if (d > distanceMs) continue;
      distanceMs = d;
      nearest = j;
    }
    if (nearest < 0) return;
    const x = a[nearest + 4]!, y = a[nearest + 5]!, z = a[nearest + 6]!; // prettier-ignore
    const g = Math.hypot(x, y, z);
    // Require near 1 g and a downward view. Resolve the sign of the
    // accelerometer by choosing up towards the back of the GL camera.
    if (!(g >= 8.8 && g <= 10.8 && Math.abs(z) > 1)) return;
    const k = Math.sign(z) / g;
    this.#up[0] = (this.#c * x - this.#s * y) * k;
    this.#up[1] = (this.#s * x + this.#c * y) * k;
    this.#up[2] = z * k;
    return this.#hint;
  }

  /** Column-major GL boardFromCamera in mm. Undefined uses the usual filter, null ends carry. */
  finish(raw: Mat4 | undefined, decoded = !!raw): Mat4 | null | undefined {
    if (raw) this.#visualMs = this.#timeMs;
    else this.history.disagreements = 0;
    if (!this.#samples.count || !(this.#limitMs > 0)) return;
    // A decode always ends the gap, even if the fit failed.
    if (decoded) {
      // Only an anchor that was not carried compares two fits.
      if (raw && this.history.resolved && !this.ageMs) this.#compare(raw);
      this.ageMs = 0;
      this.#lastMs = NaN;
      if (raw && this.history.resolved) {
        this.#last.set(raw);
        this.#lastMs = this.#timeMs;
      }
      return;
    }
    const dtMs = this.#timeMs - this.#lastMs;
    if (dtMs > 0 && this.#turn(this.#last, dtMs, this.offsetMs, this.gain)) {
      this.ageMs += dtMs;
      if (this.ageMs <= this.#limitMs) {
        this.#lastMs = this.#timeMs;
        return this.#last.slice();
      }
    }
    this.#lastMs = NaN;
    return this.ageMs ? null : undefined;
  }

  /** Fit the offset and gain to the turn from the previous fit to this one. */
  #compare(raw: Mat4): void {
    const dtMs = this.#timeMs - this.#lastMs;
    if (!(dtMs > 0 && dtMs <= 100)) return;
    const last = this.#last;
    const v = turnVector(last, raw, this.#fitted);
    const vv = dot(v, v);
    if (vv > SPIKE) return;
    const pair = this.#pair;
    let loudest = vv;
    for (let i = 0; i < OFFSETS; i++) {
      this.#trial.set(last);
      const j = 3 * i;
      if (this.#turn(this.#trial, dtMs, OFFSETS_MS[i]!, 1)) {
        const g = turnVector(last, this.#trial, this.#sensed);
        const gv = (pair[j] = dot(g, v));
        const gg = (pair[j + 1] = dot(g, g));
        pair[j + 2] = Math.min(SPIKE, vv - 2 * gv + gg);
        loudest = Math.max(loudest, gg);
      } else {
        pair[j] = pair[j + 1] = 0;
        pair[j + 2] = SPIKE;
      }
    }
    if (loudest < QUIET) return;
    const sums = this.#sums;
    let best = 0;
    for (let i = 0; i < 3 * OFFSETS; i++) sums[i] = sums[i]! * DECAY + pair[i]!;
    this.#fittedSum = this.#fittedSum * DECAY + vv;
    // The offset by its error at full gain. The gain there is the ratio of
    // turn sizes (noise in either signal doesn't shrink it, as it would a
    // regression slope), 0 unless they turn the same way.
    for (let i = 1; i < OFFSETS; i++) if (sums[3 * i + 2]! < sums[3 * best + 2]!) best = i;
    const j = 3 * best;
    this.offsetMs = OFFSETS_MS[best]!;
    this.gain = sums[j]! > 0 ? Math.min(1, Math.sqrt(this.#fittedSum / sums[j + 1]!)) : 0;
  }

  /** Turn a column-major GL pose by gain times the samples offsetMs earlier, nearest ones split at time midpoints. */
  #turn(out: Mat4, dtMs: number, offsetMs: number, gain: number): boolean {
    const samples = this.#samples;
    const { rotation, delta, w } = this.#step;
    mat4GetRotation(out, rotation);
    const a = samples.data;
    const end = this.#timeMs - offsetMs;
    let start = end - dtMs;
    if (
      samples.count < 2 ||
      a[row(samples, 0)]! > start + FRESH_MS ||
      a[row(samples, samples.count - 1)]! < end - FRESH_MS
    )
      return false;
    for (let i = 0; i < samples.count; i++) {
      const j = row(samples, i);
      const t = a[j]!;
      const next = i + 1 < samples.count ? a[row(samples, i + 1)]! : Infinity;
      const until = Math.min(end, (t + next) / 2);
      if (until <= start) continue;
      if (start < t - FRESH_MS || until > t + FRESH_MS) return false;
      const x = a[j + 1]!, y = a[j + 2]!, z = a[j + 3]!; // prettier-ignore
      if (!(Math.max(Math.abs(x), Math.abs(y), Math.abs(z)) <= 2000)) return false;
      const k = ((until - start) * DEG * gain) / 1000;
      w[0] = (this.#c * x - this.#s * y) * k;
      w[1] = (this.#s * x + this.#c * y) * k;
      w[2] = z * k;
      rotationFromAxisAngle(w, delta);
      mat3Mul(rotation, delta, rotation);
      start = until;
      if (start >= end) {
        for (let c = 0; c < 3; c++) {
          for (let r = 0; r < 3; r++) out[4 * c + r] = rotation[3 * r + c]!;
        }
        return true;
      }
    }
    return false;
  }
}

/** The small-angle turn from pose a to b in a's camera axes, rad (column-major poses). */
function turnVector(a: Mat4, b: Mat4, out: Vec3): Vec3 {
  // (aᵀb)[r][c] is column r of a dotted with column c of b
  const c0 = a[0]!, c1 = a[1]!, c2 = a[2]!, c4 = a[4]!, c5 = a[5]!, c6 = a[6]!; // prettier-ignore
  const c8 = a[8]!, c9 = a[9]!, c10 = a[10]!; // prettier-ignore
  out[0] = (c8 * b[4]! + c9 * b[5]! + c10 * b[6]! - (c4 * b[8]! + c5 * b[9]! + c6 * b[10]!)) / 2;
  out[1] = (c0 * b[8]! + c1 * b[9]! + c2 * b[10]! - (c8 * b[0]! + c9 * b[1]! + c10 * b[2]!)) / 2;
  out[2] = (c4 * b[0]! + c5 * b[1]! + c6 * b[2]! - (c0 * b[4]! + c1 * b[5]! + c2 * b[6]!)) / 2;
  return out;
}

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
