/**
 * The pure parts of scripts/clip-to-recording.ts, kept apart so they are
 * unit-tested (tests/scripts/clip-align.test.ts):
 *
 * - `clockShift`: the shift (ms) that puts a clip's frames on its session's
 *   display clock, by matching tag corners, with quality gates so a wrong
 *   session or a still clip is rejected instead of reported as a match.
 * - `clipSettings`: the session's settings entry a clip ran under, and the
 *   later ones inside it that change what the detector does.
 * - `parseFramePts`, `framePtsMs`: frame times from ffprobe's CSV, one line
 *   per frame, keeping a placeholder for a line that doesn't parse so the
 *   frames after it keep their own times.
 *
 * Times ms; corners px in the analysed frame (both recordings must be at the
 * same size: corners are compared as they are).
 */
import {
  settingsChanges,
  settingsFor,
  type RecordedFrame,
  type RecordedSettings,
  type Recording,
} from '../demo/recording.js';

/** shifts tried: ±SHIFT_RANGE_MS in SHIFT_STEP_MS steps */
export const SHIFT_RANGE_MS = 1000;
export const SHIFT_STEP_MS = 2;
/** a clip frame is paired with the session frame nearest in time, within this, ms */
const PAIR_WITHIN_MS = 16;
/** a pair needs this many shared tags */
const MIN_SHARED_TAGS = 4;
/** one frame's corner difference counts at most this, px (and an unpaired frame counts this) */
export const CAP_PX = 30;
/** a shift needs this many paired frames */
export const MIN_FRAMES = 30;
/** the best mean corner difference must be under this, px: the same picture, not just the same board */
export const MAX_MATCH_PX = 1;
/** shifts within this of the best mean (px, or MATCH_TOL_FRAC of it) are one run; its middle is taken */
const MATCH_TOL_PX = 0.01;
const MATCH_TOL_FRAC = 0.05;
/**
 * The best must stand out: at about these distances from it, ms, the mean
 * must be at least CONTRAST_FACTOR times the best and CONTRAST_PX above it.
 * A camera held still gives about the same corners at every shift. Each
 * distance is rounded up to a whole number of the session's median frame
 * interval over the clip, so the shifted frames pair with session frames
 * whatever rate the session analysed at (at 15 fps, 50 and 100 ms fall
 * between its frames),
 * and only frames paired both at the best and at the shift count, at least
 * CONTRAST_MIN_FRAMES of them.
 */
const CONTRAST_AT_MS = [50, 100];
const CONTRAST_FACTOR = 2;
const CONTRAST_PX = 0.5;
/** frames that must pair both at the best and at a contrast shift (fewer: rejected) */
const CONTRAST_MIN_FRAMES = 20;

export type ClockShift =
  | {
      ok: true;
      /** add to the clip's times */
      shiftMs: number;
      /** mean corner difference over the matched frames at the shift, px */
      costPx: number;
      /** clip frames matched */
      frames: number;
      /** the run of shifts as good as the best, ms (the shift is its middle) */
      run: [number, number];
    }
  | {
      ok: false;
      /** why no shift was taken */
      reason: string;
      /** the best shift found and its numbers, where there was one */
      shiftMs?: number;
      costPx?: number;
      frames?: number;
    };

type Frame = Pick<RecordedFrame, 't' | 'tags'>;

/**
 * The shift (ms) that puts `clip`'s frames on `session`'s clock. Each clip
 * frame with 4 or more tags is paired with the session frame nearest in time
 * (within 16 ms) and scored by the mean distance of their shared corners.
 * First pass: the shift with the lowest mean over the frames paired there
 * (at least 30). Second pass: every shift scored on that fixed set of frames
 * (a frame without a pair counts the cap), so the score no longer drops
 * where a poorly matching frame falls out of the set; the shifts within a
 * small tolerance of the best form a run, and its middle is the answer.
 * Rejected: no shift with 30 frames, a best mean over 1 px (another
 * session, or another frame size), or a best that doesn't stand out from
 * the shifts about 50 and 100 ms away (too little motion to tell; see
 * CONTRAST_AT_MS).
 */
