/**
 * Full-scan scheduling with guided detection (§4.3). Image lengths in px,
 * GL boardFromCamera column-major in mm. Frame numbers start at zero.
 */
import { expect, it, vi } from 'vitest';
import { TagDetector } from '../../src/detect/detector.js';
import { Outline } from '../../src/detect/outline.js';
import { lookAtPose, renderBoard } from '../../src/synth/index.js';
import type { Board, CameraIntrinsics, GrayImage } from '../../src/types.js';
import { FrameProcessor } from '../../src/worker/process.js';
import { defaultStages } from '../../src/worker/stages.js';
import { edgeView, squareGrid } from './detect-guided-helpers.js';

const board = squareGrid(3, 3);
const k = { width: 320, height: 252, fx: 400, fy: 400, cx: 159.5, cy: 125.5 };

function worker(layout: Board, intrinsics: CameraIntrinsics, roi = true, autoFocal = false) {
  const scans: number[] = [];
  const processor = new FrameProcessor(
    {
      ...defaultStages,
      createDetector(opts) {
        const detector = new TagDetector(opts);
        const detect = detector.detect.bind(detector);
        detector.detect = (image) => {
          const result = detect(image);
          scans.push(detector.lastDecimate);
          return result;
        };
        return detector;
      },
    },
    layout,
    intrinsics,
    { roi, quickPan: autoFocal, autoFocal, fovPriorDeg: 65, debug: false },
  );
  let i = 0;
  return {
    scans,
    process(image: GrayImage) {
      return processor.process(
        image,
        i,
        33 * i++,
        {
          path: 'canvas',
          format: null,
          codedWidth: image.width,
          codedHeight: image.height,
          rotationDeg: 0,
        },
        0,
      );
    },
  };
}

it('tracks the 15 readable tags when one row is 5.5 px from the edge', () => {
  const view = edgeView();
  const p = worker(view.board, view.k);
  expect(p.process(view.image).result.detections).toHaveLength(20);
  for (let i = 1; i < 16; i++) {
    expect(p.process(view.image).result.detections).toHaveLength(15);
  }
  expect(p.scans).toHaveLength(1);
  expect(p.process(view.image).result.detections).toHaveLength(20);
  expect(p.scans).toHaveLength(2);
});

it('backs off on repeated failed searches and resumes after occlusion', () => {
  const image = renderBoard({
    board,
    intrinsics: k,
    boardFromCamera: lookAtPose([0, 400, 0], [0, 0, 0]),
    blurSigmaPx: 0.8,
  });
  const occluded = { ...image, data: image.data.slice() };
  occluded.data.fill(255, 0, k.width * 96);
  const p = worker(board, k);
  using find = vi.spyOn(Outline.prototype, 'find');
  for (let i = 0; i < 64; i++) expect(p.process(occluded).result.detections).toHaveLength(6);
  expect(p.scans).toHaveLength(64);
  expect(find.mock.calls.length).toBeGreaterThan(0);
  expect(find.mock.calls.length).toBeLessThan(9 * 12);
  for (let i = 0; i < 48; i++) expect(p.process(image).result.detections).toHaveLength(9);
  expect(p.scans.length).toBeLessThan(64 + 38);
});
