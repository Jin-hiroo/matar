/**
 * demo/flash.ts against the Android phone's start-up (DEVICE-TESTS.md
 * 2026-12-08, matar-recording-20261208-015330.json: 140 under the automatic
 * exposure, 188 from the switch, 149 after one correction) and against what
 * must not start or stop it.
 */
import { describe, expect, it } from 'vitest';
import { FADE_MS, FlashGuard, GUARD_MS, QUIET_MS } from '../../demo/flash.js';
import type { ExposureState } from '../../src/types.js';

const FRAME_MS = 1000 / 30;

/** the shown mean gray value of a frame drawn with `factor` on its linear light */
function shown(gray: number, factor: number): number {
  return gray * factor ** (1 / 2.2);
}

type Run = [state: ExposureState, asking: boolean, gray: number, frames: number];

interface Out {
  gray: number;
  shown: number;
  factor: number;
}

class Session {
  readonly guard = new FlashGuard();
  private t = 0;
  constructor(private readonly frameMs = FRAME_MS) {}
  run(frames: Run[]): Out[] {
    const out: Out[] = [];
    for (const [state, asking, gray, n] of frames) {
      for (let i = 0; i < n; i++) {
        const factor = this.guard.frame({ state, asking }, gray, (this.t += this.frameMs));
        out.push({ gray, shown: shown(gray, factor), factor });
      }
    }
    return out;
  }
}

const FADE_FRAMES = Math.ceil(FADE_MS / FRAME_MS) + 2;
/** from the camera's last confirmation to the end of the fade */
const DONE_FRAMES = Math.ceil((QUIET_MS + FADE_MS) / FRAME_MS) + 2;

/** the frames are drawn about as bright as `aim` */
function expectAsBright(out: Out[], aim: number): void {
  for (const f of out) expect(Math.abs(f.shown - aim)).toBeLessThan(2);
}

