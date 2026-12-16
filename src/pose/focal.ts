/**
 * Focal-length self-calibration (ARCHITECTURE.md §5.5), worker-side state:
 * closed form over keyframes plus the spread of per-keyframe solves, no bundle.
 *
 * Model: square pixels, principal point (cx, cy) known (the intrinsics in use),
 * no skew or distortion; only f = fx = fy is estimated.
 *
 * Closed form (Zhang 2000 constraints with ω = diag(w, w, 1); RESEARCH.md
 * §2.5). Per keyframe, H = DLT homography (Hartley-normalised, §5.2) from board
 * (x, z) mm to centred, scaled pixels ((u − cx)/L, (v − cy)/L), L = the long
 * side. With H ∝ diag(f/L, f/L, 1)·[r₁ r₂ t] and w = (L/f)², the orthogonality
 * and equal norm of r₁, r₂ give, in terms of H's columns h₁ = (h₁₁, h₂₁, h₃₁),
 * h₂ = (h₁₂, h₂₂, h₃₂):
 *   w·(h₁₁h₁₂ + h₂₁h₂₂) + h₃₁h₃₂ = 0
 *   w·(h₁₁² + h₂₁² − h₁₂² − h₂₂²) + (h₃₁² − h₃₂²) = 0
 * i.e. a·w + b = 0 twice. Least squares over all keyframes: w = −Σab / Σa²,
 * f = L/√w (w ≤ 0 rejected). The board origin only changes h₃, so it doesn't
 * enter. To weight keyframes alike, each H is scaled so its first two columns
 * have unit ω-norm on average under the prior w₀.
 *
 * Uncertainty: each keyframe solved alone gives fᵢ; the deviation of the
 * estimate is std(fᵢ)/√N, % of f.
 *
 * Rules (§5.5 steps 2, 5, 6): keyframes need ≥ 6 inlier tags, RMS < 1 px or
 * < 1 mm on the paper, tilt ≥ 20° (optical axis vs board normal) and a
 * viewing direction (optical axis) ≥ 10° from every kept keyframe of the same
 * board; at most 20 (the least tilted is dropped). Accept at ≥ 3 keyframes of
 * one board (and all keyframes in the fit), deviation < 1 %,
 * f ∈ [0.7, 1.4] × the reference (prior) f. Once accepted, refine while the
 * deviation ≥ 0.3 %, at most 2 % per update. Jumps: 5 consecutive
 * keyframe-quality frames each > 10 % from the f in use restart the
 * calibration from their median.
 *
 * Deviations from §5.5, each measured in tests/synthetic/pose-focal.test.ts:
 * 1. "RMS < 1 px" is the RMS of the frame's own homography fit, not
 *    `pose.rmsErrPx` (see `add`). In mm, it is that RMS over the corners'
 *    image scale (`pxPerMm`): up close a pixel is less paper, and on a phone
 *    at 291 mm and 47–54° tilt no frame had a fit under 1 px (1.1–1.5 px,
 *    ≈ 0.5–0.75 mm; DEVICE-TESTS.md, 2026-10-23).
 * 2. Refinement stops at deviation < 0.3 % only with ≥ 10 keyframes: with 3
 *    the spread has 2 degrees of freedom, < 0.3 % happens by chance, and 20
 *    views end no better than 3 (max error 0.29 % vs 0.19 %).
 * 3. A jump also needs its 5 frames to agree within 5 % of their median (no
 *    restart on scattered garbage); after it the median is the new reference
 *    for the [0.7, 1.4] window ("start again from the latest estimate"), and
 *    the jump frames seed the new keyframe set.
 * 4. Jumps run in every state (§5.5 has them from an accepted f only); unless
 *    it is accepted, inside the [0.7, 1.4] window, and the frames are
 *    keyframes as well. The viewing-direction rule needs the phone moved
 *    round the board, which nobody is told to do: on a phone held at one
 *    angle the 68° prior stayed in use 20 % short, err 3.4 px against 0.64 px
 *    (DEVICE-TESTS.md, 2026-10-23). Five frames from one direction fix most of
 *    that, and the keyframes refine it as usual. After a jump, before it is
 *    accepted, a lens switch back jumps again too.
 * 5. Several boards (§6.5): a viewing direction is in its board's frame, and
 *    boards lie at any angle to each other, so directions are only compared
 *    within one board (`sameBoard`): one camera pose over three boards turned
 *    by 0, 90 and 180° gives three directions that look 90° apart but are one
 *    view. For the same reason acceptance counts the keyframes of the board
 *    with the most; with one board this is the rule above.
 * `source: 'provided'` starts accepted, so it is only refined (2 % steps).
 *
 * Non-null assertions (`!`) are on scratch typed-array reads with indices below
 * the sizes ensured before use, in range by construction.
 */
