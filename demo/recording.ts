/**
 * The demo's session recording, format `matar-recording/1`: what the tracker
 * saw and what was drawn, frame by frame, as plain JSON. It holds numbers and
 * a few strings (browser, camera name, URL flags) and **no image**: the tags'
 * corners as detected, each frame's pose and intrinsics, the camera pose every
 * render used, the phone's turn rate. tests/replay/replay.ts runs the pose
 * pipeline on it again.
 *
 * This module is the format only (no DOM): the types, the rows built from a
 * pose event, and the way back to detections and matrices. Times are ms on
 * the page's `performance.now()` clock; corners px (pixel centres at
 * integers) in the analysed frame; poses `boardFromCamera` (GL camera
 * convention, mm).
 */
import type { DemoSettings } from './settings.js';
import type {
  Board,
  CameraIntrinsics,
  FocalSource,
  Mat4,
  PoseEvent,
  TagDetection,
  Vec2,
} from '../src/types.js';

export const RECORDING_FORMAT = 'matar-recording/1';

/** One analysed frame (one `pose` event). */
export interface RecordedFrame {
  /** the tracker's frame ID */
  id: number;
  /** the frame's timestamp (its expected display time), ms */
  t: number;
  /** when its pose event arrived, ms */
  at: number;
  /** analysed size, px */
  w: number;
  h: number;
  /** `screen.orientation.angle` when the event arrived, degrees */
  ang: number;
  /** the intrinsics the frame was solved with: fx, fy, cx, cy, px */
  k: [number, number, number, number];
  src: FocalSource;
  /** `stats.shutter.readoutMs` */
  ro: Vec2;
  /** `stats.shutter.dtMs`: the interval the motion was timed over, ms; null: none */
  dt: number | null;
  /** `stats.shutter.speedPxS`; null: unknown */
  sp: number | null;
  /** worker time, ms */
  ms: number;
  /**
   * `stats.camera.brightness`: the frame's mean gray value, 0–255; null or
   * absent (recordings before 2026-11-13): not measured
   */
  lu?: number | null;
  /** per tag: id, the 4 corners (x0, y0 … x3, y3), hammingBits, margin */
  tags: number[][];
  /** the frame's own pose; null: none */
  pose: {
    /** rows 0–2 of the four columns of `boardFromCamera` (column-major; translation last, mm) */
    m: number[];
    rms: number;
    used: number[];
    rej: number[];
  } | null;
  /** the smoothed pose exists (tracking, or held after a loss): 1, else 0 */
  sm: 0 | 1;
}

/**
 * One render whose camera differed from the one before: time (ms), the frame
 * ID on screen (−1: none), content visible (1/0), the three.js camera's
 * position (mm) and quaternion (x, y, z, w).
 */
export type RecordedRender = number[];

/**
 * One motion-sensor sample: time (ms), `rotationRate` alpha, beta, gamma
 * (about the device's z, x, y axes, °/s), `accelerationIncludingGravity`
 * x, y, z (m/s²; 0 where the sensor gave none), and in recordings since
 * 2026-12-13 the event's `timeStamp` (ms), which the tracker times samples by.
 */
export type RecordedMotion = number[];

/**
 * The camera's exposure as its track reported it at a time (ms): exposure
 * time (ms) and ISO, null where it reported none. One row at the first pose
 * event and one whenever a later reading (once a second) differed.
 */
export type RecordedExposure = [number, number | null, number | null];

/**
 * The demo's tracking settings from a frame on (demo/settings.ts): one entry
 * at Start and one for each change made in the settings panel. A change to a
 * tracker option stops the tracker and makes a new one, reopening the
 * camera the way Start did (`restart`); frame IDs go on increasing across
 * it, and the new tracker starts from the focal length the old one had
 * measured (`src` of its first frame), with no readout and no previous
 * frame. A change to the hold alone (`carryMs`) needs no restart, and its
 * entry has the running tracker's switches (a switch changed with it waits
 * for its restart entry). A hold entry's `fromId` is the next frame to be
 * grabbed, but frames already in flight are drawn with the new hold too,
 * and the values passed while the slider moves are drawn but not recorded:
 * a replay can differ from what was shown on a frame or two around a hold
 * change.
 */
export interface RecordedSettings extends DemoSettings {
  /** when they took effect, ms */
  at: number;
  /** the first frame ID analysed under them */
  fromId: number;
  /** the tracker was made again here */
  restart: boolean;
  /** the `?debug` thumbnail was on (it only adds work in the worker) */
  debug?: boolean;
}

