/**
 * Replays a session recording (demo/recording.ts, saved by the demo's **Save
 * recording**) through the library again, from the recorded tag corners on:
 * rolling-shutter correction, pose, focal self-calibration (`FrameProcessor`
 * with a detector that hands back each frame's recorded detections), the
 * tracker's pose filter, and the camera `MatarThree` would draw each frame
 * with. So a change to any of those can be tried on a phone's real motion.
 * The detector itself isn't run: a recording has no image (a camera clip has,
 * scripts/clip-to-recording.ts).
 *
 * Frames are drawn on the phone's schedule: one the recording never had on
 * screen (two results between two renders: only the newer is shown) isn't
 * drawn here either, so it adds nothing to the velocity the next frames are
 * checked against, as on the phone. The drawing is always that of the
 * `frame` background (each frame with its own pose): a session recorded in
 * `live` mode, where every render carries the newest pose on, is replayed as
 * `frame` would have drawn it.
 *
 * A replay starts where the recording starts: with the first frame's
 * intrinsics, no readout and no previous frame. A recording saved within its
 * window after Start (`fromStart`) is replayed from the same state the phone
 * began in; a later one differs until the readout is measured again.
 *
 * Settings changed in the demo's panel during the session (`rec.settings`):
 * where the tracker was made again (`restart`), the replay starts a new
 * pipeline, pose filter, motion ring and display from that frame, as the
 * demo did (from the frame's own intrinsics, no readout, no previous frame);
 * a changed hold (`carryMs`) applies from its frame on, unless `carryMs` is
 * given here. The motion options stay those given here for every frame.
 *
 * Poses are `boardFromCamera` (GL camera convention, mm, column-major); times ms.
 */
import { PerspectiveCamera, Scene } from 'three';
import {
  detectionsOf,
  intrinsicsOf,
  mat4Of,
  settingsFor,
  type RecordedFrame,
  type Recording,
} from '../../demo/recording.js';
import { OneEuroPoseFilter } from '../../src/pose/filter.js';
import { MotionRing } from '../../src/tracker/motion.js';
import { DEFAULT_FOV_PRIOR_DEG } from '../../src/pose/index.js';
import { FakeTracker } from '../../src/three/__tests__/fake-tracker.js';
import { MatarThree, mmToM, type MatarThreeRenderer } from '../../src/three/index.js';
import type {
  BoardPose,
  CameraIntrinsics,
  FocalSource,
  Mat4,
  MotionOptions,
  PoseFilterOptions,
  TagDetection,
  Vec2,
} from '../../src/types.js';
import { FrameProcessor, type Stages } from '../../src/worker/process.js';
import { defaultStages } from '../../src/worker/stages.js';

export interface ReplayOptions {
  /** Opt in to approximate sensor replay. The recording omits rVFC captureTime. */
  motion?: MotionOptions;
  /** rolling-shutter correction; default: as recorded */
  rollingShutter?: boolean;
  /** which pose drives the drawn camera; default: as recorded */
  pose?: 'raw' | 'smoothed';
  /**
   * content is hidden once the camera has been carried on longer than this
   * without a pose of its own, ms (the demo's `?carry=`); default: as recorded
   * (no limit for a recording that has none)
   */
  carryMs?: number;
  /** the tracker's `smoothing` option; default: the library's */
  smoothing?: PoseFilterOptions | false;
  /** focal self-calibration; default true (the tracker's default) */
  autoFocal?: boolean;
  /** stages to use instead of the library's (the detector is always the recording) */
  stages?: Partial<Omit<Stages, 'createDetector'>>;
}

/**
 * What a frame was drawn with: its own pose (`measured`), the smoothed one
 * (`smoothed`, with `pose: 'smoothed'`), one carried on from earlier frames
 * because it had none or its own was taken for a spike (`predicted`), nothing
 * (`hidden`: content not visible), or the frame never reached the screen
 * (`skipped`: the session's renders passed it over).
 */
