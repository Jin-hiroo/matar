/**
 * The clip-to-session clock match and the frame-time parsing of
 * scripts/clip-to-recording.ts (scripts/clip-align.ts), on synthetic tag
 * tracks: a moving board matches at the true shift (the middle of the run of
 * equally good shifts), a still board and a different session are rejected,
 * and a frame time that doesn't parse keeps its place.
 */
import { describe, expect, it } from 'vitest';
import type { RecordedSettings } from '../../demo/recording.js';
import { RECOMMENDED } from '../../demo/settings.js';
import {
  CLIP_LEAD_MS,
  clipSettings,
  clockShift,
  framePtsMs,
  parseFramePts,
} from '../../scripts/clip-align.js';

/** 8 tags whose corners move with `pos(t)` px (x, y), plus `noise` px of jitter per frame */
function frameAt(t: number, pos: (t: number) => [number, number], noise = 0, seed = 1) {
  const [x, y] = pos(t);
  let s = seed;
  const rnd = () => {
    s = (s * 16807) % 2147483647;
    return (s / 2147483647 - 0.5) * 2 * noise;
  };
  const tags: number[][] = [];
  for (let id = 0; id < 8; id++) {
    const ox = x + (id % 4) * 100;
    const oy = y + Math.floor(id / 4) * 100;
    tags.push([
      id,
      ...[ox, oy, ox + 60, oy, ox + 60, oy + 60, ox, oy + 60].map((v) => v + rnd()),
      0,
      50,
    ]);
  }
  return { t, tags };
}

/** session frames every 33.3 ms over 0..4 s; clip frames every 33.3 ms shown `trueShiftMs` after their own clock says */
function pair(
  pos: (t: number) => [number, number],
  trueShiftMs: number,
  noise = 0,
  clipOffsetMs = 5,
) {
  const session = [];
  for (let i = 0; i < 120; i++) session.push(frameAt(1000 + i * 33.33, pos, noise, i + 1));
  const clip = [];
  for (let i = 0; i < 100; i++) {
    const shown = 1200 + clipOffsetMs + i * 33.33; // on the session's clock
    const own = shown - trueShiftMs;
    // the same picture as the session frame nearest in time
    const near = session.reduce((a, b) => (Math.abs(b.t - shown) < Math.abs(a.t - shown) ? b : a));
    clip.push({ t: own, tags: near.tags.map((r) => r.slice()) });
  }
  return { session, clip };
}

/**
 * A camera at `clipFps` over 6 s; the session analyses every (clipFps / sessionFps)-th
 * frame (each kept with probability `keep`, as a session that skips frames) and the clip
 * holds 5 s of every frame, its clock `trueShiftMs` off. Session and clip detect each
 * frame's corners with independent `noise` px.
 */
function rates(
  pos: (t: number) => [number, number],
  trueShiftMs: number,
  sessionFps: number,
  clipFps: number,
  noise: number,
  seed: number,
  keep = 1,
) {
  let r = seed * 7919;
  const rnd = () => {
    r = (r * 16807) % 2147483647;
    return r / 2147483647;
  };
  const every = Math.round(clipFps / sessionFps);
  const session = [];
  const clip = [];
  for (let i = 0; i < 6 * clipFps; i++) {
    const t = 1000 + (i * 1000) / clipFps; // on the session's clock
    if (i % every === 0 && (keep >= 1 || rnd() <= keep)) {
      session.push(frameAt(t, pos, noise, seed * 1000 + i + 1));
    }
    if (t >= 1400 && t < 6400) {
      clip.push({ ...frameAt(t, pos, noise, seed * 1000 + 500 + i), t: t - trueShiftMs });
    }
  }
  return { session, clip };
}

const swing = (t: number): [number, number] => [
  200 + 150 * Math.sin(t / 300),
  300 + 80 * Math.cos(t / 450),
];

