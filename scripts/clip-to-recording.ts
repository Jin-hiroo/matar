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
 * (`roi`, `quickPan` and its deadline) come from the session (the settings
 * in effect at the clip's first frame, where the session changed them in
 * the demo's settings panel; a warning if they changed during the clip, a
 * hold change not counted), or
 * are off without one; `--roi`, `--quickpan` and `--decimate` override them,
 * and the output records which were used (`options`, and `--decimate` in
 * its `page` too).
 *
 * The session places the clip on its clock by file name, or by its only clip
 * if the file was renamed (said in the output: a wrong session then gives a
 * wrong clock). The clip's frames are then moved onto the session's display
 * clock by matching tag corners (scripts/clip-align.ts); a match that fails
 * its quality gates (corners over 1 px apart at best, or too little motion
 * to tell the shifts apart) is not used: the times stay from the recorder's
 * start and the motion sensor is left out (`motionSensor` says why), since
 * it would be misaligned by the recorder's offset (320 ms on the Android test
 * phone). The motion sensor is copied into the recording but not given to
 * the pipeline, so the poses have no gyro carry or gravity hint.
 *
 * Frame times are the clip's presentation times (ffprobe); a frame without
 * one is placed between its neighbours, and a clip whose frame count
 * differs between ffprobe and the decoder is refused. The quick-pan deadline
 * is measured on this computer's clock, so a replay with quick pan on cuts
 * off where this computer's detector is slow, not where the phone's was.
 */
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import { demoBoard } from '../demo/board.js';
import {
  intrinsicsOf,
  isRecording,
  type RecordedSettings,
  type Recording,
} from '../demo/recording.js';
import type { CameraIntrinsics, GrayImage } from '../src/types.js';
import { FrameProcessor } from '../src/worker/process.js';
import { defaultStages } from '../src/worker/stages.js';
import { SessionRun } from '../tests/replay/session.js';
import { CLIP_LEAD_MS, clipSettings, clockShift, framePtsMs, parseFramePts } from './clip-align.js';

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
const board = session?.board ?? demoBoard();
// the clip's place on the session's clock, if that session recorded it (a renamed file: its only clip)
const byName = session?.clips.find((c) => c.file === basename(clip));
const taken = byName ?? (session?.clips.length === 1 ? session.clips[0] : undefined);
const t0 = taken?.startAt ?? 0;
// the settings in effect at the clip's start, where the session changed them in the demo's
// panel (its first frame is a few hundred ms before the recorder's start); checked again
// once the clip is aligned, and the clip processed again if it started under others
let atClip =
  session && taken
    ? clipSettings(session, taken.startAt - CLIP_LEAD_MS, taken.stopAt).atStart
    : null;
const sessionInline = session?.options.inline ?? false;
interface Switches {
  roi: boolean;
  quickPan: boolean;
  quickPanDeadlineMs: number | undefined;
}
/** The detector switches for the session's settings `at` (null: its options), the command line on top. */
const switchesFor = (at: RecordedSettings | null): Switches => {
  const roi = onOff(args.roi, 'roi', at ? at.roi && !sessionInline : (session?.options.roi ?? false)); // prettier-ignore
  const quickPan = onOff(args.quickpan, 'quickpan', at ? at.quickPan && !sessionInline : (session?.options.quickPan ?? false)); // prettier-ignore
  const quickPanDeadlineMs = quickPan
    ? at
      ? (at.quickPanDeadlineMs ?? undefined)
      : session?.options.quickPanDeadlineMs
    : undefined;
  return { roi, quickPan, quickPanDeadlineMs };
};
let sw = switchesFor(atClip);
if (args.decimate !== undefined && !['1', '2', 'auto'].includes(args.decimate))
  throw new Error('--decimate 1|2|auto');
const decimate = args.decimate === undefined || args.decimate === 'auto' ? 'auto' : (Number(args.decimate) as 1 | 2); // prettier-ignore

