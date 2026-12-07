/**
 * `ExposureKeeper` (src/camera/exposure.ts) against a simulated camera whose
 * picture gets brighter with light × exposure time × gain, the way a gray
 * value does (a power of 1 / 2.2 unless given, clipped at white): the brightness the
 * automatic exposure gave is held through changes of light, a wrong ISO
 * report and the ISO's limits, and a camera that refuses is left alone.
 */
import { describe, expect, it } from 'vitest';
import { FakeTrack } from './__tests__/fake-media.js';
import {
  AUTO_RECHECK_MS,
  BRIGHTNESS_TOLERANCE,
  EXPOSURE_ATTEMPTS,
  ExposureKeeper,
  FIRST_STEP_GAIN,
} from './exposure.js';

/** what the Android test phone offers (DEVICE-TESTS.md): 0–150 ms, ISO 12–3200 */
const CAPS = {
  exposureMode: ['continuous', 'manual'],
  exposureTime: { min: 0, max: 1500 },
  iso: { min: 12, max: 3200 },
};
/**
 * light × ms × gain that gives white. The default: a room where the automatic
 * 10 ms needs a gain of 251 (the test phone reported ISO 250 there); DIM: one
 * where it needs 1885
 */
const WHITE = 16_000;
const DIM = 120_000;
const FRAME_MS = 1000 / 30;

interface Set {
  exposureMode?: string;
  exposureTime?: number;
  iso?: number;
}

/**
 * A camera in `light`: automatic at `autoMs` with the gain that makes its
 * picture `autoGray`, reported as ISO `reportedIso` (the gain itself unless
 * given: one phone reported 250 whatever it used).
 */
class Camera {
  readonly track: FakeTrack;
  light = 1;
  autoMs: number;
  /** what the automatic exposure aims the mean gray value at */
  readonly autoGray: number;
  private manual: { ms: number; gain: number } | null = null;
  /** `exposureTime` of manual sets is taken (false: kept as it was, like the test phone at times) */
  takesTime = true;
  /** the ISO a manual set gets, from the one asked for (default: that one) */
  isoTaken: (asked: number) => number = (asked) => asked;

  private readonly white: number;
  /** the gray value goes with light × time × gain to the power 1 / this */
  private readonly gamma: number;

  constructor(o: {
    autoMs: number;
    autoGray?: number;
    reportedIso?: number;
    white?: number;
    gamma?: number;
    caps?: Record<string, unknown>;
  }) {
    this.autoMs = o.autoMs;
    this.autoGray = o.autoGray ?? 110;
    this.white = o.white ?? WHITE;
    this.gamma = o.gamma ?? 2.2;
    this.track = new FakeTrack('c0', 'camera 0, facing back', o.caps ?? CAPS, {});
    const reported = o.reportedIso;
    this.report = () => {
      const t = this.track.settings;
      if (this.manual) {
        t.exposureMode = 'manual';
        t.exposureTime = this.manual.ms * 10;
        t.iso = this.manual.gain;
      } else {
        t.exposureMode = 'continuous';
        t.exposureTime = this.autoMs * 10;
        t.iso = reported ?? Math.round(this.autoGain());
      }
    };
    this.track.onApply = (set: Set) => {
      if (set.exposureMode === 'continuous') this.manual = null;
      else if (set.exposureMode === 'manual') {
        // `!`: the keeper always sends both
        const ms = this.takesTime ? set.exposureTime! / 10 : (this.manual?.ms ?? this.autoMs);
        this.manual = { ms, gain: this.isoTaken(set.iso!) };
      }
      this.report();
    };
    this.report();
  }

  /** writes the settings the track reports */
  readonly report: () => void;

  /** the gain the automatic exposure uses in this light for its aim */
  private autoGain(): number {
    return (this.white * (this.autoGray / 255) ** this.gamma) / (this.light * this.autoMs);
  }

  /** mean gray value of the picture now */
  gray(): number {
    const { ms, gain } = this.manual ?? { ms: this.autoMs, gain: this.autoGain() };
    return 255 * Math.min(1, (this.light * ms * gain) / this.white) ** (1 / this.gamma);
  }

  /** the manual sets asked so far */
  sets(): Set[] {
    return this.track.applied.map((c) => c.advanced?.[0] as Set);
  }
}

/** lets the keeper's requests (which wait on nothing here) run to their end */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

class Session {
  readonly keeper: ExposureKeeper;
  live = true;
  private t = 0;

