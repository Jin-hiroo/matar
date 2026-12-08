/**
 * Rolling-shutter self-calibration and correction (ARCHITECTURE.md §5.7).
 *
 * A phone camera reads its rows out one after another over the readout time
 * T (10–33 ms), so a moving board comes out skewed. A homography takes the
 * skew up, the outline of the paper still fits, and the pose pays for it with
 * the camera position: content above the paper slides while the phone moves.
 *
 * Model: a corner at image coordinate a along the readout axis is captured
 * T · (a − a_ref) / size after the corners' centroid (a_ref). Moving at
 * v px/ms it was at c − v · that when the centroid was read. The axis and the
 * sign depend on the sensor and on how the phone is held, so there is one T
 * per image axis, `readoutMs` = (Tx, Ty), signed (+ = read out towards +x / +y);
 * the one the sensor doesn't have comes out near 0.
 *
 * - `correct` (before the pose): the tags' motion since the previous frame as
 *   an affine field fitted to the corners of tags seen in both (≥ 2 tags; one
 *   tag: its mean shift), so tags new in this frame get a velocity too; every
 *   corner is moved to the centroid's instant with the current estimate.
 *   Frames with no usable previous frame are passed through as they are and
 *   teach nothing: none `minDtMs`–`maxDtMs` before, no tag in both, shifts
 *   that don't fit an affine field (a cut to another view, a wrong timestamp
 *   that makes a small step look fast), or a correction beyond
 *   `maxMoveShare`. A previous frame up to `maxGapMs` before still gives a
 *   speed (`speedPxS`, for `skewPx`), though no velocities to correct with.
 * - `add` (after the pose, fitted to the corrected corners): the residuals as
 *   a function of the readout are r(T) = r + D (T − T̂), D's two columns the
 *   corners' velocities times their readout positions (px per ms of readout).
 *   The pose would refit, and so would the focal length (a wrong one leaves
 *   its own residuals on tilted views, and the skew of a moving frame looks
 *   like another focal length: ±10–20 % at 600–1200 px/s), so only the part of
 *   D outside the column space of J = ∂r/∂(pose, ln f) counts:
 *   A = Dᵀ P D, g = Dᵀ P r with P = I − J (JᵀJ)⁻¹ Jᵀ (corners weighted like the
 *   pose's Huber loss). Over frames ΣA · T = Σ (A T̂ − g); a ridge keeps T at 0
 *   until the frames have said enough, and the sums are scaled down to
 *   INFO_CAP before each addition so that newer frames can overrule older
 *   ones. A frame holding still adds nothing (D ≈ 0); a fast one adds most.
 *
 * Inputs: detections' corners in px (pixel centres at integers), frame
 * timestamps in ms, the pose as `boardFromCamera` (GL, mm, column-major;
 * `cameraFromBoard` CV inside, R row-major), board corners in mm. Sums are in
 * px² / ms² at a long side of 1280 px (other sizes are scaled to it).
 *
 * Simulated (tests/synthetic/pose-shutter.test.ts: the demo board, hand-held
 * motion, 0.2 px corner noise): a 20 ms readout is found within 2 ms after a
 * few seconds of movement, along either axis and with either sign, also with
 * the focal length 15 % off; with a global shutter it stays within 1.5 ms of
 * 0. The demo cube's top is then 0.4 px off the frame instead of 1.4 px moved
 * slightly (median 220 px/s) and 0.9 px instead of 5.1 px moved quickly
 * (median 800 px/s). Content on the paper far from the centroid pays for it:
 * the tags' centres 3.1 px instead of 0.9 px in the quick move (one pose is
 * right for one instant; ARCHITECTURE.md §5.7).
 *
 * `skewPx` says how far a frame's corners may still be off across the frame:
 * its speed times what isn't known of the readout (30 ms before anything is
 * measured) or isn't taken out (a quarter of it). The focal self-calibration
 * takes only frames where that is small (§5.5). The speed is the RMS of the
 * fitted field over the corners of the tags in both frames: a turn about the
 * view axis or an approach moves the corners with no mean shift, and the
 * corners' noise stays out of it.
 *
 * Hot path: scratch arrays and the corrected detections are reused; the
 * detections returned by `correct` are valid until the next call.
 *
 * Non-null assertions (`!`) are on typed-array and scratch reads with indices
 * below the sizes set a few lines above, in range by construction.
 */
