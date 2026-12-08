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
 * 3. otherwise sets `maxMs` and the ISO × the current over the new time ×
 *    FIRST_STEP_GAIN (each clamped to its range, on its steps): about as bright where the
 *    camera's ISO report under its automatic exposure is twice the gain in
 *    use (the Android test phone), half as bright where it is the gain;
 *    `ExposureKeeper` corrects from there;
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
 * each BRIGHTNESS_WINDOW_MS (SETTLING_WINDOW_MS from the first step until the
 * picture is first as bright as the reference) is compared with it. Further
 * off than BRIGHTNESS_TOLERANCE, the exposure (time × ISO) is changed by the
 * ratio to a power (a gray value isn't proportional to the light): first
 * GAIN_EXPONENT, then what the camera's last change showed (the change of the
 * gray value against that of the exposure, from the window before it to the
 * one after; within GAIN_EXPONENT_RANGE), at most × or ÷ MAX_STEP at a time
 * (the ISO asked for divided by what the camera made of the last one asked
 * for, which counts as taken within ISO_TOLERANCE): the ISO first, at `maxMs` (or the camera's
 * shortest time, if that is longer); with the ISO at its lowest the time gets
 * shorter; with it at its highest the time gets longer (`'long'`: blur comes
 * back, the brightness stays), up to LONGEST_MS. A mean gray value outside
 * REFERENCE_RANGE (a covered lens, a burnt-out picture) is no reference: the
 * first usable window under the manual exposure is taken then (as when no
 * frame came before the first step; it aimed low, so that may be darker).
 * Values asked for are on the range's steps (`pick`). An exposure left automatic (`'auto'`) is read again every
 * AUTO_RECHECK_MS and shortened once it is longer than `maxMs`.
 *
 * `current()` is checked after every await; once it is false the track was
 * stopped or replaced, and nothing more is done to it.
 */
import type { CameraExposure, ExposureState } from '../types.js';

/**
 * The first step's ISO against the one that would keep the light the same
 * by the camera's report (step 3). Under its automatic exposure the Android
 * test phone reported about twice the gain in use: the ISO scaled from it
 * drew the picture too bright (mean gray 137 → 178, 145 → 196) until the
 * keeper brought it back to about half (ISO 624 → 318, → 258), and on the
 * screen the brightest parts lost their colour meanwhile, clipped
 * (DEVICE-TESTS.md 2026-12-08). Too dark loses nothing the keeper can't
 * bring back; too bright does.
 */
export const FIRST_STEP_GAIN = 0.5;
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
/**
 * …or this long from the first step until the picture is first as bright as
 * the reference: every window adds to how long a wrong first step shows (on
 * the test phone the mean gray value stayed within a gray level from frame to
 * frame then, DEVICE-TESTS.md 2026-12-08). Afterwards the longer window keeps
 * a dark or bright thing passing through the picture from moving the exposure.
 */
export const SETTLING_WINDOW_MS = 250;
/** …and over at least this many frames */
const BRIGHTNESS_MIN_FRAMES = 5;
/** a mean gray value within this share of the reference is left alone */
export const BRIGHTNESS_TOLERANCE = 0.06;
/**
 * exposure change = (reference / mean gray) to this power, until a change
 * has shown the camera's own. A gray value goes with the light to the power
 * of about 1 / 2.2 in a plain tone curve, but less on a phone's picture of a
 * white sheet: on the Android test phone the steps from a too-bright first
 * step went with the exposure to the powers 1 / 3.4, 1 / 2.8 and 1 / 2.0
 * (DEVICE-TESTS.md 2026-12-08), and 1.6 took three steps there.
 */
const GAIN_EXPONENT = 2.5;
/**
 * the power taken from a change stays within this. A fixed power more than
 * twice the camera's own swings for ever (2.5 on a camera whose gray value
 * goes with the light itself: ISO 358, 716, 358, …); one measured from the
 * last change doesn't, and the range bounds a change of the scene between
 * the two windows it is measured on.
 */
const GAIN_EXPONENT_RANGE = [1, 4] as const;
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
  /** the values offered are min + a whole number of these */
  step?: number;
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

/**
 * `v` as a value the camera offers in `r`: within its ends and the caller's
 * `lo`–`hi`, on its steps if it has any (counted from its minimum), else a
 * whole number. A camera that rounds a value between its steps to one would
 * report more than the 10 % from the one asked for that counts as taken.
 */
