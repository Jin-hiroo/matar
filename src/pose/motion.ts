/**
 * Short rear-camera motion cues (§5.8). DeviceMotion rates in °/s turn a
 * column-major GL boardFromCamera (mm) in place by Rodrigues increments.
 * Gravity supplies camera up for a level mat. Only tag poses may start a
 * prediction. Capture times or shutter intervals drive both carry and blend.
 * Mat3 scratch is row-major. Non-null assertions index fixed-size vectors
 * and seven-number rows within the sample ring.
 */
import { mat3Mul, mat3MulTransposeA } from '../math/mat3.js';
import { mat4GetRotation } from '../math/mat4.js';
import {
  axisAngleFromRotation,
  rotationAngleBetween,
  rotationFromAxisAngle,
} from '../math/rotation.js';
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
  private hasCapture = false;

  tick(shownMs: number, dtMs: number | null, captureMs?: number, lagMs = 0): boolean {
    const previous = this.timeMs;
    const direct = captureMs !== undefined && Number.isFinite(captureMs);
    const next = direct ? captureMs : previous + (dtMs ?? 0);
    const estimate = shownMs - lagMs;
    const drifted = !direct && !(Math.abs(next - estimate) <= FRESH_MS);
    this.timeMs = drifted ? estimate : next;
    const continuous = !!dtMs && direct === this.hasCapture && !drifted && next > previous;
    this.hasCapture = direct;
    return continuous;
  }
}

export class PoseMotion {
  private readonly up: Vec3 = [0, 0, 0];
  private readonly hint: PoseOptions = { upCamera: this.up };
  private readonly rotation = new Float64Array(9);
  private readonly delta = new Float64Array(9);
  private readonly w = new Float64Array(3);
  private readonly limitMs: number;
  private readonly samples: MotionSamples = {
    data: new Float64Array(MOTION_ROWS * MOTION_STRIDE),
    count: 0,
    next: 0,
    generation: -1,
  };
  private angleDeg = NaN;
  private c = 1;
  private s = 0;
  private timeMs = NaN;
  readonly history = { disagreements: 0 };
  private visualMs = -Infinity;
  private last = new Float64Array(16);
  private lastMs = NaN;
  private candidate = new Float64Array(16);
  private pending = false;
  private readonly display = new Float64Array(16);
  private unconfirmed = false;
  ageMs = 0;
  private remainingMs = 0;

  constructor(private readonly options: MotionOptions) {
    this.limitMs = options.gyro ? Math.min(250, options.maxCarryMs ?? 150) : 0;
  }

  get recentPose(): boolean {
    return this.timeMs - this.visualMs <= 250;
  }

  reset(): void {
    this.samples.count = this.samples.next = 0;
    this.history.disagreements = 0;
    this.visualMs = -Infinity;
    this.lastMs = NaN;
    this.pending = this.unconfirmed = false;
    this.ageMs = this.remainingMs = 0;
    this.timeMs = NaN;
  }

