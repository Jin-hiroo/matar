/**
 * Guided quad search (§4.3). Sample strips across predicted sides in the
 * original gray image, in linear light as in §4.1. Four fitted lines give
 * clockwise corners in full-resolution px, starting at the predicted TL.
 * Non-null assertions index four sides or bounded sample buffers.
 */
import type { GrayImage } from '../types.js';
import { intersect, quadShapeOk } from './quad.js';

const SAMPLES = 16;
const REACH = 10;
const PAN_REACH = 22;
const WIDTH = PAN_REACH + REACH + 1;

/** One shared allowance for ROI and outlines, enough for 32 sharp quads. */
export const STRIP_SAMPLES = 32 * 4 * SAMPLES * (2 * REACH + 1);

export class Outline {
  remaining = 0;
  private readonly lines = new Float64Array(16);
  private readonly samples = Array.from({ length: 4 }, () => ({
    profiles: new Float32Array(WIDTH * SAMPLES),
    mean: new Float32Array(WIDTH),
  }));
  private readonly lengths = new Float64Array(4);
  private paper = 0;
  private readonly offsets = new Float64Array(4);

  constructor(private readonly lut: Float32Array) {}

  /** Null means the prediction cannot be sampled, false means a readable strip failed. */
  find(
    image: GrayImage,
    predicted: Float64Array,
    corners: Float64Array,
    blurred = false,
  ): boolean | null {
    if (!this.fits(image, predicted, blurred)) return null;
    // Reserve all four strips before reading a pixel, including failed fits.
    this.remaining -= 4 * SAMPLES * (blurred ? WIDTH : 2 * REACH + 1);
    if (this.remaining < 0) return false;
    this.paper = 0;
    for (let i = 0; i < 4; i++) {
      if (!this.side(image, predicted, i, blurred)) return false;
    }
    if (blurred && !this.removeStretch()) return false;
    for (let i = 0; i < 4; i++) {
      if (!intersect(this.lines, ((i + 3) & 3) * 4, i * 4, corners, i * 2)) return false;
    }
    return quadShapeOk(corners, 16);
  }

  // Every profile lies between the first and last. Check their extreme
  // samples once, including the extra pixel needed for bilinear reads.
  private fits(image: GrayImage, q: Float64Array, blurred: boolean): boolean {
    const reach = blurred ? PAN_REACH : REACH;
    for (let i = 0; i < 8; i += 2) {
      const ax = q[i]!;
      const ay = q[i + 1]!;
      const dx = q[(i + 2) & 7]! - ax;
      const dy = q[(i + 3) & 7]! - ay;
      const len = Math.hypot(dx, dy);
      if (!(len >= (blurred ? 32 : 20))) return false;
      this.lengths[i / 2] = len;
      const margin = blurred ? 0.25 : Math.min(0.2, 6 / len);
      const t = margin + ((1 - 2 * margin) * 0.5) / SAMPLES;
      const u = ax + dx * t;
      const v = ay + dy * t;
      const x = ax + dx * (1 - t);
      const y = ay + dy * (1 - t);
      const nx = dy / len;
      const ny = -dx / len;
      if (
        Math.min(u, x) + Math.min(-REACH * nx, reach * nx) < 0 ||
        Math.max(u, x) + Math.max(-REACH * nx, reach * nx) >= image.width - 1 ||
        Math.min(v, y) + Math.min(-REACH * ny, reach * ny) < 0 ||
        Math.max(v, y) + Math.max(-REACH * ny, reach * ny) >= image.height - 1
      )
        return false;
    }
    return true;
  }