import { choleskyFactor, choleskySolve } from '../math/cholesky.js';
import type {
  Board,
  BoardPose,
  CameraIntrinsics,
  Mat3,
  ShutterEstimator,
  TagDetection,
  Vec2,
} from '../types.js';
import { boardCorners } from './estimate.js';
import { cameraFromBoardCv } from './frames.js';

/** Tuning of `createShutterEstimator`. */
export interface ShutterOptions {
  /** no motion from frames closer together or further apart than this, ms */
  minDtMs: number;
  maxDtMs: number;
  /**
   * a previous frame further back than `maxDtMs`, up to this, still gives a
   * speed over the gap (`speedPxS`, `skewPx`), but nothing is corrected, ms
   */
  maxGapMs: number;
  /**
   * the corners' shifts must fit the affine field within this RMS, or the two
   * frames aren't one smooth motion: px at a long side of 1280, plus this
   * share of the mean shift (the field of a turning camera isn't affine)
   */
  maxFieldRmsPx: number;
  maxFieldRmsShare: number;
  /** no corner is moved further than this share of the long side (64 px at 1280) */
  maxMoveShare: number;
  /** fewest tags (used by the pose and seen in the previous frame) for a frame to count */
  minTags: number;
  /** a pose fitting worse than this doesn't count, px at a long side of 1280 */
  maxRmsPx: number;
  /** Huber threshold of the corner weights, px (the pose refinement's) */
  huberPx: number;
  /** ridge on the readout: the information below which it stays near 0, px²/ms² */
  ridge: number;
  /** the sums are scaled down to this much information before a frame is added, px²/ms² */
  infoCap: number;
  /** |readout| limit per axis, ms (a frame at 25 fps takes 40 ms) */
  maxReadoutMs: number;
  /** `skewPx`: what the readout may be before anything is measured, ms */
  unknownMs: number;
  /** `skewPx`: the share of a measured readout the correction leaves (the velocity is a backward difference) */
  leftShare: number;
}

export const SHUTTER_DEFAULTS: ShutterOptions = {
  minDtMs: 4,
  maxDtMs: 150,
  maxGapMs: 1000,
  maxFieldRmsPx: 1.5,
  maxFieldRmsShare: 0.1,
  maxMoveShare: 0.05,
  minTags: 4,
  maxRmsPx: 3,
  huberPx: 1.5,
  ridge: 0.05,
  infoCap: 30,
  maxReadoutMs: 40,
  unknownMs: 30,
  leftShare: 0.25,
};

/** Creates a shutter estimator (`ShutterEstimator`, src/types.ts). */
export function createShutterEstimator(options: Partial<ShutterOptions> = {}): ShutterEstimator {
  return new AffineShutterEstimator({ ...SHUTTER_DEFAULTS, ...options });
}

/** pose (6) and ln f */
const NP = 7;
/** long side the sums are scaled to, px */
const REF_SIDE = 1280;
/** relative ridge on the scaled normal matrix (it is singular for a view straight down: f and the distance) */
const NORMAL_RIDGE = 1e-8;

class AffineShutterEstimator implements ShutterEstimator {
  private t: Vec2 = [0, 0];
  private speed: number | null = null;
  /** ΣA (xx, xy, yy) and Σ(A T̂ − g) */
  private readonly sumA = new Float64Array(3);
  private readonly sumB = new Float64Array(2);

  /** raw corners of the previous frame by tag ID, and of this one being built */
  private prev = new Map<number, Float64Array>();
  private next = new Map<number, Float64Array>();
  private readonly pool: Float64Array[] = [];
  private prevT = NaN;

