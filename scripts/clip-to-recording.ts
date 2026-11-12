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
 *
 * Without `--recording` the board is the demo's and the focal length starts
 * from the prior (or `--fx`, px at the clip's size).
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
  },
});
const clip = positionals[0];
if (!clip) throw new Error('usage: pnpm clip <clip.mp4|webm> [--recording <recording.json>] [--out <file.json>] [--fx <px>] [--fov <deg>] [--edge-gamma <g>] [--rs on|off]'); // prettier-ignore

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
const board = session?.board ?? demoBoard();
// the clip's place on the session's clock, if that session recorded it
const taken = session?.clips.find((c) => c.file === basename(clip));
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
    },
    camera: session?.camera ?? { label: '', lens: 'unknown', exposure: '-', exposureMs: null },
    calibration: session ? `started from ${basename(args.recording!)}` : 'from the prior', // `!`: session came from it
    history: '-',
  },
  t0 + (ptsMs[frames - 1] ?? (frames * 1000) / 30),
);
if (session && taken) {
  // the phone's motion sensor over the clip
  rec.motion = session.motion.filter((m) => m[0]! >= taken.startAt - 500 && m[0]! <= taken.stopAt + 500); // prettier-ignore
  rec.motionSensor = session.motionSensor;
}
const out = args.out ?? clip.replace(/\.[^.]+$/, '') + '.json';
writeFileSync(out, JSON.stringify(rec));
console.log(
  `\r${frames} frames of ${size}, ${withPose} with a pose → ${out}${session && !taken ? ` (${basename(args.recording!)} does not list this clip: times start at 0, no motion sensor)` : ''}`, // `!`: as above
);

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