import { sameBoard } from '../board/boards.js';
import { homographyDlt } from '../math/homography.js';
import type {
  Board,
  BoardPose,
  CameraIntrinsics,
  FocalEstimate,
  FocalEstimator,
  FocalSource,
  Mat3,
  Mat4,
  TagDetection,
} from '../types.js';
import { boardCorners } from './estimate.js';

/** Tuning of `createFocalEstimator`; the defaults are ARCHITECTURE.md §5.5's values. */
export interface FocalEstimatorOptions {
  minTags: number;
  /** keyframe quality: RMS of the frame's homography fit, px … */
  maxFitRmsPx: number;
  /** … or that RMS on the paper, mm (a frame passes on either) */
  maxFitRmsMm: number;
  minTiltDeg: number;
  /** minimum angle between keyframe viewing directions, degrees */
  minSeparationDeg: number;
  maxKeyframes: number;
  minKeyframes: number;
  /** accept below this deviation, % */
  acceptStdDevPct: number;
  /** stop refining below this deviation, %, once there are at least `minKeyframesDone` keyframes */
  doneStdDevPct: number;
  minKeyframesDone: number;
  /** plausible range, × the reference f */
  minRatio: number;
  maxRatio: number;
  /** once accepted, max change per update, fraction */
  maxStep: number;
  /** jump rule: this many consecutive frames each this far off (fraction) */
  jumpFrames: number;
  jumpRatio: number;
  /** jump frames must agree within this fraction of their median */
  jumpAgreement: number;
}

export const FOCAL_DEFAULTS: FocalEstimatorOptions = {
  minTags: 6,
  maxFitRmsPx: 1,
  maxFitRmsMm: 1,
  minTiltDeg: 20,
  minSeparationDeg: 10,
  maxKeyframes: 20,
  minKeyframes: 3,
  acceptStdDevPct: 1,
  doneStdDevPct: 0.3,
  minKeyframesDone: 10,
  minRatio: 0.7,
  maxRatio: 1.4,
  maxStep: 0.02,
  jumpFrames: 5,
  jumpRatio: 0.1,
  jumpAgreement: 0.05,
};

const DEG = Math.PI / 180;

/**
 * The two constraint rows (a₁, b₁, a₂, b₂) of a homography H (row-major, board
 * mm → centred pixels / L), scaled for the prior w₀ = (L/f₀)². Returns false if
 * H is degenerate.
 */
export function focalConstraints(h: Mat3, w0: number, out: Float64Array): boolean {
  const h11 = h[0]!, h12 = h[1]!, h21 = h[3]!, h22 = h[4]!, h31 = h[6]!, h32 = h[7]!; // prettier-ignore
  const s2 = (w0 * (h11 * h11 + h21 * h21 + h12 * h12 + h22 * h22) + h31 * h31 + h32 * h32) / 2;
  if (!(s2 > 0) || !Number.isFinite(s2)) return false;
  out[0] = (h11 * h12 + h21 * h22) / s2;
  out[1] = (h31 * h32) / s2;
  out[2] = (h11 * h11 + h21 * h21 - h12 * h12 - h22 * h22) / s2;
  out[3] = (h31 * h31 - h32 * h32) / s2;
  return true;
}

/**
 * Image scale of `n` correspondences (board mm in `src`, image points in `dst`,
 * [x, y] pairs): the RMS distance of the image points from their centroid over
 * that of the board points, in `dst` units per mm. From the points alone, so
 * no fitted homography can make it blow up; on a tilted view it is the RMS of
 * the scales along and across the tilt (3 % above their geometric mean at 45°).
 */
export function pxPerMm(src: ArrayLike<number>, dst: ArrayLike<number>, n: number): number {
  return Math.sqrt(spread2(dst, n) / spread2(src, n));
}

