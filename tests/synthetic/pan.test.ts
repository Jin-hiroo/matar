/**
 * A pan: the phone turns left and right where it stands, level, looking down
 * at the sheet at 55° from straight down, 520 mm away (reported on a phone,
 * 2026-11-12: "the cube can't keep up, as if stuck to the edge of the
 * screen"). The picture then moves sideways at turn rate × focal length:
 * 19 px per °/s per second at 1105 px, so 60 °/s is 1160 px/s.
 *
 * Two levels. Rendered frames (blur as the exposure makes it, no rolling
 * shutter: the renderer has none) say how much blur the detector takes. Tag
 * corners from the rolling-shutter camera of shutter-helpers.ts, through the
 * frame pipeline, the pose filter and the camera `MatarThree` draws with
 * (tests/replay/synthetic.ts), say where the cube lands on each frame.
 *
 * What it shows: while the tags are found, every frame of a pan has a pose
 * and the cube stays within a few px. Frames blurred past the detector have
 * none; they are drawn for up to 300 ms with the last poses carried on, and
 * there the cube strays by a hundred px and more: that is the reported
 * symptom. Half the tags are lost at about 16 px of blur: 207 °/s with a 4 ms
 * exposure, 52 °/s with 16 ms, 25 °/s with 33 ms.
 */
import { describe, expect, it } from 'vitest';
import { createDetector } from '../../src/detect/index.js';
import { projectBoardCorners, projectBoardPoint, renderBoard } from '../../src/synth/index.js';
import type { Mat4, Vec2 } from '../../src/types.js';
import { analyse, recordedView, tagsInView } from '../replay/analyse.js';
import { replay, type Drawn } from '../replay/replay.js';
import { panPath, simulateSession, trueTurnRate, type Session } from '../replay/synthetic.js';
import {
  BOARD,
  CUBE_TOP,
  FRAME_MS,
  H,
  K_TRUE,
  projectRolling,
  W,
  type Readout,
} from './shutter-helpers.js';

const DIST_MM = 520;
const TILT_DEG = 55;
const READOUT: Readout = { axis: 'y', readoutMs: 20 };
const PAGE = { min: [-105, -148.5] as Vec2, max: [105, 148.5] as Vec2 };
const LONG = !!process.env.MATAR_LONG;

/** The turn rate that blurs the picture by `blurPx` over `exposureMs`, °/s. */
function rateFor(blurPx: number, exposureMs: number): number {
  return ((blurPx / ((K_TRUE.fx * exposureMs) / 1000)) * 180) / Math.PI;
}

/**
 * A frame from the middle of a pan (the sheet centred), exposed for 8 ms while
 * the picture moves `blurPx`: tags found, tags in view, corner error (RMS, px,
 * against the middle of the exposure).
 */
function panFrame(blurPx: number): { found: number; inView: number; rmsPx: number } {
  const exposureMs = 8;
  const period = 4;
  const pose = panPath(DIST_MM, TILT_DEG, (rateFor(blurPx, exposureMs) * period) / (2 * Math.PI), period); // prettier-ignore
  const n = Math.ceil(blurPx) + 1; // a pose per px of blur: coarser steps leave stairs in the edges
  const poses: Mat4[] = [];
  const mid = period * 1000; // one period in: the sheet centred again, turning fastest
  for (let i = 0; i < n; i++) poses.push(pose(mid + (i / (n - 1) - 0.5) * exposureMs));
  const img = renderBoard({
    board: BOARD,
    intrinsics: K_TRUE,
    boardFromCamera: poses,
    pageMm: PAGE,
    blurSigmaPx: 0.8,
    noiseSigma: 2,
    supersample: 4,
    seed: 3,
  });
  const dets = createDetector({
    width: W,
    height: H,
    family: 'tag36h11',
    ids: BOARD.tags.map((t) => t.id),
  }).detect(img);
  const truth = projectBoardCorners(BOARD, K_TRUE, pose(mid));
  let ss = 0;
  let count = 0;
  for (const d of dets) {
    const t = truth.get(d.id);
    if (!t) throw new Error(`found tag ${d.id}, which is not on the board`);
    d.corners.forEach((c, i) => {
      ss += (c[0] - t[i]![0]) ** 2 + (c[1] - t[i]![1]) ** 2; // `!`: 4 corners
      count++;
    });
  }
  return {
    found: dets.length,
    inView: tagsInView(BOARD, K_TRUE, pose(mid)),
    rmsPx: count ? Math.sqrt(ss / count) : 0,
  };
}