describe('clockShift', () => {
  it('finds the true shift of a moving board, in the middle of the equally good run', () => {
    for (const truth of [-323, -100, 0, 250]) {
      const { session, clip } = pair(swing, truth);
      const r = clockShift(clip, session);
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (!r.ok) continue;
      expect(r.costPx).toBeLessThan(0.01);
      expect(Math.abs(r.shiftMs - truth)).toBeLessThanOrEqual(17);
      // the run is the window where every frame keeps its pair; the answer is its middle
      expect(r.shiftMs).toBe(Math.round((r.run[0] + r.run[1]) / 2));
      expect(r.run[0]).toBeLessThanOrEqual(truth + 17);
      expect(r.run[1]).toBeGreaterThanOrEqual(truth - 17);
    }
  });

  it('does not move with which frames happen to pair at the run’s edge', () => {
    // one clip frame with a poor match (a blurred frame's corners) drops out near the
    // run's edge: the arg-min of the per-shift mean sat there; the fixed set doesn't
    const { session, clip } = pair(swing, -323);
    const bad = clip[50]!;
    bad.tags = bad.tags.map((r) => r.map((v, k) => (k >= 1 && k <= 8 ? v + 3 : v)));
    const r = clockShift(clip, session);
    expect(r.ok).toBe(true);
    if (r.ok) expect(Math.abs(r.shiftMs - (r.run[0] + r.run[1]) / 2)).toBeLessThanOrEqual(1);
  });

  it('rejects a still board: too little motion to tell the shifts apart', () => {
    const { session, clip } = pair(() => [200, 300], -323, 0.05);
    const r = clockShift(clip, session);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/too little motion/);
  });

  it('rejects a still board whatever rate the session analysed at (review finding 3)', () => {
    // independent 0.05 px detection noise in session and clip; at 15 fps, shifts of 50 and
    // 100 ms fall between session frames, which used to count the cap and pass the gate
    for (const [sessionFps, clipFps] of [
      [30, 30],
      [24, 24],
      [15, 30],
    ] as const) {
      for (let seed = 1; seed <= 20; seed++) {
        const { session, clip } = rates(() => [200, 300], -323, sessionFps, clipFps, 0.05, seed);
        const r = clockShift(clip, session);
        expect(r.ok, `${sessionFps}/${clipFps} fps, seed ${seed}: ${JSON.stringify(r)}`).toBe(
          false,
        );
        if (!r.ok) expect(r.reason).toMatch(/too little motion/);
      }
    }
  });

  it('still finds a moving board at those rates, and with frames the session skipped', () => {
    for (const [sessionFps, clipFps, keep] of [
      [30, 30, 1],
      [24, 24, 1],
      [15, 30, 1],
      [30, 30, 0.5],
      [30, 30, 0.75],
    ] as const) {
      for (const speed of [100, 300, 600]) {
        // a pan at `speed` px/s along x, back and forth so the corners stay in the frame
        const pan = (t: number): [number, number] => [200 + (speed * 0.6 * Math.sin(t / 600)), 300]; // prettier-ignore
        const { session, clip } = rates(pan, -323, sessionFps, clipFps, 0.05, 7, keep);
        const r = clockShift(clip, session);
        const what = `${sessionFps}/${clipFps} fps, keep ${keep}, ${speed} px/s: ${JSON.stringify(r)}`;
        expect(r.ok, what).toBe(true);
        if (r.ok) expect(Math.abs(r.shiftMs + 323), what).toBeLessThanOrEqual(17);
      }
    }
  });

  it('takes the session frame interval over the clip, not over the whole session', () => {
    // 30 fps analysis for 6 s before the clip, then 15 fps over it: the median over the
    // whole session (33 ms) would test 100 ms, between the 15 fps frames
    const pan = (t: number): [number, number] => [200 + 180 * Math.sin(t / 600), 300];
    const session = [];
    for (let i = 0; i < 180; i++) session.push(frameAt(1000 + (i * 1000) / 30, pan, 0.05, i + 1));
    const clip = [];
    for (let i = 0; i < 300; i++) {
      const t = 7000 + (i * 1000) / 30;
      if (i % 2 === 0) session.push(frameAt(t, pan, 0.05, 1000 + i));
      if (i < 150) clip.push({ ...frameAt(t, pan, 0.05, 5000 + i), t: t + 323 });
    }
    const r = clockShift(clip, session);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (r.ok) expect(Math.abs(r.shiftMs + 323)).toBeLessThanOrEqual(17);
  });

  it('rejects another session (the same board, other motion)', () => {
    const { clip } = pair(swing, -323);
    const other = pair((t) => [220 + 120 * Math.cos(t / 280), 310 + 70 * Math.sin(t / 380)], 0);
    const r = clockShift(clip, other.session);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toMatch(/corners differ by [\d.]+ px at best/);
      expect(r.costPx).toBeGreaterThan(1);
    }
  });

  it('rejects too few comparable frames', () => {
    const { session, clip } = pair(swing, 0);
    const r = clockShift(clip.slice(0, 20), session);
    expect(r).toEqual({ ok: false, reason: expect.stringMatching(/fewer than 30 frames/) });
  });
});