  /** this frame, for `add`: whether there is motion, its detections and their corrected copies */
  private moving = false;
  private dets: readonly TagDetection[] = [];
  private fixed: readonly TagDetection[] = [];
  /** corrected detections, reused: `objs` grows with the most tags seen, `out` is what `correct` returns */
  private readonly objs: TagDetection[] = [];
  private readonly out: TagDetection[] = [];
  /** per detection: seen in the previous frame */
  private matched = new Uint8Array(0);
  /** per corner: velocity × readout position, px per ms of readout along x and along y: [dxu, dxv, dyu, dyv] */
  private d = new Float64Array(0);

  private readonly r = new Float64Array(9) as Mat3;
  private readonly tr = new Float64Array(3);
  private readonly n = new Float64Array(NP * NP);
  private readonly jdx = new Float64Array(NP);
  private readonly jdy = new Float64Array(NP);
  private readonly jr = new Float64Array(NP);
  private readonly sx = new Float64Array(NP);
  private readonly sy = new Float64Array(NP);
  private readonly sr = new Float64Array(NP);
  private readonly ju = new Float64Array(NP);
  private readonly jv = new Float64Array(NP);
  private readonly n3 = new Float64Array(9);
  private readonly rhsU = new Float64Array(3);
  private readonly rhsV = new Float64Array(3);

  constructor(private readonly o: ShutterOptions) {}

  get readoutMs(): Vec2 {
    return [this.t[0], this.t[1]];
  }

  get speedPxS(): number | null {
    return this.speed;
  }

  /**
   * The speed times the readout's uncertainty: `unknownMs` shrinking with the
   * information on the less measured axis as a ridge estimate's deviation
   * does, and never under `leftShare` of the readout in use.
   */
  get skewPx(): number | null {
    if (this.speed === null) return null;
    const o = this.o;
    const info = Math.min(this.sumA[0]!, this.sumA[2]!);
    const unsure = o.unknownMs / Math.sqrt(1 + info / o.ridge);
    const left = o.leftShare * Math.hypot(this.t[0], this.t[1]);
    return (this.speed / 1000) * Math.max(unsure, left);
  }

  reset(): void {
    this.t = [0, 0];
    this.sumA.fill(0);
    this.sumB.fill(0);
    this.restart();
  }

  restart(): void {
    this.speed = null;
    for (const c of this.prev.values()) this.pool.push(c);
    this.prev.clear();
    this.prevT = NaN;
    this.moving = false;
    this.dets = [];
    this.fixed = [];
  }

