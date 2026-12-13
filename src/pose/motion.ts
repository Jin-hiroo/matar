/**
 * Short rear-camera motion cues (§5.8). DeviceMotion rates in °/s turn a
 * column-major GL boardFromCamera (mm) in place by Rodrigues increments.
 * Gravity supplies camera up for a level mat. Only tag poses may start a
 * prediction. Capture times or shutter intervals drive both carry and blend.
 * Mat3 scratch is row-major. Non-null assertions index fixed-size vectors
 * and seven-number rows within the sample ring.
 */
import { mat3Mul } from '../math/mat3.js';
import { mat4GetRotation } from '../math/mat4.js';
import { rotationFromAxisAngle } from '../math/rotation.js';
import { PoseStep } from './prediction.js';
import type { Mat4, MotionOptions, MotionSamples, Vec3 } from '../types.js';
import type { PoseOptions } from './estimate.js';

const DEG = Math.PI / 180;
const FRESH_MS = 40;
const BLEND_MS = 80;
export const MOTION_ROWS = 32;
export const MOTION_STRIDE = 7;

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
  readonly history = { disagreements: 0 };
  #visualMs = -Infinity;
  #last = new Float64Array(16);
  #lastMs = NaN;
  #candidate = new Float64Array(16);
  #pending = false;
  readonly #display = new Float64Array(16);
  #unconfirmed = false;
  ageMs = 0;
  #remainingMs = 0;

  constructor(private readonly options: MotionOptions) {
    this.#limitMs = options.gyro ? Math.min(250, options.maxCarryMs ?? 150) : 0;
  }

  get recentPose(): boolean {
    return this.#timeMs - this.#visualMs <= 250;
  }

  reset(): void {
    this.#samples.count = this.#samples.next = 0;
    this.history.disagreements = 0;
    this.#visualMs = -Infinity;
    this.#lastMs = NaN;
    this.#pending = this.#unconfirmed = false;
    this.ageMs = this.#remainingMs = 0;
    this.#timeMs = NaN;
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
    // The result for the previous frame has now passed the main-thread
    // filter. A rejected jump advances neither the anchor nor its clock.
    if (this.#pending && !batch.rejectedPrevious) {
      const spare = this.#last;
      this.#last = this.#candidate;
      this.#candidate = spare;
      this.#lastMs = this.#timeMs;
    }
    this.#pending = false;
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
  finish(raw: Mat4 | undefined): Mat4 | null | undefined {
    if (!raw) this.history.disagreements = 0;
    if (!this.#samples.count || !(this.#limitMs > 0)) {
      if (raw) this.#visualMs = this.#timeMs;
      return;
    }
    const dtMs = this.#timeMs - this.#lastMs;
    if (dtMs > 0 && (!raw || this.ageMs || this.#remainingMs)) {
      if (this.#turn(this.#last, dtMs)) {
        this.#lastMs = this.#timeMs;
        // A lone jump on return must not buy another carry window. Compare
        // with the turned anchor, never with the interpolated display.
        const hold =
          raw &&
          !this.#step.near(raw, this.#last) &&
          !(this.#unconfirmed && this.#step.near(raw, this.#candidate));
        this.#unconfirmed = !!hold;
        if (!raw || hold) {
          if (raw) this.#candidate.set(raw);
          this.#remainingMs = 0;
          this.ageMs += dtMs;
          if (this.ageMs <= this.#limitMs) return this.#last.slice();
          this.#lastMs = NaN;
          return null;
        }
        if (this.ageMs) {
          this.#remainingMs = BLEND_MS;
          this.#display.set(this.#last);
        } else {
          this.#turn(this.#display, dtMs);
        }
      } else this.#remainingMs = 0;
    }
    this.#unconfirmed = false;
    if (raw) {
      this.#visualMs = this.#timeMs;
      this.ageMs = 0;
      this.#pending = true;
      this.#candidate.set(raw);
      if (dtMs < this.#remainingMs) {
        this.#step.move(this.#display, raw, dtMs / this.#remainingMs, this.#display);
        this.#remainingMs -= dtMs;
        return this.#display.slice();
      }
    } else {
      this.#lastMs = NaN;
    }
    this.#remainingMs = 0;
    return this.ageMs ? null : undefined;
  }

  /** Turn a column-major GL pose using nearest samples split at time midpoints. */
  #turn(out: Mat4, dtMs: number): boolean {
    const samples = this.#samples;
    const { rotation, delta, w } = this.#step;
    mat4GetRotation(out, rotation);
    const a = samples.data;
    const end = this.#timeMs;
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
      const k = ((until - start) * DEG) / 1000;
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
