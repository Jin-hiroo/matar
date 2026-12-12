import { describe, expect, it } from 'vitest';
import { mulberry32, normalSampler } from '../synth/random.js';
import { BorderFollower } from './contours.js';
import { squareToQuad } from './homography.js';
import { QuadFitter } from './quad.js';
import {
  BLACK,
  UNKNOWN,
  WHITE,
  adaptiveThreshold,
  decimate2x2,
  linearMidpointTable,
  thresholdScratch,
} from './threshold.js';
import { linearizationLut } from './refine.js';

const midTable = linearMidpointTable(linearizationLut(2.2));

/** Binary picture from text ('#' = black) as a padded label buffer. */
function padded(rows: string[]): { img: Uint8Array; w: number; h: number } {
  const h = rows.length;
  const w = rows[0]!.length;
  const img = new Uint8Array((w + 2) * (h + 2)).fill(WHITE);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) if (rows[y]![x] === '#') img[(y + 1) * (w + 2) + x + 1] = BLACK;
  }
  return { img, w, h };
}

function outerBorders(rows: string[]): [number, number][][] {
  const { img, w, h } = padded(rows);
  const f = new BorderFollower(w, h);
  const res: [number, number][][] = [];
  f.run(img, 1, (xs, ys, n) => {
    const pts: [number, number][] = [];
    for (let i = 0; i < n; i++) pts.push([xs[i]!, ys[i]!]);
    res.push(pts);
  });
  return res;
}

describe('decimate2x2', () => {
  it('averages 2 × 2 blocks with rounding and drops an odd last row/column', () => {
    const src = Uint8Array.of(0, 1, 10, 20, 99, 2, 3, 30, 41, 99, 7, 7, 7, 7, 7);
    const out = new Uint8Array(2);
    decimate2x2(src, 5, 3, out);
    expect(Array.from(out)).toEqual([2, 25]); // (0+1+2+3+2)>>2, (10+20+30+41+2)>>2
  });
});

