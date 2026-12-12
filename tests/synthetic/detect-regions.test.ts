/**
 * Predicted edge searches against full-frame detection and the independent
 * renderer (§4.3). GL boardFromCamera is column-major in mm, corners in px.
 */
import { expect, it } from 'vitest';
import { createDetector } from '../../src/detect/index.js';
import { Regions } from '../../src/detect/regions.js';
import {
  intrinsicsFromFov,
  lookAtPose,
  mulberry32,
  projectBoardCorners,
  randomViewPose,
  renderBoard,
} from '../../src/synth/index.js';
import type { TagDetection } from '../../src/types.js';
import { FrameProcessor } from '../../src/worker/process.js';
import { defaultStages } from '../../src/worker/stages.js';
import { gridBoard, pickIds } from './detect-helpers.js';

const seed = 542;
const rng = mulberry32(seed);
const ids = pickIds(rng, 9);
const board = gridBoard(rng, ids, { cols: 3, rows: 3, pitchMm: 60, sizeMm: [32, 32] });
const k = intrinsicsFromFov(512, 480, 60);
const options = { roi: true, autoFocal: false, fovPriorDeg: 60, debug: false };
const info = {
  path: 'canvas' as const,
  format: null,
  codedWidth: k.width,
  codedHeight: k.height,
  rotationDeg: 0,
};

it.each([0, 3])(
  'ROI IDs, order and corner RMS at %i DN noise (seed 542)',
  { timeout: 120_000 },
  (noiseSigma) => {
    const regions = new Regions(board, options);
    const full = createDetector({
      width: k.width,
      height: k.height,
      ids,
      family: board.family,
      decimate: 1,
    });
    const random = mulberry32(seed);
    let sq = 0;
    let compared = 0;
    let count = 0;
    let max = 0;
    // 225 tags per noise level in CI, 900 in the longer run.
    const frames = process.env.MATAR_LONG ? 100 : 25;
    for (let f = 0; f < frames; f++) {
      const pose = randomViewPose(random, {
        distanceMm: [310, 340],
        tiltDeg: [0, 32],
        rollDeg: [0, 360],
      });
      const image = renderBoard({
        board,
        intrinsics: k,
        boardFromCamera: pose,
        blurSigmaPx: noiseSigma ? 1.2 : 0.8,
        noiseSigma,
        seed: seed + f,
        supersample: 6,
      });
      const truth = projectBoardCorners(board, k, pose);
      regions.reset();
      const prior = pose.slice();
      prior[12] = pose[12]! + 1.3; // fixed-size GL translation, about two pixels off
      regions.remember(
        { boardFromCamera: prior, usedTagIds: ids, rejectedTagIds: [], rmsErrPx: 0 },
        0,
      );
      const detected = regions.detect(image, k, 33);
      const reference = full.detect(image);
      expect(detected?.length, 'frame ' + f).toBe(reference.length);
      for (const d of detected ?? []) {
        const ref = reference.find((x) => x.id === d.id);
        const expected = truth.get(d.id);
        if (!ref || !expected) throw new Error('unexpected ROI ID ' + d.id);
        d.corners.forEach(([x, y], i) => {
          const [u, v] = expected[i]!; // four corners in matching order
          const [a, b] = ref.corners[i]!;
          const err = Math.hypot(x - u, y - v);
          sq += err ** 2;
          max = Math.max(max, err);
          compared += (x - a) ** 2 + (y - b) ** 2;
          count++;
        });
      }
    }
    const limit = noiseSigma ? 0.3 : 0.1;
    console.log({
      noiseSigma,
      count,
      max,
      rms: Math.sqrt(sq / count),
      vsFull: Math.sqrt(compared / count),
    });
    expect(count).toBe(frames * 9 * 4);
    expect(Math.sqrt(sq / count)).toBeLessThan(limit);
    expect(Math.sqrt(compared / count)).toBeLessThan(limit);
    if (!noiseSigma) expect(max).toBeLessThan(0.25);
  },
);

it('refreshes, falls back on the same frame and forgets stale motion', () => {
  let scans = 0;
  const p = new FrameProcessor(
    {
      ...defaultStages,
      createDetector(opts) {
        const d = createDetector(opts);
        return {
          detect(img) {
            scans++;
            return d.detect(img);
          },
          setIds(ids) {
            d.setIds(ids);
          },
        };
      },
    },
    board,
    k,
    options,
  );
  const image = (x: number) =>
    renderBoard({
      board,
      intrinsics: k,
      boardFromCamera: lookAtPose([x, 320, 40], [x, 0, 0]),
      blurSigmaPx: 0.8,
    });
  const still = image(0);
  const shifted = image(22);
  let previous: TagDetection[] | undefined;
  let corners: TagDetection['corners'] | undefined;
  for (let i = 0; i <= 16; i++) {
    const detections = p.process(still, i, i * 33, info, 0).result.detections;
    expect(detections).toHaveLength(9);
    if (i === 1) {
      previous = detections;
      corners = detections[0]?.corners;
    }
    if (i > 1 && i < 16) {
      expect(detections).toBe(previous);
      expect(detections[0]?.corners).toBe(corners);
    }
    expect(scans).toBe(i === 16 ? 2 : 1);
  }
  expect(p.process(shifted, 17, 561, info, 0).result.detections).toHaveLength(9);
  expect(scans).toBe(3);
  p.process(shifted, 18, 800, info, 0);
  p.process(shifted, 19, 833, info, 0, 180);
  p.setBoard(board);
  p.process(shifted, 20, 866, info, 0, 180);
  p.setIntrinsics(k, 'provided');
  p.process(shifted, 21, 899, info, 0, 180);
  expect(scans).toBe(7);
});
