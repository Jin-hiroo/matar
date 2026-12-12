/**
 * Reads a session recording (demo/recording.ts) for what went wrong and when:
 * how many frames had a pose and what the others were drawn with, how that
 * goes with the phone's turn rate (its motion sensor), and each run of frames
 * without a pose: how fast the phone turned, how much blur that makes, how
 * many tags were found and how many ought to have been in view.
 *
 * It works on a `FrameView` per frame, taken from the recording itself
 * (`recordedView`) or from a replay of it (`replayedView`), so both read alike.
 *
 * The motion sensor gives the turn rate about the device's axes (x to the
 * right of a portrait screen, y up it, z out of it: `rotationRate` alpha,
 * beta, gamma). Turned by the screen angle these are the camera's axes (GL:
 * x right, y up in the picture, −z forward), so a pose can be carried through
 * frames that have none: last pose · the rotations since, the camera's
 * position kept. Whether a phone's sensor agrees with that is measured, not
 * assumed: `gyro.match` compares it with the turn rate between frames that do
 * have poses (and finds how long after the motion a frame's timestamp is).
 *
 * Poses are `boardFromCamera` (GL, mm, column-major); rates °/s; times ms.
 */
import { intrinsicsOf, mat4Of, type Recording } from '../../demo/recording.js';
import { projectBoardCorners, projectBoardPoint } from '../../src/synth/camera.js';
import type { Board, CameraIntrinsics, FocalSource, Mat4, Vec2, Vec3 } from '../../src/types.js';
import { recordedDrawn, type Drawn, type ReplayedFrame } from './replay.js';

const DEG = Math.PI / 180;
/** the middle of the top face of the demo's 50 mm cube, board mm */
const CUBE_TOP: Vec3 = [0, 50, 0];
/** a tag counts as in view when its corners are this far inside the frame, px */
const VIEW_MARGIN_PX = 4;
/** turn-rate bands, °/s */
const BANDS = [0, 20, 50, 100, 200, Infinity];
/**
 * blur the detector still finds every tag at, px: a 12 px box blur in the
 * synthetic sweep, 55° tilt at 520 mm (tests/synthetic/pan.test.ts)
 */
const SHARP_BLUR_PX = 12;
/** the summary lists this many exposure readings */
const EXPOSURE_ROWS = 12;
/** frames further apart than this aren't compared for a turn rate, ms */
const RATE_MAX_DT_MS = 120;
/** the motion sensor is read at most this far from a sample, ms */
const GYRO_MAX_GAP_MS = 100;

/** One analysed frame, as recorded or as replayed. */
export interface FrameView {
  id: number;
  /** the frame's timestamp, ms */
  t: number;
  /** the capture interval to the frame before, ms; null: unknown */
  dtMs: number | null;
  /** tags found */
  tags: number;
  pose: Mat4 | null;
  k: CameraIntrinsics;
  focalSource: FocalSource;
  /** screen angle, degrees */
  ang: number;
  speedPxS: number | null;
  readoutMs: Vec2;
  drawn: Drawn;
}

/** The frames as the session on the phone had them. */
export function recordedView(rec: Recording): FrameView[] {
  const drawn = recordedDrawn(rec);
  return rec.frames.map((f, i) => ({
    id: f.id,
    t: f.t,
    dtMs: f.dt,
    tags: f.tags.length,
    pose: f.pose ? mat4Of(f.pose.m) : null,
    k: intrinsicsOf(f),
    focalSource: f.src,
    ang: f.ang,
    speedPxS: f.sp,
    readoutMs: f.ro,
    drawn: drawn[i]!, // `!`: one per frame
  }));
}

/** The frames as a replay of the recording has them (`replay(rec)`, same order). */
export function replayedView(rec: Recording, frames: readonly ReplayedFrame[]): FrameView[] {
  return frames.map((f, i) => ({
    id: f.id,
    t: f.t,
    dtMs: rec.frames[i]?.dt ?? null,
    tags: f.detections.length,
    pose: f.pose?.boardFromCamera ?? null,
    k: f.intrinsics,
    focalSource: f.focalSource,
    ang: rec.frames[i]?.ang ?? 0,
    speedPxS: f.speedPxS,
    readoutMs: f.readoutMs,
    drawn: f.drawn,
  }));
}

