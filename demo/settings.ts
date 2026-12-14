/**
 * The demo's tracking settings and how the URL carries them (no DOM here, so
 * the precedence is unit-tested in Node: tests/demo/settings.test.ts).
 *
 * Two presets:
 * - **recommended** (the default, and `?fast`): ROI search, gyro and gravity
 *   on, quick pan off, the camera's exposure capped at 4 ms, content kept on
 *   screen 150 ms into a tracking gap. From Android device test 2
 *   (docs/improve-progress/device-test-2.md): every loss there was motion
 *   blur at the camera's own 10 to 20 ms exposure, a 150 ms hold removes
 *   about 90 % of the blinks, and quick pan never recovered a real frame.
 * - **plain** (`?plain`): every switch off, automatic exposure, 80 ms hold:
 *   the demo as it was before, to compare with.
 *
 * These are the demo's choices only: the library's own options stay opt-in.
 *
 * Precedence: the preset (`?plain` or `?fast`; when both are given the later
 * one in the query wins; neither: recommended), then each explicit flag on
 * top of it: `?roi`, `?quickpan` (`?quickpan=20`: on, 20 ms deadline),
 * `?gyro` (`?gyro=120`: on, `motion.maxCarryMs` 120), `?gravity`. A switch
 * is on with no value or `1`, `on`, `true`, `yes` (and, for `quickpan` and
 * `gyro`, a positive number), off with `0`, `off`, `false`, `no`.
 * `?exposure=4` (ms; `0`, `off` or `auto`: the camera's automatic
 * exposure), `?carry=150` (the hold, ms). A value that doesn't parse is
 * ignored (the preset's value stays), also for a switch.
 *
 * The hold (`carryMs`) and the gyro carry (`maxCarryMs`, library default
 * 150 ms) are separate: the hold is how long the demo keeps drawing content
 * after the last frame with a pose of its own; the gyro carry is how long
 * the tracker turns the last pose with the gyro. The recommended 150 ms hold
 * equals the default gyro carry, so with the gyro on the content is shown
 * exactly as long as it is still being turned; a longer hold shows the
 * pose the tracker holds (no longer turned) after that.
 */

/** What the settings panel and the URL control. */
export interface DemoSettings {
  /** `detector.roi`: search predicted tag edges first (module worker only) */
  roi: boolean;
  /** `detector.quickPan`: recover from blurred outlines (module worker only) */
  quickPan: boolean;
  /** `detector.quickPanDeadlineMs`; null: the library's default (12 ms) */
  quickPanDeadlineMs: number | null;
  /** `motion.gyro` */
  gyro: boolean;
  /** `motion.gravity` */
  gravity: boolean;
  /** `motion.maxCarryMs`; null: the library's default (150 ms) */
  maxCarryMs: number | null;
  /** `camera.maxExposureMs`; null: the camera's automatic exposure */
  exposureMs: number | null;
  /** how long content stays drawn after the last frame with its own pose, ms (`?carry=`) */
  carryMs: number;
}

export type PresetName = 'recommended' | 'plain';

export const RECOMMENDED: Readonly<DemoSettings> = Object.freeze({
  roi: true,
  quickPan: false,
  quickPanDeadlineMs: null,
  gyro: true,
  gravity: true,
  maxCarryMs: null,
  exposureMs: 4,
  carryMs: 150,
});

export const PLAIN: Readonly<DemoSettings> = Object.freeze({
  roi: false,
  quickPan: false,
  quickPanDeadlineMs: null,
  gyro: false,
  gravity: false,
  maxCarryMs: null,
  exposureMs: null,
  carryMs: 80,
});

export const PRESETS: Readonly<Record<PresetName, Readonly<DemoSettings>>> = Object.freeze({
  recommended: RECOMMENDED,
  plain: PLAIN,
});

/** The ranges the panel offers (the URL may go beyond them). */
export const RANGES = Object.freeze({
  /** 0 on the slider: automatic */
  exposureMs: { min: 0, max: 20, step: 0.5 },
  carryMs: { min: 0, max: 500, step: 10 },
  quickPanDeadlineMs: { min: 2, max: 40, step: 1 },
});