describe('adaptiveThreshold', () => {
  it('ignores flat paper and low contrast, preserving a noisy step only in nearby tiles', () => {
    const w = 16;
    const h = 16;
    const gauss = normalSampler(mulberry32(11));
    const img = new Uint8Array(w * h).map(() => Math.round(200 + 3 * gauss()));
    const out = new Uint8Array((w + 2) * (h + 2));
    const scratch = thresholdScratch(w);
    for (const contrast of [0, 5, 160]) {
      const step = img.map((v, i) => (i % w < 8 ? v - contrast : v));
      adaptiveThreshold(step, w, h, 15, out, scratch, midTable);
      for (let y = 0; y < h; y++) {
        const start = (y + 1) * (w + 2) + 1;
        const expected = new Uint8Array(w).fill(UNKNOWN);
        if (contrast === 160) expected.fill(BLACK, 4, 8).fill(WHITE, 8, 12);
        expect(out.subarray(start, start + w)).toEqual(expected);
      }
    }
  });

  it('writes a white frame around the labels and handles partial tiles', () => {
    const w = 7;
    const h = 5;
    const img = new Uint8Array(w * h).map((_, i) => (i % 2 ? 0 : 255));
    const out = new Uint8Array((w + 2) * (h + 2)).fill(1);
    adaptiveThreshold(img, w, h, 10, out, thresholdScratch(w), midTable);
    for (let x = 0; x < w + 2; x++) {
      expect(out[x]).toBe(WHITE);
      expect(out[(h + 1) * (w + 2) + x]).toBe(WHITE);
    }
    for (let y = 0; y < h + 2; y++) {
      expect(out[y * (w + 2)]).toBe(WHITE);
      expect(out[y * (w + 2) + w + 1]).toBe(WHITE);
    }
    expect(out[1 * (w + 2) + 1]).toBe(WHITE); // pixel (0, 0) = 255
    expect(out[1 * (w + 2) + 2]).toBe(BLACK); // pixel (1, 0) = 0
  });

  it('reuses the three-row neighbourhood across changes in width and partial last tiles', () => {
    const scratch = thresholdScratch(17);
    const out = new Uint8Array(19 * 25);
    for (const w of [17, 7, 15]) {
      const h = 23;
      const img = new Uint8Array(w * h);
      // A single dark pixel in the partial final row affects only the last
      // two tile rows. Move it to the top on the next call using the same buffers.
      for (const y of [h - 1, 0]) {
        img.fill(200);
        img[y * w + w - 1] = 0;
        adaptiveThreshold(img, w, h, 15, out, scratch, midTable);
        for (let r = 0; r < h; r++) {
          const near = Math.abs((r >> 2) - (y >> 2)) <= 1;
          expect(out[(r + 1) * (w + 2) + w]).toBe(r === y ? BLACK : near ? WHITE : UNKNOWN);
        }
      }
    }
  });

  it('linearMidpointTable: the encoded midpoint for gamma 1, halfway in linear light for 2.2', () => {
    const t1 = linearMidpointTable(linearizationLut(1));
    for (let lo = 0; lo < 256; lo += 7) {
      for (let hi = lo; hi < 256; hi += 5) expect(t1[lo * 256 + hi]).toBe(lo + ((hi - lo) >> 1));
    }
    const lut = linearizationLut(2.2);
    const t = linearMidpointTable(lut);
    expect(t[30 * 256 + 210]).toBe(154); // ink 30, paper 210: (30 + 210) / 2 = 120 encoded
    // dark and low-contrast: the linear midpoint (36) would sit 14 DN below paper; the
    // 24 DN white margin keeps the encoded midpoint (30) there
    expect(t[10 * 256 + 50]).toBe(30);
    expect(linearMidpointTable(lut, 0)[10 * 256 + 50]).toBe(36);
    // steep gammas: the slack is relative, so tiny linear values still split
    const steep = linearMidpointTable(linearizationLut(10), 0)[0 * 256 + 40]!;
    expect(steep).toBeLessThan(40);
    const t0 = linearMidpointTable(lut, 0);
    for (let lo = 0; lo < 256; lo += 3) {
      for (let hi = lo; hi < 256; hi += 3) {
        const v = t0[lo * 256 + hi]!;
        const m = (lut[lo]! + lut[hi]!) / 2;
        expect(v).toBeGreaterThanOrEqual(lo);
        expect(v).toBeLessThanOrEqual(hi);
        expect(lut[v]!).toBeLessThanOrEqual(m + 1e-6);
        if (v < hi) expect(lut[v + 1]!).toBeGreaterThan(m - 1e-6);
      }
    }
  });

  it('with the table, a blurred black bar stays black where the encoded midpoint loses it', () => {
    // ink 30 and paper 210 nearby; a bar blurred to 135 DN (linear 0.25, below the
    // linear midpoint 0.33 but above the encoded midpoint 120)
    const w = 12;
    const h = 8;
    const img = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) img[y * w + x] = x < 2 ? 30 : x === 5 || x === 6 ? 135 : 210;
    }
    const out = new Uint8Array((w + 2) * (h + 2));
    const sc = thresholdScratch(w);
    const at = (x: number, y: number) => out[(y + 1) * (w + 2) + x + 1];
    adaptiveThreshold(img, w, h, 15, out, sc, linearMidpointTable(linearizationLut(1)));
    expect(at(5, 4)).toBe(WHITE);
    adaptiveThreshold(img, w, h, 15, out, sc, midTable);
    expect(at(5, 4)).toBe(BLACK);
    expect(at(8, 4)).toBe(WHITE);
  });
});