export function clockShift(clip: readonly Frame[], session: readonly Frame[]): ClockShift {
  const frames = clip.filter((f) => f.tags.length >= MIN_SHARED_TAGS);
  const errs = new Float64Array(frames.length);
  /** each frame's corner difference at `shift` into `errs` (NaN: not paired); the count paired */
  const pairAt = (shift: number): number => {
    let j = 0;
    let n = 0;
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i]!; // `!`: i < length
      const t = f.t + shift;
      while (j + 1 < session.length && session[j + 1]!.t <= t) j++; // `!`: j + 1 < length
      const a = session[j];
      const b = session[j + 1];
      const p = a && b && Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a;
      errs[i] = NaN;
      if (!p || Math.abs(p.t - t) > PAIR_WITHIN_MS) continue;
      let d = 0;
      let m = 0;
      for (const tag of f.tags) {
        const o = p.tags.find((q) => q[0] === tag[0]);
        if (!o) continue;
        for (let k = 1; k <= 8; k++) d += Math.abs(tag[k]! - o[k]!); // `!`: id, 8 corner values, bits, margin
        m += 8;
      }
      if (m < 8 * MIN_SHARED_TAGS) continue;
      errs[i] = Math.min(d / m, CAP_PX);
      n++;
    }
    return n;
  };

  // pass 1: the best shift over whichever frames pair there
  let first = NaN;
  let firstCost = Infinity;
  for (let s = -SHIFT_RANGE_MS; s <= SHIFT_RANGE_MS; s += SHIFT_STEP_MS) {
    const n = pairAt(s);
    if (n < MIN_FRAMES) continue;
    let sum = 0;
    for (const e of errs) if (!Number.isNaN(e)) sum += e;
    if (sum / n < firstCost) {
      firstCost = sum / n;
      first = s;
    }
  }
  if (!Number.isFinite(firstCost)) {
    return { ok: false, reason: `fewer than ${MIN_FRAMES} frames could be compared at any shift` };
  }

  // pass 2: every shift on the frames paired at the first pass's best
  pairAt(first);
  const set: number[] = [];
  errs.forEach((e, i) => {
    if (!Number.isNaN(e)) set.push(i);
  });
  const costOn = (shift: number): number => {
    pairAt(shift);
    let sum = 0;
    for (const i of set) {
      const e = errs[i]!; // `!`: i < length
      sum += Number.isNaN(e) ? CAP_PX : e;
    }
    return sum / set.length;
  };
  const shifts: number[] = [];
  const costs: number[] = [];
  let bestK = 0;
  for (let s = -SHIFT_RANGE_MS; s <= SHIFT_RANGE_MS; s += SHIFT_STEP_MS) {
    shifts.push(s);
    costs.push(costOn(s));
    if (costs.at(-1)! < costs[bestK]!) bestK = costs.length - 1; // `!`: just pushed; bestK < length
  }
  const best = costs[bestK]!; // `!`: bestK < length
  const tol = Math.max(MATCH_TOL_PX, MATCH_TOL_FRAC * best);
  let lo = bestK;
  let hi = bestK;
  while (lo > 0 && costs[lo - 1]! <= best + tol) lo--; // `!`: lo − 1 ≥ 0
  while (hi + 1 < costs.length && costs[hi + 1]! <= best + tol) hi++; // `!`: hi + 1 < length
  const shiftMs = Math.round((shifts[lo]! + shifts[hi]!) / 2); // `!`: lo, hi < length
  const found = { shiftMs, costPx: best, frames: set.length };
  if (best > MAX_MATCH_PX) {
    return {
      ok: false,
      reason: `the corners differ by ${best.toFixed(2)} px at best (over ${MAX_MATCH_PX} px): not this session's clip, or another frame size`,
      ...found,
    };
  }
  // the contrast: on the frames paired both at the shift and d away, at whole session intervals
  pairAt(shiftMs);
  const atBest = errs.slice();
  // the session's frame rate over the clip (it may have analysed at another rate before)
  const from = frames[0]!.t + shiftMs; // `!`: pass 1 found 30 or more frames
  const to = frames.at(-1)!.t + shiftMs;
  const dtMs = medianInterval(session.filter((f) => f.t >= from && f.t <= to));
  let prevD = 0;
  for (const want of CONTRAST_AT_MS) {
    let d = dtMs * Math.max(1, Math.ceil(want / dtMs - 1e-6));
    if (d <= prevD) d = prevD + dtMs;
    prevD = d;
    // the side that stands out least: its mean d away, at the best, and by how much it clears the floor
    let worst: { near: number; at: number; margin: number } | null = null;
    for (const side of [-d, d]) {
      pairAt(shiftMs + side);
      let n = 0;
      let sumAt = 0;
      let sumNear = 0;
      for (let i = 0; i < errs.length; i++) {
        const a = atBest[i]!; // `!`: same length
        const e = errs[i]!; // `!`: i < length
        if (Number.isNaN(a) || Number.isNaN(e)) continue;
        n++;
        sumAt += a;
        sumNear += e;
      }
      if (n < CONTRAST_MIN_FRAMES) continue;
      const near = sumNear / n;
      const at = sumAt / n;
      const margin = near - Math.max(CONTRAST_FACTOR * at, at + CONTRAST_PX);
      if (!worst || margin < worst.margin) worst = { near, at, margin };
    }
    const shown = `${Math.round(d)} ms`;
    if (!worst) {
      return {
        ok: false,
        reason: `too few frames to tell the shifts apart: under ${CONTRAST_MIN_FRAMES} pair both at the best and ${shown} from it`,
        ...found,
      };
    }
    if (worst.margin < 0) {
      return {
        ok: false,
        reason: `too little motion to align: ${worst.near.toFixed(2)} px ${shown} from the best against ${worst.at.toFixed(2)} px at it`,
        ...found,
      };
    }
  }
  return { ok: true, ...found, run: [shifts[lo]!, shifts[hi]!] }; // `!`: as above
}