  /** Align sample lookup to a capture instant on the event clock, ms. */
  begin(
    batch: MotionBatch | undefined,
    angleDeg: number,
    timeMs: number,
  ): PoseOptions | undefined {
    const samples = this.samples;
    if (!batch || batch.generation !== samples.generation || angleDeg !== this.angleDeg) {
      this.reset();
      if (!batch) return;
      samples.generation = batch.generation;
      this.angleDeg = angleDeg;
      this.c = Math.cos(angleDeg * DEG);
      this.s = Math.sin(angleDeg * DEG);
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
    if (this.pending && !batch.rejectedPrevious) {
      const spare = this.last;
      this.last = this.candidate;
      this.candidate = spare;
      this.lastMs = this.timeMs;
    }
    this.pending = false;
    this.timeMs = timeMs;
    if (!this.options.gravity) return;
    let nearest = -1;
    let distanceMs = FRESH_MS;
    const a = samples.data;
    for (let i = samples.count - 1; i >= 0; i--) {
      const j = row(samples, i);
      const d = Math.abs(a[j]! - this.timeMs);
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
    this.up[0] = (this.c * x - this.s * y) * k;
    this.up[1] = (this.s * x + this.c * y) * k;
    this.up[2] = z * k;
    return this.hint;
  }

  /** Column-major GL boardFromCamera in mm. Undefined uses the usual filter, null ends carry. */
  finish(raw: Mat4 | undefined): Mat4 | null | undefined {
    if (!raw) this.history.disagreements = 0;
    if (!this.samples.count || !(this.limitMs > 0)) {
      if (raw) this.visualMs = this.timeMs;
      return;
    }
    const dtMs = this.timeMs - this.lastMs;
    if (dtMs > 0 && (!raw || this.ageMs || this.remainingMs)) {
      mat4GetRotation(this.last, this.rotation);
      if (this.turn(this.samples, dtMs)) {
        this.writeRotation(this.last);
        this.lastMs = this.timeMs;
        // A lone jump on return must not buy another carry window. Compare
        // with the turned anchor, never with the interpolated display.
        const hold =
          raw &&
          !this.near(raw, this.last) &&
          !(this.unconfirmed && this.near(raw, this.candidate));
        this.unconfirmed = !!hold;
        if (!raw || hold) {
          if (raw) this.candidate.set(raw);
          this.remainingMs = 0;
          this.ageMs += dtMs;
          if (this.ageMs <= this.limitMs) return this.last.slice();
          this.lastMs = NaN;
          return null;
        }
        if (this.ageMs) {
          this.remainingMs = BLEND_MS;
          this.display.set(this.last);
        } else {
          mat4GetRotation(this.display, this.rotation);
          this.turn(this.samples, dtMs);
          this.writeRotation(this.display);
        }
      } else this.remainingMs = 0;
    }
    this.unconfirmed = false;
    if (raw) {
      this.visualMs = this.timeMs;
      this.ageMs = 0;
      this.pending = true;
      this.candidate.set(raw);
      if (dtMs < this.remainingMs) {
        mat4GetRotation(this.display, this.rotation);
        this.blend(raw, this.display, dtMs / this.remainingMs);
        this.writeRotation(this.display);
        this.remainingMs -= dtMs;
        return this.display.slice();
      }
    } else {
      this.lastMs = NaN;
    }
    this.remainingMs = 0;
    return this.ageMs ? null : undefined;
  }

  /** Default jump tolerances (§5.6) on column-major GL poses, mm. */
  private near(a: Mat4, b: Mat4): boolean {
    return (
      Math.hypot(a[12]! - b[12]!, a[13]! - b[13]!, a[14]! - b[14]!) <= 20 &&
      rotationAngleBetween(mat4GetRotation(a, this.rotation), mat4GetRotation(b, this.delta)) <=
        5 * DEG
    );
  }

  private writeRotation(out: Mat4): void {
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) out[4 * i + j] = this.rotation[3 * j + i]!;
    }
  }

  /** Nearest-sample integration split at adjacent time midpoints. */
  private turn(samples: MotionSamples, dtMs: number): boolean {
    const a = samples.data;
    const end = this.timeMs;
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
      this.w[0] = (this.c * x - this.s * y) * k;
      this.w[1] = (this.s * x + this.c * y) * k;
      this.w[2] = z * k;
      rotationFromAxisAngle(this.w, this.delta);
      mat3Mul(this.rotation, this.delta, this.rotation);
      start = until;
      if (start >= end) return true;
    }
    return false;
  }

  /** Move towards column-major raw along the shortest arc and linearly in mm. */
  private blend(raw: Mat4, out: Mat4, fraction: number): void {
    mat4GetRotation(raw, this.delta);
    mat3MulTransposeA(this.rotation, this.delta, this.delta);
    axisAngleFromRotation(this.delta, this.w);
    for (let i = 0; i < 3; i++) {
      this.w[i] = this.w[i]! * fraction;
      out[12 + i] = out[12 + i]! + fraction * (raw[12 + i]! - out[12 + i]!);
    }
    rotationFromAxisAngle(this.w, this.delta);
    mat3Mul(this.rotation, this.delta, this.rotation);
  }
}
