/**
 * Detector timing (TASKS.md D5: median ≤ 4 ms for 1280 × 720 with 15 tags on
 * M-series, reported). Run with `pnpm bench tests/bench/detect.bench.ts`
 * (vitest 5: `bench` is a test-context fixture, only in `*.bench.ts` files).
 * MATAR_ROI=1 adds interleaved worker timings (--silent=false), including
 * the periodic full scans. Use -t regions to run just that comparison.
 * MATAR_LONG=1 increases static worker samples from 240 to 720 per mode.
 *
 * Frames: the 15-tag A4 ring seen from 50 cm (all tags in view, 4.7–8.5 px
 * per cell), clean (blur 0.8 px) and noisy (40 clutter patches + 2 DN noise),
 * and a noisy close-up from 30 cm (all 15 in view, every cell ≥ 8.1 px).
 * `'auto'` reuses one detector, so it measures the steady state: ×1 at 50 cm
 * (the 20 mm tags have cells < 8 px), ×2 with a ×1 call every 8th up close.
 */
import { test } from 'vitest';
import { createDetector } from '../../src/detect/index.js';
import {
  intrinsicsFromFov,
  lookAtPose,
  mulberry32,
  randomPatches,
  renderBoard,
} from '../../src/synth/index.js';
import type { Board, CameraIntrinsics, DetectorOptions, GrayImage } from '../../src/types.js';
import { edgeView, panImage, rowSlip } from '../synthetic/detect-guided-helpers.js';
import { BOARD, FRAME_MS, K_TRUE } from '../synthetic/shutter-helpers.js';
import { a4Ring15 } from '../synthetic/pose-helpers.js';

const board = a4Ring15();
const k = intrinsicsFromFov(1280, 720, 65);
const far = lookAtPose([30, 470, 160], [0, 0, 0]);
const near = lookAtPose([0, 295, 58], [0, 0, 0]);
const pageMm = { min: [-148.5, -105] as [number, number], max: [148.5, 105] as [number, number] };

function frame(noisy: boolean, pose = far): GrayImage {
  const patches = noisy
    ? randomPatches(mulberry32(3), {
        areaMm: { min: [-145, -100], max: [145, 100] },
        count: 40,
        avoid: board,
      })
    : [];
  return renderBoard({
    board,
    intrinsics: k,
    boardFromCamera: pose,
    patches,
    pageMm,
    blurSigmaPx: 0.8,
    noiseSigma: noisy ? 2 : 0,
    seed: 1,
    supersample: 4,
  });
}

const clean = frame(false);
const noisy = frame(true);
const closeUp = frame(true, near);
const ids = board.tags.map((t) => t.id);

function detector(decimate: DetectorOptions['decimate'], img: GrayImage) {
  const det = createDetector({ width: 1280, height: 720, family: 'tag36h11', ids, decimate });
  const found = det.detect(img).length; // warm-up, and a sanity check in the label
  return { det, found };
}

for (const [name, img] of [
  ['clean', clean],
  ['clutter + 2 DN noise', noisy],
  ['close-up, clutter + 2 DN noise', closeUp],
] as const) {
  if (process.env.MATAR_ROI === '1') {
    for (const decimate of [1, 2, 'auto'] as const) {
      test(`regions, ${name}, ${decimate}`, { timeout: 120_000 }, async () => {
        await compareRegions(name, board, k, img, decimate, ids.length, ids.length);
      });
    }
  }
  test(`detect 1280 × 720, 15 tags, ${name}`, async ({ bench }) => {
    const d1 = detector(1, img);
    const d2 = detector(2, img);
    const da = detector('auto', img);
    const r = await bench.compare(
      bench(`×1 (${d1.found} found)`, () => {
        d1.det.detect(img);
      }),
      bench(`×2 (${d2.found} found)`, () => {
        d2.det.detect(img);
      }),
      bench(`auto (${da.found} found)`, () => {
        da.det.detect(img);
      }),
    );
    // vitest 5 prints no table for a plain `vitest bench --run`; report medians here
    for (const n of [
      `×1 (${d1.found} found)`,
      `×2 (${d2.found} found)`,
      `auto (${da.found} found)`,
    ] as const) {
      const l = r.get(n).latency;
      console.log(
        `detect ${name}, ${n}: median ${l.p50.toFixed(2)} ms, p99 ${l.p99.toFixed(2)} ms`,
      );
    }
  });
}

