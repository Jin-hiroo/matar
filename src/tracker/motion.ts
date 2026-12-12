/**
 * DeviceMotion input for the rear camera (§5.8). Keep recent event times
 * (performance clock, ms), device-axis rates (°/s) and acceleration including
 * gravity (m/s²). The worker aligns them to the displayed orientation.
 * No permission calls and no objects created in the event handler.
 */
import {
  MOTION_ROWS as CAPACITY,
  MOTION_STRIDE as STRIDE,
  type MotionBatch,
} from '../pose/motion.js';
import type { MotionOptions } from '../types.js';

export class MotionRing {
  private readonly data = new Float64Array(STRIDE * CAPACITY);
  // A subarray would clone its entire backing store. Reuse one exact-size
  // buffer per batch length, safe because only one frame is in flight.
  private readonly buffers = Array.from(
    { length: CAPACITY + 1 },
    (_, n) => new Float64Array(STRIDE * n),
  );
  private readonly samples: MotionBatch = {
    data: this.data,
    count: 0,
    next: 0,
    generation: 0,
  };
  private next = 0;
  private count = 0;
  private generation = 0;
  private lastMs = -Infinity;
  private rejected = false;

  constructor(private readonly options: MotionOptions) {}

  reset(): void {
    this.generation++;
    this.next = this.count = 0;
    this.lastMs = -Infinity;
    this.rejected = false;
  }

  rejectPrevious(): void {
    this.rejected = true;
  }

  push(e: DeviceMotionEvent, timeMs: number): void {
    const r = this.options.gyro ? e.rotationRate : null;
    const g = this.options.gravity ? e.accelerationIncludingGravity : null;
    // Some phones emit only empty events. Keep their frame messages small.
    if (this.lastMs === -Infinity && r?.alpha == null && g?.z == null) return;
    if (!(timeMs > this.lastMs)) return;
    const i = this.next * STRIDE;
    const a = this.data;
    a[i] = this.lastMs = timeMs;
    a[i + 1] = r?.alpha ?? NaN;
    a[i + 2] = r?.beta ?? NaN;
    a[i + 3] = r?.gamma ?? NaN;
    a[i + 4] = g?.x ?? NaN;
    a[i + 5] = g?.y ?? NaN;
    a[i + 6] = g?.z ?? NaN;
    this.next = (this.next + 1) % CAPACITY;
    if (this.count < CAPACITY) this.count++;
  }

  /** Drain only new events. An empty batch still carries the capture clock. */
  read(captureTimeMs?: number): MotionBatch | undefined {
    if (this.lastMs === -Infinity) return undefined;
    const s = this.samples;
    const data = this.buffers[this.count]!; // count is capped at CAPACITY
    for (let i = 0; i < data.length; i++) data[i] = this.data[i]!; // matching prefix
    s.data = data;
    s.generation = this.generation;
    s.count = this.count;
    s.next = this.count === CAPACITY ? this.next : 0;
    this.next = this.count = 0;
    s.captureTimeMs = captureTimeMs;
    s.rejectedPrevious = this.rejected;
    this.rejected = false;
    return s;
  }
}
