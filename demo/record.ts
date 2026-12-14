/**
 * The demo's session recorder: keeps the last RECORD_WINDOW_MS of what the
 * tracker saw and what was drawn (demo/recording.ts: no image), plus the
 * phone's motion sensor, and saves it as a JSON file on the device. With
 * `?clip` the demo can also save a short camera clip (`recordClip`): that one
 * is the camera picture, written to a file only when its button is tapped.
 *
 * Nothing here is sent anywhere: both files are downloads the person at the
 * phone passes on, or doesn't.
 *
 * Times are `performance.now()` ms. The three.js camera is in metres; its
 * position is recorded in mm.
 */
import type { Board, PoseEvent } from '../src/types.js';
import {
  frameRow,
  settingsFor,
  RECORDING_FORMAT,
  round,
  type RecordedClip,
  type RecordedExposure,
  type RecordedFrame,
  type RecordedMotion,
  type RecordedRender,
  type RecordedSettings,
  type Recording,
} from './recording.js';

/** how far back a saved recording reaches, ms */
const RECORD_WINDOW_MS = 60_000;
/** motion-sensor samples closer together than this are skipped (≤ about 100 a second), ms */
const MOTION_MIN_GAP_MS = 9;

/** What a recording says about the session besides its samples. */
export type RecordingContext = Pick<
  Recording,
  'page' | 'device' | 'screen' | 'options' | 'camera' | 'calibration' | 'history'
>;

/** The camera of a render: position in metres, unit quaternion. */
interface RenderCamera {
  position: { x: number; y: number; z: number };
  quaternion: { x: number; y: number; z: number; w: number };
}

/** `DeviceMotionEvent` as iOS has it: permission is asked for, in a tap. */
interface MotionEventClass {
  requestPermission?: () => Promise<string>;
}

export class Recorder {
  private readonly frames: RecordedFrame[] = [];
  private readonly renders: RecordedRender[] = [];
  private readonly cameraFrames: number[] = [];
  private readonly cameraClocks: [number, number | null, number | null][] = [];
  private readonly motion: RecordedMotion[] = [];
  private readonly clips: RecordedClip[] = [];
  private readonly exposures: RecordedExposure[] = [];
  private readonly settings: RecordedSettings[] = [];
  /** a frame fell out of the window */
  private dropped = false;
  private motionSensor = 'not asked';
  private lastMotionAt = -Infinity;
  private lastRenderKey = '';

  constructor(private readonly board: Board) {}

  /**
   * Starts listening to the motion sensor. Call it synchronously in a tap
   * (Start): iOS only asks for the permission there.
   */
  askMotion(): void {
    const cls = (globalThis as { DeviceMotionEvent?: MotionEventClass }).DeviceMotionEvent;
    if (!cls) {
      this.motionSensor = 'no DeviceMotionEvent in this browser';
      return;
    }
    const listen = () => {
      this.motionSensor = 'listening, no sample yet';
      window.addEventListener('devicemotion', this.onMotion);
    };
    if (typeof cls.requestPermission !== 'function') return listen();
    this.motionSensor = 'permission asked';
    // listen whatever the answer: a sample that arrives says more than the answer does
    cls.requestPermission().then(
      (state) => {
        listen();
        if (state !== 'granted') this.motionSensor = `permission ${state}`;
      },
      (e: unknown) => {
        listen();
        this.motionSensor = `permission failed: ${e instanceof Error ? e.message : String(e)}`;
      },
    );
  }

  private readonly onMotion = (e: DeviceMotionEvent): void => {
    const at = performance.now();
    if (at - this.lastMotionAt < MOTION_MIN_GAP_MS) return;
    const r = e.rotationRate;
    if (!r || r.alpha === null || r.beta === null || r.gamma === null) {
      if (!this.motion.length) this.motionSensor = 'events without a rotation rate';
      return;
    }
    this.lastMotionAt = at;
    this.motionSensor = 'on';
    const g = e.accelerationIncludingGravity;
    this.motion.push([
      round(at, 1),
      round(r.alpha, 2),
      round(r.beta, 2),
      round(r.gamma, 2),
      round(g?.x ?? 0, 2),
      round(g?.y ?? 0, 2),
      round(g?.z ?? 0, 2),
      round(e.timeStamp, 1),
    ]);
    // `!`: length > 0
    while (this.motion.length && at - this.motion[0]![0]! > RECORD_WINDOW_MS) this.motion.shift();
  };

  /**
   * A pose event that arrived at `at` with the screen at `angleDeg`.
   * `idBase` is added to its frame ID: the demo's tracker after a restart
   * counts from 1 again, and a recording's IDs must stay unique.
   */
  addPose(e: PoseEvent, at: number, angleDeg: number, idBase = 0): void {
    const row = frameRow(e, at, angleDeg);
    row.id += idBase;
    this.frames.push(row);
    // `!`: length > 0
    while (this.frames.length && at - this.frames[0]!.at > RECORD_WINDOW_MS) {
      this.frames.shift();
      this.dropped = true;
    }
  }

  /** A render at `at`: logged when the frame on screen, its visibility or the camera changed. */
  addRender(at: number, frameId: number, visible: boolean, cam: RenderCamera): void {
    const p = cam.position;
    const q = cam.quaternion;
    const row = [
      frameId,
      visible ? 1 : 0,
      round(p.x * 1000, 2),
      round(p.y * 1000, 2),
      round(p.z * 1000, 2),
      round(q.x, 6),
      round(q.y, 6),
      round(q.z, 6),
      round(q.w, 6),
    ];
    const key = row.join(',');
    if (key === this.lastRenderKey) return;
    this.lastRenderKey = key;
    this.renders.push([round(at, 1), ...row]);
    // `!`: length > 0
    while (this.renders.length && at - this.renders[0]![0]! > RECORD_WINDOW_MS)
      this.renders.shift();
  }