async function compareRegions(
  name: string,
  board: Board,
  k: CameraIntrinsics,
  img: GrayImage,
  decimate: 1 | 2 | 'auto',
  full: number,
  readable: number,
) {
  const { FrameProcessor } = await import('../../src/worker/process.js');
  const { defaultStages } = await import('../../src/worker/stages.js');
  const frame = {
    path: 'canvas' as const,
    format: null,
    codedWidth: k.width,
    codedHeight: k.height,
    rotationDeg: 0,
  };
  const frames = process.env.MATAR_LONG ? 720 : 240;
  const runs = [
    { roi: false, quickPan: false },
    { roi: true, quickPan: false },
    { roi: false, quickPan: true },
    { roi: true, quickPan: true },
  ].map(({ roi, quickPan }) => ({
    roi,
    quickPan,
    processor: new FrameProcessor(defaultStages, board, k, {
      fovPriorDeg: 65,
      autoFocal: false,
      debug: false,
      roi,
      quickPan,
      decimate,
    }),
    detect: new Float64Array(frames),
    total: new Float64Array(frames),
  }));
  for (let i = 0; i < 48 + frames; i++) {
    // Rotate first position across the four modes including at refresh.
    if (i % 16 !== 0) runs.push(runs.shift()!); // four runs
    for (const run of runs) {
      const { result } = run.processor.process(img, i, (i * 1000) / 30, frame, 0);
      const expected = run.roi && i % 16 !== 0 ? readable : full;
      if (result.detections.length !== expected || !result.pose) throw new Error('lost tags');
      if (i < 48) continue;
      run.detect[i - 48] = result.timingsMs.detect;
      run.total[i - 48] = result.timingsMs.total;
    }
  }
  for (const { roi, quickPan, detect, total } of runs) {
    for (const times of [detect, total]) {
      times.sort();
      const ms = [frames / 2 - 1, frames * 0.95 - 1, frames - 1]
        .map((i) => times[i]?.toFixed(3))
        .join(' / ');
      console.log(
        `${name}, ${decimate}, roi=${roi}, quickPan=${quickPan}, ${times === detect ? 'detect' : 'total'} p50/p95/max ms ${ms}`,
      );
    }
  }
}

if (process.env.MATAR_ROI === '1') {
  test('regions, edge and partial occlusion', { timeout: 120_000 }, async () => {
    const { board, k, image } = edgeView();
    await compareRegions('edge', board, k, image, 'auto', 20, 15);
    // Hide the left column. Twelve of the fifteen readable tags remain.
    const partial = { ...image, data: image.data.slice() };
    for (let y = 0; y < k.height; y++) partial.data.fill(255, y * k.width, y * k.width + 70);
    await compareRegions('partial', board, k, partial, 'auto', 16, 12);
    // Hide another column to exercise backoff and full-frame reacquisition.
    for (let y = 0; y < k.height; y++) partial.data.fill(255, y * k.width, y * k.width + 130);
    await compareRegions('backoff', board, k, partial, 'auto', 12, 12);
  });

  test('regions, failed decodes', { timeout: 180_000 }, async () => {
    const { FrameProcessor } = await import('../../src/worker/process.js');
    const { defaultStages } = await import('../../src/worker/stages.js');
    const frame = {
      path: 'canvas' as const,
      format: null,
      codedWidth: K_TRUE.width,
      codedHeight: K_TRUE.height,
      rotationDeg: 0,
    };
    for (const [label, images, dtMs] of [
      ['recover', [0, 1, 2].map(panImage), FRAME_MS],
      ['reject', rowSlip(), 66],
    ] as const) {
      let skipped = 0;
      const runs = [false, true].map((quickPan) => ({
        quickPan,
        processor: new FrameProcessor(defaultStages, BOARD, K_TRUE, {
          quickPan,
          fovPriorDeg: 68,
          autoFocal: false,
          debug: false,
        }),
        detect: new Float64Array(80),
        total: new Float64Array(80),
      }));
      for (let i = 0; i < 92; i++) {
        runs.reverse();
        for (const run of runs) {
          // Re-establish two sharp locks after a gap. Time only the third frame.
          for (const [j, img] of images.entries()) {
            const { result } = run.processor.process(img, 3 * i + j, i * 500 + j * dtMs, frame, 0);
            if (j < 2) {
              if (!result.pose) throw new Error('lost sharp lock');
              continue;
            }
            const recover = run.quickPan && label === 'recover';
            const late = recover && !result.pose && result.timingsMs.detect >= 12;
            if (late && i >= 12) skipped++;
            if (result.detections.length || !!result.pose !== (recover && !late))
              throw new Error('unexpected pan result');
            if (i < 12) continue;
            run.detect[i - 12] = result.timingsMs.detect;
            run.total[i - 12] = result.timingsMs.total;
          }
        }
      }
      if (label === 'recover') console.log('recovery deadline misses', skipped, 'of 80');
      // Subtract before sorting to retain the cost within each alternating pair.
      const off = runs.find((run) => !run.quickPan);
      const on = runs.find((run) => run.quickPan);
      if (!off || !on) throw new Error('missing pan comparison');
      const extraMs = on.total.map((ms, i) => ms - off.total[i]!); // equal length
      extraMs.sort();
      console.log(label, 'paired extra total p50 ms', extraMs[39]?.toFixed(3));
      for (const { quickPan, detect, total } of runs) {
        for (const times of [detect, total]) {
          times.sort();
          const ms = [39, 75, 79].map((i) => times[i]?.toFixed(3)).join(' / ');
          console.log(
            label,
            'quickPan=' + quickPan,
            times === detect ? 'detect' : 'total',
            'p50/p95/max ms',
            ms,
          );
        }
      }
    }
  });
}