/** A camera clip recorded during the session (demo `?clip`). */
export interface RecordedClip {
  file: string;
  mime: string;
  /** MediaRecorder start and stop, ms */
  startAt: number;
  stopAt: number;
}

export interface Recording {
  format: typeof RECORDING_FORMAT;
  /** wall clock when saved, ISO 8601 */
  saved: string;
  /** `performance.now()` when saved, ms */
  savedAt: number;
  /** page path and query (which build, which flags) */
  page: string;
  device: string;
  screen: string;
  board: Board;
  options: {
    bg: string;
    pose: 'raw' | 'smoothed';
    rollingShutter: boolean;
    /** `?fov=`, degrees; null: the library's prior */
    fovDeg: number | null;
    /** `?exposure=`, ms; null: not asked */
    exposureMs: number | null;
    /** `?edgeGamma=`; null: the detector's default */
    edgeGamma: number | null;
    inline: boolean;
    /** Tracking switches after expanding `?fast`. Absent in older recordings. */
    roi?: boolean;
    quickPan?: boolean;
    quickPanDeadlineMs?: number;
    gyro?: boolean;
    gravity?: boolean;
    /** `?gyro=<ms>` prediction limit, independent of the visibility limit below. */
    maxCarryMs?: number;
    /**
     * `?carry=`: content was hidden once the drawn camera had been carried on
     * longer than this without a pose of its own, ms; absent (recordings
     * before 2026-11-13): it stayed visible for as long as the tracker held on
     */
    carryMs?: number;
    /** scripts/clip-to-recording.ts `--decimate`; absent: the detector's 'auto' */
    decimate?: 1 | 2 | 'auto';
  };
  /**
   * the settings in effect for each part of the session (the first entry may
   * be older than the frames: what was in use when they start); absent:
   * recordings before 2026-12-14, whose `options` hold for every frame.
   * `options` are those of the first frame.
   */
  settings?: RecordedSettings[];
  /** `exposure`: what the browser says about it (the report's line); `exposureMs`: the time in use when saved, if reported */
  camera: { label: string; lens: string; exposure: string; exposureMs: number | null };
  /** where the focal length came from (the report's `focal` note) */
  calibration: string;
  /** camera, focal-length and exposure changes since Start (the report's `history`) */
  history: string;
  /** nothing was dropped: the frames start at Start (else the oldest fell out of the window) */
  fromStart: boolean;
  /** the motion sensor: 'on', or why there are no samples */
  motionSensor: string;
  frames: RecordedFrame[];
  renders: RecordedRender[];
  /** the display time of every camera frame, analysed or not, ms */
  cameraFrames: number[];
  /**
   * per camera frame, as its video frame callback reported it: expected
   * display time, `captureTime` and `receiveTime` (ms; null where the browser
   * gave none); absent: recordings before 2026-12-13
   */
  cameraClocks?: [number, number | null, number | null][];
  motion: RecordedMotion[];
  clips: RecordedClip[];
  /**
   * the exposure through the session (the first row may be older than the
   * frames: what was in use when they start); absent: recordings before
   * 2026-11-13, which have only `camera.exposureMs`, read when saved
   */
  exposures?: RecordedExposure[];
}

/** `v` to `digits` decimals (JSON stays short). */
export function round(v: number, digits: number): number {
  const s = 10 ** digits;
  return Math.round(v * s) / s;
}

/** The row of a pose event that arrived at `at` (ms) with the screen at `angleDeg`. */
export function frameRow(e: PoseEvent, at: number, angleDeg: number): RecordedFrame {
  const k = e.intrinsics;
  const sh = e.stats.shutter;
  const m = e.pose?.boardFromCamera;
  return {
    id: e.frameId,
    t: round(e.timestampMs, 2),
    at: round(at, 2),
    w: k.width,
    h: k.height,
    ang: angleDeg,
    k: [round(k.fx, 3), round(k.fy, 3), round(k.cx, 3), round(k.cy, 3)],
    src: e.stats.focal.source,
    ro: [round(sh.readoutMs[0], 3), round(sh.readoutMs[1], 3)],
    dt: sh.dtMs === null ? null : round(sh.dtMs, 3),
    sp: sh.speedPxS === null ? null : round(sh.speedPxS, 1),
    ms: round(e.stats.workerMs, 1),
    lu: e.stats.camera.brightness === null ? null : round(e.stats.camera.brightness, 1),
    tags: e.detections.map((d) => [
      d.id,
      ...d.corners.flatMap((c) => [round(c[0], 3), round(c[1], 3)]),
      d.hammingBits,
      round(d.margin, 1),
    ]),
    pose:
      e.pose && m
        ? {
            // `!`: Mat4 has 16 entries
            m: [0, 1, 2, 4, 5, 6, 8, 9, 10]
              .map((i) => round(m[i]!, 7))
              .concat(
                [12, 13, 14].map((i) => round(m[i]!, 3)), // `!`: as above
              ),
            rms: round(e.pose.rmsErrPx, 3),
            used: e.pose.usedTagIds,
            rej: e.pose.rejectedTagIds,
          }
        : null,
    sm: e.smoothed ? 1 : 0,
  };
}