  /**
   * A camera frame shown at `t` (every one, analysed or not), with the
   * callback's `captureTime` and `receiveTime` where the browser gives them.
   */
  addCameraFrame(t: number, captureMs?: number, receiveMs?: number): void {
    this.cameraFrames.push(round(t, 1));
    const clock = (v?: number) => (v === undefined || !Number.isFinite(v) ? null : round(v, 1));
    this.cameraClocks.push([round(t, 1), clock(captureMs), clock(receiveMs)]);
    // `!`: length > 0
    while (this.cameraClocks.length && t - this.cameraClocks[0]![0] > RECORD_WINDOW_MS) {
      this.cameraClocks.shift();
    }
    // `!`: length > 0
    while (this.cameraFrames.length && t - this.cameraFrames[0]! > RECORD_WINDOW_MS) {
      this.cameraFrames.shift();
    }
  }

  /** The exposure the camera track reports at `at`: logged when it differs from the last one logged. */
  addExposure(at: number, timeMs: number | null, iso: number | null): void {
    const last = this.exposures[this.exposures.length - 1];
    if (last && last[1] === timeMs && last[2] === iso) return;
    this.exposures.push([round(at, 1), timeMs, iso]);
    // the newest row from before the window stays: what was in use when it starts. `!`: length ≥ 2
    while (this.exposures.length > 1 && at - this.exposures[1]![0] > RECORD_WINDOW_MS) {
      this.exposures.shift();
    }
  }

  /** The settings from frame `entry.fromId` on (demo/settings.ts), at Start and at each change. */
  addSettings(entry: RecordedSettings): void {
    this.settings.push({ ...entry, at: round(entry.at, 1) });
  }

  /** The settings the oldest frame in the window ran under (null before Start). */
  firstSettings(): RecordedSettings | null {
    return settingsFor({ settings: this.settings }, this.frames[0]?.id ?? 0);
  }

  addClip(clip: RecordedClip): void {
    this.clips.push(clip);
  }

  /** The recording as it stands at `now`. */
  build(ctx: RecordingContext, now: number): Recording {
    return {
      format: RECORDING_FORMAT,
      saved: new Date().toISOString(),
      savedAt: round(now, 1),
      ...ctx,
      board: this.board,
      fromStart: !this.dropped,
      motionSensor: this.motionSensor,
      frames: this.frames.slice(),
      renders: this.renders.slice(),
      cameraFrames: this.cameraFrames.slice(),
      cameraClocks: this.cameraClocks.slice(),
      motion: this.motion.slice(),
      clips: this.clips.slice(),
      exposures: this.exposures.slice(),
      settings: this.settingsInWindow(),
    };
  }

  /**
   * The settings entries from the one the oldest frame ran under on, as
   * copies (a caller may change them, e.g. the inline path's ROI and quick
   * pan, without changing what later saves get).
   */
  private settingsInWindow(): RecordedSettings[] {
    const first = this.frames[0]?.id;
    let i = 0;
    if (first !== undefined) {
      for (let k = 0; k < this.settings.length; k++) if (this.settings[k]!.fromId <= first) i = k; // `!`: k < length
    }
    return this.settings.slice(i).map((x) => ({ ...x }));
  }
}

/** `20261112-134501`: the local date and time, for file names. */
export function fileStamp(d = new Date()): string {
  const p = (v: number) => String(v).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Offers `blob` as a download called `name`. */
export function saveBlob(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** What `recordClip` records in, best first: hardware H.264 where there is one. */
const CLIP_TYPES = [
  'video/mp4;codecs=avc1',
  'video/webm;codecs=h264',
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/mp4',
  'video/webm',
];
/** high enough that tag edges survive the encoder at 720p–1080p */
const CLIP_BITS_PER_SECOND = 12_000_000;

/** The container/codec a clip would be recorded in; null: this browser can't record. */
export function clipType(): string | null {
  if (typeof MediaRecorder === 'undefined') return null;
  return CLIP_TYPES.find((t) => MediaRecorder.isTypeSupported(t)) ?? null;
}

/**
 * Records `stream` (the camera) for `durationMs` and resolves with the clip
 * and when the recorder started and stopped (ms). Rejects if the browser
 * can't record or the recorder fails.
 */
export function recordClip(
  stream: MediaStream,
  durationMs: number,
): Promise<{ blob: Blob; mime: string; startAt: number; stopAt: number }> {
  return new Promise((resolve, reject) => {
    const mime = clipType();
    if (!mime) return reject(new Error('this browser has no MediaRecorder for video'));
    const rec = new MediaRecorder(stream, {
      mimeType: mime,
      videoBitsPerSecond: CLIP_BITS_PER_SECOND,
    });
    const parts: Blob[] = [];
    let startAt = performance.now();
    rec.addEventListener('start', () => (startAt = performance.now()));
    rec.addEventListener('dataavailable', (e) => {
      if (e.data.size) parts.push(e.data);
    });
    rec.addEventListener('error', () => reject(new Error('the recorder failed')));
    rec.addEventListener('stop', () => {
      const stopAt = performance.now();
      resolve({ blob: new Blob(parts, { type: mime.split(';')[0] }), mime, startAt, stopAt });
    });
    rec.start();
    setTimeout(() => {
      if (rec.state !== 'inactive') rec.stop();
    }, durationMs);
  });
}