describe('BorderFollower', () => {
  it('reports outer borders only, counter-clockwise, once each', () => {
    const borders = outerBorders([
      '..........',
      '.######...',
      '.#....#...',
      '.#.##.#...',
      '.#.##.#...',
      '.#....#...',
      '.######...',
      '..........',
      '.......##.',
      '..........',
    ]);
    // the ring's outer border, the 2 × 2 block inside its hole, and the small bar
    expect(borders.length).toBe(3);
    const [ring, block, bar] = borders;
    expect(ring!.length).toBe(20);
    expect(ring![0]).toEqual([1, 1]);
    expect(ring![1]).toEqual([1, 2]); // goes down first: counter-clockwise on screen
    expect(block).toEqual([
      [3, 3],
      [3, 4],
      [4, 4],
      [4, 3],
    ]);
    expect(bar).toEqual([
      [7, 8],
      [8, 8],
    ]);
  });

  it('skips borders touching the image edge', () => {
    expect(outerBorders(['##....', '##....', '......', '...##.', '...##.', '......']).length).toBe(
      1,
    );
  });

  it('follows 8-connected diagonals and single pixels', () => {
    const borders = outerBorders([
      '......',
      '.#....',
      '..#...',
      '...#..',
      '......',
      '....#.',
      '......',
    ]);
    expect(borders.length).toBe(1); // the diagonal; the isolated pixel records nothing
    expect(borders[0]).toEqual([
      [1, 1],
      [2, 2],
      [3, 3],
      [2, 2],
    ]);
  });
});