/** Mean squared distance of `n` [x, y] points from their centroid. */
function spread2(p: ArrayLike<number>, n: number): number {
  let sx = 0;
  let sy = 0;
  let ss = 0;
  for (let i = 0; i < 2 * n; i += 2) {
    const x = p[i]!;
    const y = p[i + 1]!;
    sx += x;
    sy += y;
    ss += x * x + y * y;
  }
  return ss / n - (sx * sx + sy * sy) / (n * n);
}

/** w = (L/f)² from summed normal-equation terms Σa², Σab; NaN if not positive. */
function wFrom(saa: number, sab: number): number {
  const w = -sab / saa;
  return saa > 0 && w > 0 && Number.isFinite(w) ? w : NaN;
}

interface Keyframe {
  /** constraint rows a₁, b₁, a₂, b₂ */
  c: Float64Array;
  /** single-keyframe focal length, px */
  f: number;
  tiltRad: number;
  /** viewing direction (optical axis) in board coordinates, unit */
  dx: number;
  dy: number;
  dz: number;
  /** the board whose frame the direction is in */
  board: Board;
}

/** Keyframes of the same board (the same object, or `sameBoard`): their directions compare. */
function oneBoard(a: Keyframe, b: Keyframe): boolean {
  return a.board === b.board || sameBoard(a.board, b.board);
}

/** The most keyframes of one board in `kfs`. */
function mostOfOneBoard(kfs: readonly Keyframe[]): number {
  let most = 0;
  for (let i = 0; i < kfs.length; i++) {
    // `!`: i, j < length
    const a = kfs[i]!;
    let first = true;
    for (let j = 0; j < i && first; j++) if (oneBoard(kfs[j]!, a)) first = false;
    if (!first) continue; // counted with an earlier keyframe of its board
    let n = 1;
    for (let j = i + 1; j < kfs.length; j++) if (oneBoard(kfs[j]!, a)) n++;
    most = Math.max(most, n);
  }
  return most;
}

/** Optical axis (GL −Z) of `boardFromCamera` in board coordinates. */
function viewDir(m: Mat4): [number, number, number] {
  const x = -m[8]!, y = -m[9]!, z = -m[10]!; // prettier-ignore
  const n = Math.hypot(x, y, z);
  return [x / n, y / n, z / n];
}

// per-frame scratch
let fCap = 0;
let srcBuf = new Float64Array(0);
let dstBuf = new Float64Array(0);
const hBuf = new Float64Array(9);
const consBuf = new Float64Array(4);

function ensure(nPts: number): void {
  if (nPts <= fCap) return;
  fCap = Math.max(nPts, 2 * fCap, 64);
  srcBuf = new Float64Array(2 * fCap);
  dstBuf = new Float64Array(2 * fCap);
}

/** Creates a focal estimator (`FocalEstimator`, src/types.ts). */
export function createFocalEstimator(
  initial: { intrinsics: CameraIntrinsics; source: 'prior' | 'provided' },
  options: Partial<FocalEstimatorOptions> = {},
): FocalEstimator {
  return new ClosedFormFocalEstimator(initial, { ...FOCAL_DEFAULTS, ...options });
}

class ClosedFormFocalEstimator implements FocalEstimator {
  private k: CameraIntrinsics;
  private src: FocalSource;
  private dev: number | null = null;
  /** reference f for the plausibility window (prior, provided, or a jump restart) */
  private fRef: number;
  private accepted: boolean;
  private done = false;
  private readonly keyframes: Keyframe[] = [];
  private readonly jumpFs: number[] = [];
  private readonly jumpFrames: Keyframe[] = [];

  constructor(
    initial: { intrinsics: CameraIntrinsics; source: 'prior' | 'provided' },
    private readonly o: FocalEstimatorOptions,
  ) {
    this.k = { ...initial.intrinsics };
    this.src = initial.source;
    this.fRef = initial.intrinsics.fx;
    this.accepted = initial.source === 'provided';
  }

  get intrinsics(): CameraIntrinsics {
    return this.k;
  }

  get source(): FocalSource {
    return this.src;
  }

  get stdDevPct(): number | null {
    return this.dev;
  }