  private side(image: GrayImage, q: Float64Array, side: number, blurred: boolean): boolean {
    const { width: w, data } = image;
    const { lut, lines } = this;
    const { mean, profiles } = this.samples[side]!;
    const ax = q[2 * side]!;
    const ay = q[2 * side + 1]!;
    const dx = q[(2 * side + 2) & 7]! - ax;
    const dy = q[(2 * side + 3) & 7]! - ay;
    const len = this.lengths[side]!;
    const nx = dy / len;
    const ny = -dx / len;
    const margin = blurred ? 0.25 : Math.min(0.2, 6 / len);
    const reach = blurred ? PAN_REACH : REACH;
    const width = REACH + reach + 1;
    mean.fill(0);
    for (let i = 0; i < SAMPLES; i++) {
      const t = margin + ((1 - 2 * margin) * (i + 0.5)) / SAMPLES;
      const px = ax + dx * t;
      const py = ay + dy * t;
      for (let j = 0; j < width; j++) {
        const x = px + (j - REACH) * nx;
        const y = py + (j - REACH) * ny;
        const u = x | 0;
        const v = y | 0;
        const p = v * w + u;
        const a = lut[data[p]!]!;
        const b = lut[data[p + w]!]!;
        const top = a + (x - u) * (lut[data[p + 1]!]! - a);
        const bottom = b + (x - u) * (lut[data[p + w + 1]!]! - b);
        const value = top + (y - v) * (bottom - top);
        profiles[i * WIDTH + j] = value;
        mean[j] = mean[j]! + value / SAMPLES;
      }
    }

    const o = side * 4;
    if (blurred) {
      // Share paper brightness across sides. At the edge of a sheet
      // the background can blur all the way across the white ring.
      for (let j = REACH; j < width; j++) this.paper = Math.max(this.paper, mean[j]!);
      lines[o] = ax;
      lines[o + 1] = ay;
      lines[o + 2] = dx / len;
      lines[o + 3] = dy / len;
      return true;
    }
    // Locate a coherent dark-to-light step first. Then fit a straight line
    // to the centres of the rising gradients on the individual profiles.
    let peak = -1;
    let strength = 0;
    for (let j = 3; j < width - 3; j++) {
      const g = mean[j + 2]! - mean[j - 2]!;
      if (g > strength) {
        strength = g;
        peak = j;
      }
    }
    if (peak < 0) return false;
    let offset = 0;
    let slope = 0;
    let ss = 0;
    for (let i = 0; i < SAMPLES; i++) {
      const p = i * WIDTH;
      let sum = 0;
      let weighted = 0;
      for (let j = peak - 3; j < peak + 3; j++) {
        const g = Math.max(0, profiles[p + j + 1]! - profiles[p + j]!);
        sum += g;
        weighted += g * (j + 0.5 - REACH);
      }
      if (!(sum > 0.35 * strength)) return false;
      const s = (1 - 2 * margin) * ((i + 0.5) / SAMPLES - 0.5);
      const d = weighted / sum;
      offset += d;
      slope += s * d;
      ss += s * s;
    }
    offset /= SAMPLES;
    slope /= ss;
    lines[o] = ax + dx / 2 + nx * offset;
    lines[o + 1] = ay + dy / 2 + ny * offset;
    lines[o + 2] = dx + nx * slope;
    lines[o + 3] = dy + ny * slope;
    return true;
  }

  // The low ink threshold moves opposite edges equally outward. Remove
  // that common component, retaining the observed displacement of each
  // pair's centre. A pan must actually broaden at least one pair.
  private removeStretch(): boolean {
    const { lines, offsets } = this;
    if (this.paper < 0.1) return false;
    // At 20% ink coverage even a border much thinner than the blur
    // makes a step, before the data cells start affecting the ramp.
    const threshold = 0.8 * this.paper;
    let broad = 0;
    for (let side = 0; side < 4; side++) {
      const { mean, profiles } = this.samples[side]!;
      let j = WIDTH - 1;
      while (j > 0 && mean[j]! < threshold) j--;
      while (j > 0 && mean[j - 1]! >= threshold) j--;
      if (j < 4 || j > WIDTH - 4) return false;
      let support = 0;
      for (let i = 0; i < SAMPLES; i++) {
        const p = i * WIDTH + j;
        if (profiles[p + 3]! > threshold && profiles[p - 4]! < threshold) support++;
      }
      if (support < 12) return false;
      // A large, sharp square is not a motion-blurred smaller one.
      if (mean[j + 3]! - mean[j - 4]! < 0.6 * this.paper) broad |= 1 << side;
      offsets[side] = j - REACH - (mean[j]! - threshold) / (mean[j]! - mean[j - 1]!);
    }
    let widest = 0;
    for (let i = 0; i < 2; i++) {
      const stretch = (offsets[i]! + offsets[i + 2]!) / 2;
      if (!(stretch >= -1 && stretch <= 13)) return false;
      if (stretch >= 4 && (broad & (5 << i)) !== 5 << i) return false;
      widest = Math.max(widest, stretch);
      for (let s = i; s < 4; s += 2) {
        const d = offsets[s]! - stretch;
        if (Math.abs(d) > 8) return false;
        const p = s * 4;
        lines[p] = lines[p]! + d * lines[p + 3]!;
        lines[p + 1] = lines[p + 1]! - d * lines[p + 2]!;
      }
    }
    return widest >= 4;
  }
}