/** The median time between consecutive session frames, ms (1/30 s with fewer than two). */
function medianInterval(session: readonly Frame[]): number {
  const dts: number[] = [];
  for (let i = 1; i < session.length; i++) {
    const dt = session[i]!.t - session[i - 1]!.t; // `!`: i < length
    if (dt > 0) dts.push(dt);
  }
  if (!dts.length) return 1000 / 30;
  dts.sort((a, b) => a - b);
  return dts[dts.length >> 1]!; // `!`: non-empty
}

/**
 * How long before the recorder's start (`RecordedClip.startAt`) a clip's
 * first frame may be, ms: about 320 on the Android test phone, the clock
 * shift `clockShift` finds. The window for the settings at the clip's start
 * begins here until the shift is known.
 */
export const CLIP_LEAD_MS = 500;

/** Do two settings entries run the detector differently (ROI search, quick pan and its deadline)? */
function detectorDiffers(a: RecordedSettings, b: RecordedSettings): boolean {
  if (a.roi !== b.roi || a.quickPan !== b.quickPan) return true;
  return a.quickPan && (a.quickPanDeadlineMs ?? null) !== (b.quickPanDeadlineMs ?? null);
}

/**
 * The session's settings over a clip shown from `fromMs` to `toMs` on the
 * session's clock:
 * - `atStart`: the entry its first session frame ran under (null: no frame
 *   there, or a recording without settings);
 * - `startDiffers`: `atStart` runs the detector otherwise than `used` (the
 *   settings a clip was processed with before its shift was known);
 * - `changes`: the later entries within the clip that run the detector
 *   otherwise than the entry before them (a hold change or another switch
 *   does not).
 */
export function clipSettings(
  session: { frames: readonly Pick<RecordedFrame, 'id' | 't'>[] } & Pick<Recording, 'settings'>,
  fromMs: number,
  toMs: number,
  used?: RecordedSettings | null,
): { atStart: RecordedSettings | null; startDiffers: boolean; changes: RecordedSettings[] } {
  const inClip = session.frames.filter((f) => f.t >= fromMs && f.t <= toMs);
  const firstId = inClip[0]?.id;
  const lastId = inClip.at(-1)?.id;
  if (firstId === undefined || lastId === undefined) {
    return { atStart: null, startDiffers: false, changes: [] };
  }
  const atStart = settingsFor(session, firstId);
  if (!atStart) return { atStart, startDiffers: false, changes: [] };
  const changes: RecordedSettings[] = [];
  let before = atStart;
  for (const e of settingsChanges(session, firstId, lastId)) {
    if (detectorDiffers(e, before)) changes.push(e);
    before = e;
  }
  return { atStart, startDiffers: !!used && detectorDiffers(atStart, used), changes };
}

/**
 * ffprobe's CSV of one time per frame (`-show_entries
 * frame=best_effort_timestamp_time -of csv=p=0`): seconds per line, null
 * where a line doesn't parse (`N/A`). A trailing empty line ends the list;
 * an empty line inside it is a frame without a time.
 */
export function parseFramePts(csv: string): (number | null)[] {
  const lines = csv.split(/\r?\n/);
  while (lines.length && lines.at(-1)!.trim() === '') lines.pop(); // `!`: length > 0
  return lines.map((l) => {
    const v = Number.parseFloat(l.trim().replace(/,+$/, ''));
    return Number.isFinite(v) ? v : null;
  });
}

/**
 * Frame times, ms from the first frame with a time. A frame without one is
 * placed between its neighbours with times (in proportion to its place), or
 * 1/30 s on from the nearest one at either end; `missing` counts them.
 */
export function framePtsMs(pts: readonly (number | null)[]): { ms: number[]; missing: number } {
  const known = pts.flatMap((v, i) => (v === null ? [] : [i]));
  const missing = pts.length - known.length;
  if (!known.length) return { ms: pts.map((_, i) => (i * 1000) / 30), missing };
  const t0 = pts[known[0]!]!; // `!`: known is non-empty and lists non-null entries
  const ms = new Array<number>(pts.length);
  for (const i of known) ms[i] = (pts[i]! - t0) * 1000; // `!`: known lists non-null entries
  let k = 0; // known[k] is the first known index at or after i
  for (let i = 0; i < pts.length; i++) {
    while (k < known.length && known[k]! < i) k++; // `!`: k < length
    if (pts[i] !== null) continue;
    const after = known[k];
    const before = known[k - 1];
    if (before !== undefined && after !== undefined) {
      ms[i] = ms[before]! + ((ms[after]! - ms[before]!) * (i - before)) / (after - before); // `!`: known indices are filled
    } else if (before !== undefined) {
      ms[i] = ms[before]! + ((i - before) * 1000) / 30; // `!`: as above
    } else {
      ms[i] = ms[after!]! - ((after! - i) * 1000) / 30; // `!`: known is non-empty, so one side exists
    }
  }
  return { ms, missing };
}
