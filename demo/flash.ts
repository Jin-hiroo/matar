/**
 * Keeps the flash of the first short exposure off the screen (demo only).
 *
 * With `?exposure=4` the tracker switches the camera from its automatic
 * exposure to a short one with the ISO scaled from what the camera reported,
 * and on the Android test phone that report was about twice the gain in use:
 * the picture jumped from a mean gray value of 140 to 188 for 0.75 s until the
 * exposure keeper corrected it (DEVICE-TESTS.md 2026-12-08). The camera
 * applies a request on its next frame, while the state the tracker reports
 * changes only once the camera has confirmed it (0.5 s later), so the guard
 * starts on `exposure.asking` with the state still `'pending'` or `'auto'`:
 * the first step, sent.
 *
 * Until then it keeps the mean gray value under the automatic exposure (a
 * running mean, the reference). From the first step on, each frame is drawn
 * darker or brighter by (reference / mean gray)^DISPLAY_GAMMA on its linear
 * light (`scene.backgroundIntensity`); a frame from before the camera applied
 * it is about as bright as the reference and stays about as it is. Once the
 * camera has gone QUIET_MS and QUIET_FRAMES measured frames on the short
 * exposure without a request (the keeper is done correcting; a later request
 * is about the scene, not the switch), or went back to its own exposure, or after
 * GUARD_MS, the factor
 * goes back to 1 over FADE_MS (from what each frame needs, so a picture that
 * changes meanwhile is followed), and the guard watches for a first step
 * again with a new reference. A new camera (state `'pending'`, nothing asked)
 * ends a correction at once: its picture has nothing to do with the last.
 * What the tracker analyses is unchanged; parts of the picture that clipped at white stay a
 * flat gray while it is darkened. The factor belongs to the analysed frame:
 * the demo uses it only where that frame is the picture drawn (`bg=frame`,
 * `bg=video`, not `bg=live`).
 *
 * Input: each pose event's `stats.camera.exposure`, mean gray value (0–255)
 * and timestamp (ms). Output: a factor on that frame's picture's linear light.
 */
import type { CameraExposure } from '../src/types.js';

/**
 * the correction ends once the camera has been this long on the short
 * exposure without a request, ms. While the keeper is still correcting it asks
 * again within its 0.25 s window of a confirmation; ending on the picture
 * being close instead let go between two corrections on the phone (154, then
 * 143 0.3 s later, against 145: a step of 6 gray levels on the screen,
 * DEVICE-TESTS.md 2026-12-08).
 */
export const QUIET_MS = 500;
/**
 * …and over at least this many frames with a gray value, counted from the
 * first (as the keeper's window): the keeper decides on no fewer than 5 (a
 * slow camera's 5 can take longer than QUIET_MS), and its request may show a
 * frame late
 */
export const QUIET_FRAMES = 7;
/** the correction ends after this long however far off the picture still is, ms */
export const GUARD_MS = 5000;
/** the factor goes back to 1 over this long, ms */
export const FADE_MS = 500;
/** a gray value goes with linear light to about the power 1 / this */
const DISPLAY_GAMMA = 2.2;
/** the factor stays within this */
const FACTOR_RANGE = [0.25, 4] as const;
/** weight of the newest frame in the reference */
const REF_WEIGHT = 0.2;
/** mean gray values outside this are no reference (a covered lens, a burnt-out picture) */
const REFERENCE_RANGE = [24, 240] as const;

type Exposure = Pick<CameraExposure, 'state' | 'asking'>;

export class FlashGuard {
  private phase: 'watch' | 'guard' | 'fade' = 'watch';
  /** running mean gray value under the automatic exposure; null: none yet */
  private ref: number | null = null;
  private guardFrom = 0;
  /** since when the camera has been on the short exposure without a request, ms; null: it isn't */
  private quietFrom: number | null = null;
  /** frames with a gray value since `quietFrom` (the first of them) */
  private quietFrames = 0;
  private fadeAt = 0;
  private factor = 1;
  /** what the last frame with a gray value needed to look as bright as the reference */
  private needed = 1;

  /** One pose event; returns the factor for that frame's picture. */
  frame(exposure: Exposure, brightness: number | null, tMs: number): number {
    if (this.phase !== 'watch' && exposure.state === 'pending' && !exposure.asking) {
      // a new camera (a reacquire starts a new keeper), or the first step
      // abandoned with its camera: nothing of the last picture applies
      this.phase = 'watch';
      this.ref = null;
    }
    if (this.phase === 'watch') this.watch(exposure, brightness, tMs);
    else if (this.phase === 'guard') this.guard(exposure, brightness, tMs);
    else this.fade(brightness, tMs);
    return this.factor;
  }

  /** what a frame as bright as `gray` needs (the last one's if it has none) */
  private need(gray: number | null): number {
    if (gray !== null && gray > 0 && this.ref !== null) {
      this.needed = clamp((this.ref / gray) ** DISPLAY_GAMMA);
    }
    return this.needed;
  }

  private watch(exposure: Exposure, gray: number | null, tMs: number): void {
    this.factor = 1;
    const automatic = exposure.state === 'pending' || exposure.state === 'auto';
    if (!automatic) return;
    if (exposure.asking) {
      // the first step is with the camera
      if (this.ref === null) return; // nothing to hold it to
      this.phase = 'guard';
      this.guardFrom = tMs;
      this.quietFrom = null;
      this.needed = 1;
      this.guard(exposure, gray, tMs);
      return;
    }
    if (gray === null || gray < REFERENCE_RANGE[0] || gray > REFERENCE_RANGE[1]) return;
    this.ref = this.ref === null ? gray : this.ref + REF_WEIGHT * (gray - this.ref);
  }

  private guard(exposure: Exposure, gray: number | null, tMs: number): void {
    this.factor = this.need(gray);
    const { state, asking } = exposure;
    const manual = state === 'short' || state === 'long';
    if (!manual || asking) this.quietFrom = null;
    else if (gray !== null && (this.quietFrom === null || tMs < this.quietFrom)) {
      // from the first measured frame, as the keeper's window
      this.quietFrom = tMs;
      this.quietFrames = 0;
    }
    if (this.quietFrom !== null && gray !== null) this.quietFrames++;
    // the keeper is done: confirmed, and nothing asked since for a while
    const settled =
      this.quietFrom !== null &&
      tMs - this.quietFrom >= QUIET_MS &&
      this.quietFrames >= QUIET_FRAMES;
    // the camera is on its own exposure again (refused, or already short enough)
    const ended = !asking && !manual;
    if (settled || ended || tMs - this.guardFrom >= GUARD_MS || tMs < this.guardFrom) {
      this.phase = 'fade';
      this.fadeAt = tMs;
    }
  }

  /**
   * From what each frame needs to 1, evenly in brightness ratio: a picture
   * that changes meanwhile (the camera back on its own exposure the frame
   * after a refusal) is followed, not drawn with an earlier frame's factor.
   */
  private fade(gray: number | null, tMs: number): void {
    const done = (tMs - this.fadeAt) / FADE_MS;
    if (!(done < 1) || tMs < this.fadeAt) {
      // back to watching, for the next camera's first step
      this.phase = 'watch';
      this.ref = null;
      this.factor = 1;
      return;
    }
    this.factor = this.need(gray) ** (1 - done);
  }
}

function clamp(v: number): number {
  return Math.min(FACTOR_RANGE[1], Math.max(FACTOR_RANGE[0], v));
}