/** How the motion sensor's turn rate goes with the poses'. */
export interface GyroMatch {
  /** correlation of the two turn-rate vectors over the frame pairs (1 = the same motion) */
  r: number;
  /** poses' rate / sensor's rate (1 = the same size) */
  gain: number;
  /** how long after the motion a frame's timestamp is, ms */
  lagMs: number;
  /** frame pairs compared */
  pairs: number;
}

export interface Loss {
  /** seconds after the first frame */
  atS: number;
  frames: number;
  /** from the last frame with a pose to the next one, ms (to the end if none came) */
  ms: number;
  /** turn rate over its first frames, °/s; null without a motion sensor */
  turnDegS: number | null;
  /** blur that turn rate makes over the exposure, px; null if either is unknown */
  blurPx: number | null;
  /**
   * how fast the board moved in the image across it, px/s: its tag corners
   * from the pose before to the pose after (RMS), over the capture time
   * between; null without a pose on both sides. End to end, so at least this
   * fast: a turn back within the run doesn't show
   */
  speedPxS: number | null;
  /** blur that speed makes over the exposure in use then (the recording's `exposures`), px; null if either is unknown */
  speedBlurPx: number | null;
  /** tags found per frame, median */
  tagsFound: number;
  /** tags that ought to have been wholly in view per frame, median (pose carried on by the sensor); null if unknown */
  tagsInView: number | null;
  /** a pose came back before the recording ended */
  recovered: boolean;
}

export interface Summary {
  spanS: number;
  frames: number;
  analysedFps: number;
  cameraFps: number;
  withPose: number;
  drawn: Record<Drawn['kind'], number>;
  /** frames that had a pose but were drawn with a carried-on one (taken for spikes) */
  spikes: number;
  focal: { first: number; last: number; changes: number; source: FocalSource };
  readoutMs: Vec2;
  gyro: {
    samples: number;
    /** turn rate over the frames, °/s */
    median: number;
    p90: number;
    max: number;
    match: GyroMatch | null;
  } | null;
  /** by turn rate: frames, how many had a pose, tags found, blur */
  bands: {
    label: string;
    frames: number;
    withPose: number;
    tagsMedian: number;
    blurPx: number | null;
  }[];
  losses: Loss[];
  /** frames without a pose drawn with a carried-on one, and how far off that put the cube's top */
  predicted: {
    frames: number;
    /** longest time since the last frame with a pose, ms */
    longestMs: number;
    /** against the pose the sensor carries on, px in the analysed frame; null without a sensor */
    offPx: { median: number; p90: number; max: number } | null;
  };
  /** one row per second */
  timeline: {
    s: number;
    frames: number;
    withPose: number;
    tags: number;
    turnDegS: number | null;
    speedPxS: number | null;
    drawn: string;
  }[];
}

