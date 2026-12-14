/**
 * The demo's restart bookkeeping (demo/restart.ts): the focal length a new
 * tracker starts from, and what is running against what is pending
 * (review findings 1 and 2 of device-test-3-review.md).
 */
import { describe, expect, it } from 'vitest';
import { holdEntry, needsRestartFrom, nextIntrinsics, pendingText } from '../../demo/restart.js';
import { RECOMMENDED, type DemoSettings } from '../../demo/settings.js';
import type { CameraIntrinsics } from '../../src/types.js';

const k = (fx: number): CameraIntrinsics => ({
  width: 640,
  height: 480,
  fx,
  fy: fx,
  cx: 319.5,
  cy: 239.5,
});
const measured = k(474.4);
const saved = k(500);

describe('nextIntrinsics', () => {
  it('carries the measured focal length on', () => {
    expect(nextIntrinsics({ startIntrinsics: null, focalSource: 'estimated' }, measured, null)).toBe(measured); // prettier-ignore
    expect(nextIntrinsics({ startIntrinsics: saved, focalSource: 'provided' }, saved, saved)).toBe(saved); // prettier-ignore
  });

  it('a tracker without a pose yet passes on what it started from (finding 1)', () => {
    // the second restart comes while the first new tracker's camera still opens: its
    // own intrinsics are not known yet and its source is not "prior"
    const second = { startIntrinsics: measured, focalSource: null };
    expect(nextIntrinsics(second, null, null)).toBe(measured);
    expect(nextIntrinsics(second, null, saved)).toBe(measured);
    // a tracker that started from the prior and has no pose: the prior again
    expect(nextIntrinsics({ startIntrinsics: null, focalSource: null }, null, null)).toBeNull();
  });

  it('a tracker on the prior starts the next from the saved calibration or the prior', () => {
    expect(nextIntrinsics({ startIntrinsics: null, focalSource: 'prior' }, k(879), saved)).toBe(saved); // prettier-ignore
    expect(nextIntrinsics({ startIntrinsics: null, focalSource: 'prior' }, k(879), null)).toBeNull(); // prettier-ignore
  });

  it('three restarts in a row keep the measured focal length', () => {
    // Start from the prior, measure, then two quick changes: every tracker after the
    // first starts from the measured one whether it got a pose before the next change
    let old = { startIntrinsics: null as CameraIntrinsics | null, focalSource: 'estimated' as const }; // prettier-ignore
    let start = nextIntrinsics(old, measured, null);
    expect(start).toBe(measured);
    for (let i = 0; i < 3; i++) {
      start = nextIntrinsics({ startIntrinsics: start, focalSource: null }, null, null);
      expect(start).toBe(measured);
    }
    old = { startIntrinsics: start, focalSource: 'estimated' };
    expect(nextIntrinsics(old, measured, null)).toBe(measured);
  });
});

describe('running and pending settings (finding 2)', () => {
  const running = { settings: { ...RECOMMENDED }, debug: false };

  it('a hold change records the running switches with the new hold', () => {
    // Gravity off and the hold at 300 ms at once: gravity waits for the restart
    const asked: DemoSettings = { ...RECOMMENDED, gravity: false, carryMs: 300 };
    expect(holdEntry(running.settings, asked.carryMs)).toEqual({ ...RECOMMENDED, carryMs: 300 });
    expect(needsRestartFrom(running, { settings: asked, debug: false })).toBe(true);
  });

  it('a switch turned off and on again needs no restart', () => {
    const off = { ...RECOMMENDED, roi: false };
    expect(needsRestartFrom(running, { settings: off, debug: false })).toBe(true);
    expect(needsRestartFrom(running, { settings: { ...off, roi: true }, debug: false })).toBe(false); // prettier-ignore
    // the hold alone, or a number kept for an off switch, never does
    expect(needsRestartFrom(running, { settings: { ...RECOMMENDED, carryMs: 400 }, debug: false })).toBe(false); // prettier-ignore
    expect(needsRestartFrom(running, { settings: { ...RECOMMENDED, quickPanDeadlineMs: 30 }, debug: false })).toBe(false); // prettier-ignore
    expect(needsRestartFrom(running, { settings: RECOMMENDED, debug: true })).toBe(true);
  });

  it('says what is pending, without the hold, and what it waits for', () => {
    const asked = { settings: { ...RECOMMENDED, gravity: false, carryMs: 300 }, debug: true };
    expect(pendingText(running, asked, false)).toBe(
      'pending: gravity off, debug on (restarting the tracker in a moment)',
    );
    expect(pendingText(running, asked, true)).toBe(
      'pending until the clip is saved: gravity off, debug on',
    );
  });
});
