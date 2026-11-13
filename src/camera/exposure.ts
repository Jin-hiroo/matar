/**
 * A shorter exposure against motion blur that stays as bright as the
 * automatic one (ARCHITECTURE.md §6.1, `TrackerOptions.camera.maxExposureMs`):
 * Image Capture's manual exposure, which Chrome on Android offers
 * (`exposureMode: 'manual'`, `exposureTime` in 100 µs units, `iso`;
 * RESEARCH.md §1.4). iOS Safari has no exposure constraints, so there the
 * result is `'unsupported'`.
 *
 * `shortenExposure(track, maxMs, wait, current)`, the first step:
 * 1. needs `exposureMode` with `'manual'`, `exposureTime` and `iso`
 *    capabilities, and the exposure time and ISO in the settings; else
 *    `'unsupported'` (also when the shortest time offered isn't shorter);
 * 2. leaves an automatic exposure of ≤ `maxMs` alone (`'auto'`);
 * 3. otherwise sets `maxMs` and the ISO × the current over the new time (each
 *    clamped to its range), so the image stays as bright;
 * 4. after `wait()` reads the settings back. If the exposure time isn't the
 *    one asked for (± 100 µs), or the ISO reported is more than 10 % from the
 *    one asked for, it asks again, up to EXPOSURE_ATTEMPTS times
 *    in all: Chrome on one Android phone sometimes took the ISO but kept
 *    10 ms (DEVICE-TESTS.md 2026-10-23, 2026-11-13) and at other times took
 *    both, with the same request. After the last attempt, or when
 *    `applyConstraints` or the confirmation fails, it asks for
 *    `exposureMode: 'continuous'` again and reports `'refused'` with what the
 *    camera reports then.
 *
 * A manual exposure doesn't follow the light by itself, and the ISO the
 * camera reports under its automatic exposure isn't always the gain in use,
 * so `ExposureKeeper` holds the brightness from the image: the mean gray
 * value of the analysed frames (0–255, `brightness`) while the exposure was
 * automatic is the reference, and under the manual exposure the mean over
 * each BRIGHTNESS_WINDOW_MS is compared with it. Further off than
 * BRIGHTNESS_TOLERANCE, the exposure (time × ISO) is changed by the ratio to
 * the power GAIN_EXPONENT (a gray value isn't proportional to the light), at
 * most × or ÷ MAX_STEP at a time: the ISO first, at `maxMs` (or the camera's
 * shortest time, if that is longer); with the ISO at its lowest the time gets
 * shorter; with it at its highest the time gets longer (`'long'`: blur comes
 * back, the brightness stays), up to LONGEST_MS. A mean gray value outside
 * REFERENCE_RANGE (a covered lens, a burnt-out picture) is no reference: the
 * first usable window under the manual exposure is taken then. An exposure left automatic (`'auto'`) is read again every
 * AUTO_RECHECK_MS and shortened once it is longer than `maxMs`.
 *
 * `current()` is checked after every await; once it is false the track was
 * stopped or replaced, and nothing more is done to it.
 */
import type { CameraExposure, ExposureState } from '../types.js';

/** How many times an exposure is asked for before giving up (step 4). */
export const EXPOSURE_ATTEMPTS = 4;
/** a reported ISO within this share of the one asked for counts as taken */
const ISO_TOLERANCE = 0.1;
/**
 * a mean gray value outside this range is no brightness to hold: a covered
 * lens, a picture burnt out
 */
const REFERENCE_RANGE = [24, 240] as const;
/** the brightness is averaged over at least this long before it is compared, ms… */
export const BRIGHTNESS_WINDOW_MS = 500;
/** …and over at least this many frames */
const BRIGHTNESS_MIN_FRAMES = 5;
/** a mean gray value within this share of the reference is left alone */
export const BRIGHTNESS_TOLERANCE = 0.06;
/**
 * exposure change = (reference / mean gray) to this power. A gray value goes
 * with the light to the power of about 1 / 2.2, less where the picture clips
 * and more where the camera adds contrast: 1.6 falls a little short on the
 * first and barely overshoots on the second, so the steps settle.
 */
const GAIN_EXPONENT = 1.6;
/** one change multiplies or divides time × ISO by at most this */
const MAX_STEP = 2;
/** the time never gets longer than this (a frame interval at 30 a second), ms */
export const LONGEST_MS = 33;
/** an exposure left automatic is read again this often, ms */
export const AUTO_RECHECK_MS = 1000;
/** weight of the newest frame in the mean gray value under the automatic exposure */
const AUTO_WEIGHT = 0.2;

/** The parts of a `MediaStreamTrack` used here. */
export interface ExposureTrack {
  getCapabilities?(): MediaTrackCapabilities;
  getSettings(): MediaTrackSettings;
  applyConstraints(constraints: MediaTrackConstraints): Promise<void>;
}

interface Range {
  min?: number;
  max?: number;
}