/** The summary of `view` (frames of `rec`, recorded or replayed). */
export function analyse(rec: Recording, view: readonly FrameView[]): Summary {
  const first = view[0];
  const last = view[view.length - 1];
  const gyro = new Gyro(rec.motion);
  const match = gyro.size ? matchGyro(gyro, view) : null;
  const lag = match?.lagMs ?? 0;
  const turnAt = (f: FrameView): number | null => {
    const w = gyro.at(f.t - lag, f.ang);
    return w ? Math.hypot(w[0], w[1], w[2]) : null;
  };
  /** the blur a turn rate makes over the exposure in use at `t` */
  const blurOf = (turn: number | null, k: CameraIntrinsics, t: number): number | null => {
    const exposureMs = exposureAt(rec, t);
    return turn === null || exposureMs === null ? null : (turn * DEG * k.fx * exposureMs) / 1000;
  };

  const drawn: Summary['drawn'] = { measured: 0, smoothed: 0, predicted: 0, hidden: 0, skipped: 0 };
  let spikes = 0;
  let focalChanges = 0;
  const turns: (number | null)[] = [];
  view.forEach((f, i) => {
    drawn[f.drawn.kind]++;
    if (f.pose && f.drawn.kind === 'predicted') spikes++;
    if (i > 0 && view[i - 1]!.k.fx !== f.k.fx) focalChanges++; // `!`: i > 0
    turns.push(turnAt(f));
  });

  // by turn rate
  const bands: Summary['bands'] = [];
  for (let b = 0; b + 1 < BANDS.length; b++) {
    const [lo, hi] = [BANDS[b]!, BANDS[b + 1]!]; // `!`: b + 1 < length
    const fs: FrameView[] = [];
    const ts: number[] = [];
    view.forEach((f, i) => {
      const turn = turns[i];
      if (turn === null || turn === undefined || turn < lo || turn >= hi) return;
      fs.push(f);
      ts.push(turn);
    });
    if (!fs.length) continue;
    bands.push({
      label: hi === Infinity ? `≥ ${lo}` : `${lo}–${hi}`,
      frames: fs.length,
      withPose: fs.filter((f) => f.pose).length,
      tagsMedian: median(fs.map((f) => f.tags)),
      blurPx: blurOf(median(ts), fs[0]!.k, fs[0]!.t), // `!`: length > 0
    });
  }
  const unknown = view.filter((_, i) => turns[i] === null);
  if (unknown.length && gyro.size) {
    bands.push({
      label: 'unknown',
      frames: unknown.length,
      withPose: unknown.filter((f) => f.pose).length,
      tagsMedian: median(unknown.map((f) => f.tags)),
      blurPx: null,
    });
  }

  // runs without a pose, and the cube on the frames drawn through them
  const losses: Loss[] = [];
  const off: number[] = [];
  let predictedFrames = 0;
  let longestMs = 0;
  for (let i = 0; i < view.length;) {
    if (view[i]!.pose) {
      i++;
      continue;
    }
    let j = i;
    while (j < view.length && !view[j]!.pose) j++; // `!`: j < length
    const run = view.slice(i, j);
    const before = i > 0 ? view[i - 1]! : null; // `!`: i > 0
    const after = j < view.length ? view[j]! : null;
    const inView: number[] = [];
    for (const f of run) {
      const carried =
        before?.pose && gyro.size
          ? gyro.carry(before.pose, before.t - lag, f.t - lag, f.ang)
          : null;
      if (carried) inView.push(tagsInView(rec.board, f.k, carried));
      if (f.drawn.kind !== 'predicted' || !before) continue;
      predictedFrames++;
      longestMs = Math.max(longestMs, f.t - before.t);
      const shown = f.drawn.boardFromCamera && projectBoardPoint(f.k, f.drawn.boardFromCamera, CUBE_TOP); // prettier-ignore
      const real = carried && projectBoardPoint(f.k, carried, CUBE_TOP);
      if (shown && real) off.push(Math.hypot(shown[0] - real[0], shown[1] - real[1]));
    }
    const head = nums(turns.slice(i, Math.min(j, i + 3)));
    const turn = head.length ? Math.max(...head) : null;
    let speed: number | null = null;
    if (before?.pose && after?.pose) {
      // the capture intervals from the pose before to the pose after
      let ms = 0;
      for (const f of [...run, after]) ms += f.dtMs ?? NaN;
      if (!(ms > 0)) ms = after.t - before.t;
      const px = boardShiftPx(rec.board, after.k, before.pose, after.pose);
      if (px !== null && ms > 0) speed = (px / ms) * 1000;
    }
    // only from the exposure read through the session: the one read when saving may be another
    const exposed = rec.exposures?.length ? exposureAt(rec, run[0]!.t) : null; // `!`: the run has frames
    losses.push({
      atS: (run[0]!.t - first!.t) / 1000, // `!`: the run and the view have frames
      frames: run.length,
      ms: (after ?? run[run.length - 1]!).t - (before ?? run[0]!).t,
      turnDegS: turn,
      blurPx: blurOf(turn, run[0]!.k, run[0]!.t),
      speedPxS: speed,
      speedBlurPx: speed === null || exposed === null ? null : (speed * exposed) / 1000,
      tagsFound: median(run.map((f) => f.tags)),
      tagsInView: inView.length ? median(inView) : null,
      recovered: after !== null,
    });
    i = j;
  }

  // one row per second
  const timeline: Summary['timeline'] = [];
  if (first && last) {
    for (let s = 0; s <= (last.t - first.t) / 1000; s++) {
      const idx = view
        .map((f, i) => i)
        .filter((i) => Math.floor((view[i]!.t - first.t) / 1000) === s); // `!`: i < length
      if (!idx.length) continue;
      const fs = idx.map((i) => view[i]!);
      const count = (kind: Drawn['kind']) => fs.filter((f) => f.drawn.kind === kind).length;
      const ts = nums(idx.map((i) => turns[i]!)); // `!`: i < length (null is filtered)
      const sp = nums(fs.map((f) => f.speedPxS));
      timeline.push({
        s,
        frames: fs.length,
        withPose: fs.filter((f) => f.pose).length,
        tags: mean(fs.map((f) => f.tags)),
        turnDegS: ts.length ? mean(ts) : null,
        speedPxS: sp.length ? median(sp) : null,
        drawn: `${count('measured') + count('smoothed')}/${count('predicted')}/${count('hidden')}/${count('skipped')}`,
      });
    }
  }

  const spanS = first && last ? (last.t - first.t) / 1000 : 0;
  const cams = rec.cameraFrames;
  const camSpanS = cams.length > 1 ? (cams[cams.length - 1]! - cams[0]!) / 1000 : 0; // `!`: length > 1
  const known = nums(turns);
  return {
    spanS,
    frames: view.length,
    analysedFps: spanS > 0 ? (view.length - 1) / spanS : 0,
    cameraFps: camSpanS > 0 ? (cams.length - 1) / camSpanS : 0,
    withPose: view.filter((f) => f.pose).length,
    drawn,
    spikes,
    focal: {
      first: first?.k.fx ?? 0,
      last: last?.k.fx ?? 0,
      changes: focalChanges,
      source: last?.focalSource ?? 'prior',
    },
    readoutMs: last?.readoutMs ?? [0, 0],
    gyro: gyro.size
      ? {
          samples: gyro.size,
          median: known.length ? median(known) : 0,
          p90: known.length ? percentile(known, 0.9) : 0,
          max: known.length ? Math.max(...known) : 0,
          match,
        }
      : null,
    bands,
    losses,
    predicted: {
      frames: predictedFrames,
      longestMs,
      offPx: off.length
        ? { median: median(off), p90: percentile(off, 0.9), max: Math.max(...off) }
        : null,
    },
    timeline,
  };
}

