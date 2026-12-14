/**
 * Turns a camera clip saved by the demo's **Clip** button (`?clip`) into a
 * session recording (demo/recording.ts): every frame goes through the real
 * detector and the pose pipeline, the way the demo runs them, and the result
 * is written as a recording that `pnpm replay` reads. Unlike a recording from
 * the phone, this one can be made again after a change to the detector.
 *
 * Needs `ffmpeg` and `ffprobe` on the PATH to decode the clip (tools for this
 * script only; the library has no dependency). The clip is the phone's
 * camera picture after its video encoder, so fine detail is softer than what
 * the tracker saw on the phone.
 *
 *   pnpm clip matar-clip-20261112-134501.mp4         # → the same name, .json
 *   pnpm clip clip.webm --recording matar-recording-20261112-134520.json
 *                       # that session's flags, focal length and motion sensor
 *   pnpm clip clip.mp4 --fx 1105 --edge-gamma 2.6 --rs off --out out.json
 *   pnpm clip clip.mp4 --recording rec.json --roi off --quickpan off --decimate 2
 *                       # that session with other detector switches
 *
 * Without `--recording` the board is the demo's and the focal length starts
 * from the prior (or `--fx`, px at the clip's size). The detector switches
 * (`roi`, `quickPan` and its deadline) come from the session, or are off
 * without one; `--roi`, `--quickpan` and `--decimate` override them. The
 * session places the clip on its clock by file name, or by its only clip if
 * the file was renamed. The motion sensor is copied into the recording but
 * not given to the pipeline, so the poses have no gyro carry or gravity hint.
 */
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import { demoBoard } from '../demo/board.js';
import { intrinsicsOf, isRecording, type Recording } from '../demo/recording.js';
import type { CameraIntrinsics, GrayImage } from '../src/types.js';
import { FrameProcessor } from '../src/worker/process.js';
import { defaultStages } from '../src/worker/stages.js';
import { SessionRun } from '../tests/replay/session.js';

const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    recording: { type: 'string' },
    out: { type: 'string' },
    fx: { type: 'string' },
    fov: { type: 'string' },
    'edge-gamma': { type: 'string' },
    rs: { type: 'string' },
    roi: { type: 'string' },
    quickpan: { type: 'string' },
    decimate: { type: 'string' },
  },
});
const clip = positionals[0];
if (!clip) throw new Error('usage: pnpm clip <clip.mp4|webm> [--recording <recording.json>] [--out <file.json>] [--fx <px>] [--fov <deg>] [--edge-gamma <g>] [--rs on|off] [--roi on|off] [--quickpan on|off] [--decimate 1|2|auto]'); // prettier-ignore

let session: Recording | null = null;
if (args.recording) {
  const v: unknown = JSON.parse(readFileSync(args.recording, 'utf8'));
  if (!isRecording(v)) throw new Error(`${args.recording} is not a matar recording`);
  session = v;
}
const positive = (v: string | undefined, name: string): number | null => {
  if (v === undefined) return null;
  const n = Number(v);
  if (!(n > 0)) throw new Error(`--${name} must be a positive number`);
  return n;
};
const fxArg = positive(args.fx, 'fx');
const fovDeg = positive(args.fov, 'fov') ?? session?.options.fovDeg ?? null;
const edgeGamma = positive(args['edge-gamma'], 'edge-gamma') ?? session?.options.edgeGamma ?? null;
if (args.rs !== undefined && args.rs !== 'on' && args.rs !== 'off') throw new Error('--rs on|off');
const rollingShutter = args.rs ? args.rs === 'on' : (session?.options.rollingShutter ?? true);
const onOff = (v: string | undefined, name: string, fallback: boolean): boolean => {
  if (v === undefined) return fallback;
  if (v !== 'on' && v !== 'off') throw new Error(`--${name} on|off`);
  return v === 'on';
};
const roi = onOff(args.roi, 'roi', session?.options.roi ?? false);
const quickPan = onOff(args.quickpan, 'quickpan', session?.options.quickPan ?? false);
const quickPanDeadlineMs = quickPan ? session?.options.quickPanDeadlineMs : undefined;
if (args.decimate !== undefined && !['1', '2', 'auto'].includes(args.decimate))
  throw new Error('--decimate 1|2|auto');
const decimate = args.decimate === undefined || args.decimate === 'auto' ? 'auto' : (Number(args.decimate) as 1 | 2); // prettier-ignore
const board = session?.board ?? demoBoard();
// the clip's place on the session's clock, if that session recorded it (a renamed file: its only clip)
const taken =
  session?.clips.find((c) => c.file === basename(clip)) ??
  (session?.clips.length === 1 ? session.clips[0] : undefined);
const t0 = taken?.startAt ?? 0;