/** How far the cube's top is drawn from where each frame shows it, px, for the frames `pick` takes. */
function cubeOff(
  s: Session,
  pose: (tMs: number) => Mat4,
  drawn: readonly Drawn[],
  pick: (d: Drawn, i: number) => boolean,
): number[] {
  const out: number[] = [];
  drawn.forEach((d, i) => {
    if (!d.boardFromCamera || !pick(d, i)) return;
    const f = s.rec.frames[i]!; // `!`: one per frame
    const k = { width: f.w, height: f.h, fx: f.k[0], fy: f.k[1], cx: f.k[2], cy: f.k[3] };
    const shown = projectBoardPoint(k, d.boardFromCamera, CUBE_TOP)!; // `!`: in front of the camera
    const real = projectRolling(pose, s.capturedAt(i), READOUT, K_TRUE, CUBE_TOP);
    out.push(Math.hypot(shown[0] - real[0], shown[1] - real[1]));
  });
  return out.sort((a, b) => a - b);
}

const at = (sorted: readonly number[], p: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? NaN;

describe('a pan across the sheet', { timeout: 180_000 }, () => {
  it('the detector finds the tags through 12 px of sideways blur (160 °/s at 4 ms, 40 °/s at 16 ms)', () => {
    const light = panFrame(6);
    expect(light.inView).toBe(16);
    expect(light.found).toBe(16);
    expect(light.rmsPx).toBeLessThan(0.5);
    const heavy = panFrame(12);
    expect(heavy.found).toBeGreaterThanOrEqual(15);
    expect(heavy.rmsPx).toBeLessThan(1.6);
    const lines = [`pan blur: 6 px ${light.found}/16 (${light.rmsPx.toFixed(2)} px), 12 px ${heavy.found}/16 (${heavy.rmsPx.toFixed(2)} px)`]; // prettier-ignore
    if (LONG) {
      // where it ends (measured 2026-11-12: 14, 10, 4, 1 and 1 of 16); not held to it
      for (const blurPx of [14, 16, 18, 22, 25]) {
        lines.push(`${blurPx} px ${panFrame(blurPx).found}/16 (${rateFor(blurPx, 4).toFixed(0)} °/s at 4 ms, ${rateFor(blurPx, 16).toFixed(0)} at 16 ms, ${rateFor(blurPx, 33).toFixed(0)} at 33 ms)`); // prettier-ignore
      }
    }
    console.log(lines.join('; '));
  });

  it('every frame of a pan has a pose and the cube stays within 3 px, while the tags are found (84 °/s)', () => {
    // still for 1 s, then ±20° every 1.5 s; the focal length known, as from a saved calibration
    const pose = panPath(DIST_MM, TILT_DEG, 20, 1.5, 1);
    const s = simulateSession({ pose, seconds: 9, intrinsics: K_TRUE });
    const view = recordedView(s.rec);
    const a = analyse(s.rec, view);
    expect(a.gyro?.max).toBeGreaterThan(80);
    expect(a.withPose).toBe(a.frames);
    expect(a.drawn.measured).toBe(a.frames);
    expect(Math.abs(a.readoutMs[1] - 20)).toBeLessThan(2);
    const settled = Math.round(4000 / FRAME_MS); // the readout is measured by then
    const on = cubeOff(s, pose, view.map((f) => f.drawn), (_, i) => i >= settled); // prettier-ignore
    const off = cubeOff(s, pose, replay(s.rec, { rollingShutter: false }).map((f) => f.drawn), (_, i) => i >= settled); // prettier-ignore
    console.log(
      `pan, tags found: cube top off by median ${at(on, 0.5).toFixed(1)} px, at most ${at(on, 1).toFixed(1)} px (${at(off, 0.5).toFixed(1)} and ${at(off, 1).toFixed(1)} px without the rolling-shutter correction)`,
    );
    expect(at(on, 1)).toBeLessThan(3);
    expect(at(on, 0.5)).toBeLessThan(0.85 * at(off, 0.5));
  });

  it('frames blurred past the detector have no pose, the clear ones keep theirs, and the pose is back on the first clear frame', () => {
    // a 16 ms exposure: nothing found above 52 °/s (16 px of blur)
    const limit = rateFor(16, 16);
    const pose = panPath(DIST_MM, TILT_DEG, 20, 1.5, 1);
    const s = simulateSession({ pose, seconds: 9, intrinsics: K_TRUE, blurLossDegS: limit, exposureMs: 16 }); // prettier-ignore
    const view = recordedView(s.rec);
    const a = analyse(s.rec, view);
    const clear = view.filter((_, i) => {
      const w = trueTurnRate(pose, s.capturedAt(i));
      return Math.hypot(w[0], w[1], w[2]) <= limit;
    }).length;
    expect(a.withPose).toBe(clear);
    expect(a.frames - clear).toBeGreaterThan(80);
    const own = cubeOff(s, pose, view.map((f) => f.drawn), (d) => d.kind === 'measured'); // prettier-ignore
    expect(own.length).toBe(clear);
    expect(at(own, 1)).toBeLessThan(3);
    for (const l of a.losses) {
      expect(l.tagsInView).toBeGreaterThanOrEqual(8); // the sheet never left the picture
      expect(l.turnDegS).toBeGreaterThan(0.9 * limit);
    }
    // the reported symptom, measured, not held to: the cube on the frames between
    const carried = cubeOff(s, pose, view.map((f) => f.drawn), (d) => d.kind === 'predicted'); // prettier-ignore
    console.log(
      `pan, tags lost above ${limit.toFixed(0)} °/s: ${a.frames - clear} of ${a.frames} frames without a pose, ${carried.length} of them drawn with a carried-on pose for up to ${a.predicted.longestMs.toFixed(0)} ms, the cube's top off by median ${at(carried, 0.5).toFixed(0)} px, at most ${at(carried, 1).toFixed(0)} px; ${a.drawn.hidden} hidden`,
    );
  });

  it('a quick pan as recorded on a phone: hiding the cube after 80 ms without a pose keeps it from sticking to the screen', () => {
    // DEVICE-TESTS.md 2026-11-13: ±17° every 0.7 s seen from 35°, 540 mm away, a 10 ms
    // exposure (the 4 ms asked for wasn't taken), no tag found past about 16 px of blur.
    // That phone's frames showed a readout of about 7 ms
    const limit = rateFor(16, 10);
    const readout: Readout = { axis: 'y', readoutMs: 7 };
    const pose = panPath(540, 35, 17, 0.7, 1);
    const s = simulateSession({ pose, seconds: 9, intrinsics: K_TRUE, blurLossDegS: limit, exposureMs: 10, readout }); // prettier-ignore
    const off = (carryMs: number) => {
      const frames = replay(s.rec, { carryMs });
      const px: number[] = [];
      frames.forEach((f, i) => {
        const d = f.drawn.boardFromCamera;
        if (f.drawn.kind !== 'predicted' || !d) return;
        const shown = projectBoardPoint(f.intrinsics, d, CUBE_TOP)!; // `!`: in front of the camera
        const real = projectRolling(pose, s.capturedAt(i), readout, K_TRUE, CUBE_TOP);
        px.push(Math.hypot(shown[0] - real[0], shown[1] - real[1]));
      });
      const kinds = frames.map((f) => f.drawn.kind);
      return {
        px: px.sort((p, q) => p - q),
        hidden: kinds.filter((k) => k === 'hidden').length,
        own: kinds.filter((k) => k === 'measured').length,
      };
    };
    const held = off(300); // as long as the tracker holds on: the demo before
    const short = off(80); // the demo's default now
    expect(held.hidden).toBe(0);
    expect(short.own).toBe(held.own);
    expect(short.hidden).toBeGreaterThan(60);
    expect(at(short.px, 0.9)).toBeLessThan(60);
    expect(at(short.px, 0.9)).toBeLessThan(0.3 * at(held.px, 0.9));
    console.log(
      `quick pan, 10 ms exposure: ${held.px.length} frames without a pose; shown throughout, the cube's top is off by median ${at(held.px, 0.5).toFixed(0)}, 90th percentile ${at(held.px, 0.9).toFixed(0)}, at most ${at(held.px, 1).toFixed(0)} px; shown for 80 ms (${short.px.length} frames, ${short.hidden} hidden) ${at(short.px, 0.5).toFixed(0)}, ${at(short.px, 0.9).toFixed(0)}, ${at(short.px, 1).toFixed(0)} px`,
    );
  });
});