  reset(initial?: { intrinsics: CameraIntrinsics; source: 'prior' | 'provided' }): void {
    this.keyframes.length = 0;
    this.jumpFs.length = 0;
    this.jumpFrames.length = 0;
    this.done = false;
    if (initial) {
      this.k = { ...initial.intrinsics };
      this.src = initial.source;
      this.fRef = initial.intrinsics.fx;
      this.accepted = initial.source === 'provided';
      this.dev = null;
    }
  }

  /**
   * Offers one frame. Deviation from §5.5 step 2: the "RMS < 1 px" quality
   * test uses the frame's homography fit, not `pose.rmsErrPx`: the pose is
   * solved with the focal length in use, so before calibration its RMS
   * measures the focal error itself (a 5.6 % error gives > 1 px on most views
   * tilted ≥ 30°) and the most useful frames would never qualify.
   */
  add(pose: BoardPose, detections: readonly TagDetection[], board: Board): FocalEstimate | null {
    const kf = this.measure(pose, detections, board);
    if (!kf) return null;

    // jump rule: consecutive quality frames far from the f in use; unless it is
    // accepted, they are keyframes too
    if (Math.abs(kf.f / this.k.fx - 1) > this.o.jumpRatio) {
      this.jumpFs.push(kf.f);
      this.jumpFrames.push(kf);
      if (this.jumpFs.length > this.o.jumpFrames) {
        this.jumpFs.shift();
        this.jumpFrames.shift();
      }
      const jump = this.jumpFs.length === this.o.jumpFrames ? this.tryJump() : null;
      if (jump || this.accepted) return jump;
    } else {
      this.jumpFs.length = 0;
      this.jumpFrames.length = 0;
    }

    if (!this.addKeyframe(kf) || this.done) return null;
    return this.update();
  }

  /** Quality-checks a frame and builds its keyframe candidate, or null. */
  private measure(
    pose: BoardPose,
    detections: readonly TagDetection[],
    board: Board,
  ): Keyframe | null {
    const o = this.o;
    if (pose.usedTagIds.length < o.minTags) return null;
    const [dx, dy, dz] = viewDir(pose.boardFromCamera);
    const tiltRad = Math.acos(Math.min(1, Math.abs(dy)));
    if (tiltRad < o.minTiltDeg * DEG) return null;

    // inlier tags' corners: board (x, z) mm → centred pixels / L
    const corners = boardCorners(board);
    const k = this.k;
    const L = Math.max(k.width, k.height);
    ensure(4 * pose.usedTagIds.length);
    let n = 0;
    for (const id of pose.usedTagIds) {
      const det = detections.find((d) => d.id === id);
      const bc = corners.get(id);
      if (!det || !bc) continue;
      for (let c = 0; c < 4; c++) {
        const [u, v] = det.corners[c]!;
        srcBuf[2 * n] = bc[2 * c]!;
        srcBuf[2 * n + 1] = bc[2 * c + 1]!;
        dstBuf[2 * n] = (u - k.cx) / L;
        dstBuf[2 * n + 1] = (v - k.cy) / L;
        n++;
      }
    }
    if (n < 4 * o.minTags) return null;
    const h = homographyDlt(srcBuf, dstBuf, n, hBuf);
    if (!h) return null;

    // fit quality (independent of f) in pixels, or on the paper (px over the
    // corners' image scale)
    let e2 = 0;
    for (let i = 0; i < n; i++) {
      const x = srcBuf[2 * i]!;
      const z = srcBuf[2 * i + 1]!;
      const ww = h[6]! * x + h[7]! * z + h[8]!;
      const du = (h[0]! * x + h[1]! * z + h[2]!) / ww - dstBuf[2 * i]!;
      const dv = (h[3]! * x + h[4]! * z + h[5]!) / ww - dstBuf[2 * i + 1]!;
      e2 += du * du + dv * dv;
    }
    const rmsPx = Math.sqrt(e2 / n) * L;
    if (!(rmsPx < o.maxFitRmsPx) && !(rmsPx / (pxPerMm(srcBuf, dstBuf, n) * L) < o.maxFitRmsMm)) {
      return null;
    }

    const w0 = (L / this.fRef) ** 2;
    if (!focalConstraints(h, w0, consBuf)) return null;
    const c = Float64Array.from(consBuf);
    const w = wFrom(c[0]! ** 2 + c[2]! ** 2, c[0]! * c[1]! + c[2]! * c[3]!);
    if (!(w > 0)) return null;
    return { c, f: L / Math.sqrt(w), tiltRad, dx, dy, dz, board };
  }