/** The exposure through the recording and the frames' brightness, as the summary's lines (none for a recording without them). */
function exposureLines(rec: Recording): string[] {
  const lines: string[] = [];
  const t0 = rec.frames[0]?.t ?? 0;
  const rows = rec.exposures ?? [];
  if (rows.length) {
    const text = rows
      .slice(0, EXPOSURE_ROWS)
      .map(
        ([at, ms, iso]) =>
          `${Math.max(0, (at - t0) / 1000).toFixed(1)} s ${ms === null ? '? ms' : `${ms.toFixed(1)} ms`}${iso === null ? '' : ` ISO ${iso}`}`,
      );
    const times = nums(rows.map((r) => r[1]));
    lines.push(
      `exposure ${rows.length} readings that differed${times.length ? `, ${Math.min(...times).toFixed(1)}–${Math.max(...times).toFixed(1)} ms` : ''}: ${text.join(' → ')}${rows.length > EXPOSURE_ROWS ? ` → … ${rows.length - EXPOSURE_ROWS} more` : ''}`,
    );
  }
  const gray = nums(rec.frames.map((f) => f.lu ?? null)).sort((a, b) => a - b);
  if (gray.length) {
    const at = (p: number) => gray[Math.min(gray.length - 1, Math.floor(p * gray.length))]!; // `!`: length > 0
    lines.push(
      `gray     mean gray value of the frames: median ${at(0.5).toFixed(0)}, 5th–95th percentile ${at(0.05).toFixed(0)}–${at(0.95).toFixed(0)} of 255`,
    );
  }
  return lines;
}