/** the library's quick-pan deadline when none is given, ms (src/worker/process.ts) */
export const DEFAULT_QUICKPAN_DEADLINE_MS = 12;

/** The query keys these settings own (rewritten by `writeSettings`). */
const OWNED = ['plain', 'fast', 'roi', 'quickpan', 'gyro', 'gravity', 'exposure', 'carry'];

/**
 * `?flag`, `=1`, `=on`, `=true`, `=yes`: true; `=0`, `=off`, `=false`,
 * `=no`: false; anything else: null (ignored: the preset's value stays).
 */
function flagValue(v: string): boolean | null {
  const x = v.trim().toLowerCase();
  if (['', '1', 'on', 'true', 'yes'].includes(x)) return true;
  if (['0', 'off', 'false', 'no'].includes(x)) return false;
  return null;
}

/** A switch that also takes a number (`?quickpan=20`, `?gyro=120`): a positive number turns it on. */
function flagOrNumber(v: string): boolean | null {
  const named = flagValue(v);
  if (named !== null) return named;
  const ms = Number(v);
  return v.trim() !== '' && ms > 0 && Number.isFinite(ms) ? true : null;
}

/** Which preset the query picks: the later of `plain` and `fast` (each only when not `=0`). */
export function presetOf(params: URLSearchParams): PresetName {
  let preset: PresetName = 'recommended';
  for (const [key, value] of params) {
    if (key === 'plain' && flagValue(value) === true) preset = 'plain';
    else if (key === 'fast' && flagValue(value) === true) preset = 'recommended';
  }
  return preset;
}

/** The settings a query asks for: its preset with each explicit flag on top. */
export function parseSettings(params: URLSearchParams): {
  preset: PresetName;
  settings: DemoSettings;
} {
  const preset = presetOf(params);
  const s: DemoSettings = { ...PRESETS[preset] };
  /** a switch's value in the query; null when it is absent or doesn't parse */
  const flag = (key: string): boolean | null => {
    const v = params.get(key);
    return v === null ? null : flagValue(v);
  };
  s.roi = flag('roi') ?? s.roi;
  s.gravity = flag('gravity') ?? s.gravity;
  // `?quickpan=20`, `?gyro=120`: on, with that number (only above 1 ms, as before)
  const quickPan = params.get('quickpan');
  const quickPanOn = quickPan === null ? null : flagOrNumber(quickPan);
  if (quickPanOn !== null) {
    s.quickPan = quickPanOn;
    const ms = Number(quickPan);
    if (s.quickPan && ms > 1 && Number.isFinite(ms)) s.quickPanDeadlineMs = ms;
  }
  const gyro = params.get('gyro');
  const gyroOn = gyro === null ? null : flagOrNumber(gyro);
  if (gyroOn !== null) {
    s.gyro = gyroOn;
    const ms = Number(gyro);
    if (s.gyro && ms > 1 && Number.isFinite(ms)) s.maxCarryMs = ms;
  }
  const exposure = params.get('exposure');
  if (exposure !== null) {
    const v = exposure.trim().toLowerCase();
    const ms = Number(v);
    if (v === 'auto' || v === 'off' || (v !== '' && ms === 0)) s.exposureMs = null;
    else if (v !== '' && ms > 0 && Number.isFinite(ms)) s.exposureMs = ms;
  }
  const carry = params.get('carry');
  if (carry !== null && carry.trim() !== '') {
    const ms = Number(carry);
    if (ms >= 0 && Number.isFinite(ms)) s.carryMs = ms;
  }
  return { preset, settings: s };
}

/**
 * Writes `settings` into `params` as the shortest query that reads back to
 * them: the preset (`plain`; recommended needs none) and each value that
 * differs from it. Other keys (`debug`, `bg`, …) keep their place.
 */
