/**
 * Session recordings (demo/recording.ts) and their replay: a simulated demo
 * session is recorded with the demo's own recorder, written to JSON and back,
 * and replayed; the analysis is checked against the simulated motion's truth.
 * Recordings from a phone in tests/recordings/ are replayed too.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isRecording, type Recording } from '../../demo/recording.js';
import { projectBoardPoint } from '../../src/synth/camera.js';
import { trustedPose } from '../../src/three/trust.js';
import type { TagDetection, Vec2 } from '../../src/types.js';
import {
  CUBE_TOP,
  FRAME_MS,
  handHeld,
  K_TRUE,
  projectRolling,
  QUICK,
  rms2,
  type Readout,
} from '../synthetic/shutter-helpers.js';
import { analyse, exposureAt, formatSummary, recordedView, replayedView } from './analyse.js';
import { Display, poseDifference, replay, type Drawn } from './replay.js';
import { panPath, SESSION_T0, simulateSession, type Session } from './synthetic.js';

const READOUT: Readout = { axis: 'y', readoutMs: 20 };

/** A session's recording as a phone would hand it over: through JSON. */
function saved(s: Session): Recording {
  const rec: unknown = JSON.parse(JSON.stringify(s.rec));
  if (!isRecording(rec)) throw new Error('not a recording');
  return rec;
}

/** How far each drawn cube top is from where its frame shows it, px. */
function cubeErrors(
  s: Session,
  pose: (tMs: number) => Float64Array,
  drawn: readonly Drawn[],
  from = 0,
): Vec2[] {
  const out: Vec2[] = [];
  drawn.forEach((d, i) => {
    if (i < from || !d.boardFromCamera) return;
    const f = s.rec.frames[i]!; // `!`: one per frame
    const k = { width: f.w, height: f.h, fx: f.k[0], fy: f.k[1], cx: f.k[2], cy: f.k[3] };
    const shown = projectBoardPoint(k, d.boardFromCamera, CUBE_TOP);
    const real = projectRolling(pose, s.capturedAt(i), READOUT, K_TRUE, CUBE_TOP);
    if (shown) out.push([shown[0] - real[0], shown[1] - real[1]]);
  });
  return out;
}

