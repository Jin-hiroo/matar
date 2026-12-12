/**
 * Detector steps 1–2 (ARCHITECTURE.md §4.1): optional 2 × 2 box decimation and
 * the AprilTag 3 adaptive threshold.
 *
 * - `decimate2x2`: full-resolution gray (W × H) → ⌊W/2⌋ × ⌊H/2⌋, each pixel the
 *   rounded mean of a 2 × 2 block. Decimated pixel p is centred on full-res
 *   (p + 0.5)·2 − 0.5 (pixel centres at integers, §2.4).
 * - `adaptiveThreshold`: 4 × 4 px tiles, each tile's min and max, extrema
 *   dilated over the 3 × 3 tile neighbourhood, threshold halfway between them
 *   in linear light.
 *   Pixels whose local max − min < `minContrast` are "unknown".
 *   A full tile's extrema are taken
 *   over its four 2 × 2 block means: that halves the noise in max − min, so
 *   flat paper with 2–4 DN sensor noise stays unknown instead of breaking into
 *   large random black clusters (each pixel is still compared with the
 *   threshold at full resolution). Real edges keep their extrema, since blocks
 *   lie wholly on each side of an edge. The labels are
 *   written into a padded buffer ((w + 2) × (h + 2), a 1-px WHITE frame) that
 *   the border follower then uses as its work image.
 *
 * The threshold follows the algorithm of AprilTag 3 (`threshold()` in
 * apriltag_quad_thresh.c, BSD-2-Clause, University of Michigan; Wang & Olson,
 * "AprilTag 2", IROS 2016), re-implemented here, not ported.
 *
 * Non-null assertions (`!`) are on typed-array reads whose indices are in range
 * by construction (loop bounds).
 */

/** Label of a pixel darker than its local threshold (border-following foreground). */
export const BLACK = 0;
/** Label of a pixel in a low-contrast neighbourhood: neither black nor white. */
export const UNKNOWN = 127;
/** Label of a pixel brighter than its local threshold. */
export const WHITE = 255;

/** Tile edge, px (AprilTag 3). */
export const TILE_PX = 4;

/** Writes the 2 × 2 box-averaged image of `src` (w × h) into `out` (⌊w/2⌋ × ⌊h/2⌋). */
export function decimate2x2(src: Uint8Array, w: number, h: number, out: Uint8Array): void {
  const sw = w >> 1;
  const sh = h >> 1;
  for (let y = 0; y < sh; y++) {
    let i = 2 * y * w;
    let o = y * sw;
    for (let x = 0; x < sw; x++, i += 2, o++) {
      out[o] = (src[i]! + src[i + 1]! + src[i + w]! + src[i + w + 1]! + 2) >> 2;
    }
  }
}

/** One row of tile extrema and a ring of three horizontally dilated rows. */
export function thresholdScratch(width: number) {
  const tw = Math.ceil(width / TILE_PX);
  return {
    tileMin: new Uint8Array(tw),
    tileMax: new Uint8Array(tw),
    dilMin: new Uint8Array(3 * tw),
    dilMax: new Uint8Array(3 * tw),
  };
}

/**
 * Default `whiteMarginDn` of `linearMidpointTable`: ≈ 6σ of 4 DN sensor noise.
 */
export const MIN_WHITE_MARGIN_DN = 24;

/**
 * Threshold table for `adaptiveThreshold`, entry `lo · 256 + hi` (lo ≤ hi):
 * the largest gray value v in [lo, hi] with `lut[v]` ≤ the midpoint of
 * `lut[lo]` and `lut[hi]` ("v > entry" = brighter than halfway in linear
 * light), but never closer to `hi` than `whiteMarginDn` unless the encoded
 * midpoint lo + ⌊(hi − lo) / 2⌋ already is: in dark, low-contrast tiles the
 * linear midpoint sits a few DN below paper, and noise on the white ring then
 * broke it up (4 DN noise on ink 10 / paper 50 lost a quarter of the tags).
 * `lut`: increasing, 256 entries (`linearizationLut`). With a linear LUT every
 * entry is the encoded midpoint, AprilTag's threshold.
 */
export function linearMidpointTable(
  lut: Float32Array,
  whiteMarginDn = MIN_WHITE_MARGIN_DN,
): Uint8Array {
  const t = new Uint8Array(256 * 256);
  for (let lo = 0; lo < 256; lo++) {
    // The midpoint never decreases as hi grows. Walk the LUT once per row.
    let a = lo;
    for (let hi = lo; hi < 256; hi++) {
      // relative slack for the LUT's float32 rounding (an absolute one swamps steep gammas)
      const m = ((lut[lo]! + lut[hi]!) / 2) * (1 + 1e-6);
      while (a < hi && lut[a + 1]! <= m) a++;
      const enc = lo + ((hi - lo) >> 1);
      t[lo * 256 + hi] = Math.min(a, Math.max(enc, hi - whiteMarginDn));
    }
  }
  return t;
}