  /** Keeps `kf` if its viewing direction is new enough for its board; true if the set changed. */
  private addKeyframe(kf: Keyframe): boolean {
    const cosSep = Math.cos(this.o.minSeparationDeg * DEG);
    for (const k of this.keyframes) {
      if (k.dx * kf.dx + k.dy * kf.dy + k.dz * kf.dz > cosSep && oneBoard(k, kf)) return false;
    }
    this.keyframes.push(kf);
    if (this.keyframes.length > this.o.maxKeyframes) {
      let least = 0;
      for (let i = 1; i < this.keyframes.length; i++) {
        if (this.keyframes[i]!.tiltRad < this.keyframes[least]!.tiltRad) least = i;
      }
      const [dropped] = this.keyframes.splice(least, 1);
      if (dropped === kf) return false;
    }
    return true;
  }

  /** Closed form over the keyframes → maybe a new estimate in use. */
  private update(): FocalEstimate | null {
    const o = this.o;
    const kfs = this.keyframes;
    const n = kfs.length;
    if (n < o.minKeyframes || mostOfOneBoard(kfs) < o.minKeyframes) return null;
    let saa = 0;
    let sab = 0;
    for (const k of kfs) {
      const c = k.c;
      saa += c[0]! * c[0]! + c[2]! * c[2]!;
      sab += c[0]! * c[1]! + c[2]! * c[3]!;
    }
    const w = wFrom(saa, sab);
    if (!(w > 0)) return null;
    const L = Math.max(this.k.width, this.k.height);
    const f = L / Math.sqrt(w);
    let mean = 0;
    for (const k of kfs) mean += k.f / n;
    let ss = 0;
    for (const k of kfs) ss += (k.f - mean) ** 2;
    const dev = (100 * Math.sqrt(ss / (n - 1))) / Math.sqrt(n) / f;
    if (!(dev < o.acceptStdDevPct)) return null;
    if (f < o.minRatio * this.fRef || f > o.maxRatio * this.fRef) return null;

    const cur = this.k.fx;
    let next = f;
    if (this.accepted) next = Math.min(cur * (1 + o.maxStep), Math.max(cur * (1 - o.maxStep), f));
    this.accepted = true;
    this.dev = dev;
    this.done = dev < o.doneStdDevPct && n >= o.minKeyframesDone && next === f;
    if (Math.abs(next - cur) <= 1e-9 * cur && this.src === 'estimated') return null;
    return this.use(next, dev, n);
  }

  /** Jump rule: restart from the median of agreeing jump frames. */
  private tryJump(): FocalEstimate | null {
    const sorted = [...this.jumpFs].sort((a, b) => a - b);
    const med = sorted[sorted.length >> 1]!;
    if (sorted[0]! < med * (1 - this.o.jumpAgreement)) return null;
    if (sorted[sorted.length - 1]! > med * (1 + this.o.jumpAgreement)) return null;
    // unless accepted, only within the plausible range (a lens switch may leave it)
    if (
      !this.accepted &&
      !(med >= this.o.minRatio * this.fRef && med <= this.o.maxRatio * this.fRef)
    ) {
      return null;
    }
    const frames = [...this.jumpFrames];
    let mean = 0;
    for (const f of sorted) mean += f / sorted.length;
    let ss = 0;
    for (const f of sorted) ss += (f - mean) ** 2;
    const dev = (100 * Math.sqrt(ss / (sorted.length - 1))) / Math.sqrt(sorted.length) / med;
    this.reset();
    this.fRef = med;
    this.accepted = false;
    this.dev = dev;
    // the jump frames seed the new keyframe set (subject to the separation rule)
    for (const kf of frames) this.addKeyframe(kf);
    return this.use(med, dev, this.keyframes.length);
  }

  private use(f: number, dev: number, keyframes: number): FocalEstimate {
    this.k = { ...this.k, fx: f, fy: f };
    this.src = 'estimated';
    return { intrinsics: { ...this.k }, source: 'estimated', stdDevPct: dev, keyframes };
  }
}
