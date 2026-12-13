/**
 * Full-scan scheduling with guided detection (§4.3). Image lengths in px,
 * GL boardFromCamera column-major in mm. Frame numbers start at zero.
 */
import { expect, it, vi } from 'vitest';
import { CodeMatcher } from '../../src/detect/decode.js';
import { TagDetector } from '../../src/detect/detector.js';
import { Outline } from '../../src/detect/outline.js';
import { lookAtPose, renderBoard } from '../../src/synth/index.js';
import { MotionRing } from '../../src/tracker/motion.js';
import { OneEuroPoseFilter } from '../../src/pose/filter.js';
import { a4Ring12 } from './pose-helpers.js';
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

it.each([false, true])('builds one code table per board with quickPan (roi=%s)', (roi) => {
  using tables = vi.spyOn(CodeMatcher.prototype, 'setIds');
  const p = new FrameProcessor(defaultStages, board, k, {
    roi,
    quickPan: true,
    autoFocal: false,
    fovPriorDeg: 65,
    debug: false,
  });
  const image = { ...k, data: new Uint8Array(k.width * k.height) };
  const info = {
    path: 'canvas' as const,
    format: null,
    codedWidth: k.width,
    codedHeight: k.height,
    rotationDeg: 0,
  };
  p.process(image, 0, 0, info, 0);
  expect(tables).toHaveBeenCalledTimes(1);
  p.setBoard(squareGrid(4, 3));
  p.process(image, 1, 33, info, 0);
  expect(tables).toHaveBeenCalledTimes(2);
});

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

it.each([false, true])(
  'drops the lock and prior on same-size canvas fallback (gyro=%s)',
  (gyro) => {
    const { board, k, image } = edgeView();
    const estimatePose = vi.fn(defaultStages.estimatePose);
    const p = new FrameProcessor({ ...defaultStages, estimatePose }, board, k, {
      roi: true,
      motion: { gyro },
      autoFocal: false,
      fovPriorDeg: 65,
      debug: false,
    });
    const frame = { format: null, codedWidth: k.width, codedHeight: k.height, rotationDeg: 0 };
    for (const [i, path] of (['videoframe', 'videoframe', 'canvas', 'canvas'] as const).entries()) {
      const r = p.process(image, i, i * 33, { ...frame, path }, 0).result;
      expect(r.detections).toHaveLength(i % 2 ? 15 : 20);
      expect(!!estimatePose.mock.calls[i]?.[3]).toBe(!!(i % 2));
    }
  },
);

it('aborts a dense ROI at the strip budget and returns the complete same-frame scan', () => {
  const layout = squareGrid(6, 6);
  const intrinsics = { ...k, width: 400, height: 400, cx: 199.5, cy: 199.5 };
  const image = renderBoard({
    board: layout,
    intrinsics,
    boardFromCamera: lookAtPose([0, 400, 0], [0, 0, 0]),
    blurSigmaPx: 0.8,
  });
  const p = worker(layout, intrinsics);
  expect(p.process(image).result.detections).toHaveLength(36);
  using find = vi.spyOn(Outline.prototype, 'find');
  expect(p.process(image).result.detections).toHaveLength(36);
  expect(find.mock.calls.length).toBeLessThanOrEqual(33);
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
  expect(find.mock.calls.length).toBeLessThan(3 * 12);
  for (let i = 0; i < 48; i++) expect(p.process(image).result.detections).toHaveLength(9);
  expect(p.scans.length).toBeLessThan(64 + 38);
});

it('refreshes at full resolution after projected sides shrink from 42.4 to 20.2 px', () => {
  const p = worker(board, k);
  const full = worker(board, k, false);
  for (let i = 0; i <= 16; i++) {
    const sidePx = i === 16 ? 17 : 42.4 - (22.2 * i) / 15;
    const heightMm = (40 * k.fx) / sidePx;
    const image = renderBoard({
      board,
      intrinsics: k,
      boardFromCamera: lookAtPose([0, heightMm, 0], [0, 0, 0]),
      blurSigmaPx: 0.6,
    });
    expect(full.process(image).result.detections, 'full frame ' + i).toHaveLength(9);
    expect(p.process(image).result.detections, 'ROI frame ' + i).toHaveLength(9);
  }
  expect(p.scans).toEqual([1, 1]);
});

it('reacquires after an automatic focal update with both options enabled', () => {
  const p = worker(board, { ...k, fx: 390, fy: 390 }, true, true);
  for (const eye of [
    [0, 390, 220],
    [220, 390, 0],
    [-220, 390, 0],
  ] as const) {
    const image = renderBoard({
      board,
      intrinsics: k,
      boardFromCamera: lookAtPose([...eye], [0, 0, 0]),
      blurSigmaPx: 0.8,
    });
    // Drop the previous lock between viewpoints to isolate the focal reset
    // from the retry delay after consecutive misses.
    p.process({ ...image, data: new Uint8Array(k.width * k.height) });
    for (let i = 0; i < 6; i++) {
      const { intrinsics } = p.process(image);
      if (!intrinsics) continue;
      const scans = p.scans.length;
      const next = p.process(image).result;
      expect(next.intrinsics).toEqual(intrinsics.intrinsics);
      expect(next.pose).not.toBeNull();
      expect(p.scans).toHaveLength(scans + 1);
      p.process(image);
      expect(p.scans).toHaveLength(scans + 1);
      return;
    }
  }
  throw new Error('no focal estimate');
});

it('uses the same full scans after a gap with alternating pairs of depths', () => {
  const layout = a4Ring12();
  const intrinsics = { width: 640, height: 480, fx: 600, fy: 600, cx: 319.5, cy: 239.5 };
  const render = (depth: number) =>
    renderBoard({
      board: layout,
      intrinsics,
      boardFromCamera: lookAtPose([0, depth, 0], [0, 0, 0]),
      blurSigmaPx: 0.8,
    });
  const near = render(600);
  const far = render(623.1);
  const blank = { ...near, data: new Uint8Array(near.data.length).fill(255) };
  const frame = {
    path: 'canvas' as const,
    format: null,
    codedWidth: 640,
    codedHeight: 480,
    rotationDeg: 0,
  };
  function run(gyro: boolean) {
    using scan = vi.spyOn(TagDetector.prototype, 'detect');
    const ring = new MotionRing({ gyro });
    const filter = new OneEuroPoseFilter({});
    const p = new FrameProcessor(defaultStages, layout, intrinsics, {
      roi: true,
      motion: { gyro },
      autoFocal: false,
      fovPriorDeg: 65,
      debug: false,
      rollingShutter: false,
    });
    const poses = [];
    for (let i = 0; i < 35; i++) {
      const t = 32 * i;
      const image = i === 1 ? blank : i % 4 >= 2 ? far : near;
      ring.push({ rotationRate: { alpha: 0, beta: 0, gamma: 0 } } as DeviceMotionEvent, t);
      const { result } = p.process(image, i, t, frame, 0, 0, t, ring.read(t));
      const raw = result.pose?.boardFromCamera ?? null;
      filter.update(raw, t);
      if (raw && filter.rejectedJump) ring.rejectPrevious();
      if (image === blank) expect(!!result.gyroPose).toBe(gyro);
      else {
        expect(raw).toBeTruthy();
        poses.push(result.gyroPose ?? raw);
      }
    }
    return { scans: scan.mock.calls.length, poses };
  }
  const visual = run(false);
  const gyro = run(true);
  expect(visual.scans).toBe(5);
  expect(gyro.scans).toBe(visual.scans);
  expect(gyro.poses).toEqual(visual.poses);
});