  correct(
    detections: readonly TagDetection[],
    timestampMs: number,
    width: number,
    height: number,
  ): readonly TagDetection[] {
    const nDet = detections.length;
    const o = this.o;
    const dt = timestampMs - this.prevT;
    const sized = width > 0 && height > 0;
    // a previous frame to take velocities from, or (further back) only a speed
    const timed = sized && dt >= o.minDtMs && dt <= o.maxDtMs;
    const known = timed || (sized && dt > o.maxDtMs && dt <= o.maxGapMs);
    if (this.matched.length < nDet) {
      this.matched = new Uint8Array(2 * nDet);
      this.d = new Float64Array(32 * nDet);
    }

    // the corners' centroid; remember this frame's corners for the next one
    let cu = 0;
    let cv = 0;
    for (let i = 0; i < nDet; i++) {
      const det = detections[i]!;
      const old = this.next.get(det.id);
      const keep = old ?? this.pool.pop() ?? new Float64Array(8);
      for (let c = 0; c < 4; c++) {
        const [u, v] = det.corners[c]!;
        keep[2 * c] = u;
        keep[2 * c + 1] = v;
        cu += u;
        cv += v;
      }
      this.next.set(det.id, keep);
    }
    cu /= Math.max(4 * nDet, 1);
    cv /= Math.max(4 * nDet, 1);

    // the shift since the previous frame as an affine field over the tags in both:
    // Δ = a + B (p − centroid) / side, least squares
    const side = Math.max(width, height);
    const { n3, rhsU, rhsV } = this;
    n3.fill(0);
    rhsU.fill(0);
    rhsV.fill(0);
    let nMatched = 0;
    let shift2 = 0;
    if (known) {
      for (let i = 0; i < nDet; i++) {
        const det = detections[i]!;
        const before = this.prev.get(det.id);
        this.matched[i] = before ? 1 : 0;
        if (!before) continue;
        nMatched++;
        for (let c = 0; c < 4; c++) {
          const [u, v] = det.corners[c]!;
          const x = (u - cu) / side;
          const y = (v - cv) / side;
          const du = u - before[2 * c]!;
          const dv = v - before[2 * c + 1]!;
          n3[0] = n3[0]! + 1;
          n3[1] = n3[1]! + x;
          n3[2] = n3[2]! + y;
          n3[4] = n3[4]! + x * x;
          n3[5] = n3[5]! + x * y;
          n3[8] = n3[8]! + y * y;
          rhsU[0] = rhsU[0]! + du;
          rhsU[1] = rhsU[1]! + x * du;
          rhsU[2] = rhsU[2]! + y * du;
          rhsV[0] = rhsV[0]! + dv;
          rhsV[1] = rhsV[1]! + x * dv;
          rhsV[2] = rhsV[2]! + y * dv;
          shift2 += du * du + dv * dv;
        }
      }
    }
    for (const c of this.prev.values()) this.pool.push(c);
    this.prev.clear();
    [this.prev, this.next] = [this.next, this.prev];
    this.prevT = timestampMs;
    this.dets = detections;
    this.fixed = detections;
    this.moving = false;
    this.speed = null;
    if (nMatched === 0) return detections;

    // [a0, a1, a2] for Δu and [b0, b1, b2] for Δv
    const m = 4 * nMatched;
    const meanU = rhsU[0]! / m;
    const meanV = rhsV[0]! / m;
    let a0 = meanU;
    let a1 = 0;
    let a2 = 0;
    let b0 = meanV;
    let b1 = 0;
    let b2 = 0;
    if (nMatched >= 2) {
      n3[3] = n3[1]!;
      n3[6] = n3[2]!;
      n3[7] = n3[5]!;
      if (choleskyFactor(n3, 3)) {
        choleskySolve(n3, 3, rhsU, this.sx);
        choleskySolve(n3, 3, rhsV, this.sy);
        [a0, a1, a2] = [this.sx[0]!, this.sx[1]!, this.sx[2]!];
        [b0, b1, b2] = [this.sy[0]!, this.sy[1]!, this.sy[2]!];
      }
    }
    // the field's share of the shifts (least squares: solution · right-hand side) and what it leaves
    const fitted =
      a0 * rhsU[0]! +
      a1 * rhsU[1]! +
      a2 * rhsU[2]! +
      (b0 * rhsV[0]! + b1 * rhsV[1]! + b2 * rhsV[2]!);
    const left = shift2 - fitted;
    const mean = Math.hypot(meanU, meanV);
    const scale = REF_SIDE / side;
    const limit = o.maxFieldRmsPx / scale + o.maxFieldRmsShare * mean;
    if (!(left <= m * limit * limit)) return detections; // not one smooth motion
    // how fast the corners moved: the field's RMS over them (see the header)
    const speed = (Math.sqrt(Math.max(fitted, 0) / m) / dt) * 1000;
    if (!timed) {
      this.speed = speed; // over a gap: nothing to correct with
      return detections;
    }

    const [tx, ty] = this.t;
    const d = this.d;
    // the largest move this readout would make: the field at the frame's corners
    const reach = (Math.abs(tx) + Math.abs(ty)) / 2 / dt;
    const far = mean + (Math.hypot(a1, b1) * width + Math.hypot(a2, b2) * height) / (2 * side);
    if (!(reach * far <= o.maxMoveShare * side)) return detections;
    this.speed = speed;
    this.moving = true;
    this.fixed = this.out;
    for (let i = 0; i < nDet; i++) {
      const det = detections[i]!;
      const fix = (this.objs[i] ??= {
        id: 0,
        corners: [
          [0, 0],
          [0, 0],
          [0, 0],
          [0, 0],
        ],
        hammingBits: 0,
        margin: 0,
      });
      this.out[i] = fix;
      fix.id = det.id;
      fix.hammingBits = det.hammingBits;
      fix.margin = det.margin;
      for (let c = 0; c < 4; c++) {
        const [u, v] = det.corners[c]!;
        const x = (u - cu) / side;
        const y = (v - cv) / side;
        // velocity, px/ms
        const vu = (a0 + a1 * x + a2 * y) / dt;
        const vv = (b0 + b1 * x + b2 * y) / dt;
        const px = (u - cu) / width;
        const py = (v - cv) / height;
        const o = 16 * i + 4 * c;
        d[o] = vu * px;
        d[o + 1] = vv * px;
        d[o + 2] = vu * py;
        d[o + 3] = vv * py;
        const lag = tx * px + ty * py;
        const p = fix.corners[c]!;
        p[0] = u - vu * lag;
        p[1] = v - vv * lag;
      }
    }
    this.out.length = nDet;
    return this.out;
  }