describe('FlashGuard', () => {
  it('the phone: the first step and its correction are drawn as bright as before', () => {
    const s = new Session();
    const before = s.run([['pending', false, 142, 30]]);
    const flash = s.run([
      ['pending', true, 142, 1], // sent; this frame is from before the camera applied it
      ['pending', true, 188, 15], // applied, not yet confirmed
      ['short', false, 188, 8], // confirmed
      ['short', true, 188, 8], // the correction, sent
    ]);
    const after = s.run([['short', false, 149, 60]]); // within the keeper's tolerance
    for (const f of before) expect(f.factor).toBe(1);
    expectAsBright(flash, 142);
    // faded back to the picture as it is, without a step on the way
    expect(after.at(-1)!.factor).toBe(1); // `!`: 60 frames
    for (let i = 1; i < after.length; i++) {
      expect(Math.abs(after[i]!.shown - after[i - 1]!.shown)).toBeLessThan(1); // `!`: in range
    }
    // held for QUIET_MS after the confirmation, then faded over FADE_MS
    const notYet = after.filter((f) => f.factor !== 1).length;
    expect(notYet * FRAME_MS).toBeGreaterThan((QUIET_MS + FADE_MS) * 0.9);
    expect(notYet * FRAME_MS).toBeLessThan((QUIET_MS + FADE_MS) * 1.1);
    expectAsBright(after.slice(0, Math.floor(QUIET_MS / FRAME_MS)), 142);
  });

  it('two corrections 0.3 s apart (the phone, 2026-12-08 02:44): held until the second is done, no step', () => {
    const s = new Session();
    s.run([['pending', false, 145, 30]]);
    const out = s.run([
      ['pending', true, 196, 15], // the first step, until confirmed
      ['short', false, 196, 9], // the keeper's window
      ['short', true, 154, 15], // first correction
      ['short', false, 154, 9], // 6 % off the reference: not done yet
      ['short', true, 143, 15], // second correction
      ['short', false, 143, 60],
    ]);
    // as bright as before until the keeper is done
    expectAsBright(out.slice(0, 63 + 15), 145);
    for (let i = 1; i < out.length; i++) {
      expect(Math.abs(out[i]!.shown - out[i - 1]!.shown)).toBeLessThan(1); // `!`: in range
    }
    expect(out.at(-1)!.factor).toBe(1); // `!`: non-empty
  });

  it('a slow camera (5 fps): held until the keeper has had its five frames', () => {
    const s = new Session(200);
    s.run([['pending', false, 140, 10]]);
    const out = s.run([
      ['pending', true, 188, 3], // the first step, until confirmed
      // 0.8 s: past QUIET_MS; the keeper decides on its fifth frame, and its
      // request shows on the frame after
      ['short', false, 188, 5],
      ['short', true, 150, 3],
      ['short', false, 150, 20],
    ]);
    expectAsBright(out.slice(0, 11), 140);
    expect(out.at(-1)!.factor).toBe(1); // `!`: non-empty
  });

  it('frames without a gray value after the confirmation: quiet from the first measured one', () => {
    const s = new Session();
    s.run([['pending', false, 140, 30]]);
    const g = s.guard;
    let t = 1000;
    const shownAt = (state: ExposureState, asking: boolean, gray: number | null): number => {
      const factor = g.frame({ state, asking }, gray, (t += FRAME_MS));
      return gray === null ? NaN : shown(gray, factor);
    };
    const out: number[] = [];
    for (let i = 0; i < 15; i++) out.push(shownAt('pending', true, 188));
    for (let i = 0; i < 30; i++) shownAt('short', false, null); // 1 s unmeasured
    // the keeper's window: 250 ms and 5 frames from the first measured one,
    // then its request
    for (let i = 0; i < 9; i++) out.push(shownAt('short', false, 188));
    for (let i = 0; i < 15; i++) out.push(shownAt('short', true, 150));
    expectAsBright(
      out.map((v) => ({ gray: v, shown: v, factor: 1 })),
      140,
    );
  });

  it('the scene brightening during the fade, and the keeper asking: no step back', () => {
    const s = new Session();
    s.run([['pending', false, 140, 30]]);
    s.run([
      ['pending', true, 188, 15],
      ['short', false, 145, Math.ceil(QUIET_MS / FRAME_MS) + 3], // done: fading
    ]);
    const out = s.run([
      ['short', false, 188, 6], // pointed at something brighter
      ['short', true, 188, 15], // the keeper corrects for it
    ]);
    for (let i = 1; i < out.length; i++) {
      expect(out[i]!.shown).toBeGreaterThanOrEqual(out[i - 1]!.shown - 1); // `!`: in range
    }
  });

  it('a too-dark first step is drawn brighter', () => {
    const s = new Session();
    s.run([['pending', false, 120, 30]]);
    expectAsBright(s.run([['pending', true, 80, 15]]), 120);
    const after = s.run([['short', false, 118, DONE_FRAMES]]);
    expect(after.at(-1)!.factor).toBe(1); // `!`: non-empty
  });

  it('the scene changing under the automatic exposure starts nothing, and the switch after it is still caught', () => {
    const s = new Session();
    const scene = s.run([
      ['pending', false, 140, 15],
      ['pending', false, 200, 3], // something bright through the picture
      ['pending', false, 140, 15],
      ['pending', false, 240, 30], // and pointed at a white wall for a second
      ['pending', false, 140, 30],
    ]);
    for (const f of scene) expect(f.factor).toBe(1);
    expectAsBright(s.run([['pending', true, 188, 15]]), 140);
  });

  it('a first step from an exposure that was left automatic for a while', () => {
    const s = new Session();
    const auto = s.run([['auto', false, 140, 120]]);
    for (const f of auto) expect(f.factor).toBe(1);
    expectAsBright(
      s.run([
        ['auto', true, 188, 15],
        ['short', false, 188, 5],
      ]),
      140,
    );
  });

  it('a switch the picture shows in small steps is caught as well', () => {
    const s = new Session();
    s.run([['pending', false, 140, 30]]);
    expectAsBright(
      s.run([
        ['pending', true, 152, 1],
        ['pending', true, 166, 15],
      ]),
      140,
    );
  });

  it('a reacquired camera’s first step is caught again, held to its own picture', () => {
    const s = new Session();
    s.run([
      ['pending', false, 140, 30],
      ['pending', true, 188, 15],
      ['short', false, 149, DONE_FRAMES],
    ]);
    // a new camera: a few frames on its automatic exposure, then its first step
    // (held to those frames, not to the last camera's 140)
    const settling = s.run([['pending', false, 120, 5]]);
    for (const f of settling) expect(f.factor).toBe(1);
    expectAsBright(s.run([['pending', true, 170, 15]]), 120);
  });

  it('a camera reacquired in the middle of a correction: its picture is drawn as it is', () => {
    const s = new Session();
    s.run([
      ['pending', false, 140, 30],
      ['pending', true, 188, 10],
    ]);
    // the new camera's keeper: pending, nothing asked; a darker room
    const fresh = s.run([['pending', false, 100, 20]]);
    for (const f of fresh) expect(f.factor).toBe(1);
    // and its own first step is held to its own picture
    expectAsBright(s.run([['pending', true, 140, 10]]), 100);
  });

  it('refused, and the picture back to normal the next frame: no dark frame', () => {
    const s = new Session();
    s.run([
      ['pending', false, 140, 30],
      ['pending', true, 188, 10],
    ]);
    // the camera reports the refusal as soon as it is asked back to automatic…
    const refused = s.run([['refused', false, 188, 1]]);
    expectAsBright(refused, 140);
    // …and its picture is the automatic one again on the next frame
    const back = s.run([['refused', false, 140, FADE_FRAMES]]);
    expectAsBright(back, 140);
    expect(back.at(-1)!.factor).toBe(1); // `!`: non-empty
  });

  it('without ?exposure= (off), or a camera without manual exposure: nothing is changed', () => {
    for (const state of ['off', 'unsupported'] as const) {
      const out = new Session().run([
        [state, false, 140, 5],
        [state, false, 200, 5],
      ]);
      for (const f of out) expect(f.factor).toBe(1);
    }
  });

  it('the camera going back to its automatic exposure ends the correction', () => {
    const s = new Session();
    s.run([['pending', false, 140, 30]]);
    const out = s.run([
      ['pending', true, 190, 10],
      ['refused', false, 200, FADE_FRAMES], // still far off: ended by the state, not the picture
    ]);
    expect(out[5]!.factor).toBeLessThan(0.6); // `!`: in range
    expect(out.at(-1)!.factor).toBe(1); // `!`: non-empty
  });

  it('a camera that is never done (a request always open) is let go after GUARD_MS', () => {
    const s = new Session();
    s.run([['pending', false, 140, 30]]);
    const out = s.run([
      ['pending', true, 200, 15],
      ['short', true, 200, Math.ceil((GUARD_MS + FADE_MS) / FRAME_MS)],
    ]);
    const held = Math.floor((GUARD_MS - 100) / FRAME_MS);
    expect(out[held]!.factor).toBeLessThan(0.5); // `!`: in range
    expect(out.at(-1)!.factor).toBe(1); // `!`: non-empty
  });
});