  constructor(
    readonly cam: Camera,
    maxMs = 4,
  ) {
    this.keeper = new ExposureKeeper(
      cam.track,
      maxMs,
      () => Promise.resolve(),
      () => this.live,
    );
  }

  /** `seconds` of frames at 30 a second, each with the picture's gray value then */
  async frames(seconds: number): Promise<void> {
    for (let i = 0; i < Math.round(seconds * 30); i++) {
      this.cam.report(); // the automatic exposure follows the light
      this.keeper.frame(this.cam.gray(), (this.t += FRAME_MS));
      await settle();
    }
  }

  /** a second under the automatic exposure, then the first step */
  async start(): Promise<void> {
    await this.frames(1);
    await this.keeper.start();
  }

  /** the first step and a second for the keeper to correct it */
  async settled(): Promise<void> {
    await this.start();
    await this.frames(1);
  }
}

/** `gray` is as bright as `aim`, within the keeper's tolerance (and a rounded ISO) */
function expectHeld(gray: number, aim: number): void {
  expect(Math.abs(gray - aim) / aim).toBeLessThanOrEqual(BRIGHTNESS_TOLERANCE + 0.005);
}

describe('ExposureKeeper', () => {
  it('shortens the exposure aiming low, corrects it once and asks nothing more while the light stays', async () => {
    // a camera whose ISO report is the gain in use: the first step gets half the light
    const s = new Session(new Camera({ autoMs: 10 }));
    expect(s.keeper.exposure.state).toBe('pending');
    await s.start();
    expect(s.keeper.exposure).toMatchObject({ state: 'short', timeMs: 4, attempts: 1 });
    // (the camera reports about ISO 251 at 10 ms)
    expect(Math.abs(s.keeper.exposure.iso! - (FIRST_STEP_GAIN * 251 * 10) / 4)).toBeLessThan(3); // `!`: set
    expect(Object.isFrozen(s.keeper.exposure)).toBe(true);
    // darker, never brighter: nothing clipped that can't be brought back
    expect(s.cam.gray()).toBeLessThan(110 * 0.8);
    await s.frames(1);
    expect(s.cam.sets()).toHaveLength(2);
    expectHeld(s.cam.gray(), 110);
    await s.frames(5);
    expect(s.cam.sets()).toHaveLength(2);
  });

  it('follows the light down and up again: the ISO moves, the time stays', async () => {
    const s = new Session(new Camera({ autoMs: 10 }));
    await s.settled();
    const iso0 = s.keeper.exposure.iso!; // `!`: set by the keeper
    for (const light of [0.75, 0.5, 1.4, 1]) {
      s.cam.light = light;
      await s.frames(4);
      expectHeld(s.cam.gray(), 110);
      expect(s.keeper.exposure).toMatchObject({ state: 'short', timeMs: 4 });
      // as bright as before with the ISO up by what the light went down
      expect(s.keeper.exposure.iso! * light).toBeGreaterThan(iso0 * 0.85); // `!`: as above
      expect(s.keeper.exposure.iso! * light).toBeLessThan(iso0 * 1.15);
    }
    // four changes of light, each settled in a few steps, and none after
    const asked = s.cam.sets().length;
    expect(asked).toBeLessThanOrEqual(2 + 4 * 3);
    await s.frames(5);
    expect(s.cam.sets()).toHaveLength(asked);
  });

  it('a change inside the tolerance is left alone', async () => {
    const s = new Session(new Camera({ autoMs: 10 }));
    await s.settled();
    const asked = s.cam.sets().length;
    s.cam.light = 0.93; // gray −3 %
    await s.frames(4);
    expect(s.cam.sets()).toHaveLength(asked);
  });

  it('corrects a first step scaled from an ISO report that was not the gain in use', async () => {
    // automatic: 10 ms at a gain of about 940, reported as ISO 250
    const s = new Session(new Camera({ autoMs: 10, reportedIso: 250, white: 60_000 }));
    await s.start();
    expect(s.keeper.exposure).toMatchObject({ state: 'short', timeMs: 4, iso: 313 });
    expect(s.cam.gray()).toBeLessThan(110 * 0.6); // much darker than the automatic picture
    await s.frames(5);
    expectHeld(s.cam.gray(), 110);
    expect(s.keeper.exposure.timeMs).toBe(4);
  });

  it('the test phone (an ISO report twice the gain, a flat tone curve): the first step lands, nothing to correct', async () => {
    // DEVICE-TESTS.md 2026-12-08: automatic 10 ms reported as ISO 250, mean gray
    // 139; 4 ms at ISO 625 gave 186, and 4 ms at ISO 269 matched. The picture's
    // gray value went with the exposure to about the power 1 / 2.8
    const cam = new Camera({
      autoMs: 10,
      autoGray: 139,
      reportedIso: 250,
      gamma: 2.8,
      white: (4 * 269) / (139 / 255) ** 2.8,
    });
    const s = new Session(cam);
    await s.start();
    expect(s.keeper.exposure).toMatchObject({ state: 'short', timeMs: 4, iso: 313 });
    expectHeld(cam.gray(), 139); // (313 / 269)^(1 / 2.8): 5 % brighter
    await s.frames(3);
    expect(cam.sets()).toHaveLength(1);
  });

  it('a camera whose gray value goes with the light itself: no swinging, the power is measured', async () => {
    // the first step 37 % too dark: a fixed power of 2.5 swings on this camera
    // (between ISO 358 and 716 for ever, from a first step 25 % too bright)
    const cam = new Camera({ autoMs: 10, autoGray: 100, reportedIso: 250, gamma: 1, white: 5100 });
    const s = new Session(cam);
    await s.start();
    expect(cam.gray()).toBeLessThan(70);
    await s.frames(4);
    expectHeld(cam.gray(), 100);
    const asked = cam.sets().length;
    expect(asked).toBeLessThanOrEqual(4);
    await s.frames(4);
    expect(cam.sets()).toHaveLength(asked);
    // and it follows the light with the power it measured
    cam.light = 0.7;
    await s.frames(3);
    expectHeld(cam.gray(), 100);
    expect(cam.sets().length - asked).toBeLessThanOrEqual(2);
  });

  it('a camera that takes every ISO 8 % high: the keeper allows for it, not asking the same for ever', async () => {
    // within the 10 % that counts as taken; with the power measured as 1 the
    // keeper asked for ISO 500 and got 540 again and again (8 % too bright)
    const cam = new Camera({ autoMs: 10, autoGray: 100, reportedIso: 250, gamma: 1, white: 5100 });
    cam.isoTaken = (asked) => Math.round(asked * 1.08);
    const s = new Session(cam);
    await s.start();
    await s.frames(6);
    expectHeld(cam.gray(), 100);
    const asked = cam.sets().length;
    expect(asked).toBeLessThanOrEqual(6);
    await s.frames(10);
    expect(cam.sets()).toHaveLength(asked);
  });

  it('once settled, something dark passing through the picture for 0.3 s moves nothing', async () => {
    const s = new Session(new Camera({ autoMs: 10 }));
    await s.start();
    await s.frames(2);
    const asked = s.cam.sets().length;
    s.cam.light = 0.8;
    await s.frames(0.3);
    s.cam.light = 1;
    await s.frames(3);
    expect(s.cam.sets()).toHaveLength(asked);
    expectHeld(s.cam.gray(), 110);
  });

  it('too dark for the maximum at the highest ISO: a longer time, and short again when the light is back', async () => {
    const s = new Session(new Camera({ autoMs: 30, white: DIM }));
    // 30 ms at about 630 → 4 ms would need 4700: the first step asks for half
    // of it, the keeper then for more than the ISO's 3200
    await s.start();
    expect(s.keeper.exposure).toMatchObject({ state: 'short', timeMs: 4 });
    expect(s.keeper.exposure.iso).toBeLessThan(3200);
    await s.frames(4);
    expect(s.keeper.exposure.state).toBe('long');
    expect(s.keeper.exposure.iso).toBe(3200);
    expect(s.keeper.exposure.timeMs).toBeGreaterThan(5);
    expect(s.keeper.exposure.timeMs).toBeLessThan(7);
    expectHeld(s.cam.gray(), 110);
    s.cam.light = 3;
    await s.frames(5);
    expect(s.keeper.exposure).toMatchObject({ state: 'short', timeMs: 4 });
    expectHeld(s.cam.gray(), 110);
    // never longer than a frame interval, however dark
    s.cam.light = 0.01;
    await s.frames(8);
    expect(s.keeper.exposure).toMatchObject({ state: 'long', timeMs: 33, iso: 3200 });
    const asked = s.cam.sets().length;
    await s.frames(3);
    expect(s.cam.sets()).toHaveLength(asked); // at the limit: nothing more to ask
  });

  it('an exposure time in steps of 2 ms: every time asked is on them, the longest under 33 ms', async () => {
    const cam = new Camera({
      autoMs: 30,
      white: DIM,
      caps: { ...CAPS, exposureTime: { min: 0, max: 1500, step: 20 } },
    });
    const s = new Session(cam);
    await s.settled();
    cam.light = 0.01;
    await s.frames(8);
    expect(s.keeper.exposure).toMatchObject({ state: 'long', timeMs: 32, iso: 3200 });
    for (const set of cam.sets()) expect(set.exposureTime! % 20).toBe(0); // `!`: manual sets
  });

  it('bright light: the ISO at its lowest, then a shorter time', async () => {
    const s = new Session(new Camera({ autoMs: 10 }));
    await s.start();
    s.cam.light = 400;
    await s.frames(12);
    expect(s.keeper.exposure.state).toBe('short');
    expect(s.keeper.exposure.iso).toBe(12);
    expect(s.keeper.exposure.timeMs).toBeLessThan(4);
    expectHeld(s.cam.gray(), 110);
  });

  it('an automatic exposure that is short enough is left alone until it gets longer', async () => {
    const s = new Session(new Camera({ autoMs: 2 }));
    await s.start();
    expect(s.keeper.exposure).toMatchObject({ state: 'auto', timeMs: 2 });
    await s.frames(3);
    expect(s.cam.sets()).toEqual([]);
    // darker: the camera's own exposure goes to 10 ms
    s.cam.light = 0.2;
    s.cam.autoMs = 10;
    await s.frames((AUTO_RECHECK_MS / 1000) * 2);
    expect(s.keeper.exposure).toMatchObject({ state: 'short', timeMs: 4 });
    expectHeld(s.cam.gray(), 110);
  });

  it('no frame before the first step: what that step gave is what is held, not clipped', async () => {
    // the test phone (an ISO report twice the gain): the low aim is about right
    const phone = new Camera({
      autoMs: 10,
      autoGray: 139,
      reportedIso: 250,
      gamma: 2.8,
      white: (4 * 269) / (139 / 255) ** 2.8,
    });
    const s = new Session(phone);
    await s.keeper.start();
    const gray = phone.gray();
    expectHeld(gray, 139);
    await s.frames(4);
    expect(phone.sets()).toHaveLength(1);
    phone.light = 0.5;
    await s.frames(4);
    expectHeld(phone.gray(), gray);
    // a camera whose report is the gain: darker than its automatic 110, held there
    const t = new Session(new Camera({ autoMs: 10 }));
    await t.keeper.start();
    expect(t.cam.gray()).toBeLessThan(110 * 0.8);
    await t.frames(4);
    expect(t.cam.sets()).toHaveLength(1);
  });

  it('a camera that stops taking the time is asked EXPOSURE_ATTEMPTS times, then left on automatic', async () => {
    const s = new Session(new Camera({ autoMs: 30, white: DIM }));
    await s.start(); // 4 ms at ISO 3200: darker than the automatic picture
    s.cam.takesTime = false; // keeps 4 ms whatever is asked
    await s.frames(3); // the darker picture asks for a longer time
    const modes = s.cam.sets().map((c) => c.exposureMode);
    expect(modes).toEqual([
      'manual',
      ...Array<string>(EXPOSURE_ATTEMPTS).fill('manual'),
      'continuous',
    ]);
    expect(s.keeper.exposure).toMatchObject({ state: 'refused', attempts: EXPOSURE_ATTEMPTS });
    s.cam.light = 0.3;
    await s.frames(5);
    expect(s.cam.sets()).toHaveLength(modes.length); // nothing more is asked
  });

  it('a covered lens before the first step is no brightness to hold: the first picture after it is', async () => {
    const s = new Session(new Camera({ autoMs: 10, reportedIso: 250, white: 60_000 }));
    for (let i = 0; i < 30; i++) s.keeper.frame(0, i * FRAME_MS); // black frames under the automatic exposure
    await s.keeper.start();
    expect(s.keeper.exposure.state).toBe('short');
    const gray = s.cam.gray();
    await s.frames(4);
    expect(s.cam.sets()).toHaveLength(1); // not driven towards black
    s.cam.light = 0.5;
    await s.frames(4);
    expectHeld(s.cam.gray(), gray);
    // and a lens covered at the first manual window waits for a picture
    const t = new Session(new Camera({ autoMs: 10 }));
    await t.keeper.start();
    for (let i = 0; i < 60; i++) t.keeper.frame(2, i * FRAME_MS);
    await settle();
    expect(t.cam.sets()).toHaveLength(1);
  });

  it('a camera whose shortest time is longer than the maximum: the ISO moves the right way at that time', async () => {
    // 10 ms at least
    const cam = new Camera({
      autoMs: 30,
      caps: { ...CAPS, exposureTime: { min: 100, max: 1500 } },
    });
    const s = new Session(cam);
    await s.settled();
    expect(s.keeper.exposure).toMatchObject({ state: 'short', timeMs: 10 });
    const iso0 = s.keeper.exposure.iso!; // `!`: set by the keeper
    cam.light = 2; // twice as bright: the ISO halves, the time stays
    await s.frames(4);
    expect(s.keeper.exposure).toMatchObject({ state: 'short', timeMs: 10 });
    expect(s.keeper.exposure.iso!).toBeGreaterThan(iso0 * 0.4); // `!`: as above
    expect(s.keeper.exposure.iso!).toBeLessThan(iso0 * 0.6);
    expectHeld(cam.gray(), 110);
  });

  it('a camera that reports the time but ignores a new ISO is refused, not asked for ever', async () => {
    const cam = new Camera({ autoMs: 10 });
    const s = new Session(cam);
    await s.start();
    const apply = cam.track.onApply!; // `!`: set by Camera
    cam.track.onApply = (set, tr) => {
      if ((set as Set).exposureMode === 'continuous') apply(set, tr); // manual sets change nothing now
    };
    cam.light = 0.5;
    await s.frames(4);
    expect(s.keeper.exposure).toMatchObject({ state: 'refused', attempts: EXPOSURE_ATTEMPTS });
    const asked = cam.sets().length;
    expect(asked).toBe(1 + EXPOSURE_ATTEMPTS + 1);
    await s.frames(5);
    expect(cam.sets()).toHaveLength(asked);
  });

  it('start() again under the short exposure changes nothing', async () => {
    const s = new Session(new Camera({ autoMs: 10 }));
    await s.start();
    const before = s.keeper.exposure;
    await s.keeper.start();
    expect(s.keeper.exposure).toBe(before);
    expect(s.cam.sets()).toHaveLength(1);
  });

  it('nothing is asked of a track that is gone, and frames without a gray value are passed over', async () => {
    const s = new Session(new Camera({ autoMs: 10 }));
    await s.start();
    s.cam.light = 0.5;
    for (let i = 0; i < 60; i++) s.keeper.frame(null, 2000 + i * FRAME_MS);
    await settle();
    expect(s.cam.sets()).toHaveLength(1);
    s.live = false;
    await s.frames(4);
    expect(s.cam.sets()).toHaveLength(1);
    expect(s.keeper.exposure.state).toBe('short');
  });

  it('exposure.asking: true while a request is with the camera, from the first step on', async () => {
    const cam = new Camera({ autoMs: 10, reportedIso: 250, white: 60_000 });
    let release: () => void = () => {};
    const keeper = new ExposureKeeper(
      cam.track,
      4,
      () => new Promise<void>((r) => (release = r)),
      () => true,
    );
    let t = 0;
    const frames = async (n: number) => {
      for (let i = 0; i < n; i++) {
        keeper.frame(cam.gray(), (t += FRAME_MS));
        await settle();
      }
    };
    await frames(30);
    expect(keeper.exposure).toMatchObject({ state: 'pending', asking: false });
    const first = keeper.start();
    await settle();
    // sent: the camera already has it, the state is still the one before
    expect(cam.sets()).toHaveLength(1);
    expect(keeper.exposure).toMatchObject({ state: 'pending', asking: true });
    release();
    await first;
    expect(keeper.exposure).toMatchObject({ state: 'short', asking: false });
    expect(Object.isFrozen(keeper.exposure)).toBe(true);
    // the first step was too dark: a correction, asking until it is confirmed
    await frames(10);
    expect(cam.sets()).toHaveLength(2);
    expect(keeper.exposure).toMatchObject({ state: 'short', asking: true });
    const iso = keeper.exposure.iso;
    release();
    await settle();
    expect(keeper.exposure.asking).toBe(false);
    expect(keeper.exposure.iso).not.toBe(iso);
  });

  it('a clock that goes back starts the average again', async () => {
    const s = new Session(new Camera({ autoMs: 10 }));
    await s.start();
    s.cam.light = 0.5;
    s.keeper.frame(s.cam.gray(), 5000);
    // 0.13 s: shorter than a window yet (which the 5 s before it would have filled)
    for (let i = 0; i < 5; i++) s.keeper.frame(s.cam.gray(), 100 + i * FRAME_MS);
    await settle();
    expect(s.cam.sets()).toHaveLength(1);
    for (let i = 5; i < 20; i++) s.keeper.frame(s.cam.gray(), 100 + i * FRAME_MS);
    await settle();
    expect(s.cam.sets()).toHaveLength(2);
  });
});