/** Image Capture capabilities (not in TypeScript's DOM types). */
interface ExposureCapabilities {
  exposureMode?: string[];
  exposureTime?: Range;
  iso?: Range;
}

/** The track's exposure time (ms) and ISO as it reports them, null where it doesn't. */
export function readExposure(track: ExposureTrack): Pick<CameraExposure, 'timeMs' | 'iso'> {
  const s = track.getSettings() as { exposureTime?: unknown; iso?: unknown };
  return {
    timeMs: typeof s.exposureTime === 'number' ? s.exposureTime / 10 : null,
    iso: typeof s.iso === 'number' ? s.iso : null,
  };
}

/** `readExposure` that never throws */
function read(track: ExposureTrack): Pick<CameraExposure, 'timeMs' | 'iso'> {
  try {
    return readExposure(track);
  } catch {
    return { timeMs: null, iso: null };
  }
}

function capabilities(track: ExposureTrack): ExposureCapabilities {
  try {
    return (track.getCapabilities?.() ?? {}) as ExposureCapabilities;
  } catch {
    return {}; // none reported
  }
}

/** `v` within `r` (either end may be missing) */
function clamp(v: number, r: Range): number {
  if (r.min !== undefined) v = Math.max(r.min, v);
  if (r.max !== undefined) v = Math.min(r.max, v);
  return v;
}

/**
 * Step 4: asks for the manual exposure `time` (100 µs units) at `iso` until
 * the camera reports that time, EXPOSURE_ATTEMPTS times at most; then the
 * automatic exposure again and `'refused'`. `state`: what a confirmed one is
 * reported as. Null once `current()` is false. Never throws.
 */
async function setManual(
  track: ExposureTrack,
  time: number,
  iso: number,
  state: ExposureState,
  wait: () => Promise<void>,
  current: () => boolean,
): Promise<CameraExposure | null> {
  const manual = { exposureMode: 'manual', exposureTime: time, iso };
  let attempts = 0;
  try {
    while (attempts < EXPOSURE_ATTEMPTS) {
      attempts++;
      await track.applyConstraints({ advanced: [manual as MediaTrackConstraintSet] });
      if (!current()) return null;
      await wait();
      if (!current()) return null;
      const got = readExposure(track);
      if (
        got.timeMs !== null &&
        Math.abs(got.timeMs * 10 - time) <= 1 &&
        // a camera that reports its ISO reports about the one asked for (it may round it)
        (got.iso === null || Math.abs(got.iso - iso) <= ISO_TOLERANCE * iso)
      ) {
        return { state, ...got, attempts };
      }
    }
  } catch {
    // rejected, or the confirmation failed: go back below
  }
  if (!current()) return null;
  try {
    const auto = { exposureMode: 'continuous' };
    await track.applyConstraints({ advanced: [auto as MediaTrackConstraintSet] });
  } catch {
    // best effort: nothing else to go back to
  }
  // what the camera reports once it is automatic again
  return current() ? { state: 'refused', ...read(track), attempts } : null;
}

/** Steps 1–4 above; never throws. */
export async function shortenExposure(
  track: ExposureTrack,
  maxMs: number,
  wait: () => Promise<void>,
  current: () => boolean,
): Promise<CameraExposure | null> {
  const report = (state: ExposureState): CameraExposure => ({
    state,
    ...read(track),
    attempts: 0,
  });
  const caps = capabilities(track);
  const now = read(track);
  if (
    !caps.exposureMode?.includes('manual') ||
    !caps.exposureTime ||
    !caps.iso ||
    now.timeMs === null ||
    now.iso === null
  ) {
    return report('unsupported');
  }
  if (now.timeMs <= maxMs) return report('auto');

  const time = clamp(maxMs * 10, caps.exposureTime); // 100 µs units
  if (!(time > 0 && time < now.timeMs * 10)) return report('unsupported'); // none shorter offered
  const iso = Math.round(clamp((now.iso * now.timeMs * 10) / time, caps.iso));
  return setManual(track, time, iso, 'short', wait, current);
}

/**
 * `camera.maxExposureMs` on one camera track: the first step
 * (`shortenExposure`), then the brightness held from the analysed frames
 * (see the header). `exposure` is what `stats.camera.exposure` reports: a
 * new frozen object whenever it changes.
 */
export class ExposureKeeper {
  private state: CameraExposure = PENDING;
  /** a request to the camera is under way: frames aren't measured meanwhile */
  private busy = false;
  /** the mean gray value while the exposure is automatic (running); null: no frame yet */
  private autoGray: number | null = null;
  /** the mean gray value to hold; null: none measured under the automatic exposure */
  private reference: number | null = null;
  // the window being averaged under the manual exposure
  private sinceMs: number | null = null;
  private sum = 0;
  private frames = 0;
  /** when an exposure left automatic was last read, ms; null: not yet */
  private checkedMs: number | null = null;