/** The summary as text. */
export function formatSummary(rec: Recording, s: Summary, title: string): string {
  const pct = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(0)} %` : '-');
  const n = (v: number | null, d = 0) => (v === null ? '-' : v.toFixed(d));
  const o = rec.options;
  const lines = [
    title,
    `saved    ${rec.saved}, page ${rec.page}`,
    `device   ${rec.device}`,
    `camera   ${rec.camera.label || '?'} (${rec.camera.lens}); exposure ${rec.camera.exposure}`,
    ...exposureLines(rec),
    `options  bg ${o.bg}, pose ${o.pose}, rolling shutter ${o.rollingShutter ? 'corrected' : 'not corrected'}${o.exposureMs === null ? '' : `, ?exposure=${o.exposureMs}`}${o.edgeGamma === null ? '' : `, ?edgeGamma=${o.edgeGamma}`}`,
    `span     ${s.spanS.toFixed(1)} s, ${s.frames} analysed frames (${s.analysedFps.toFixed(1)}/s), camera ${s.cameraFps.toFixed(1)}/s; ${rec.fromStart ? 'from Start' : 'the oldest frames fell out of the window'}`,
    `pose     ${s.withPose}/${s.frames} frames (${pct(s.withPose, s.frames)}); drawn with their own pose ${s.drawn.measured + s.drawn.smoothed}, a carried-on one ${s.drawn.predicted} (${s.spikes} of them had a pose taken for a spike), hidden ${s.drawn.hidden}, never on screen ${s.drawn.skipped}`,
    `focal    ${s.focal.first.toFixed(1)} → ${s.focal.last.toFixed(1)} px (${s.focal.source}), ${s.focal.changes} changes; readout ${s.readoutMs[0].toFixed(1)} ms along x, ${s.readoutMs[1].toFixed(1)} ms along y`,
  ];
  if (s.gyro) {
    const m = s.gyro.match;
    lines.push(
      `turning  median ${n(s.gyro.median)}, 90th percentile ${n(s.gyro.p90)}, fastest ${n(s.gyro.max)} °/s (motion sensor, ${s.gyro.samples} samples)`,
      m
        ? `sensor   against the poses' turn rate: correlation ${m.r.toFixed(2)}, size × ${m.gain.toFixed(2)}, frame timestamps ${m.lagMs.toFixed(0)} ms after the motion (${m.pairs} frame pairs)${m.r < 0.8 ? '; POOR MATCH: figures from the sensor below are not to be trusted' : ''}`
        : 'sensor   too little turning between frames with poses to compare it with them',
    );
  } else {
    lines.push(`turning  no motion sensor (${rec.motionSensor})`);
  }
  if (s.bands.length) {
    lines.push(
      'by turn rate, °/s: frames, with a pose, tags found (median), blur over the exposure',
    );
    for (const b of s.bands) {
      lines.push(
        `  ${b.label.padEnd(8)} ${String(b.frames).padStart(5)}  ${pct(b.withPose, b.frames).padStart(5)}  ${n(b.tagsMedian).padStart(3)} tags  ${b.blurPx === null ? '' : `≈ ${b.blurPx.toFixed(0)} px`}`,
      );
    }
  }
  lines.push(`losses   ${s.losses.length} runs of frames without a pose`);
  for (const l of s.losses) {
    const where =
      l.tagsInView === null
        ? ''
        : l.tagsInView >= 2
          ? `, ${n(l.tagsInView)} ought to have been in view: not found though in view`
          : `, ${n(l.tagsInView)} ought to have been in view: the sheet had left the picture`;
    lines.push(
      `  at ${l.atS.toFixed(1)} s: ${l.frames} frames, ${l.ms.toFixed(0)} ms${l.recovered ? '' : ' (to the end)'}${l.turnDegS === null ? '' : `, turning ${l.turnDegS.toFixed(0)} °/s`}${l.blurPx === null ? '' : ` (≈ ${l.blurPx.toFixed(0)} px of blur)`}${l.speedPxS === null ? '' : `, image ${l.speedPxS.toFixed(0)} px/s across it`}${l.speedBlurPx === null ? '' : ` (≈ ${l.speedBlurPx.toFixed(0)} px of blur)`}; tags found ${n(l.tagsFound)}${where}`,
    );
  }
  const across = s.losses.flatMap((l) => l.speedPxS ?? []).sort((a, b) => a - b);
  if (across.length) {
    const at = (p: number) => across[Math.min(across.length - 1, Math.floor(p * across.length))]!; // `!`: length > 0
    // blur = speed × exposure: what share of these losses each exposure keeps under the blur the detector takes
    const kept = [4, 6, 8, 10]
      .map(
        (ms) =>
          `${ms} ms ${pct(across.filter((v) => (v * ms) / 1000 <= SHARP_BLUR_PX).length, across.length)}`,
      ) // prettier-ignore
      .join(', ');
    lines.push(
      `         image speed across ${across.length} of them, from the frame before to the frame after (at least this fast: a turn back in between doesn't show): median ${at(0.5).toFixed(0)}, 10th–90th percentile ${at(0.1).toFixed(0)}–${at(0.9).toFixed(0)}, fastest ${at(1).toFixed(0)} px/s; at that speed under ${SHARP_BLUR_PX} px of blur at an exposure of ${kept} (at most: see above)`,
    );
  }
  const p = s.predicted;
  lines.push(
    `carried  ${p.frames} frames without a pose were drawn with a carried-on one, up to ${p.longestMs.toFixed(0)} ms after the last pose${
      p.offPx
        ? `; the cube's top was off by median ${p.offPx.median.toFixed(0)}, 90th percentile ${p.offPx.p90.toFixed(0)}, at most ${p.offPx.max.toFixed(0)} px (against the pose the sensor carries on)`
        : ''
    }`,
    'second by second: frames, with a pose, tags (mean), turn °/s, image speed px/s, drawn own/carried/hidden/never',
  );
  for (const r of s.timeline) {
    lines.push(
      `  ${String(r.s).padStart(3)} s ${String(r.frames).padStart(3)} ${String(r.withPose).padStart(3)}  ${r.tags.toFixed(1).padStart(4)}  ${n(r.turnDegS).padStart(4)}  ${n(r.speedPxS).padStart(5)}  ${r.drawn}`,
    );
  }
  return lines.join('\n');
}

/**
 * The exposure time in use at `t` (a frame's timestamp), ms: the recording's
 * `exposures` row then, else (older recordings) the one read when it was
 * saved; null if not reported.
 */
export function exposureAt(rec: Recording, t: number): number | null {
  const rows = rec.exposures;
  if (!rows?.length) return rec.camera.exposureMs;
  // the newest row not after `t`; before them all, the oldest
  let at = rows[0]!; // `!`: length > 0
  for (const r of rows) {
    if (r[0] < at[0] && at[0] > t) at = r;
    else if (r[0] <= t && (at[0] > t || r[0] >= at[0])) at = r;
  }
  return at[1];
}

/** How far the board's tag corners are apart in the image between two poses, RMS, px; null if none project in both. */
export function boardShiftPx(board: Board, k: CameraIntrinsics, a: Mat4, b: Mat4): number | null {
  const pa = projectBoardCorners(board, k, a);
  const pb = projectBoardCorners(board, k, b);
  let ss = 0;
  let n = 0;
  for (const [id, ca] of pa) {
    const cb = pb.get(id);
    if (!cb) continue;
    ca.forEach(([u, v], c) => {
      const o = cb[c];
      if (!o) return;
      ss += (u - o[0]) ** 2 + (v - o[1]) ** 2;
      n++;
    });
  }
  return n ? Math.sqrt(ss / n) : null;
}

/** How many of the board's tags are wholly inside the frame from `pose`. */
export function tagsInView(board: Board, k: CameraIntrinsics, pose: Mat4): number {
  let count = 0;
  for (const corners of projectBoardCorners(board, k, pose).values()) {
    if (
      corners.every(
        ([u, v]) =>
          u > VIEW_MARGIN_PX &&
          v > VIEW_MARGIN_PX &&
          u < k.width - 1 - VIEW_MARGIN_PX &&
          v < k.height - 1 - VIEW_MARGIN_PX,
      )
    ) {
      count++;
    }
  }
  return count;
}

/** The turn rate between two poses in the first one's camera axes, °/s. */
export function turnRate(a: Mat4, b: Mat4, dtMs: number): Vec3 {
  // ΔR = Raᵀ·Rb; R[row][col] = m[4·col + row]. `!`: Mat4 has 16 entries
  const d = (i: number, j: number) =>
    a[4 * i]! * b[4 * j]! + a[4 * i + 1]! * b[4 * j + 1]! + a[4 * i + 2]! * b[4 * j + 2]!;
  const angle = Math.acos(Math.min(1, Math.max(-1, (d(0, 0) + d(1, 1) + d(2, 2) - 1) / 2)));
  const s = 2 * Math.sin(angle);
  if (!(s > 1e-12)) return [0, 0, 0];
  const scale = ((angle / s) * 1000) / dtMs / DEG;
  return [(d(2, 1) - d(1, 2)) * scale, (d(0, 2) - d(2, 0)) * scale, (d(1, 0) - d(0, 1)) * scale];
}

/** The motion sensor's samples: the turn rate in the camera's axes at a time. */
class Gyro {
  constructor(private readonly rows: readonly number[][]) {}

  get size(): number {
    return this.rows.length;
  }

  /** The turn rate at `t` (ms) with the screen at `angDeg`, °/s; null more than GYRO_MAX_GAP_MS from a sample. */
  at(t: number, angDeg: number): Vec3 | null {
    const rows = this.rows;
    let lo = 0;
    let hi = rows.length - 1;
    if (hi < 0) return null;
    // `!` below: indices within 0 … length − 1; a row has 7 numbers
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (rows[mid]![0]! <= t) lo = mid;
      else hi = mid;
    }
    const [a, b] = [rows[lo]!, rows[hi]!];
    const [ta, tb] = [a[0]!, b[0]!];
    if (t < ta - GYRO_MAX_GAP_MS || t > tb + GYRO_MAX_GAP_MS) return null;
    if (tb - ta > 2 * GYRO_MAX_GAP_MS && t > ta + GYRO_MAX_GAP_MS && t < tb - GYRO_MAX_GAP_MS) {
      return null; // inside a hole in the samples
    }
    const u = tb > ta ? Math.min(1, Math.max(0, (t - ta) / (tb - ta))) : 0;
    const mix = (i: number) => a[i]! + u * (b[i]! - a[i]!);
    // device axes: x = alpha (row 1), y = beta (2), z = gamma (3); then the screen angle
    const [dx, dy, dz] = [mix(1), mix(2), mix(3)];
    const c = Math.cos(angDeg * DEG);
    const s = Math.sin(angDeg * DEG);
    return [c * dx - s * dy, s * dx + c * dy, dz];
  }

  /**
   * `pose` (at `t0`) turned by what the sensor measured until `t1`, its
   * position kept; null where the sensor has no samples.
   */
  carry(pose: Mat4, t0: number, t1: number, angDeg: number): Mat4 | null {
    const out = Float64Array.from(pose);
    const steps = Math.max(1, Math.ceil((t1 - t0) / 5));
    const dt = (t1 - t0) / steps;
    for (let i = 0; i < steps; i++) {
      const w = this.at(t0 + (i + 0.5) * dt, angDeg);
      if (!w) return null;
      turn(out, [w[0] * DEG * (dt / 1000), w[1] * DEG * (dt / 1000), w[2] * DEG * (dt / 1000)]);
    }
    return out;
  }
}

/** `m`'s rotation · the rotation by the vector `r` (radians, in the camera's axes), in place. */
function turn(m: Float64Array, r: Vec3): void {
  const angle = Math.hypot(r[0], r[1], r[2]);
  if (!(angle > 1e-12)) return;
  const [x, y, z] = [r[0] / angle, r[1] / angle, r[2] / angle];
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const t = 1 - c;
  // Rodrigues, e[row][col]
  const e = [
    [t * x * x + c, t * x * y - s * z, t * x * z + s * y],
    [t * x * y + s * z, t * y * y + c, t * y * z - s * x],
    [t * x * z - s * y, t * y * z + s * x, t * z * z + c],
  ];
  const old = m.slice(0, 12);
  for (let col = 0; col < 3; col++) {
    for (let row = 0; row < 3; row++) {
      // `!`: indices < 12 and < 3
      m[4 * col + row] =
        old[row]! * e[0]![col]! + old[4 + row]! * e[1]![col]! + old[8 + row]! * e[2]![col]!;
    }
  }
}

/**
 * Compares the sensor's turn rate with the poses': over pairs of consecutive
 * frames that both have a pose, at the lag (frame timestamp − motion) that
 * makes them agree best. Null with too few pairs or too little turning.
 */
function matchGyro(gyro: Gyro, view: readonly FrameView[]): GyroMatch | null {
  const pairs: { t: number; ang: number; w: Vec3 }[] = [];
  for (let i = 1; i < view.length; i++) {
    const [a, b] = [view[i - 1]!, view[i]!]; // `!`: 1 ≤ i < length
    // the capture interval where the recording has it: timestamps are display times, uneven
    const dt = b.dtMs ?? b.t - a.t;
    if (!a.pose || !b.pose || !(dt > 5 && dt <= RATE_MAX_DT_MS)) continue;
    pairs.push({ t: (a.t + b.t) / 2, ang: b.ang, w: turnRate(a.pose, b.pose, dt) });
  }
  if (pairs.length < 20) return null;
  const rms = Math.sqrt(mean(pairs.map((p) => p.w[0] ** 2 + p.w[1] ** 2 + p.w[2] ** 2)));
  if (rms < 3) return null;
  let best: GyroMatch | null = null;
  for (let lagMs = -100; lagMs <= 300; lagMs += 5) {
    let pg = 0;
    let pp = 0;
    let gg = 0;
    let n = 0;
    for (const p of pairs) {
      const g = gyro.at(p.t - lagMs, p.ang);
      if (!g) continue;
      pg += p.w[0] * g[0] + p.w[1] * g[1] + p.w[2] * g[2];
      pp += p.w[0] ** 2 + p.w[1] ** 2 + p.w[2] ** 2;
      gg += g[0] ** 2 + g[1] ** 2 + g[2] ** 2;
      n++;
    }
    if (n < 20 || !(pp > 0 && gg > 0)) continue;
    const r = pg / Math.sqrt(pp * gg);
    if (!best || r > best.r) best = { r, gain: pg / gg, lagMs, pairs: n };
  }
  return best;
}

function nums(v: readonly (number | null)[]): number[] {
  return v.filter((x): x is number => x !== null);
}

function mean(v: readonly number[]): number {
  return v.reduce((a, x) => a + x, 0) / Math.max(v.length, 1);
}

function percentile(v: readonly number[], p: number): number {
  const s = [...v].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? 0;
}

function median(v: readonly number[]): number {
  return percentile(v, 0.5);
}