describe('session recording and replay', () => {
  it('replays a recording to the poses, focal length, readout and drawn camera it was recorded with', () => {
    const rec = saved(simulateSession({ pose: handHeld(QUICK, 3), seconds: 10 }));
    expect(rec.fromStart).toBe(true);
    expect(rec.frames.length).toBe(300);
    const recorded = recordedView(rec);
    const replayed = replay(rec);
    expect(replayed.length).toBe(recorded.length);
    let poses = 0;
    replayed.forEach((f, i) => {
      const r = recorded[i]!; // `!`: same length
      expect(f.pose === null).toBe(r.pose === null);
      if (f.pose && r.pose) {
        // the recording rounds corners to 0.001 px
        const d = poseDifference(f.pose.boardFromCamera, r.pose);
        expect(d.mm).toBeLessThan(0.05);
        expect(d.rad).toBeLessThan(1e-4);
        poses++;
      }
      expect(Math.abs(f.intrinsics.fx - r.k.fx)).toBeLessThan(0.02);
      expect(Math.abs(f.readoutMs[1] - r.readoutMs[1])).toBeLessThan(0.02);
      expect(f.drawn.kind).toBe(r.drawn.kind);
    });
    expect(poses).toBeGreaterThan(290);
    // the session measured something to replay: a readout near the true 20 ms
    expect(recorded.at(-1)!.readoutMs[1]).toBeGreaterThan(15); // `!`: 300 frames
  });

  it('replays motion only on request and expires a carry on the capture clock', () => {
    const pose = panPath(520, 30, 12, 0.8);
    const session = simulateSession({
      pose,
      seconds: 0.5,
      latencyMs: 70,
      latencyJitterMs: 0,
      intrinsics: K_TRUE,
      rollingShutter: false,
      readout: { axis: 'y', readoutMs: 0 },
      noisePx: 0,
    });
    const rec = saved(session);
    // Five fits on a smooth turn first: they also time the sensor (offset 0 here).
    for (const f of rec.frames.slice(5, 8)) f.tags = [];
    const visual = replay(rec);
    const motion = {
      gyro: true,
      captureLagMs: rec.frames[0]!.t - (SESSION_T0 + session.capturedAt(0)),
      maxCarryMs: 50,
    }; // 15 frames
    const predicted = replay(rec, { motion });
    const before = visual[5]?.drawn.boardFromCamera;
    const after = predicted[5]?.drawn.boardFromCamera;
    const anchor = visual[4]?.pose?.boardFromCamera;
    if (!before || !after || !anchor) throw new Error('missing first carry');
    expect(poseDifference(before, pose(5 * FRAME_MS)).rad).toBeGreaterThan(0.01);
    // The carry adds under 0.002 rad to the anchor fit's own error.
    const own = poseDifference(anchor, pose(4 * FRAME_MS)).rad;
    expect(poseDifference(after, pose(5 * FRAME_MS)).rad).toBeLessThan(own + 0.002);
    expect(predicted[6]?.drawn.kind).toBe('hidden');
    expect(predicted[8]?.pose).toEqual(visual[8]?.pose);
    expect(predicted[8]?.drawn.kind).toBe('measured');
  });

  it('times motion samples by the event timeStamp column when the recording has one', () => {
    const pose = panPath(520, 30, 12, 0.8);
    const session = simulateSession({
      pose,
      seconds: 0.5,
      latencyMs: 70,
      latencyJitterMs: 0,
      intrinsics: K_TRUE,
      rollingShutter: false,
      readout: { axis: 'y', readoutMs: 0 },
      noisePx: 0,
    });
    const rec = saved(session);
    for (const f of rec.frames.slice(5, 8)) f.tags = [];
    const motion = {
      gyro: true,
      captureLagMs: rec.frames[0]!.t - (SESSION_T0 + session.capturedAt(0)),
      maxCarryMs: 50,
    };
    const exact = replay(rec, { motion })[5]?.drawn.boardFromCamera;
    // the same events handed to the page 1 ms after their timeStamp
    for (const row of rec.motion) {
      row.push(row[0]!); // `!`: seven numbers
      row[0]! += 1;
    }
    const stamped = replay(rec, { motion })[5]?.drawn.boardFromCamera;
    if (!exact || !stamped) throw new Error('missing carry');
    expect(poseDifference(stamped, exact).rad).toBeLessThan(1e-12);
  });

  it('shows what a setting changes: without the rolling-shutter correction the cube’s top is further off', () => {
    const pose = handHeld(QUICK, 5);
    const s = simulateSession({ pose, seconds: 10 });
    const rec = saved(s);
    const settle = Math.round(4000 / FRAME_MS); // the readout is measured by then
    const on = rms2(cubeErrors(s, pose, replay(rec).map((f) => f.drawn), settle)); // prettier-ignore
    const off = rms2(cubeErrors(s, pose, replay(rec, { rollingShutter: false }).map((f) => f.drawn), settle)); // prettier-ignore
    expect(off).toBeGreaterThan(2);
    expect(on).toBeLessThan(0.6 * off);
  });

  it('reads a pan: the motion sensor matches the poses, and blur is told from the sheet leaving', () => {
    // a quick pan that keeps the sheet in the picture; frames above 50 °/s find nothing (blur)
    const blurPose = panPath(520, 33, 10, 1);
    const blur = simulateSession({ pose: blurPose, seconds: 8, blurLossDegS: 50, exposureMs: 8 });
    const a = analyse(blur.rec, recordedView(blur.rec));
    expect(a.gyro?.match).toBeTruthy();
    const m = a.gyro!.match!; // `!`: checked above
    expect(m.r).toBeGreaterThan(0.95);
    expect(Math.abs(m.gain - 1)).toBeLessThan(0.1);
    // frames are stamped 70 ms after capture, on the next 60 Hz refresh
    expect(Math.abs(m.lagMs - 78)).toBeLessThanOrEqual(15);
    expect(a.gyro!.max).toBeGreaterThan(55);
    const inView = a.losses.filter((l) => l.tagsInView !== null);
    expect(inView.length).toBeGreaterThan(4);
    for (const l of inView) {
      expect(l.tagsFound).toBe(0);
      expect(l.tagsInView).toBeGreaterThanOrEqual(8);
      expect(l.turnDegS).toBeGreaterThan(45);
      // 50–63 °/s at about 950 px over 8 ms
      expect(l.blurPx).toBeGreaterThan(5);
      expect(l.blurPx).toBeLessThan(10);
    }
    const fast = a.bands.find((b) => b.label === '50–100');
    expect(fast && fast.withPose / fast.frames).toBeLessThan(0.1);
    const slow = a.bands.find((b) => b.label === '0–20');
    expect(slow && slow.withPose / slow.frames).toBe(1);

    // a slow, wide pan: the sheet leaves the picture, nothing is blurred
    const wide = simulateSession({ pose: panPath(520, 60, 50, 6), seconds: 12 });
    const w = analyse(wide.rec, recordedView(wide.rec));
    const gone = w.losses.filter((l) => l.tagsInView !== null && l.frames > 5);
    expect(gone.length).toBeGreaterThan(2);
    for (const l of gone) expect(l.tagsInView).toBeLessThan(2);
    expect(formatSummary(wide.rec, w, 'wide pan')).toContain('the sheet had left the picture');
    expect(formatSummary(blur.rec, a, 'quick pan')).toContain('not found though in view');
  });

  it('measures how far the cube strays on frames drawn without a pose of their own', () => {
    const pose = panPath(520, 33, 10, 1);
    const s = simulateSession({ pose, seconds: 8, blurLossDegS: 50 });
    const view = recordedView(s.rec);
    const a = analyse(s.rec, view);
    expect(a.predicted.frames).toBeGreaterThan(20);
    expect(a.predicted.offPx).toBeTruthy();
    // against the truth: the same frames, the cube's top where the frame shows it
    const carried = view.map((f) => (f.pose ? { kind: 'skipped' as const, boardFromCamera: null } : f.drawn)); // prettier-ignore
    const truth = cubeErrors(s, pose, carried).map(([dx, dy]) => Math.hypot(dx, dy)).sort((p, q) => p - q); // prettier-ignore
    const trueMedian = truth[Math.floor(truth.length / 2)]!; // `!`: > 20 frames
    const trueMax = truth.at(-1)!;
    const off = a.predicted.offPx!; // `!`: checked above
    expect(trueMax).toBeGreaterThan(30); // the carried cube does stray: this is what a pan shows
    expect(Math.abs(off.median - trueMedian)).toBeLessThan(0.25 * trueMedian + 3);
    expect(Math.abs(off.max - trueMax)).toBeLessThan(0.25 * trueMax + 3);
  });

  it('replays the same from a replay’s own view', () => {
    const s = simulateSession({ pose: panPath(520, 33, 10, 1), seconds: 6, blurLossDegS: 50 });
    const rec = saved(s);
    const a = analyse(rec, recordedView(rec));
    const b = analyse(rec, replayedView(rec, replay(rec)));
    expect(b.withPose).toBe(a.withPose);
    expect(b.drawn).toEqual(a.drawn);
    expect(b.losses.length).toBe(a.losses.length);
  });
});