const ptsMs = framePtsMs(clip);
let run: SessionRun | null = null;
let size = '';
let frames = 0;
let withPose = 0;
await decode(clip, (gray) => {
  if (!run) {
    size = `${gray.width}×${gray.height}`;
    const k = startIntrinsics(gray.width, gray.height);
    const processor = new FrameProcessor(defaultStages, board, k, {
      fovPriorDeg: fovDeg ?? 68,
      autoFocal: true,
      rollingShutter,
      debug: false,
      ...(edgeGamma === null ? {} : { edgeGamma }),
      roi,
      quickPan,
      ...(quickPanDeadlineMs === undefined ? {} : { quickPanDeadlineMs }),
      decimate,
    });
    run = new SessionRun(processor, board, session?.options.pose ?? 'raw');
  }
  // the frame's time: its presentation time in the clip, else 30 a second
  const t = t0 + (ptsMs[frames] ?? (frames * 1000) / 30);
  const result = run.frame(gray, frames, t, t);
  if (result.pose) withPose++;
  frames++;
  if (frames % 30 === 0) process.stdout.write(`\rframe ${frames}`);
});
if (!run) throw new Error(`no frame decoded from ${clip}`);

const rec = (run as SessionRun).recorder.build(
  {
    page: `clip ${basename(clip)}${session ? ` of ${session.page}` : ''}`,
    device: session?.device ?? 'from a clip',
    screen: session?.screen ?? size,
    options: {
      bg: 'frame',
      pose: session?.options.pose ?? 'raw',
      rollingShutter,
      fovDeg,
      exposureMs: session?.options.exposureMs ?? null,
      edgeGamma,
      inline: true,
      roi,
      quickPan,
      ...(quickPanDeadlineMs === undefined ? {} : { quickPanDeadlineMs }),
    },
    camera: session?.camera ?? { label: '', lens: 'unknown', exposure: '-', exposureMs: null },
    calibration: session ? `started from ${basename(args.recording!)}` : 'from the prior', // `!`: session came from it
    history: '-',
  },
  t0 + (ptsMs[frames - 1] ?? (frames * 1000) / 30),
);
let shiftNote = '';
if (session && taken) {
  const shift = clockShiftMs(rec, session);
  if (shift !== null) {
    shiftTimes(rec, shift);
    shiftNote = `; frames moved ${shift} ms from the recorder's start to match the session's tag corners`;
  } else {
    shiftNote = `; too few frames to match with the session: times from the recorder's start`;
  }
  // the phone's motion sensor over the clip
  const first = rec.frames[0]?.t ?? taken.startAt;
  const last = rec.frames.at(-1)?.t ?? taken.stopAt;
  rec.motion = session.motion.filter((m) => m[0]! >= first - 500 && m[0]! <= last + 500); // `!`: rows have 7 or 8 columns
  rec.motionSensor = session.motionSensor;
}
const out = args.out ?? clip.replace(/\.[^.]+$/, '') + '.json';
writeFileSync(out, JSON.stringify(rec));
console.log(
  `\r${frames} frames of ${size}, ${withPose} with a pose (roi ${roi ? 'on' : 'off'}, quickPan ${quickPan ? 'on' : 'off'}, decimate ${decimate}) → ${out}${shiftNote}${session && !taken ? ` (${basename(args.recording!)} does not list this clip: times start at 0, no motion sensor)` : ''}`, // `!`: as above
);

/**
 * The shift, ms, that puts the clip's frames on the session's display clock.
 * The recorder's start (`startAt`) is not when the clip's first frame was
 * shown: that was 320 ms earlier on the Android test phone, in two sessions. Each clip
 * frame with 4 or more tags is compared with the session frame nearest in
 * time (within 16 ms) by the mean distance of their shared corners, over
 * shifts of ±1 s in 2 ms steps; the result is the middle of the best run of
 * shifts. Null: fewer than 30 frames could be compared at every shift.
 */
function clockShiftMs(made: Recording, from: Recording): number | null {
  const ref = from.frames;
  const cost = (shift: number): number => {
    let sum = 0;
    let n = 0;
    let j = 0;
    for (const f of made.frames) {
      if (f.tags.length < 4) continue;
      const t = f.t + shift;
      while (j + 1 < ref.length && ref[j + 1]!.t <= t) j++; // `!`: j + 1 < length
      const a = ref[j];
      const b = ref[j + 1];
      const p = a && b && Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a;
      if (!p || Math.abs(p.t - t) > 16) continue;
      let d = 0;
      let m = 0;
      for (const tag of f.tags) {
        const o = p.tags.find((q) => q[0] === tag[0]);
        if (!o) continue;
        for (let i = 1; i <= 8; i++) d += Math.abs(tag[i]! - o[i]!); // `!`: id, 8 corner values, bits, margin
        m += 8;
      }
      if (m < 32) continue;
      sum += Math.min(d / m, 30);
      n++;
    }
    return n >= 30 ? sum / n : Infinity;
  };
  let best = Infinity;
  let lo = 0;
  let hi = 0;
  let run = false;
  for (let s = -1000; s <= 1000; s += 2) {
    const c = cost(s);
    if (c < best) {
      best = c;
      lo = hi = s;
      run = true;
    } else if (run && c === best) {
      hi = s;
    } else {
      run = false;
    }
  }
  return Number.isFinite(best) ? Math.round((lo + hi) / 2) : null;
}

