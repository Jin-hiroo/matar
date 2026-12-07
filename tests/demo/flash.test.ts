/**
 * demo/flash.ts against the Android phone's start-up (DEVICE-TESTS.md
 * 2026-12-08, matar-recording-20261208-015330.json: 140 under the automatic
 * exposure, 188 from the switch, 149 after one correction) and against what
 * must not start or stop it.
 */
import { describe, expect, it } from 'vitest';
import { FADE_MS, FlashGuard, GUARD_MS } from '../../demo/flash.js';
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
  run(frames: Run[]): Out[] {
    const out: Out[] = [];
    for (const [state, asking, gray, n] of frames) {
      for (let i = 0; i < n; i++) {
        const factor = this.guard.frame({ state, asking }, gray, (this.t += FRAME_MS));
        out.push({ gray, shown: shown(gray, factor), factor });
      }
    }
    return out;
  }
}

const FADE_FRAMES = Math.ceil(FADE_MS / FRAME_MS) + 2;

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
    const fading = after.filter((f) => f.factor !== 1).length;
    expect(fading * FRAME_MS).toBeGreaterThan(FADE_MS * 0.8);
    expect(fading * FRAME_MS).toBeLessThan(FADE_MS * 1.2);
  });

  it('a too-dark first step is drawn brighter', () => {
    const s = new Session();
    s.run([['pending', false, 120, 30]]);
    expectAsBright(s.run([['pending', true, 80, 15]]), 120);
    const after = s.run([['short', false, 118, FADE_FRAMES]]);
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
      ['short', false, 149, FADE_FRAMES + 2],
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

  it('a picture that never comes back is let go after GUARD_MS', () => {
    const s = new Session();
    s.run([['pending', false, 140, 30]]);
    const out = s.run([
      ['pending', true, 200, 15],
      ['short', false, 200, Math.ceil((GUARD_MS + FADE_MS) / FRAME_MS)],
    ]);
    expect(out[1]!.factor).toBeLessThan(0.5); // `!`: in range
    expect(out.at(-1)!.factor).toBe(1); // `!`: non-empty
  });
});