/** A recorded frame's detections. */
export function detectionsOf(f: RecordedFrame): TagDetection[] {
  return f.tags.map((r) => ({
    id: r[0]!, // `!` here and below: a tag row has 11 numbers
    corners: [
      [r[1]!, r[2]!],
      [r[3]!, r[4]!],
      [r[5]!, r[6]!],
      [r[7]!, r[8]!],
    ],
    hammingBits: r[9]!,
    margin: r[10]!,
  }));
}

/** A recorded frame's intrinsics. */
export function intrinsicsOf(f: RecordedFrame): CameraIntrinsics {
  return { width: f.w, height: f.h, fx: f.k[0], fy: f.k[1], cx: f.k[2], cy: f.k[3] };
}

/** `boardFromCamera` (column-major) from a recorded pose's 12 numbers. */
export function mat4Of(m: readonly number[]): Mat4 {
  // `!`: 12 numbers
  // prettier-ignore
  return new Float64Array([
    m[0]!, m[1]!, m[2]!, 0,
    m[3]!, m[4]!, m[5]!, 0,
    m[6]!, m[7]!, m[8]!, 0,
    m[9]!, m[10]!, m[11]!, 1,
  ]);
}

/** Is `v` a recording this code reads? (the format tag and every part the replay and its analysis read) */
export function isRecording(v: unknown): v is Recording {
  const r = v as Partial<Recording> | null;
  const isObject = (o: unknown): boolean => typeof o === 'object' && o !== null;
  return (
    !!r &&
    r.format === RECORDING_FORMAT &&
    Array.isArray(r.frames) &&
    Array.isArray(r.renders) &&
    Array.isArray(r.cameraFrames) &&
    (r.cameraClocks === undefined || Array.isArray(r.cameraClocks)) &&
    Array.isArray(r.motion) &&
    Array.isArray(r.clips) &&
    (r.exposures === undefined ||
      (Array.isArray(r.exposures) &&
        r.exposures.every(
          (x: unknown) =>
            Array.isArray(x) &&
            x.length === 3 &&
            Number.isFinite(x[0]) &&
            (x[1] === null || Number.isFinite(x[1])) &&
            (x[2] === null || Number.isFinite(x[2])),
        ))) &&
    isObject(r.options) &&
    (r.options?.carryMs === undefined ||
      (typeof r.options.carryMs === 'number' && r.options.carryMs >= 0)) &&
    (r.settings === undefined ||
      (Array.isArray(r.settings) &&
        r.settings.every(
          (x: Partial<RecordedSettings> | null) =>
            isObject(x) && Number.isFinite(x?.at) && Number.isFinite(x?.fromId),
        ))) &&
    isObject(r.camera) &&
    isObject(r.board) &&
    Array.isArray(r.board?.tags) &&
    r.frames.every(
      (f: Partial<RecordedFrame> | null) =>
        !!f &&
        Array.isArray(f.tags) &&
        Array.isArray(f.k) &&
        Array.isArray(f.ro) &&
        (f.lu === undefined || f.lu === null || Number.isFinite(f.lu)) &&
        (f.pose === null || (isObject(f.pose) && Array.isArray(f.pose?.m))),
    )
  );
}

/**
 * The settings entry a frame ran under: the last one whose `fromId` is at or
 * before `id`; null for a recording without settings entries.
 */
export function settingsFor(rec: Pick<Recording, 'settings'>, id: number): RecordedSettings | null {
  let found: RecordedSettings | null = null;
  for (const s of rec.settings ?? []) {
    if (s.fromId <= id) found = s;
    else break;
  }
  return found ?? rec.settings?.[0] ?? null;
}

/** The settings entries that start within the frames from `fromId` to `toId` (the first one excluded). */
export function settingsChanges(
  rec: Pick<Recording, 'settings'>,
  fromId: number,
  toId: number,
): RecordedSettings[] {
  return (rec.settings ?? []).filter((s) => s.fromId > fromId && s.fromId <= toId);
}
