/**
 * Tracker-only search in the worker (§4.3). Predict boardFromCamera (GL,
 * column-major, mm) at capture time, project the board's corners in px and
 * read only strips around those edges. Reuse the solver's corner cache.
 * All outputs are scratch until the next call (postMessage copies them).
 * Non-null assertions index fixed matrices, quads or one entry per tag.
 */
import { mat3Mul, mat3MulTransposeA } from '../math/mat3.js';
import { mat4FromRotationTranslation, mat4GetRotation } from '../math/mat4.js';
import {
  axisAngleFromRotation,
  rotationAngleBetween,
  rotationFromAxisAngle,
} from '../math/rotation.js';
import { boardCorners } from '../pose/estimate.js';
import { cameraFromBoardCv } from '../pose/frames.js';
import { getFamilyDef } from '../tags/families.js';
import type {
  Board,
  BoardPose,
  BoardTag,
  CameraIntrinsics,
  GrayImage,
  Mat4,
  TagDetection,
  WorkerOptions,
} from '../types.js';
import { CodeMatcher } from './decode.js';
import { DEFAULT_EDGE_GAMMA, DEFAULT_MIN_CONTRAST } from './detector.js';
import { Outline } from './outline.js';
import { TagReader } from './sample.js';

const REFRESH = 16;
const MIN_TAGS = 6;

export class Regions {
  private readonly outline: Outline;
  private readonly reader: TagReader;
  private readonly matcher: CodeMatcher;
  private readonly tags;
  private readonly found: TagDetection[];
  private readonly r = new Float64Array(9);
  private readonly t = new Float64Array(3);
  private readonly lastR = new Float64Array(9);
  private readonly delta = new Float64Array(9);
  private readonly predicted = new Float64Array(16);
  private readonly pixels = new Float64Array(8);
  private readonly quad = new Float64Array(8);
  private last?: Mat4;
  private older?: Mat4;
  private lastMs = NaN;
  private dtMs = NaN;
  private age = 0;
  private failures = 0;
  private skip = 0;
  private decodedMs = NaN;
  private turnRad = 0;
  private predictionReady = false;
  private expected = 0;
  private readonly byId: BoardTag[] = [];
  private readonly layout: readonly BoardTag[];

  constructor(
    board: Board,
    private readonly options: WorkerOptions,
  ) {
    const def = getFamilyDef(board.family);
    this.outline = new Outline(options.edgeGamma ?? DEFAULT_EDGE_GAMMA);
    this.reader = new TagReader(def, this.outline.lut);
    this.matcher = new CodeMatcher(def);
    this.matcher.setIds(board.tags.map((tag) => tag.id));
    this.layout = board.tags;
    if (options.quickPan) for (const tag of board.tags) this.byId[tag.id] = tag;
    const mm = boardCorners(board);
    this.found = new Array<TagDetection>(board.tags.length);
    this.tags = board.tags.map(({ id }) => ({
      mm: mm.get(id)!,
      detection: {
        id,
        corners: [
          [0, 0],
          [0, 0],
          [0, 0],
          [0, 0],
        ],
        hammingBits: 0,
        margin: 0,
      } as TagDetection,
    }));
  }

  reset(): void {
    this.older = this.last = undefined;
    this.failures = this.skip = 0;
    this.age = 0;
  }

  remember(pose: BoardPose | null, ms: number, decoded = true): void {
    if (!pose || pose.usedTagIds.length < MIN_TAGS || !(pose.rmsErrPx <= 1.5)) {
      this.reset();
      return;
    }
    this.older = this.last;
    if (decoded) this.decodedMs = ms;
    this.last = pose.boardFromCamera;
    this.dtMs = ms - this.lastMs;
    this.lastMs = ms;
  }

