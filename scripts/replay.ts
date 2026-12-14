/**
 * Prints what happened in a session recording saved by the demo's **Save
 * recording** (demo/recording.ts), then replays it through the pose pipeline
 * (tests/replay/replay.ts) and says how far the replay agrees with what the
 * phone computed. With a setting changed, the replay's own summary follows,
 * to compare.
 *
 *   pnpm replay tests/recordings/matar-recording-20261112-134501.json
 *   pnpm replay rec.json --gyro on --gravity on --lag 30 --timing
 *   pnpm replay rec.json --rs off         # replayed without the rolling-shutter correction
 *   pnpm replay rec.json --pose smoothed  # drawn with the One Euro output
 *   pnpm replay rec.json --lost-after 100 # the pose filter's loss hold, ms
 *   pnpm replay rec.json --carry 80       # the demo's ?carry=: hide content after this long without a pose
 */
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import { isRecording, settingsChanges } from '../demo/recording.js';
import { analyse, formatSummary, recordedView, replayedView } from '../tests/replay/analyse.js';
import { poseDifference, replay, type ReplayOptions } from '../tests/replay/replay.js';

const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    gyro: { type: 'string' },
    gravity: { type: 'string' },
    lag: { type: 'string' },
    timing: { type: 'boolean' },
    rs: { type: 'string' },
    pose: { type: 'string' },
    'lost-after': { type: 'string' },
    carry: { type: 'string' },
  },
});
const file = positionals[0];
if (!file) throw new Error('usage: pnpm replay <recording.json> [--rs on|off] [--pose raw|smoothed] [--lost-after ms] [--carry ms] [--gyro on|off] [--gravity on|off] [--lag ms] [--timing]'); // prettier-ignore

const rec: unknown = JSON.parse(readFileSync(file, 'utf8'));
if (!isRecording(rec)) throw new Error(`${file} is not a matar recording`);

const recorded = recordedView(rec);
console.log(formatSummary(rec, analyse(rec, recorded), `recording ${basename(file)}`));
const first = rec.frames[0];
const last = rec.frames.at(-1);
const changes = first && last ? settingsChanges(rec, first.id, last.id) : [];
if (changes.length) {
  // the replay follows them (tests/replay/replay.ts): a new pipeline at each restart, the hold from its frame
  const list = changes
    .map(
      (c) =>
        `frame ${c.fromId}${c.restart ? ' (tracker made again)' : ''}: roi ${c.roi ? 'on' : 'off'}, quickpan ${c.quickPan ? 'on' : 'off'}, gyro ${c.gyro ? 'on' : 'off'}, gravity ${c.gravity ? 'on' : 'off'}, exposure ${c.exposureMs === null ? 'auto' : `${c.exposureMs} ms`}, hold ${c.carryMs} ms`,
    )
    .join('; ');
  console.log(
    `\nWARNING: the session's settings changed in the demo's panel, so its parts ran differently: ${list}. The replay restarts the pipeline where the tracker was made again and follows the hold; --gyro/--gravity apply to every frame.`,
  );
}
if (rec.options.bg === 'live') {
  console.log(
    '\nrecorded in live mode: every render there carried the newest pose on, so "drawn with their own pose" is low above; the replay below draws as frame mode would',
  );
}

const o: ReplayOptions = {};
const changed: string[] = [];
if (args.gyro !== undefined || args.gravity !== undefined || args.lag !== undefined) {
  for (const key of ['gyro', 'gravity'] as const) {
    const flag = args[key];
    if (flag !== undefined && flag !== 'on' && flag !== 'off') throw new Error(`--${key} on|off`);
  }
  const lag = Number(args.lag ?? 0);
  if (!Number.isFinite(lag) || lag < 0) throw new Error('--lag <ms>');
  const gyro = args.gyro === undefined ? !!rec.options.gyro : args.gyro === 'on';
  const gravity = args.gravity === undefined ? !!rec.options.gravity : args.gravity === 'on';
  o.motion = { gyro, gravity, captureLagMs: lag, maxCarryMs: rec.options.maxCarryMs };
  changed.push(`gyro ${gyro}, gravity ${gravity}, assumed display delay ${lag} ms`);
  console.log(
    '\nApproximate motion replay uses sensor arrival times and reconstructed capture intervals. No pixels for ROI or outline search.',
  );
}
if (args.rs !== undefined) {
  if (args.rs !== 'on' && args.rs !== 'off') throw new Error('--rs on|off');
  o.rollingShutter = args.rs === 'on';
  changed.push(`rolling shutter ${args.rs}`);
}
if (args.pose !== undefined) {
  if (args.pose !== 'raw' && args.pose !== 'smoothed') throw new Error('--pose raw|smoothed');
  o.pose = args.pose;
  changed.push(`pose ${args.pose}`);
}
if (args['lost-after'] !== undefined) {
  const ms = Number(args['lost-after']);
  if (!(ms >= 0)) throw new Error('--lost-after <ms>');
  o.smoothing = { lostAfterMs: ms };
  changed.push(`loss hold ${ms} ms`);
}
if (args.carry !== undefined) {
  const ms = Number(args.carry);
  if (!(ms >= 0)) throw new Error('--carry <ms>');
  o.carryMs = ms;
  changed.push(`content hidden after ${ms} ms without a pose of its own`);
}

if (args.timing) {
  const times: number[] = [];
  for (let i = 0; i < 12; i++) {
    const start = performance.now();
    replay(rec, o);
    if (i >= 3) times.push((performance.now() - start) / rec.frames.length);
  }
  times.sort((a, b) => a - b);
  console.log(
    `Replay wall time, median of 9 passes after 3 warmups, including simulated draws, excluding image detection: ${times[4]?.toFixed(4)} ms/frame`,
  );
}
const replayed = replayedView(rec, replay(rec, o));
let both = 0;
let differ = 0;
let kinds = 0;
let maxMm = 0;
let maxDeg = 0;
replayed.forEach((f, i) => {
  const r = recorded[i]!; // `!`: one per frame
  if ((f.pose === null) !== (r.pose === null)) differ++;
  if (f.drawn.kind !== r.drawn.kind && r.drawn.kind !== 'skipped') kinds++;
  if (!f.pose || !r.pose) return;
  both++;
  const d = poseDifference(f.pose, r.pose);
  maxMm = Math.max(maxMm, d.mm);
  maxDeg = Math.max(maxDeg, (d.rad * 180) / Math.PI);
});
console.log(
  `\nreplay${changed.length ? ` with ${changed.join(', ')}` : ''}: ${both} frames have a pose in both, ${differ} in only one; the poses differ by at most ${maxMm.toFixed(2)} mm and ${maxDeg.toFixed(3)}°; ${kinds} frames are drawn another way${rec.fromStart ? '' : ' (the recording does not start at Start: the replay begins without its readout)'}`,
);
if (changed.length) {
  console.log(
    `\n${formatSummary(rec, analyse(rec, replayed), `replayed with ${changed.join(', ')}`)}`,
  );
}