/** Moves every time of a recording made here by `ms`. */
function shiftTimes(r: Recording, ms: number): void {
  for (const f of r.frames) {
    f.t += ms;
    f.at += ms;
  }
  for (const row of r.renders) row[0] = row[0]! + ms; // `!`: time first
  r.cameraFrames = r.cameraFrames.map((t) => t + ms);
  r.cameraClocks = r.cameraClocks?.map((c) => c.map((t) => (t === null ? null : t + ms)) as typeof c); // prettier-ignore
  r.savedAt += ms;
}

/** The intrinsics to start from at the clip's size: `--fx`, the session's last ones (scaled to this size), or null for the prior. */
function startIntrinsics(width: number, height: number): CameraIntrinsics | null {
  if (fxArg !== null) {
    return { width, height, fx: fxArg, fy: fxArg, cx: (width - 1) / 2, cy: (height - 1) / 2 };
  }
  const last = session?.frames.at(-1);
  if (!last || last.src === 'prior' || fovDeg !== null) return null;
  const k = intrinsicsOf(last);
  const s = width / k.width;
  if (Math.abs(height / k.height - s) > 0.01) return null; // another shape: not the same view
  return {
    width,
    height,
    fx: k.fx * s,
    fy: k.fy * s,
    cx: (k.cx + 0.5) * s - 0.5,
    cy: (k.cy + 0.5) * s - 0.5,
  };
}

/** Every video frame's presentation time, ms from the first (ffprobe). */
function framePtsMs(file: string): number[] {
  const r = spawnSync(
    'ffprobe',
    ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=pts_time', '-of', 'csv=p=0', file], // prettier-ignore
    { encoding: 'utf8', maxBuffer: 64 << 20 },
  );
  if (r.error || r.status !== 0) {
    throw new Error(`ffprobe failed on ${file}: ${r.error?.message ?? r.stderr}`);
  }
  const pts = r.stdout
    .split('\n')
    .map((l) => Number.parseFloat(l))
    .filter((v) => Number.isFinite(v));
  const first = pts[0] ?? 0;
  return pts.map((v) => (v - first) * 1000);
}

/**
 * Decodes `file` to gray frames in display orientation (ffmpeg writes them as
 * binary PGM, one after the other) and calls `onFrame` with each; the image is
 * only valid during the call.
 */
async function decode(file: string, onFrame: (gray: GrayImage) => void): Promise<void> {
  const child = spawn(
    'ffmpeg',
    ['-v', 'error', '-i', file, '-map', '0:v:0', '-fps_mode', 'passthrough', '-f', 'image2pipe', '-c:v', 'pgm', '-'], // prettier-ignore
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const done = new Promise<void>((resolve, reject) => {
    child.on('error', (e) => reject(new Error(`ffmpeg could not be run: ${e.message}`)));
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`ffmpeg exited with code ${code}`)),
    );
  });
  let pending: Buffer = Buffer.alloc(0);
  for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    for (;;) {
      const frame = takePgm(pending);
      if (!frame) break;
      onFrame(frame.gray);
      pending = pending.subarray(frame.bytes);
    }
  }
  await done;
}

/** The first whole binary PGM (`P5 <w> <h> 255`, 8-bit) in `buf` and its length, or null if it isn't all there yet. */
function takePgm(buf: Buffer): { gray: GrayImage; bytes: number } | null {
  // header: magic, width, height, maxval, separated by whitespace; one whitespace byte before the data
  const fields: number[] = [];
  if (buf.length < 2) return null;
  if (buf[0] !== 0x50 || buf[1] !== 0x35) throw new Error('ffmpeg wrote something other than PGM');
  let i = 2;
  while (fields.length < 3) {
    while (i < buf.length && isSpace(buf[i]!)) i++; // `!`: i < length
    const start = i;
    while (i < buf.length && !isSpace(buf[i]!)) i++;
    if (i >= buf.length) return null;
    if (buf[start] === 0x23) {
      // a comment runs to the end of its line
      while (i < buf.length && buf[i] !== 0x0a) i++;
      continue;
    }
    fields.push(Number(buf.toString('latin1', start, i)));
  }
  const [width, height, max] = fields as [number, number, number];
  if (!(width > 0 && height > 0) || max !== 255) throw new Error('unexpected PGM header');
  const start = i + 1;
  const end = start + width * height;
  if (buf.length < end) return null;
  return { gray: { width, height, data: buf.subarray(start, end) }, bytes: end };
}

function isSpace(b: number): boolean {
  return b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09;
}