  /** Constant velocity in board mm and constant angular velocity, as in §7.2. */
  private predict(ms: number): void {
    const a = this.older;
    const b = this.last!; // detect checked the lock and capture interval
    if (!a) {
      this.predicted.set(b);
    } else {
      const ratio = (ms - this.lastMs) / this.dtMs;
      const { r, t, lastR, delta } = this;
      mat4GetRotation(a, r);
      mat4GetRotation(b, lastR);
      mat3MulTransposeA(r, lastR, delta);
      axisAngleFromRotation(delta, t);
      this.turnRad = Math.hypot(t[0]!, t[1]!, t[2]!);
      for (let i = 0; i < 3; i++) t[i] = t[i]! * ratio;
      rotationFromAxisAngle(t, delta);
      mat3Mul(lastR, delta, r);
      for (let i = 0; i < 3; i++) t[i] = b[12 + i]! + ratio * (b[12 + i]! - a[12 + i]!);
      mat4FromRotationTranslation(r, t, this.predicted);
    }
    cameraFromBoardCv(this.predicted, this.r, this.t);
    this.predictionReady = true;
  }

  private project(mm: Float64Array, k: CameraIntrinsics): boolean {
    const { r, t, pixels } = this;
    for (let i = 0; i < 8; i += 2) {
      const x = mm[i]!;
      const z = mm[i + 1]!;
      const depth = r[6]! * x + r[8]! * z + t[2]!;
      if (!(depth > 0)) return false;
      const u = k.cx + (k.fx * (r[0]! * x + r[2]! * z + t[0]!)) / depth;
      const v = k.cy + (k.fy * (r[3]! * x + r[5]! * z + t[1]!)) / depth;
      if (!(u >= -0.5 && u <= k.width - 0.5 && v >= -0.5 && v <= k.height - 0.5)) return false;
      pixels[i] = u;
      pixels[i + 1] = v;
    }
    return true;
  }

  /** Null requests a full-frame pass on this same image. */
  detect(image: GrayImage, k: CameraIntrinsics, ms: number): TagDetection[] | null {
    // Check the clock on every frame, but defer the matrix work on full
    // scans until quick pan actually needs it after a failed decode.
    this.predictionReady = false;
    const dt = ms - this.lastMs;
    if (!this.last || !(dt >= 4 && dt <= 100) || (this.older && !(dt <= 3 * this.dtMs))) {
      this.reset();
      return null;
    }
    if (!this.options.roi) return null;
    if (this.skip > 0) {
      this.skip--;
      return null;
    }
    if (++this.age >= REFRESH) {
      this.age = 0;
      return null;
    }
    this.predict(ms);
    const { reader, matcher, quad, found, options } = this;
    let count = 0;
    let visible = 0;
    for (const tag of this.tags) {
      if (!this.project(tag.mm, k)) continue;
      const matched = this.outline.find(image, this.pixels, quad);
      if (matched === null) continue;
      visible++;
      if (!matched) continue;
      if (
        !reader.read(
          image.data,
          image.width,
          image.height,
          quad,
          options.minContrast ?? DEFAULT_MIN_CONTRAST,
        )
      )
        continue;
      const e = matcher.match(
        reader.hi,
        reader.lo,
        options.maxCorrectedBits ?? matcher.def.family.maxCorrectedBits,
      );
      const d = tag.detection;
      if (e < 0 || matcher.id[e] !== d.id || matcher.rot[e] !== 0) continue;
      d.hammingBits = matcher.distance;
      d.margin = reader.margin;
      this.keep(d, count++);
    }
    if (count >= MIN_TAGS && count >= visible * 0.8) {
      this.failures = 0;
      found.length = count;
      return found;
    }
    this.age = 0;
    // Keep the full detector running. After two misses, retry the shortcut
    // after 2, 4, ... 32 frames. Quick pan remains available throughout.
    this.failures = Math.min(this.failures + 1, 6);
    if (this.failures >= 2) this.skip = 1 << (this.failures - 1);
    return null;
  }

  // Overwrite existing slots. Clearing the array and pushing every frame
  // can release and then regrow its backing store even at constant count.
  private keep(d: TagDetection, index: number): void {
    for (let i = 0; i < 4; i++) {
      d.corners[i]![0] = this.quad[2 * i]!;
      d.corners[i]![1] = this.quad[2 * i + 1]!;
    }
    this.found[index] = d;
  }

