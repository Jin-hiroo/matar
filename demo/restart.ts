/**
 * The demo's bookkeeping around making the tracker again after a settings
 * change (demo/main.ts), kept apart from the DOM so it is unit-tested in
 * Node (tests/demo/restart.test.ts):
 *
 * - `nextIntrinsics`: what the next tracker starts from. The focal length
 *   the running one measured or was given goes on; a tracker that has not
 *   sent a pose yet (its camera is still opening) goes on with what it was
 *   started from, not the prior.
 * - `intrinsicsCamera`, `otherCamera`: the camera those were measured on
 *   (its label), so a restart whose camera opens on another lens (the
 *   library falls back to the default camera when the one its lens rule
 *   picks does not open) starts again from the prior.
 * - `needsRestartFrom`, `holdEntry`, `pendingText`: a change waits
 *   (RESTART_DEBOUNCE_MS, or until a clip is saved) before the tracker is
 *   made again, so what the tracker runs (the settings it was made with)
 *   and what the panel asks for differ for a while. The recording, the HUD
 *   and the report describe the running tracker; the panel says what is
 *   pending.
 *
 * Intrinsics px at the analysed frame size; times ms.
 */
import type { CameraIntrinsics, FocalSource } from '../src/types.js';
import { changeText, needsRestart, type DemoSettings } from './settings.js';

/** What a tracker was made with and what it has reported. */
export interface RunningTracker {
  /** the settings it was made with (the hold changes without a restart: see `holdEntry`) */
  settings: DemoSettings;
  /** `?debug` when it was made (a tracker option) */
  debug: boolean;
  /** the intrinsics it was started from (`TrackerOptions.intrinsics`); null: the prior */
  startIntrinsics: CameraIntrinsics | null;
  /** the camera `startIntrinsics` were measured on (its label); null: none carried, or unknown */
  startCamera: string | null;
  /** the focal-length source of its newest pose or intrinsics event; null before its first */
  focalSource: FocalSource | null;
  /** its camera's label, from its first pose event; null before it */
  camera: string | null;
}

/**
 * The intrinsics the next tracker starts from, after `old`:
 * - no pose yet: what `old` was started from (a restart soon after another
 *   keeps the measured focal length the one before had carried over);
 * - a prior: `saved` (the calibration restored at Start), else the prior;
 * - measured or provided: `inUse` (the tracker's own), else what it started from.
 */
export function nextIntrinsics(
  old: Pick<RunningTracker, 'startIntrinsics' | 'focalSource'>,
  inUse: CameraIntrinsics | null,
  saved: CameraIntrinsics | null,
): CameraIntrinsics | null {
  if (old.focalSource === null) return old.startIntrinsics;
  if (old.focalSource === 'prior') return saved;
  return inUse ?? old.startIntrinsics;
}

/** The camera (label) the intrinsics `nextIntrinsics` picks were measured on, by the same rule. */
export function intrinsicsCamera(
  old: Pick<RunningTracker, 'startCamera' | 'focalSource' | 'camera'>,
  savedCamera: string | null,
): string | null {
  if (old.focalSource === null) return old.startCamera;
  if (old.focalSource === 'prior') return savedCamera;
  return old.camera ?? old.startCamera;
}

/**
 * Did a tracker open another camera than the one its start intrinsics were
 * measured on? Unknown either way (no label): no.
 */
export function otherCamera(startCamera: string | null, label: string): boolean {
  return startCamera !== null && label !== '' && label !== startCamera;
}

/** Does `next` (from the panel) need a tracker other than `running`? */
export function needsRestartFrom(
  running: Pick<RunningTracker, 'settings' | 'debug'>,
  next: { settings: DemoSettings; debug: boolean },
): boolean {
  return needsRestart(running.settings, next.settings) || running.debug !== next.debug;
}

/**
 * The settings a hold-only change records: the running tracker's switches
 * with the new hold (the hold applies at once; a pending switch does not).
 */
export function holdEntry(running: DemoSettings, carryMs: number): DemoSettings {
  return { ...running, carryMs };
}

/**
 * The panel's status line while a restart waits: what will change (the hold
 * left out: it already applies), and what it waits for.
 */
export function pendingText(
  running: Pick<RunningTracker, 'settings' | 'debug'>,
  next: { settings: DemoSettings; debug: boolean },
  forClip: boolean,
): string {
  const what = [
    changeText(holdEntry(running.settings, next.settings.carryMs), next.settings),
    running.debug !== next.debug && `debug ${next.debug ? 'on' : 'off'}`,
  ]
    .filter(Boolean)
    .join(', ');
  return forClip
    ? `pending until the clip is saved: ${what}`
    : `pending: ${what} (restarting the tracker in a moment)`;
}