/**
 * Labels every pixel of `img` (w × h, stride w) as BLACK, WHITE or UNKNOWN and
 * writes the labels into `out`, a padded (w + 2) × (h + 2) buffer whose 1-px
 * frame is set to WHITE. Pixel (x, y) goes to `out[(y + 1)·(w + 2) + x + 1]`.
 *
 * Full tiles use block means. Partial tiles at the image edges use pixels.
 *
 * Written branch-free in the per-pixel loops (min/max and the label are bit
 * tricks on int32): with sensor noise, data-dependent branches mispredict and
 * made this stage 2–4× slower.
 */
export function adaptiveThreshold(
  img: Uint8Array,
  w: number,
  h: number,
  minContrast: number,
  out: Uint8Array,
  s: ReturnType<typeof thresholdScratch>,
  midTable: Uint8Array,
): void {
  const tw = Math.ceil(w / TILE_PX);
  const th = Math.ceil(h / TILE_PX);
  const { tileMin, tileMax, dilMin, dilMax } = s;

  // Most of the paper is low contrast. Only overwrite tiles with a real edge.
  const stride = w + 2;
  out.fill(UNKNOWN, stride, (h + 1) * stride);
  out.fill(WHITE, 0, stride);
  out.fill(WHITE, (h + 1) * stride, (h + 2) * stride);
  for (let p = stride; p < (h + 1) * stride; p += stride) {
    out[p] = out[p + stride - 1] = WHITE;
  }

  // Read one tile row ahead so the vertical neighbourhood is complete.
  for (let ty = 0; ty <= th; ty++) {
    if (ty < th) {
      const y0 = ty * TILE_PX;
      const rows = h - y0 < TILE_PX ? h - y0 : TILE_PX;
      for (let tx = 0; tx < tw; tx++) {
        const x0 = tx * TILE_PX;
        const cols = w - x0 < TILE_PX ? w - x0 : TILE_PX;
        let lo = 255;
        let hi = 0;
        let d: number;
        if (rows === TILE_PX && cols === TILE_PX) {
          for (let r = 0; r < TILE_PX; r += 2) {
            const i = (y0 + r) * w + x0;
            let v = (img[i]! + img[i + 1]! + img[i + w]! + img[i + w + 1]! + 2) >> 2;
            d = v - lo;
            lo += d & (d >> 31);
            d = hi - v;
            hi -= d & (d >> 31);
            v = (img[i + 2]! + img[i + 3]! + img[i + w + 2]! + img[i + w + 3]! + 2) >> 2;
            d = v - lo;
            lo += d & (d >> 31);
            d = hi - v;
            hi -= d & (d >> 31);
          }
        } else {
          for (let r = 0; r < rows; r++) {
            let i = (y0 + r) * w + x0;
            for (let c = 0; c < cols; c++, i++) {
              const v = img[i]!;
              d = v - lo;
              lo += d & (d >> 31);
              d = hi - v;
              hi -= d & (d >> 31);
            }
          }
        }
        tileMin[tx] = lo;
        tileMax[tx] = hi;
      }

      const slot = (ty % 3) * tw;
      for (let tx = 0; tx < tw; tx++) {
        const a = tx > 0 ? tx - 1 : tx;
        const b = tx + 1 < tw ? tx + 1 : tx;
        dilMin[slot + tx] = Math.min(tileMin[a]!, tileMin[tx]!, tileMin[b]!);
        dilMax[slot + tx] = Math.max(tileMax[a]!, tileMax[tx]!, tileMax[b]!);
      }
    }
    if (ty === 0) continue;
    // Vertical dilation and labelling share a pass. Clamp at the first and last rows.
    const row = ((ty - 1) % 3) * tw;
    const up = ty > 1 ? ((ty - 2) % 3) * tw : row;
    const down = ty < th ? (ty % 3) * tw : row;
    const y = (ty - 1) * TILE_PX;
    const endY = Math.min(y + TILE_PX, h);
    for (let tx = 0; tx < tw; tx++) {
      const lo = Math.min(dilMin[up + tx]!, dilMin[row + tx]!, dilMin[down + tx]!);
      const hi = Math.max(dilMax[up + tx]!, dilMax[row + tx]!, dilMax[down + tx]!);
      if (hi - lo < minContrast) continue;
      const t = midTable[(lo << 8) | hi]!;
      const x = tx * TILE_PX;
      let i = y * w + x;
      let p = (y + 1) * stride + x + 1;
      // A negative difference becomes 255 (WHITE) in the byte buffer.
      for (let r = y; r < endY; r++, i += w, p += stride) {
        if (x + TILE_PX <= w) {
          out[p] = (t - img[i]!) >> 31;
          out[p + 1] = (t - img[i + 1]!) >> 31;
          out[p + 2] = (t - img[i + 2]!) >> 31;
          out[p + 3] = (t - img[i + 3]!) >> 31;
        } else {
          for (let c = 0; c < w - x; c++) out[p + c] = (t - img[i + c]!) >> 31;
        }
      }
    }
  }
}