export interface Drawn {
  kind: 'measured' | 'smoothed' | 'predicted' | 'hidden' | 'skipped';
  /** the camera content was drawn with; null when hidden or skipped */
  boardFromCamera: Mat4 | null;
}

export interface ReplayedFrame {
  id: number;
  /** the frame's timestamp, ms */
  t: number;
  detections: TagDetection[];
  /** the intrinsics the frame was solved with */
  intrinsics: CameraIntrinsics;
  focalSource: FocalSource;
  pose: BoardPose | null;
  smoothed: Mat4 | null;
  readoutMs: Vec2;
  speedPxS: number | null;
  drawn: Drawn;
}

/** poses closer than this are the same one: mm and radians (a recording rounds to 0.001 mm) */
const SAME_MM = 0.02;
const SAME_RAD = 2e-5;

/** Runs the recording's frames through the pipeline again. */
export function replay(rec: Recording, o: ReplayOptions = {}): ReplayedFrame[] {
  const frames = rec.frames;
  const first = frames[0];
  if (!first) return [];
  let current: RecordedFrame = first;
  const stages: Stages = {
    ...defaultStages,
    ...o.stages,
    createDetector: () => ({
      detect: () => detectionsOf(current),
      setIds: () => {},
    }),
  };
  /** a new pipeline from frame `f` on (the start, or a restart in the demo) */
  const pipeline = (f: RecordedFrame) =>
    new FrameProcessor(stages, rec.board, f.src === 'prior' ? null : intrinsicsOf(f), {
      fovPriorDeg: rec.options.fovDeg ?? DEFAULT_FOV_PRIOR_DEG,
      autoFocal: o.autoFocal ?? true,
      rollingShutter: o.rollingShutter ?? rec.options.rollingShutter,
      debug: false,
      motion: o.motion,
    });
  const makeFilter = () =>
    o.smoothing === false ? null : new OneEuroPoseFilter(o.smoothing ?? {});
  const makeRing = () => (o.motion?.gyro || o.motion?.gravity ? new MotionRing(o.motion) : null);
  // the hold the session drew the first frame with (its settings, else its options)
  const holdAt = (id: number) =>
    o.carryMs ?? settingsFor(rec, id)?.carryMs ?? rec.options.carryMs ?? Infinity;
  const makeDisplay = (id: number) => new Display(o.pose ?? rec.options.pose, holdAt(id));
  let processor = pipeline(first);
  let filter = makeFilter();
  let ring = makeRing();
  let nextSample = 0;
  let carrying = false;
  let lost = false;
  let display = makeDisplay(first.id);
  const onScreen = shownFrames(rec);
  let seen = new Set<string>([`${first.w}x${first.h}`]);
  // the settings entries after the one the first frame ran under, in frame order
  const changes = (rec.settings ?? []).filter((x) => x.fromId > first.id);
  let nextChange = 0;
  const empty = new Uint8Array(0);
  const info = { path: 'gray' as const, format: null, codedWidth: 0, codedHeight: 0, rotationDeg: 0 }; // prettier-ignore

  const out: ReplayedFrame[] = [];
  let clockMs = 0;
  let size = '';
  for (const f of frames) {
    current = f;
    let restarted = false;
    while (nextChange < changes.length && changes[nextChange]!.fromId <= f.id) {
      const c = changes[nextChange++]!; // `!`: bounded by length
      if (c.restart) restarted = true;
      else display.setCarry(o.carryMs ?? c.carryMs);
    }
    if (restarted) {
      // the demo made a new tracker here: everything starts again from this frame
      processor = pipeline(f);
      filter = makeFilter();
      ring = makeRing();
      carrying = lost = false;
      display = makeDisplay(f.id);
      seen = new Set([`${f.w}x${f.h}`]);
      size = '';
    }
    const key = `${f.w}x${f.h}`;
    if (!seen.has(key)) {
      // a new frame size (the phone turned): start it from what the recording used there
      seen.add(key);
      if (f.src !== 'prior') processor.setIntrinsics(intrinsicsOf(f), 'provided');
    }
    if (size && key !== size) filter?.reset(); // as the tracker does: the old pose isn't comparable
    size = key;
    // the processor's motion clock from the recorded intervals: a frame without
    // one gets a timestamp that doesn't advance, which it takes for no motion
    clockMs += f.dt ?? 0;
    // Approximate the grab by subtracting worker time from arrival. Only
    // feed samples available then, even when sweeping the lag offline.
    // Time them by the event's own timeStamp, as the tracker does, when the
    // recording has it (column 7, from 2026-12).
    if (ring) {
      while (nextSample < rec.motion.length) {
        const row = rec.motion[nextSample]!; // bounded by length
        const [t, alpha, beta, gamma, x, y, z, eventMs] = row;
        if (t === undefined || t > f.at - f.ms) break;
        ring.push(
          {
            rotationRate: { alpha, beta, gamma },
            accelerationIncludingGravity: { x, y, z },
          } as DeviceMotionEvent,
          eventMs ?? t,
        );
        nextSample++;
      }
    }
    const { result } = processor.process(
      { width: f.w, height: f.h, data: empty },
      f.id,
      ring ? f.t : clockMs,
      info,
      0,
      f.ang,
      ring ? clockMs : undefined,
      ring?.read(),
    );
    const raw = result.pose?.boardFromCamera ?? null;
    // Mirror Tracker.onResult, including the veto on rejected anchors.
    const gyro = result.gyroPose;
    lost = gyro === null || (!gyro && !raw && (lost || (carrying && !result.detections.length)));
    carrying = !!gyro;
    const gap = carrying || lost;
    const visual = filter ? filter.update(raw, f.t, gap) : raw;
    if (raw && result.detections.length && filter?.accepted === false) ring?.rejectPrevious();
    const smoothed = gap ? (gyro ?? null) : visual;
    out.push({
      id: f.id,
      t: f.t,
      detections: result.detections,
      intrinsics: result.intrinsics,
      focalSource: result.focalSource,
      pose: result.pose,
      smoothed,
      readoutMs: result.readoutMs ?? [0, 0],
      speedPxS: result.speedPxS ?? null,
      drawn: display.show(
        f.id,
        f.t,
        result.intrinsics,
        raw,
        smoothed,
        result.motionDtMs ?? null,
        !onScreen || onScreen.has(f.id),
        result.pose?.usedTagIds,
        result.detections,
        result.carriedMs,
        gap ? visual : undefined,
      ),
    });
  }
  return out;
}

