/**
 * A phone turning about its local vertical at 132 degrees/s (§4.3,
 * DEVICE-TESTS 2026-11-13). Camera poses are GL boardFromCamera, column-major
 * in mm. Non-null assertions index fixed-size matrices and the five renders.
 */
import { expect, it, vi } from 'vitest';
import { TagDetector } from '../../src/detect/detector.js';
import { Outline } from '../../src/detect/outline.js';
import { MotionRing } from '../../src/tracker/motion.js';
import { trustedPose } from '../../src/three/trust.js';
import type { GrayImage } from '../../src/types.js';
import { FrameProcessor } from '../../src/worker/process.js';
import { defaultStages } from '../../src/worker/stages.js';
import { pan, panImage, rowSlip } from './detect-guided-helpers.js';
import { poseError } from './pose-helpers.js';
import { BOARD, K_TRUE as k, FRAME_MS } from './shutter-helpers.js';

const frozen = () => 0;
const options = { fovPriorDeg: 68, autoFocal: false, debug: false };
const guidedOptions = { ...options, roi: true, quickPan: true };
const frame = {
  path: 'canvas' as const,
  format: null,
  codedWidth: k.width,
  codedHeight: k.height,
  rotationDeg: 0,
};
it(
  'recovers three 10 ms exposures without granting C10 trust, rejects inconsistent matches (seed 7)',
  { timeout: 240_000 },
  () => {
    // Geometry is deterministic even on a loaded test runner. Exercise
    // the actual deadline separately below with a slow full scan.
    const full = new FrameProcessor(defaultStages, BOARD, k, options);
    const guided = new FrameProcessor(defaultStages, BOARD, k, guidedOptions, frozen);
    const images: GrayImage[] = [];
    for (let f = 0; f < 5; f++) {
      const ms = (f - 1.5) * FRAME_MS;
      const truth = pan(ms);
      const image = panImage(f);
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

    // The canvas has no VideoFrame timestamp. Display refreshes alternate
    // between one and three ticks despite steady 30 Hz captures.
    for (const gyro of [true, false]) {
      const ring = new MotionRing({ gyro });
      const opts = { ...guidedOptions, motion: { gyro } };
      const p = new FrameProcessor(defaultStages, BOARD, k, opts, frozen);
      for (const [i, shown] of [0, FRAME_MS / 2, 2 * FRAME_MS].entries()) {
        const t = i * FRAME_MS;
        ring.push({ rotationRate: { alpha: 0, beta: 132, gamma: 0 } } as DeviceMotionEvent, t);
        const result = p.process(
          images[i]!,
          i,
          shown,
          frame,
          0,
          0,
          undefined,
          ring.read(t),
          t,
        ).result;
        if (i === 2) {
          expect(result.detections).toHaveLength(0);
          expect(result.pose?.usedTagIds).toHaveLength(16);
          expect(result.gyroPose).toBeUndefined();
        }
      }
    }

    for (const [quickPanDeadlineMs, scanMs, recover] of [
      [undefined, 11, true],
      [undefined, 12, false],
      [undefined, 13, false],
      [0, 0, false],
      [13, 13, false],
      [18, 13, true],
      [Infinity, 13, true],
    ] as const) {
      const clock = vi.fn(frozen);
      const opts = { ...guidedOptions, quickPanDeadlineMs };
      const slow = new FrameProcessor(defaultStages, BOARD, k, opts, clock);
      slow.process(images[0]!, 0, 0, frame, 0);
      slow.process(images[1]!, 1, FRAME_MS, frame, 0);
      clock.mockReturnValueOnce(0).mockReturnValue(scanMs);
      const late = slow.process(images[2]!, 2, 2 * FRAME_MS, frame, 0).result;
      expect(late.detections).toHaveLength(0);
      expect(!!late.pose).toBe(recover);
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
        frozen,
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
    const images = rowSlip(intrinsics);
    for (const roi of [false, true]) {
      const opts = { ...guidedOptions, roi };
      const p = new FrameProcessor(defaultStages, BOARD, intrinsics, opts, frozen);
      using find = vi.spyOn(Outline.prototype, 'find');
      for (const [i, image] of images.entries()) {
        const { result } = p.process(image, i, 66 * i, { ...frame, codedHeight: image.height }, 0);
        if (i < 2) {
          expect(result.pose?.usedTagIds.length).toBeGreaterThanOrEqual(6);
        } else {
          expect(result.detections).toHaveLength(0);
          expect(
            find.mock.calls.some(([image, , , blurred]) => image === images[2] && blurred),
          ).toBe(true);
          expect(result.pose).toBeNull();
        }
      }
    }
  },
);

it(
  'carries from the last decode across an outline and a blank, then reacquires before ROI',
  { timeout: 120_000 },
  () => {
    const motion = { gyro: true, gravity: true };
    const ring = new MotionRing(motion);
    const p = new FrameProcessor(defaultStages, BOARD, k, { ...guidedOptions, motion }, frozen);
    const sharp = panImage(1);
    let i = 0;
    function step(image: GrayImage) {
      const t = i * FRAME_MS;
      const truth = pan(t - 1.5 * FRAME_MS);
      ring.push(
        {
          rotationRate: { alpha: 0, beta: (2.3 * 180) / Math.PI, gamma: 0 },
          accelerationIncludingGravity: {
            x: 9.81 * truth[1]!,
            y: 9.81 * truth[5]!,
            z: 9.81 * truth[9]!,
          },
        } as DeviceMotionEvent,
        t,
      );
      return p.process(image, i++, t, frame, 0, 0, t, ring.read(t)).result;
    }
    step(panImage(0));
    expect(step(sharp).detections.length).toBeGreaterThan(10);
    const blurred = step(panImage(2));
    expect(blurred.detections).toHaveLength(0);
    expect(blurred.pose).toBeTruthy();
    expect(blurred.gyroPose).toBeUndefined();

    const gap = step({ ...sharp, data: new Uint8Array(sharp.data.length).fill(200) });
    expect(gap.pose).toBeNull();
    expect(gap.carriedMs).toBeCloseTo(2 * FRAME_MS);
    expect(poseError(gap.gyroPose!, pan(1.5 * FRAME_MS)).rotDeg).toBeLessThan(0.1);

    using scan = vi.spyOn(TagDetector.prototype, 'detect');
    const back = step(sharp);
    expect(back.pose).toBeTruthy();
    // This repeated sharp frame contradicts the continuing 132°/s turn.
    expect(back.gyroPose).toBeUndefined();
    expect(step(sharp).pose).toBeTruthy();
    expect(step(sharp).pose).toBeTruthy();
    expect(scan).toHaveBeenCalledTimes(1);
  },
);
