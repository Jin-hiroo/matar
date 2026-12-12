/**
 * A phone turning about its local vertical at 132 degrees/s (§4.3,
 * DEVICE-TESTS 2026-11-13). Camera poses are GL boardFromCamera, column-major
 * in mm. Non-null assertions index fixed-size matrices and the five renders.
 */
import { expect, it } from 'vitest';
import { lookAtPose, renderBoard } from '../../src/synth/index.js';
import { trustedPose } from '../../src/three/trust.js';
import type { GrayImage } from '../../src/types.js';
import { FrameProcessor } from '../../src/worker/process.js';
import { defaultStages } from '../../src/worker/stages.js';
import { rowSlip } from './detect-guided-helpers.js';
import { poseError } from './pose-helpers.js';
import { BOARD, K_TRUE as k, FRAME_MS } from './shutter-helpers.js';

const options = { fovPriorDeg: 68, autoFocal: false, debug: false };
const frame = {
  path: 'canvas' as const,
  format: null,
  codedWidth: k.width,
  codedHeight: k.height,
  rotationDeg: 0,
};
const tilt = (35 * Math.PI) / 180;
const base = lookAtPose([0, 540 * Math.cos(tilt), 540 * Math.sin(tilt)], [0, 0, 0]);

function pan(ms: number) {
  const a = ms * 0.0023;
  const m = base.slice();
  for (let i = 0; i < 3; i++) {
    m[i] = base[i]! * Math.cos(a) - base[i + 8]! * Math.sin(a);
    m[i + 8] = base[i]! * Math.sin(a) + base[i + 8]! * Math.cos(a);
  }
  return m;
}

it(
  'recovers three 10 ms exposures without granting C10 trust, rejects inconsistent matches (seed 7)',
  { timeout: 240_000 },
  () => {
    const full = new FrameProcessor(defaultStages, BOARD, k, options);
    const guided = new FrameProcessor(defaultStages, BOARD, k, {
      ...options,
      roi: true,
      quickPan: true,
    });
    const images: GrayImage[] = [];
    for (let f = 0; f < 5; f++) {
      const ms = (f - 1.5) * FRAME_MS;
      const truth = pan(ms);
      // Two sharp locks, then 25 equal samples centred in a 10 ms shutter.
      const image = renderBoard({
        board: BOARD,
        intrinsics: k,
        boardFromCamera:
          f < 2 ? truth : Array.from({ length: 25 }, (_, i) => pan(ms + (i - 12) * 0.4)),
        blurSigmaPx: 0.8,
        noiseSigma: 2,
        supersample: 2,
        seed: 7 + f,
        pageMm: { min: [-105, -148.5], max: [105, 148.5] },
      });
      images.push(image);
      const ref = full.process(image, f, f * FRAME_MS, frame, 0).result;
      const result = guided.process(image, f, f * FRAME_MS, frame, 0).result;
      if (f < 2) {
        expect(result.detections.length).toBeGreaterThan(10);
        continue;
      }
      expect(ref.pose).toBeNull();
      expect(result.detections).toHaveLength(0);
      expect(trustedPose(result)).toBe(false);
      if (!result.pose) throw new Error('lost pan frame ' + f);
      const error = poseError(result.pose.boardFromCamera, truth);
      expect(error.posMm).toBeLessThan(0.5);
      expect(error.rotDeg).toBeLessThan(0.1);
      expect(result.pose.rmsErrPx).toBeLessThan(0.3);
      expect(result.pose.usedTagIds.length).toBeGreaterThanOrEqual(6);
    }

    // Reuse the frames to inject an incorrect timing prediction, a false
    // match with low residual and a high residual at the correct camera.
    for (const fault of ['early', 'jump', 'residual', 'blank', 'wrong frame', 'gap']) {
      let fits = 0;
      const p = new FrameProcessor(
        {
          ...defaultStages,
          estimatePose(tags, board, intrinsics, prev) {
            const pose = defaultStages.estimatePose(tags, board, intrinsics, prev);
            if (++fits === 3 && pose) {
              if (fault === 'jump') pose.boardFromCamera[12] = pose.boardFromCamera[12]! + 25;
              if (fault === 'residual') pose.rmsErrPx = 2;
            }
            return pose;
          },
        },
        BOARD,
        k,
        { ...options, quickPan: true },
      );
      p.process(images[0]!, 0, 0, frame, 0);
      p.process(images[1]!, 1, FRAME_MS, frame, 0);
      const image =
        fault === 'blank'
          ? { ...images[2]!, data: new Uint8Array(k.width * k.height).fill(200) }
          : images[fault === 'wrong frame' ? 3 : 2]!;
      const ms = fault === 'gap' ? 400 : 2 * FRAME_MS - (fault === 'early' ? 1 : 0);
      const result = p.process(image, 2, ms, frame, 0).result;
      if (fault === 'early') {
        // Motion differed by ~2.5 px. The observed outlines must correct it.
        if (!result.pose) throw new Error('lost offset pan');
        expect(poseError(result.pose.boardFromCamera, pan(0.5 * FRAME_MS)).rotDeg).toBeLessThan(
          0.1,
        );
      } else {
        expect(result.pose, fault).toBeNull();
        if (fault === 'jump' || fault === 'residual') expect(fits).toBe(3);
      }
    }
  },
);

it.each([
  ['full board', k],
  // Only the middle four rows of each long edge remain. All eight strips
  // have good matches, but translating their IDs one pitch fits equally well.
  ['repeated crop', { ...k, height: 460, cy: 229.5 }],
] as const)(
  'rejects a 48.2 mm row slip with zero decoded IDs (%s)',
  { timeout: 120_000 },
  (_, intrinsics) => {
    const p = new FrameProcessor(defaultStages, BOARD, intrinsics, {
      ...options,
      quickPan: true,
      roi: true,
    });
    for (const [i, image] of rowSlip(intrinsics).entries()) {
      const { result } = p.process(image, i, 66 * i, { ...frame, codedHeight: image.height }, 0);
      if (i < 2) {
        expect(result.pose?.usedTagIds.length).toBeGreaterThanOrEqual(6);
      } else {
        expect(result.detections).toHaveLength(0);
        expect(result.pose).toBeNull();
      }
    }
  },
);
