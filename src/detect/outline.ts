/**
 * Guided quad search (§4.3). Sample strips across predicted sides in the
 * original gray image, in linear light as in §4.1. Four fitted lines give
 * clockwise corners in full-resolution px, starting at the predicted TL.
 * Non-null assertions index four sides or bounded sample buffers.
 */
import type { GrayImage } from '../types.js';
import { intersect, quadShapeOk } from './quad.js';
import { linearizationLut } from './refine.js';

const SAMPLES = 16;
const REACH = 10;
const WIDTH = REACH * 2 + 1;

export class Outline {
  readonly lut: Float32Array;
  private readonly lines = new Float64Array(16);
  private readonly profiles = new Float32Array(WIDTH * SAMPLES);
  private readonly mean = new Float32Array(WIDTH);

  constructor(gamma: number) {
    this.lut = linearizationLut(gamma);
  }

  find(image: GrayImage, predicted: Float64Array, corners: Float64Array): boolean {
    for (let i = 0; i < 4; i++) {
      if (!this.side(image, predicted, i)) return false;
    }
    for (let i = 0; i < 4; i++) {
      if (!intersect(this.lines, ((i + 3) & 3) * 4, i * 4, corners, i * 2)) return false;
    }
    return quadShapeOk(corners, 16);
  }

  private side(image: GrayImage, q: Float64Array, side: number): boolean {
    const { width: w, height: h, data } = image;
    const { lut, mean, profiles, lines } = this;
    const ax = q[2 * side]!;
    const ay = q[2 * side + 1]!;
    const dx = q[(2 * side + 2) & 7]! - ax;
    const dy = q[(2 * side + 3) & 7]! - ay;
    const len = Math.hypot(dx, dy);
    if (!(len >= 20)) return false;
    const nx = dy / len;
    const ny = -dx / len;
    const margin = Math.min(0.2, 6 / len);
    mean.fill(0);
    for (let i = 0; i < SAMPLES; i++) {
      const t = margin + ((1 - 2 * margin) * (i + 0.5)) / SAMPLES;
      const px = ax + dx * t;
      const py = ay + dy * t;
      if (
        px < Math.abs(nx) * REACH ||
        px >= w - 1 - Math.abs(nx) * REACH ||
        py < Math.abs(ny) * REACH ||
        py >= h - 1 - Math.abs(ny) * REACH
      )
        return false;
      for (let j = 0; j < WIDTH; j++) {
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

    // Locate a coherent dark-to-light step first. Then fit a straight line
    // to the centres of the rising gradients on the individual profiles.
    let peak = -1;
    let strength = 0;
    for (let j = 3; j < WIDTH - 3; j++) {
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
    const o = side * 4;
    lines[o] = ax + dx / 2 + nx * offset;
    lines[o + 1] = ay + dy / 2 + ny * offset;
    lines[o + 2] = dx + nx * slope;
    lines[o + 3] = dy + ny * slope;
    return true;
  }
}