describe('frames the session never had on screen', () => {
  /** a camera at x mm, looking the same way */
  const at = (x: number) => {
    const m = new Float64Array(16);
    m[0] = m[5] = m[10] = m[15] = 1;
    m[12] = x;
    return m;
  };
  const dt = FRAME_MS;

  it('add nothing to the velocity: the next frame is drawn as the phone drew it', () => {
    // 12 mm, then 88 mm more: after a frame no render showed, there is no velocity to call that a spike
    const phone = new Display('raw');
    expect(phone.show(1, 0, K_TRUE, at(0), at(0), null).kind).toBe('measured');
    expect(phone.show(2, dt, K_TRUE, at(12), at(12), dt, false).kind).toBe('skipped');
    const third = phone.show(3, 2 * dt, K_TRUE, at(100), at(100), dt);
    expect(third.kind).toBe('measured');
    expect(third.boardFromCamera![12]).toBeCloseTo(100, 6); // `!`: measured
    // with every frame rendered the same pose is 76 mm from the prediction: a spike
    const all = new Display('raw');
    all.show(1, 0, K_TRUE, at(0), at(0), null);
    all.show(2, dt, K_TRUE, at(12), at(12), dt);
    const spike = all.show(3, 2 * dt, K_TRUE, at(100), at(100), dt);
    expect(spike.kind).toBe('predicted');
    expect(spike.boardFromCamera![12]).toBeCloseTo(24, 6); // `!`: predicted
    // fitted to 4 tags round a square it is no spike: the frame's tags and the ones its pose used reach the drawing
    const square = [0, 1, 2, 3].map((id) => {
      const [x, y] = [100 * (id % 2), 100 * (id >> 1)];
      const corners: TagDetection['corners'] = [[x, y], [x + 40, y], [x + 40, y + 40], [x, y + 40]]; // prettier-ignore
      return { id, corners, hammingBits: 0, margin: 60 };
    });
    const third3 = (used: number[]) => {
      const d = new Display('raw');
      d.show(1, 0, K_TRUE, at(0), at(0), null);
      d.show(2, dt, K_TRUE, at(12), at(12), dt);
      return d.show(3, 2 * dt, K_TRUE, at(100), at(100), dt, true, used, square).kind;
    };
    expect(third3([0, 1, 2, 3])).toBe('measured');
    expect(third3([0, 1, 2])).toBe('predicted'); // 4 seen, 3 used
  });

  it('are skipped by the replay too', () => {
    const rec = saved(simulateSession({ pose: handHeld(QUICK, 3), seconds: 2 }));
    const passed = rec.frames[20]!.id; // `!`: 60 frames
    rec.renders = rec.renders.filter((r) => r[1] !== passed);
    const replayed = replay(rec);
    expect(replayed[20]!.drawn.kind).toBe('skipped'); // `!`: as above
    expect(recordedView(rec)[20]!.drawn.kind).toBe('skipped');
    expect(replayed.filter((f) => f.drawn.kind === 'skipped').length).toBe(1);
    expect(replayed[21]!.drawn.kind).toBe('measured');
  });
});

