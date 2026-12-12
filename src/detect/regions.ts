/**
 * Tracker-only search in the worker (§4.3). Predict boardFromCamera (GL,
 * column-major, mm) at capture time, project the board's corners in px and
 * read only strips around those edges. Reuse the solver's corner cache.
 * All outputs are scratch until the next call (postMessage copies them).
 * Non-null assertions index fixed matrices, quads or one entry per tag.
 */
import { mat3Mul, mat3MulTransposeA } from '../math/mat3.js';
import { mat4FromRotationTranslation, mat4GetRotation } from '../math/mat4.js';
import { axisAngleFromRotation, rotationFromAxisAngle } from '../math/rotation.js';
import { boardCorners } from '../pose/estimate.js';
import { cameraFromBoardCv } from '../pose/frames.js';
import { getFamilyDef } from '../tags/families.js';
import type {
  Board,
  BoardPose,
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
  private readonly found: TagDetection[] = [];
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

  constructor(
    board: Board,
    private readonly options: WorkerOptions,
  ) {
    const def = getFamilyDef(board.family);
    this.outline = new Outline(options.edgeGamma ?? DEFAULT_EDGE_GAMMA);
    this.reader = new TagReader(def, this.outline.lut);
    this.matcher = new CodeMatcher(def);
    this.matcher.setIds(board.tags.map((tag) => tag.id));
    const mm = boardCorners(board);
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
    this.age = 0;
  }

  remember(pose: BoardPose | null, ms: number): void {
    if (!pose || pose.usedTagIds.length < MIN_TAGS || !(pose.rmsErrPx <= 1.5)) {
      this.reset();
      return;
    }
    this.older = this.last;
    this.last = pose.boardFromCamera;
    this.dtMs = ms - this.lastMs;
    this.lastMs = ms;
  }

  /** Constant velocity in board mm and constant angular velocity, as in §7.2. */
  private predict(ms: number): boolean {
    const a = this.older;
    const b = this.last;
    const dt = ms - this.lastMs;
    if (!b || !(dt >= 4 && dt <= 100)) {
      this.reset();
      return false;
    }
    if (!a) {
      this.predicted.set(b);
    } else {
      const ratio = dt / this.dtMs;
      if (!(ratio > 0 && ratio <= 3)) {
        this.reset();
        return false;
      }
      const { r, t, lastR, delta } = this;
      mat4GetRotation(a, r);
      mat4GetRotation(b, lastR);
      mat3MulTransposeA(r, lastR, delta);
      axisAngleFromRotation(delta, t);
      for (let i = 0; i < 3; i++) t[i] = t[i]! * ratio;
      rotationFromAxisAngle(t, delta);
      mat3Mul(lastR, delta, r);
      for (let i = 0; i < 3; i++) t[i] = b[12 + i]! + ratio * (b[12 + i]! - a[12 + i]!);
      mat4FromRotationTranslation(r, t, this.predicted);
    }
    cameraFromBoardCv(this.predicted, this.r, this.t);
    return true;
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
      if (!(u >= 0 && u < k.width && v >= 0 && v < k.height)) return false;
      pixels[i] = u;
      pixels[i + 1] = v;
    }
    return true;
  }

  /** Null requests a full-frame pass on this same image. */
  detect(image: GrayImage, k: CameraIntrinsics, ms: number): TagDetection[] | null {
    if (!this.predict(ms) || ++this.age >= REFRESH) {
      this.age = 0;
      return null;
    }
    const { reader, matcher, quad, found, options } = this;
    found.length = 0;
    let visible = 0;
    for (const tag of this.tags) {
      if (!this.project(tag.mm, k)) continue;
      visible++;
      if (!this.outline.find(image, this.pixels, quad)) continue;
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
      for (let i = 0; i < 4; i++) {
        d.corners[i]![0] = quad[2 * i]!;
        d.corners[i]![1] = quad[2 * i + 1]!;
      }
      found.push(d);
    }
    if (found.length >= MIN_TAGS && found.length >= visible * 0.8) return found;
    this.age = 0;
    return null;
  }
}