const pts = framePtsMs(probePts(clip));
const ptsMs = pts.ms;
let result = await processClip(sw);
let rec = build(result, sw);
const notes: string[] = [];
if (pts.missing) notes.push(`${pts.missing} frames without a presentation time placed between their neighbours`); // prettier-ignore
if (session && taken) {
  if (!byName) notes.push(`assumed to be ${basename(args.recording!)}'s only clip, ${taken.file}`); // `!`: session came from it
  let shift = clockShift(rec.frames, session.frames);
  if (shift.ok && rec.frames.length) {
    // the clip as aligned may have started under another settings entry than the one
    // CLIP_LEAD_MS before the recorder's start: then process it again with that one
    const from = rec.frames[0]!.t + shift.shiftMs; // `!`: non-empty
    const to = rec.frames.at(-1)!.t + shift.shiftMs; // `!`: non-empty
    const aligned = clipSettings(session, from, to, atClip);
    if (aligned.startDiffers && aligned.atStart) {
      atClip = aligned.atStart;
      const again = switchesFor(atClip);
      if (
        again.roi !== sw.roi ||
        again.quickPan !== sw.quickPan ||
        again.quickPanDeadlineMs !== sw.quickPanDeadlineMs
      ) {
        notes.push(`processed again: the aligned clip starts under the session's settings from frame ${atClip.fromId}, not those ${CLIP_LEAD_MS} ms before the recorder's start`); // prettier-ignore
        sw = again;
        result = await processClip(sw);
        rec = build(result, sw);
        shift = clockShift(rec.frames, session.frames);
      }
    }
  }
  if (shift.ok) {
    shiftTimes(rec, shift.shiftMs);
    notes.push(
      `frames moved ${shift.shiftMs} ms from the recorder's start to match the session's tag corners (${shift.costPx.toFixed(3)} px over ${shift.frames} frames, ${shift.run[0]} to ${shift.run[1]} ms as good)`,
    );
    // the phone's motion sensor over the clip
    const first = rec.frames[0]?.t ?? taken.startAt;
    const last = rec.frames.at(-1)?.t ?? taken.stopAt;
    rec.motion = session.motion.filter((m) => m[0]! >= first - 500 && m[0]! <= last + 500); // `!`: rows have 7 or 8 columns
    rec.motionSensor = session.motionSensor;
  } else {
    // the recorder's start is off by a few hundred ms: a sensor table on it would mislead a replay
    const best = shift.shiftMs === undefined ? '' : ` (best ${shift.shiftMs} ms, ${shift.costPx?.toFixed(2)} px over ${shift.frames} frames)`; // prettier-ignore
    notes.push(`not matched with the session: ${shift.reason}${best}; times from the recorder's start, no motion sensor`); // prettier-ignore
    rec.motionSensor = `not aligned with the clip: ${shift.reason}`;
  }
  // over the clip as aligned (else from CLIP_LEAD_MS before the recorder's start): a change
  // to what the detector does (not the hold) means part of the clip ran otherwise
  const [from, to] =
    shift.ok && rec.frames.length
      ? [rec.frames[0]!.t, rec.frames.at(-1)!.t] // `!`: non-empty
      : [taken.startAt - CLIP_LEAD_MS, taken.stopAt];
  const { changes } = clipSettings(session, from, to);
  if (changes.length) {
    notes.push(
      `WARNING: the session's detector switches changed during the clip (frames ${changes.map((c) => c.fromId).join(', ')}); the clip ran with those at its start`,
    );
  }
}
const { frames, size, withPose } = result;
const { roi, quickPan } = sw;
const out = args.out ?? clip.replace(/\.[^.]+$/, '') + '.json';
writeFileSync(out, JSON.stringify(rec));
console.log(
  `\r${frames} frames of ${size}, ${withPose} with a pose (roi ${roi ? 'on' : 'off'}, quickPan ${quickPan ? 'on' : 'off'}, decimate ${decimate}) → ${out}${notes.map((n) => `; ${n}`).join('')}${session && !taken ? ` (${basename(args.recording!)} does not list this clip: times start at 0, no motion sensor)` : ''}`, // `!`: as above
);

/** Every frame of the clip through the detector and the pose pipeline with the switches `s`. */
async function processClip(
  s: Switches,
): Promise<{ run: SessionRun; size: string; frames: number; withPose: number }> {
  let run: SessionRun | null = null;
  let size = '';
  let frames = 0;
  let withPose = 0;
  await decode(clip!, (gray) => {
    // `!`: checked at the top
    if (!run) {
      size = `${gray.width}×${gray.height}`;
      const k = startIntrinsics(gray.width, gray.height);
      const processor = new FrameProcessor(defaultStages, board, k, {
        fovPriorDeg: fovDeg ?? 68,
        autoFocal: true,
        rollingShutter,
        debug: false,
        ...(edgeGamma === null ? {} : { edgeGamma }),
        roi: s.roi,
        quickPan: s.quickPan,
        ...(s.quickPanDeadlineMs === undefined ? {} : { quickPanDeadlineMs: s.quickPanDeadlineMs }),
        decimate,
      });
      run = new SessionRun(processor, board, session?.options.pose ?? 'raw');
    }
    // the frame's time: its presentation time in the clip, else 30 a second
    const t = t0 + (ptsMs[frames] ?? (frames * 1000) / 30);
    const r = run.frame(gray, frames, t, t);
    if (r.pose) withPose++;
    frames++;
    if (frames % 30 === 0) process.stdout.write(`\rframe ${frames}`);
  });
  if (!run) throw new Error(`no frame decoded from ${clip}`);
  if (frames !== ptsMs.length) {
    throw new Error(
      `ffprobe listed ${ptsMs.length} frames and ffmpeg decoded ${frames}: the frame times would not line up`,
    );
  }
  return { run, size, frames, withPose };
}

/** The recording of a processed clip, on the recorder's clock (moved by the clock shift after). */
function build(r: { run: SessionRun; size: string; frames: number }, s: Switches): Recording {
  return r.run.recorder.build(
    {
      page: `clip ${basename(clip!)}${session ? ` of ${session.page}` : ''}${decimate === 'auto' ? '' : `, decimate ${decimate}`}`, // `!`: checked at the top
      device: session?.device ?? 'from a clip',
      screen: session?.screen ?? r.size,
      options: {
        bg: 'frame',
        pose: session?.options.pose ?? 'raw',
        rollingShutter,
        fovDeg,
        exposureMs: atClip ? atClip.exposureMs : (session?.options.exposureMs ?? null),
        edgeGamma,
        inline: true,
        roi: s.roi,
        quickPan: s.quickPan,
        ...(s.quickPanDeadlineMs === undefined ? {} : { quickPanDeadlineMs: s.quickPanDeadlineMs }),
        decimate,
      },
      camera: session?.camera ?? { label: '', lens: 'unknown', exposure: '-', exposureMs: null },
      calibration: session ? `started from ${basename(args.recording!)}` : 'from the prior', // `!`: session came from it
      history: '-',
    },
    t0 + (ptsMs[r.frames - 1] ?? (r.frames * 1000) / 30),
  );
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

/** Every video frame's presentation time, s (ffprobe; null where it gives none). */
function probePts(file: string): (number | null)[] {
  const r = spawnSync(
    'ffprobe',
    ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'csv=p=0', file], // prettier-ignore
    { encoding: 'utf8', maxBuffer: 64 << 20 },
  );
  if (r.error || r.status !== 0) {
    throw new Error(`ffprobe failed on ${file}: ${r.error?.message ?? r.stderr}`);
  }
  return parseFramePts(r.stdout);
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