  /** `wait`: between asking the camera and reading its settings back */
  constructor(
    private readonly track: ExposureTrack,
    private readonly maxMs: number,
    private readonly wait: () => Promise<void>,
    private readonly current: () => boolean,
  ) {}

  get exposure(): CameraExposure {
    return this.state;
  }

  /** The first step, once the automatic exposure has settled; never throws. */
  async start(): Promise<void> {
    if (this.busy || !this.current()) return;
    const state = this.state.state;
    if (state === 'short' || state === 'long') return; // already manual: `frame` keeps it
    this.busy = true;
    // what the picture looked like so far is what it should go on looking like
    this.reference = usable(this.autoGray) ? this.autoGray : null;
    const result = await shortenExposure(this.track, this.maxMs, this.wait, this.current);
    this.busy = false;
    this.sinceMs = null;
    this.checkedMs = null;
    if (result && this.current()) this.state = Object.freeze(result);
  }

  /**
   * One analysed frame: its mean gray value (0–255; null: not measured) and
   * timestamp, ms. May start a request to the camera; never throws.
   */
  frame(brightness: number | null, tMs: number): void {
    if (this.busy || !this.current()) return;
    const state = this.state.state;
    if (state === 'pending' || state === 'auto') {
      if (brightness !== null) {
        this.autoGray =
          this.autoGray === null
            ? brightness
            : this.autoGray + AUTO_WEIGHT * (brightness - this.autoGray);
      }
      if (state === 'auto') this.recheck(tMs);
      return;
    }
    if ((state !== 'short' && state !== 'long') || brightness === null) return;
    if (this.sinceMs === null || tMs < this.sinceMs) {
      // a new window (a clock that went back starts one too)
      this.sinceMs = tMs;
      this.sum = 0;
      this.frames = 0;
    }
    this.sum += brightness;
    this.frames++;
    if (tMs - this.sinceMs < BRIGHTNESS_WINDOW_MS || this.frames < BRIGHTNESS_MIN_FRAMES) return;
    const gray = this.sum / this.frames;
    this.sinceMs = null;
    if (this.reference === null) {
      // nothing usable came while the exposure was automatic: hold what the first
      // step gave, once that is a picture (not while the lens is covered)
      if (usable(gray)) this.reference = gray;
      return;
    }
    if (Math.abs(gray - this.reference) <= BRIGHTNESS_TOLERANCE * this.reference) return;
    const wanted = gray > 0 ? (this.reference / gray) ** GAIN_EXPONENT : MAX_STEP;
    this.adjust(Math.min(MAX_STEP, Math.max(1 / MAX_STEP, wanted)));
  }

  /** An exposure left automatic: read again, and shortened once it is longer than `maxMs`. */
  private recheck(tMs: number): void {
    if (
      this.checkedMs !== null &&
      tMs >= this.checkedMs &&
      tMs - this.checkedMs < AUTO_RECHECK_MS
    ) {
      return;
    }
    this.checkedMs = tMs;
    const now = read(this.track);
    if (now.timeMs !== null && now.timeMs > this.maxMs) {
      void this.start();
    } else if (now.timeMs !== this.state.timeMs || now.iso !== this.state.iso) {
      this.state = Object.freeze({ ...this.state, ...now });
    }
  }

  /**
   * Time × ISO changed by `factor`: the ISO first, at the short time (`maxMs`,
   * or the camera's shortest if that is longer), then the time.
   */
  private adjust(factor: number): void {
    const { timeMs, iso } = this.state;
    const caps = capabilities(this.track);
    if (timeMs === null || iso === null || !caps.exposureTime || !caps.iso) return;
    // 100 µs units throughout
    const short = clamp(this.maxMs * 10, caps.exposureTime);
    const product = timeMs * 10 * iso * factor; // units · ISO
    const newIso = Math.round(clamp(product / short, caps.iso));
    if (!(short > 0 && newIso > 0)) return;
    const longest = Math.max(short, LONGEST_MS * 10);
    // at least one unit
    const time = Math.max(
      1,
      Math.round(Math.min(longest, clamp(product / newIso, caps.exposureTime))),
    );
    if (Math.abs(time - timeMs * 10) < 1 && newIso === iso) return; // at a limit
    this.busy = true;
    const state: ExposureState = time <= Math.round(short) ? 'short' : 'long';
    void setManual(this.track, time, newIso, state, this.wait, this.current).then((result) => {
      this.busy = false;
      this.sinceMs = null;
      if (result && this.current()) this.state = Object.freeze(result);
    });
  }
}

/** Is `gray` a mean gray value to hold the brightness to? */
function usable(gray: number | null): gray is number {
  return gray !== null && gray >= REFERENCE_RANGE[0] && gray <= REFERENCE_RANGE[1];
}

const PENDING: CameraExposure = Object.freeze({
  state: 'pending',
  timeMs: null,
  iso: null,
  attempts: 0,
});