  /** Only after the full search decoded nothing. These are private pose
   * correspondences, never reported as decoded IDs or used for calibration. */
  outlines(image: GrayImage, k: CameraIntrinsics, ms: number): TagDetection[] | null {
    if (!this.options.quickPan || !this.older || ms - this.decodedMs > 235) return null;
    if (!this.predictionReady) this.predict(ms);
    if (this.turnRad < 0.001 * this.dtMs || this.turnRad > 0.25) return null;
    const { found } = this;
    let count = 0;
    this.expected = 0;
    for (const tag of this.tags) {
      if (!this.project(tag.mm, k)) continue;
      const matched = this.outline.find(image, this.pixels, this.quad, true);
      if (matched === null) continue;
      this.expected++;
      if (matched) {
        tag.detection.margin = 0;
        tag.detection.hammingBits = 0;
        this.keep(tag.detection, count++);
      }
    }
    if (count < MIN_TAGS || count < 0.8 * this.expected) return null;
    found.length = count;
    return found;
  }

  /** Reject a poor fit, weak support or a camera jump even at low residual. */
  agrees(pose: BoardPose): boolean {
    const used = pose.usedTagIds;
    if (!(pose.rmsErrPx <= 1) || used.length < MIN_TAGS || used.length < 0.8 * this.expected)
      return false;
    // A row alone leaves tilt poorly constrained. Require the smaller
    // eigenvalue of the inlier centre covariance to exceed (half a side)².
    let x = 0,
      y = 0,
      xx = 0,
      yy = 0,
      xy = 0,
      side2 = 0;
    for (const d of this.found) {
      if (!used.includes(d.id)) continue;
      const [a, b, c, e] = d.corners;
      const u = (a[0] + b[0] + c[0] + e[0]) / 4;
      const v = (a[1] + b[1] + c[1] + e[1]) / 4;
      x += u;
      y += v;
      xx += u * u;
      yy += v * v;
      xy += u * v;
      side2 +=
        ((a[0] - c[0]) ** 2 + (a[1] - c[1]) ** 2 + (b[0] - e[0]) ** 2 + (b[1] - e[1]) ** 2) / 4;
    }
    xx -= (x * x) / used.length;
    yy -= (y * y) / used.length;
    xy -= (x * y) / used.length;
    if (xx + yy - Math.hypot(xx - yy, 2 * xy) < side2 / 2) return false;
    const m = pose.boardFromCamera;
    const p = this.predicted;
    const distanceMm = Math.hypot(m[12]! - p[12]!, m[13]! - p[13]!, m[14]! - p[14]!);
    return (
      distanceMm <= 8 &&
      rotationAngleBetween(mat4GetRotation(m, this.r), mat4GetRotation(p, this.lastR)) <= 0.02 &&
      !this.ambiguous(used)
    );
  }

  // Translating both camera and tags leaves all projected corners unchanged.
  // Test alternate assignments on the whole board, including tags outside
  // the predicted crop. With at most one unmatched inlier, at least one of
  // the first two must have a counterpart, so they seed all such shifts.
  private ambiguous(used: readonly number[]): boolean {
    const required = Math.max(MIN_TAGS, used.length - 1);
    for (let i = 0; i <= used.length - required; i++) {
      const anchor = this.byId[used[i]!]!;
      for (const other of this.layout) {
        if (other === anchor || Math.abs(other.sizeMm - anchor.sizeMm) > anchor.sizeMm / 64)
          continue;
        const dxMm = other.centerMm[0] - anchor.centerMm[0];
        const dzMm = other.centerMm[1] - anchor.centerMm[1];
        let matches = 0;
        for (let j = 0; j < used.length; j++) {
          const tag = this.byId[used[j]!]!;
          const xMm = tag.centerMm[0] + dxMm;
          const zMm = tag.centerMm[1] + dzMm;
          // Allow small layout rounding errors (one eighth of a cell).
          const toleranceMm = tag.sizeMm / 64;
          for (const candidate of this.layout) {
            if (
              Math.abs(candidate.centerMm[0] - xMm) <= toleranceMm &&
              Math.abs(candidate.centerMm[1] - zMm) <= toleranceMm &&
              Math.abs(candidate.sizeMm - tag.sizeMm) <= toleranceMm
            ) {
              matches++;
              break;
            }
          }
          if (matches >= required) return true;
          if (matches + used.length - j - 1 < required) break;
        }
      }
    }
    return false;
  }
}