/** The IDs of the frames the recording's session had on screen; null: it has no renders (every frame counts as shown). */
function shownFrames(rec: Recording): Set<number> | null {
  if (!rec.renders.length) return null;
  const ids = new Set<number>();
  for (const r of rec.renders) ids.add(r[1]!); // `!`: a render row has 10 numbers
  return ids;
}

/**
 * What the recording's own session drew each frame with, from its `renders`
 * (the first render that showed the frame), in the order of `rec.frames`.
 */
export function recordedDrawn(rec: Recording): Drawn[] {
  const byFrame = new Map<number, number[]>();
  for (const r of rec.renders) {
    const id = r[1]!; // `!`: a render row has 10 numbers
    if (!byFrame.has(id)) byFrame.set(id, r);
  }
  return rec.frames.map((f) => {
    const r = byFrame.get(f.id);
    if (!r) return { kind: 'skipped', boardFromCamera: null };
    if (!r[2]) return { kind: 'hidden', boardFromCamera: null };
    const m = fromPositionQuaternion(r[3]!, r[4]!, r[5]!, r[6]!, r[7]!, r[8]!, r[9]!); // `!`: as above
    const own = f.pose ? mat4Of(f.pose.m) : null;
    if (rec.options.pose === 'smoothed') return { kind: 'smoothed', boardFromCamera: m };
    return { kind: own && samePose(own, m) ? 'measured' : 'predicted', boardFromCamera: m };
  });
}