describe('QuadFitter', () => {
  /** Rasterises a convex polygon (pixel centres inside) as a padded label image. */
  function rasterise(poly: [number, number][], w: number, h: number) {
    const rows: string[] = [];
    for (let y = 0; y < h; y++) {
      let row = '';
      for (let x = 0; x < w; x++) {
        let inside = true;
        for (let i = 0; i < poly.length; i++) {
          const a = poly[i]!;
          const b = poly[(i + 1) % poly.length]!;
          if ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]) < 0) inside = false;
        }
        row += inside ? '#' : '.';
      }
      rows.push(row);
    }
    return padded(rows);
  }

  function fitAll(poly: [number, number][], w: number, h: number, decimate = 1): Float64Array[] {
    const { img } = rasterise(poly, w, h);
    const f = new BorderFollower(w, h);
    const fitter = new QuadFitter();
    const res: Float64Array[] = [];
    f.run(img, 8, (xs, ys, n) => {
      const out = new Float64Array(8);
      if (fitter.fit(xs, ys, n, { minPerimeterPx: 32, minSidePx: 8, decimate }, out)) res.push(out);
    });
    return res;
  }

  it('fits a rotated square, clockwise, within a pixel of its corners', () => {
    // clockwise on screen (y down)
    const poly: [number, number][] = [
      [20, 8],
      [52, 20],
      [40, 52],
      [8, 40],
    ];
    const quads = fitAll(poly, 64, 64);
    expect(quads.length).toBe(1);
    const q = quads[0]!;
    // find the corner nearest poly[0], then check the clockwise order
    const start = [0, 1, 2, 3].reduce((best, i) =>
      Math.hypot(q[2 * i]! - 20, q[2 * i + 1]! - 8) <
      Math.hypot(q[2 * best]! - 20, q[2 * best + 1]! - 8)
        ? i
        : best,
    );
    for (let i = 0; i < 4; i++) {
      const c = poly[i]!;
      const j = (start + i) & 3;
      expect(Math.hypot(q[2 * j]! - c[0], q[2 * j + 1]! - c[1])).toBeLessThan(1);
    }
  });

  it('maps decimated corners to full resolution with (p + 0.5)·2 − 0.5', () => {
    const poly: [number, number][] = [
      [10, 10],
      [40, 10],
      [40, 40],
      [10, 40],
    ];
    const one = fitAll(poly, 52, 52, 1)[0]!;
    const two = fitAll(poly, 52, 52, 2)[0]!;
    for (let i = 0; i < 8; i++) expect(two[i]).toBeCloseTo((one[i]! + 0.5) * 2 - 0.5, 9);
  });

  it('drops a mid-edge vertex left by far-point seeding (adjacent seed corners)', () => {
    // As in two tags missed in a D3 run: the contour starts near TR, the
    // farthest point from it is BL, and the farthest from BL is the adjacent BR.
    // Douglas–Peucker then splits the top edge at a 1 px bump mid-way.
    const ccw: [number, number][] = [
      [6, 0], // TL
      [0, 30], // BL
      [55, 30], // BR
      [40, 0], // TR
      [30, -1], // bump on the top edge
    ];
    const pts: [number, number][] = [];
    for (let i = 0; i < ccw.length; i++) {
      const a = ccw[i]!;
      const b = ccw[(i + 1) % ccw.length]!;
      const steps = Math.max(Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]));
      for (let s = 0; s < steps; s++) {
        pts.push([
          Math.round(a[0] + ((b[0] - a[0]) * s) / steps),
          Math.round(a[1] + ((b[1] - a[1]) * s) / steps),
        ]);
      }
    }
    const start = pts.findIndex((p) => p[0] === 37 && p[1] === 0);
    const order = [...pts.slice(start), ...pts.slice(0, start)];
    const xs = Int32Array.from(order, (p) => p[0]);
    const ys = Int32Array.from(order, (p) => p[1]);
    const out = new Float64Array(8);
    const fitter = new QuadFitter();
    const opts = { minPerimeterPx: 32, minSidePx: 8, decimate: 1 };
    expect(fitter.fit(xs, ys, order.length, opts, out)).toBe(true);
    // clockwise from TL: TL, TR, BR, BL (a seed for the edge refinement: within 2 px)
    const want = [6, 0, 40, 0, 55, 30, 0, 30];
    const tl = [0, 1, 2, 3].find((i) => Math.hypot(out[2 * i]! - 6, out[2 * i + 1]!) < 2)!;
    for (let i = 0; i < 4; i++) {
      const j = (tl + i) & 3;
      expect(
        Math.hypot(out[2 * j]! - want[2 * i]!, out[2 * j + 1]! - want[2 * i + 1]!),
      ).toBeLessThan(2);
    }
  });

  it('rejects triangles, pentagons, slivers and tiny squares', () => {
    expect(
      fitAll(
        [
          [10, 10],
          [50, 12],
          [30, 50],
        ],
        60,
        60,
      ),
    ).toEqual([]);
    expect(
      fitAll(
        [
          [30, 6],
          [54, 24],
          [44, 52],
          [16, 52],
          [6, 24],
        ],
        60,
        60,
      ),
    ).toEqual([]);
    expect(
      fitAll(
        [
          [5, 20],
          [55, 20],
          [55, 24],
          [5, 24],
        ],
        60,
        60,
      ),
    ).toEqual([]); // 4 px side
    expect(
      fitAll(
        [
          [20, 20],
          [26, 20],
          [26, 26],
          [20, 26],
        ],
        60,
        60,
      ),
    ).toEqual([]); // perimeter < 32
  });
});

describe('squareToQuad', () => {
  it('maps the unit square corners onto the quad', () => {
    const q = Float64Array.of(10, 12, 90, 5, 80, 70, 15, 60);
    const m = new Float64Array(9);
    expect(squareToQuad(q, m)).toBe(true);
    const uv = [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ];
    uv.forEach(([u, v], i) => {
      const z = m[6]! * u! + m[7]! * v! + 1;
      expect((m[0]! * u! + m[1]! * v! + m[2]!) / z).toBeCloseTo(q[2 * i]!, 9);
      expect((m[3]! * u! + m[4]! * v! + m[5]!) / z).toBeCloseTo(q[2 * i + 1]!, 9);
    });
  });

  it('rejects a degenerate quad', () => {
    expect(squareToQuad(Float64Array.of(0, 0, 1, 1, 2, 2, 3, 3), new Float64Array(9))).toBe(false);
  });
});