export function writeSettings(
  params: URLSearchParams,
  preset: PresetName,
  settings: DemoSettings,
): void {
  for (const key of OWNED) params.delete(key);
  const base = PRESETS[preset];
  if (preset === 'plain') params.set('plain', '');
  if (settings.roi !== base.roi) params.set('roi', settings.roi ? '1' : '0');
  if (
    settings.quickPan !== base.quickPan ||
    (settings.quickPan && settings.quickPanDeadlineMs !== base.quickPanDeadlineMs)
  ) {
    params.set('quickpan', settings.quickPan ? String(settings.quickPanDeadlineMs ?? '1') : '0');
  }
  if (settings.gyro !== base.gyro || (settings.gyro && settings.maxCarryMs !== base.maxCarryMs)) {
    params.set('gyro', settings.gyro ? String(settings.maxCarryMs ?? '1') : '0');
  }
  if (settings.gravity !== base.gravity) params.set('gravity', settings.gravity ? '1' : '0');
  if (settings.exposureMs !== base.exposureMs) {
    params.set('exposure', settings.exposureMs === null ? 'auto' : String(settings.exposureMs));
  }
  if (settings.carryMs !== base.carryMs) params.set('carry', String(settings.carryMs));
}

/**
 * What the tracker actually runs with: the quick-pan deadline only counts
 * while quick pan is on, the gyro carry only while the gyro is. The panel
 * keeps a number set before a switch went off (it comes back with the
 * switch), but the URL drops it, so the two compare by this.
 */
function effective(s: DemoSettings): DemoSettings {
  return {
    ...s,
    quickPanDeadlineMs: s.quickPan ? s.quickPanDeadlineMs : null,
    maxCarryMs: s.gyro ? s.maxCarryMs : null,
  };
}

/** The settings both ways equal (as the tracker runs them)? */
export function sameSettings(a: DemoSettings, b: DemoSettings): boolean {
  const x = effective(a);
  const y = effective(b);
  return (Object.keys(RECOMMENDED) as (keyof DemoSettings)[]).every((k) => x[k] === y[k]);
}

/** The preset `settings` equal, if any. */
export function presetMatching(settings: DemoSettings): PresetName | null {
  if (sameSettings(settings, RECOMMENDED)) return 'recommended';
  if (sameSettings(settings, PLAIN)) return 'plain';
  return null;
}

/**
 * Do the tracker's own options differ (so it has to be made again)? The hold
 * is the demo's alone and changes without a restart.
 */
export function needsRestart(a: DemoSettings, b: DemoSettings): boolean {
  const x = effective(a);
  const y = effective(b);
  return (Object.keys(RECOMMENDED) as (keyof DemoSettings)[]).some(
    (k) => k !== 'carryMs' && x[k] !== y[k],
  );
}

/**
 * The tracking switches as the HUD and the report show them, after the
 * worker kind is known (the inline path has no ROI search or quick pan).
 */
export function flagsText(s: DemoSettings, worker: 'module' | 'inline'): string {
  return [
    worker === 'module' && s.roi && 'roi',
    worker === 'module' &&
      s.quickPan &&
      (s.quickPanDeadlineMs ? `quickpan=${s.quickPanDeadlineMs}` : 'quickpan'),
    s.gyro && (s.maxCarryMs ? `gyro=${s.maxCarryMs}` : 'gyro'),
    s.gravity && 'gravity',
  ]
    .filter(Boolean)
    .join(' ');
}

/** One line for the history and the recording: what changed from `a` to `b`. */
export function changeText(a: DemoSettings, b: DemoSettings): string {
  const show = (k: keyof DemoSettings, v: DemoSettings[keyof DemoSettings]): string => {
    if (typeof v === 'boolean') return v ? 'on' : 'off';
    if (v === null) return k === 'exposureMs' ? 'auto' : 'default';
    return `${v} ms`;
  };
  const names: Record<keyof DemoSettings, string> = {
    roi: 'roi',
    quickPan: 'quickpan',
    quickPanDeadlineMs: 'quickpan deadline',
    gyro: 'gyro',
    gravity: 'gravity',
    maxCarryMs: 'gyro carry',
    exposureMs: 'exposure',
    carryMs: 'hold',
  };
  return (Object.keys(names) as (keyof DemoSettings)[])
    .filter((k) => a[k] !== b[k])
    .map((k) => `${names[k]} ${show(k, b[k])}`)
    .join(', ');
}