function pick(v: number, r: Range, lo = -Infinity, hi = Infinity): number {
  const min = Math.max(lo, r.min ?? -Infinity);
  const max = Math.min(hi, r.max ?? Infinity);
  const stepped = r.step !== undefined && r.step > 0 && Number.isFinite(r.step);
  const step = stepped ? r.step! : 1; // `!`: checked just above
  const from = stepped ? (r.min ?? 0) : 0;
  const eps = 1e-9;
  let k = Math.round((Math.min(max, Math.max(min, v)) - from) / step);
  if (from + k * step > max + eps) k = Math.floor((max - from) / step + eps);
  if (from + k * step < min - eps) k = Math.ceil((min - from) / step - eps);
  return Number((from + k * step).toFixed(6)); // no float noise in a request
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
        return { state, ...got, attempts, asking: false };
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
  return current() ? { state: 'refused', ...read(track), attempts, asking: false } : null;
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
    asking: false,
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

  const time = pick(maxMs * 10, caps.exposureTime); // 100 µs units
  if (!(time > 0 && time < now.timeMs * 10)) return report('unsupported'); // none shorter offered
  const iso = pick((FIRST_STEP_GAIN * now.iso * now.timeMs * 10) / time, caps.iso);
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
  /** from the first step until the picture is first as bright as the reference */
  private settling = false;
  /** the power the next change uses (GAIN_EXPONENT until a change has shown the camera's) */
  private gainExponent = GAIN_EXPONENT;
  /**
   * the last change, until the window after it: the mean gray value of the
   * window that asked for it and time × ISO before and after (as the camera
   * confirmed them)
   */
  private lastChange: { gray: number; ratio: number } | null = null;
  /**
   * the ISO the camera confirmed over the one asked for, at the last change
   * (within ISO_TOLERANCE, which counts as taken): asked for divided by it
   * next time, so a camera that always lands 8 % high still gets there
   */
  private isoBias = 1;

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
    this.asking(true);
    // what the picture looked like so far is what it should go on looking like
    this.reference = usable(this.autoGray) ? this.autoGray : null;
    const result = await shortenExposure(this.track, this.maxMs, this.wait, this.current);
    this.busy = false;
    this.sinceMs = null;
    this.checkedMs = null;
    this.settling = true;
    this.lastChange = null;
    this.isoBias = 1;
    if (result && this.current()) this.state = Object.freeze(result);
    else this.asking(false);
  }

  /** `exposure.asking`: a request is with the camera */
  private asking(on: boolean): void {
    if (this.state.asking !== on) this.state = Object.freeze({ ...this.state, asking: on });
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
    const windowMs = this.settling ? SETTLING_WINDOW_MS : BRIGHTNESS_WINDOW_MS;
    if (tMs - this.sinceMs < windowMs || this.frames < BRIGHTNESS_MIN_FRAMES) return;
    const gray = this.sum / this.frames;
    this.sinceMs = null;
    const last = this.lastChange;
    this.lastChange = null;
    if (this.reference === null) {
      // nothing usable came while the exposure was automatic: hold what the first
      // step gave, once that is a picture (not while the lens is covered). It
      // aimed low: darker than the automatic picture where the camera's ISO
      // report is the gain, but not clipped where it is twice it, as on the
      // test phone (undoing the half there kept it too bright for good)
      if (usable(gray)) this.reference = gray;
      this.settling = false;
      return;
    }
    if (last) this.learn(last, gray);
    if (Math.abs(gray - this.reference) <= BRIGHTNESS_TOLERANCE * this.reference) {
      this.settling = false;
      return;
    }
    const wanted = gray > 0 ? (this.reference / gray) ** this.gainExponent : MAX_STEP;
    this.adjust(Math.min(MAX_STEP, Math.max(1 / MAX_STEP, wanted)), gray);
  }

  /**
   * The power the camera's gray value showed over its last change (`last`:
   * the window before it and time × ISO after over before; `gray`: the window
   * after it), kept for the next change. A change that didn't move the gray
   * value the way of the exposure (the scene changed, or the picture clips)
   * shows nothing.
   */
  private learn(last: { gray: number; ratio: number }, gray: number): void {
    if (!(last.gray > 0 && gray > 0) || Math.abs(Math.log(last.ratio)) < 1e-3) return;
    const k = Math.log(gray / last.gray) / Math.log(last.ratio); // gray ∝ exposure^k
    if (!(k > 0) || !Number.isFinite(k)) return;
    const [lo, hi] = GAIN_EXPONENT_RANGE;
    this.gainExponent = Math.min(hi, Math.max(lo, 1 / k));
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
  private adjust(factor: number, gray: number): void {
    const { timeMs, iso } = this.state;
    const caps = capabilities(this.track);
    if (timeMs === null || iso === null || !caps.exposureTime || !caps.iso) return;
    // 100 µs units throughout
    const short = pick(this.maxMs * 10, caps.exposureTime);
    const product = timeMs * 10 * iso * factor; // units · ISO
    // the ISO to get, and the one to ask for to get it
    const wantIso = pick(product / short, caps.iso);
    const askIso = pick(wantIso / this.isoBias, caps.iso);
    if (!(short > 0 && wantIso > 0 && askIso > 0)) return;
    const longest = Math.max(short, LONGEST_MS * 10);
    // at least one unit
    const time = pick(product / wantIso, caps.exposureTime, 1, longest);
    if (Math.abs(time - timeMs * 10) < 1 && wantIso === iso) return; // at a limit
    this.busy = true;
    this.asking(true);
    const state: ExposureState = time <= short ? 'short' : 'long';
    void setManual(this.track, time, askIso, state, this.wait, this.current).then((result) => {
      this.busy = false;
      this.sinceMs = null;
      if (!result || !this.current()) {
        this.asking(false);
        return;
      }
      // what the camera confirmed, against what it had
      if (
        (result.state === 'short' || result.state === 'long') &&
        result.timeMs !== null &&
        result.iso !== null
      ) {
        const ratio = (result.timeMs * result.iso) / (timeMs * iso);
        this.lastChange = { gray, ratio };
        this.isoBias = Math.min(
          1 + ISO_TOLERANCE,
          Math.max(1 - ISO_TOLERANCE, result.iso / askIso),
        );
      }
      this.state = Object.freeze(result);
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
  asking: false,
});