describe('clipSettings (review finding 7)', () => {
  // a session at 30 fps from t = 0 (frame IDs from 1); the clip's recorder starts at 5000 ms
  const frames = Array.from({ length: 400 }, (_, i) => ({ id: i + 1, t: i * 33.33 }));
  const entry = (fromId: number, s: Partial<RecordedSettings>): RecordedSettings => ({
    ...RECOMMENDED,
    at: 0,
    fromId,
    restart: false,
    ...s,
  });
  const idAt = (t: number) => Math.round(t / 33.33) + 1;
  const startAt = 5000;

  it('takes the entry in effect at the clip start, not one from a second before it', () => {
    // ROI turned off and the tracker made again 700 ms before the recorder started: the
    // clip's first frame (about 320 ms before it) already ran with ROI off
    const settings = [entry(1, {}), entry(idAt(startAt - 700), { roi: false, restart: true })];
    const r = clipSettings({ frames, settings }, startAt - CLIP_LEAD_MS, startAt + 10_000);
    expect(r.atStart?.roi).toBe(false);
    expect(r.changes).toEqual([]);
  });

  it('warns for a detector change inside the clip, not for a hold change', () => {
    const hold = entry(idAt(startAt + 2000), { carryMs: 300 });
    const quiet = clipSettings({ frames, settings: [entry(1, {}), hold] }, startAt - 500, startAt + 8000); // prettier-ignore
    expect(quiet.changes).toEqual([]);
    const gravity = entry(idAt(startAt + 3000), { gravity: false, restart: true });
    expect(clipSettings({ frames, settings: [entry(1, {}), gravity] }, 4500, 13000).changes).toEqual([]); // prettier-ignore
    const roi = entry(idAt(startAt + 4000), { roi: false, restart: true });
    const loud = clipSettings({ frames, settings: [entry(1, {}), hold, roi] }, 4500, 13000);
    expect(loud.changes.map((c) => c.fromId)).toEqual([roi.fromId]);
    // a deadline counts only while quick pan is on
    const qp = [entry(1, { quickPan: true }), entry(idAt(6000), { quickPan: true, quickPanDeadlineMs: 20, restart: true })]; // prettier-ignore
    expect(clipSettings({ frames, settings: qp }, 4500, 13000).changes).toHaveLength(1);
    const noQp = [entry(1, {}), entry(idAt(6000), { quickPanDeadlineMs: 20, restart: true })];
    expect(clipSettings({ frames, settings: noQp }, 4500, 13000).changes).toEqual([]);
  });

  it('checks the aligned clip against the settings it was run with', () => {
    // run with ROI on (chosen before the shift was known), but the aligned clip starts
    // after ROI went off: the start differs (the script processes it again), no change inside
    const settings = [entry(1, {}), entry(idAt(4600), { roi: false, restart: true })];
    const used = settings[0]!; // `!`: two entries
    const r = clipSettings({ frames, settings }, 4680, 12000, used);
    expect(r.atStart).toBe(settings[1]);
    expect(r.startDiffers).toBe(true);
    expect(r.changes).toEqual([]);
    expect(clipSettings({ frames, settings }, 4680, 12000, settings[1]).startDiffers).toBe(false);
    // a recording without settings entries: nothing to say
    expect(clipSettings({ frames }, 4500, 13000)).toEqual({
      atStart: null,
      startDiffers: false,
      changes: [],
    });
  });

  it('reports each detector change against the entry before it', () => {
    // ROI off, then a hold change (not a detector change), then ROI on again
    const off = entry(idAt(6000), { roi: false, restart: true });
    const hold = entry(idAt(7000), { roi: false, carryMs: 300 });
    const on = entry(idAt(8000), { roi: true, carryMs: 300, restart: true });
    const r = clipSettings({ frames, settings: [entry(1, {}), off, hold, on] }, 4500, 13000);
    expect(r.changes.map((c) => c.fromId)).toEqual([off.fromId, on.fromId]);
  });
});

describe('frame times', () => {
  it('keeps a placeholder for a line that does not parse', () => {
    expect(parseFramePts('0.000000\n0.033\nN/A\n0.100,\n\n0.166\n\n')).toEqual([
      0,
      0.033,
      null,
      0.1,
      null,
      0.166,
    ]);
    expect(parseFramePts('1.5\r\n1.6\r\n')).toEqual([1.5, 1.6]);
  });

  it('places frames without a time between their neighbours, ms from the first', () => {
    const { ms, missing } = framePtsMs([null, 1, 1.04, null, null, 1.1, null]);
    expect(missing).toBe(4);
    expect(ms.map((v) => Math.round(v * 10) / 10)).toEqual([-33.3, 0, 40, 60, 80, 100, 133.3]);
    expect(framePtsMs([0.5, 0.6]).ms.map((v) => Math.round(v))).toEqual([0, 100]);
    expect(framePtsMs([null, null]).ms).toEqual([0, 1000 / 30]);
  });
});