  add(pose: BoardPose, board: Board, k: CameraIntrinsics): void {
    if (!this.moving) return;
    const o = this.o;
    const scale = REF_SIDE / Math.max(k.width, k.height);
    if (!(pose.rmsErrPx * scale <= o.maxRmsPx)) return;
    const corners = boardCorners(board);
    const used = pose.usedTagIds;
    const { r, tr, n, jdx, jdy, jr, ju, jv, d } = this;
    cameraFromBoardCv(pose.boardFromCamera, r, tr);
    n.fill(0);
    jdx.fill(0);
    jdy.fill(0);
    jr.fill(0);
    let dxx = 0;
    let dxy = 0;
    let dyy = 0;
    let dxr = 0;
    let dyr = 0;
    let tags = 0;
    for (let i = 0; i < this.dets.length; i++) {
      const det = this.fixed[i];
      if (!det || !this.matched[i] || !used.includes(det.id)) continue;
      const bc = corners.get(det.id);
      if (!bc) continue;
      tags++;
      for (let c = 0; c < 4; c++) {
        const x = bc[2 * c]!;
        const z = bc[2 * c + 1]!;
        const Px = r[0]! * x + r[2]! * z;
        const Py = r[3]! * x + r[5]! * z;
        const Pz = r[6]! * x + r[8]! * z;
        const Z = Pz + tr[2]!;
        if (!(Z > 1e-9)) return;
        const iz = 1 / Z;
        const xn = (Px + tr[0]!) * iz;
        const yn = (Py + tr[1]!) * iz;
        const p = det.corners[c]!;
        const ru = k.fx * xn + k.cx - p[0];
        const rv = k.fy * yn + k.cy - p[1];
        const e = Math.hypot(ru, rv) * scale;
        const w = e <= o.huberPx ? 1 : o.huberPx / e;
        // as in refine.ts: ∂u/∂X = (fx/Z)(1, 0, −X/Z), ∂v/∂X = (fy/Z)(0, 1, −Y/Z), ∂X/∂ω = −[P]×
        const ux = k.fx * iz;
        const uz = -k.fx * xn * iz;
        const vy = k.fy * iz;
        const vz = -k.fy * yn * iz;
        ju[0] = uz * Py;
        ju[1] = ux * Pz - uz * Px;
        ju[2] = -ux * Py;
        ju[3] = ux;
        ju[4] = 0;
        ju[5] = uz;
        ju[6] = k.fx * xn; // ∂u/∂ ln f
        jv[0] = -vy * Pz + vz * Py;
        jv[1] = -vz * Px;
        jv[2] = vy * Px;
        jv[3] = 0;
        jv[4] = vy;
        jv[5] = vz;
        jv[6] = k.fy * yn;
        const q = 16 * i + 4 * c;
        const dxu = d[q]!;
        const dxv = d[q + 1]!;
        const dyu = d[q + 2]!;
        const dyv = d[q + 3]!;
        dxx += w * (dxu * dxu + dxv * dxv);
        dxy += w * (dxu * dyu + dxv * dyv);
        dyy += w * (dyu * dyu + dyv * dyv);
        dxr += w * (dxu * ru + dxv * rv);
        dyr += w * (dyu * ru + dyv * rv);
        for (let a = 0; a < NP; a++) {
          const wa = w * ju[a]!;
          const wb = w * jv[a]!;
          jdx[a] = jdx[a]! + wa * dxu + wb * dxv;
          jdy[a] = jdy[a]! + wa * dyu + wb * dyv;
          jr[a] = jr[a]! + wa * ru + wb * rv;
          for (let b = a; b < NP; b++) n[a * NP + b] = n[a * NP + b]! + wa * ju[b]! + wb * jv[b]!;
        }
      }
    }
    if (tags < o.minTags) return;

    // scale the columns to a unit diagonal (rad, mm and ln f differ by orders of magnitude)
    const s = this.sr;
    for (let a = 0; a < NP; a++) {
      const v = n[a * NP + a]!;
      if (!(v > 0)) return;
      s[a] = 1 / Math.sqrt(v);
    }
    for (let a = 0; a < NP; a++) {
      for (let b = a; b < NP; b++) {
        const v = n[a * NP + b]! * s[a]! * s[b]!;
        n[a * NP + b] = v;
        n[b * NP + a] = v;
      }
      n[a * NP + a] = 1 + NORMAL_RIDGE;
      jdx[a] = jdx[a]! * s[a]!;
      jdy[a] = jdy[a]! * s[a]!;
      jr[a] = jr[a]! * s[a]!;
    }
    if (!choleskyFactor(n, NP)) return;
    choleskySolve(n, NP, jdx, this.sx);
    choleskySolve(n, NP, jdy, this.sy);
    let axx = dxx;
    let axy = dxy;
    let ayy = dyy;
    let gx = dxr;
    let gy = dyr;
    for (let a = 0; a < NP; a++) {
      axx -= jdx[a]! * this.sx[a]!;
      axy -= jdx[a]! * this.sy[a]!;
      ayy -= jdy[a]! * this.sy[a]!;
      gx -= jr[a]! * this.sx[a]!;
      gy -= jr[a]! * this.sy[a]!;
    }
    const s2 = scale * scale;
    axx = Math.max(axx, 0) * s2;
    ayy = Math.max(ayy, 0) * s2;
    const lim = Math.sqrt(axx * ayy);
    axy = Math.min(lim, Math.max(-lim, axy * s2));
    gx *= s2;
    gy *= s2;
    if (!Number.isFinite(axx + ayy + axy + gx + gy)) return;

    const sumA = this.sumA;
    const sumB = this.sumB;
    const info = sumA[0]! + sumA[2]!;
    if (info > o.infoCap) {
      const f = o.infoCap / info;
      sumA[0] = sumA[0]! * f;
      sumA[1] = sumA[1]! * f;
      sumA[2] = sumA[2]! * f;
      sumB[0] = sumB[0]! * f;
      sumB[1] = sumB[1]! * f;
    }
    const [tx, ty] = this.t;
    sumA[0] = sumA[0]! + axx;
    sumA[1] = sumA[1]! + axy;
    sumA[2] = sumA[2]! + ayy;
    sumB[0] = sumB[0]! + axx * tx + axy * ty - gx;
    sumB[1] = sumB[1]! + axy * tx + ayy * ty - gy;

    const a = sumA[0]! + o.ridge;
    const b = sumA[1]!;
    const c = sumA[2]! + o.ridge;
    const det = a * c - b * b;
    if (!(det > 0)) return;
    const max = o.maxReadoutMs;
    this.t = [
      Math.min(max, Math.max(-max, (c * sumB[0]! - b * sumB[1]!) / det)),
      Math.min(max, Math.max(-max, (a * sumB[1]! - b * sumB[0]!) / det)),
    ];
  }
}