describe('what counts as a recording', () => {
  it('a file without the parts the replay reads is not one', () => {
    const rec = saved(simulateSession({ pose: handHeld(QUICK, 3), seconds: 1 }));
    expect(isRecording(rec)).toBe(true);
    expect(isRecording({ format: rec.format, frames: [], renders: [], motion: [], board: { tags: [] } })).toBe(false); // prettier-ignore
    for (const key of ['options', 'camera', 'cameraFrames', 'clips', 'board'] as const) {
      expect(isRecording({ ...rec, [key]: undefined })).toBe(false);
    }
    expect(isRecording({ ...rec, frames: [{ ...rec.frames[0], tags: undefined }] })).toBe(false);
    expect(isRecording({ ...rec, frames: [null] })).toBe(false);
    expect(isRecording({ ...rec, format: 'matar-recording/2' })).toBe(false);
    expect(isRecording(null)).toBe(false);
    // so did the exposure rows and the frames' mean gray value: absent or well-formed
    const row = rec.frames[0]!; // `!`: 30 frames
    expect(isRecording({ ...rec, exposures: [[0, 4, 250], [1000, null, null]] })).toBe(true); // prettier-ignore
    for (const exposures of [[[]], [[0, '4', 250]], [[0, 4]], 'x', [[NaN, 4, 250]]]) {
      expect(isRecording({ ...rec, exposures })).toBe(false);
    }
    expect(isRecording({ ...rec, frames: [{ ...row, lu: 120.5 }] })).toBe(true);
    expect(isRecording({ ...rec, frames: [{ ...row, lu: 'bright' }] })).toBe(false);
    // rows out of order: still the newest one not after the time asked about
    const mixed = { ...rec, exposures: [[2000, 4, 600], [0, 10, 250], [1000, 20, 250]] } as typeof rec; // prettier-ignore
    expect(exposureAt(mixed, 500)).toBe(10);
    expect(exposureAt(mixed, 1500)).toBe(20);
    expect(exposureAt(mixed, 9000)).toBe(4);
    expect(exposureAt(mixed, -5)).toBe(10);
    expect(exposureAt(rec, 0)).toBe(rec.camera.exposureMs);
    // `carryMs` came later: a recording without it is one, with a number too, with anything else not
    expect(rec.options.carryMs).toBeUndefined();
    expect(isRecording({ ...rec, options: { ...rec.options, carryMs: 80 } })).toBe(true);
    for (const carryMs of ['abc', -1, NaN, null]) {
      expect(isRecording({ ...rec, options: { ...rec.options, carryMs } })).toBe(false);
    }
  });

  it('a carry limit hides the frames carried on beyond it, and a recording without one has none', () => {
    const s = simulateSession({ pose: panPath(520, 33, 10, 1), seconds: 6, blurLossDegS: 50 });
    const rec = saved(s);
    const kinds = (carryMs?: number) => replay(rec, { carryMs }).map((f) => f.drawn.kind);
    const all = kinds();
    const short = kinds(40);
    expect(all.filter((k) => k === 'hidden').length).toBe(0);
    expect(short.filter((k) => k === 'hidden').length).toBeGreaterThan(20);
    expect(short.filter((k) => k === 'measured').length).toBe(all.filter((k) => k === 'measured').length); // prettier-ignore
    // as recorded: the limit the session ran with
    const limited: typeof rec = { ...rec, options: { ...rec.options, carryMs: 40 } };
    expect(replay(limited).map((f) => f.drawn.kind)).toEqual(short);
  });
});

describe('recordings from a phone (tests/recordings)', () => {
  const dir = 'tests/recordings';
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  if (!files.length) it.skip('none there yet', () => {});
  it.each(files)('%s replays', (file) => {
    const rec: unknown = JSON.parse(readFileSync(`${dir}/${file}`, 'utf8'));
    expect(isRecording(rec)).toBe(true);
    if (!isRecording(rec)) return;
    const recorded = recordedView(rec);
    const frames = replay(rec);
    const replayed = replayedView(rec, frames);
    expect(replayed.length).toBe(recorded.length);
    const had = recorded.filter((f) => f.pose).length;
    const has = replayed.filter((f) => f.pose).length;
    // the same corners give a pose again (the start state may differ: the readout, the focal length)
    expect(has).toBeGreaterThanOrEqual(0.95 * had);
    // a pose the spike gate has no say about (src/three/trust.ts) is drawn as it is, however quick the turn
    const carried = frames.filter((f) => f.drawn.kind === 'predicted' && trustedPose(f));
    expect(carried.map((f) => f.id)).toEqual([]);
    expect(formatSummary(rec, analyse(rec, recorded), file)).toContain('pose');
  });
});