/** The camera `MatarThree` draws a frame with, one pose event at a time (no background). */
export class Display {
  private readonly tracker = new FakeTracker({} as HTMLVideoElement);
  private readonly camera = new PerspectiveCamera();
  private size = { width: 1, height: 1 };
  private readonly ar: MatarThree;

  /** `carryMs`: hidden once carried on longer than this (the demo's `?carry=`) */
  constructor(
    private readonly kind: 'raw' | 'smoothed',
    private carryMs = Infinity,
  ) {
    const renderer: MatarThreeRenderer = {
      domElement: {
        width: 1,
        height: 1,
        getBoundingClientRect: () => ({ left: 0, top: 0, ...this.size }),
      } as unknown as HTMLCanvasElement,
      initTexture: () => {},
    };
    this.ar = new MatarThree({
      tracker: this.tracker,
      renderer,
      camera: this.camera,
      scene: new Scene(),
      background: 'none',
      pose: kind,
    });
  }

  /** A new hold from the next frame on, ms (the demo's settings panel). */
  setCarry(ms: number): void {
    this.carryMs = ms;
  }

  /**
   * The frame `id` stamped `t`, captured `dtMs` after the one before (null: no
   * interval known). With `render` false its result arrives but no render
   * follows before the next one (`skipped`). `used`: the tags `raw` was fitted
   * to (`pose.usedTagIds`), `detections`: the frame's tags (what the spike
   * gate's trust goes by, src/three/trust.ts).
   */
  show(
    id: number,
    t: number,
    k: CameraIntrinsics,
    raw: Mat4 | null,
    smoothed: Mat4 | null,
    dtMs: number | null,
    render = true,
    used: readonly number[] = [],
    detections: readonly TagDetection[] = [],
    gyroMs?: number,
    visualHold?: Mat4 | null,
  ): Drawn {
    this.size = { width: k.width, height: k.height };
    this.tracker.pose(id, smoothed, k, raw, t, dtMs, used, detections, gyroMs, visualHold);
    if (!render) return { kind: 'skipped', boardFromCamera: null };
    const u = this.ar.update();
    if (!u.tracking || u.carriedMs > this.carryMs) return { kind: 'hidden', boardFromCamera: null };
    const m = Float64Array.from(this.camera.matrixWorld.elements);
    m[12]! /= mmToM; // `!`: 16 entries
    m[13]! /= mmToM;
    m[14]! /= mmToM;
    if (this.kind === 'smoothed') return { kind: 'smoothed', boardFromCamera: m };
    return { kind: raw && samePose(raw, m) ? 'measured' : 'predicted', boardFromCamera: m };
  }
}

/** Camera position distance (mm) and rotation angle (radians) between two poses. */
export function poseDifference(a: Mat4, b: Mat4): { mm: number; rad: number } {
  // `!` throughout: Mat4 has 16 entries
  const mm = Math.hypot(a[12]! - b[12]!, a[13]! - b[13]!, a[14]! - b[14]!);
  // ‖Ra − Rb‖ = 2√2·sin(angle / 2): exact for small angles too, where the trace's acos isn't
  let ss = 0;
  for (const i of [0, 1, 2, 4, 5, 6, 8, 9, 10]) ss += (a[i]! - b[i]!) ** 2;
  return { mm, rad: 2 * Math.asin(Math.min(1, Math.sqrt(ss / 8))) };
}

function samePose(a: Mat4, b: Mat4): boolean {
  const d = poseDifference(a, b);
  return d.mm <= SAME_MM && d.rad <= SAME_RAD;
}

/** `boardFromCamera` from a camera position (mm) and unit quaternion. */
function fromPositionQuaternion(
  px: number,
  py: number,
  pz: number,
  x: number,
  y: number,
  z: number,
  w: number,
): Mat4 {
  // prettier-ignore
  return new Float64Array([
    1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w), 0,
    2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w), 0,
    2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y), 0,
    px, py, pz, 1,
  ]);
}
