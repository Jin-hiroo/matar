/**
 * Runs frames through the library the way the demo does and records them with
 * the demo's own `Recorder`: frame pipeline (`FrameProcessor`), the tracker's
 * pose filter, the camera `MatarThree` draws with. The simulated sessions of
 * the replay tests and scripts/clip-to-recording.ts both go through here, so
 * what they produce reads like a recording from a phone.
 *
 * Times ms; poses `boardFromCamera` (GL, mm, column-major).
 */
import { Matrix4, Quaternion } from 'three';
import { Recorder } from '../../demo/record.js';
import { createPoseFilter } from '../../src/pose/index.js';
import type { Board, GrayImage, PoseEvent, WorkerToMain } from '../../src/types.js';
import type { FrameProcessor } from '../../src/worker/process.js';
import { Display } from './replay.js';

export class SessionRun {
  readonly recorder: Recorder;
  private readonly filter = createPoseFilter({});
  private readonly display: Display;
  private readonly m4 = new Matrix4();
  private readonly q = new Quaternion();
  private size = '';

  constructor(
    private readonly processor: FrameProcessor,
    board: Board,
    pose: 'raw' | 'smoothed' = 'raw',
  ) {
    this.recorder = new Recorder(board);
    this.display = new Display(pose);
  }

  /**
   * One frame: `gray` (only its size matters to a processor whose detector is
   * a fake) shown at `t`, captured at `captureMs` on the camera's clock.
   */
  frame(
    gray: GrayImage,
    id: number,
    t: number,
    captureMs?: number,
  ): Extract<WorkerToMain, { type: 'result' }> {
    const info = { path: 'gray' as const, format: null, codedWidth: gray.width, codedHeight: gray.height, rotationDeg: 0 }; // prettier-ignore
    const { result } = this.processor.process(gray, id, t, info, 0, 0, captureMs);
    const key = `${gray.width}x${gray.height}`;
    if (this.size && key !== this.size) this.filter.reset();
    this.size = key;
    const raw = result.pose?.boardFromCamera ?? null;
    const smoothed = this.filter.update(raw, t);
    const event = {
      frameId: id,
      timestampMs: t,
      pose: result.pose,
      smoothed,
      detections: result.detections,
      intrinsics: result.intrinsics,
      stats: {
        workerMs: result.timingsMs.total,
        camera: { brightness: result.brightness ?? null },
        focal: { fx: result.intrinsics.fx, source: result.focalSource, stdDevPct: null },
        shutter: {
          readoutMs: result.readoutMs ?? [0, 0],
          dtMs: result.motionDtMs ?? null,
          speedPxS: result.speedPxS ?? null,
        },
      },
    } as unknown as PoseEvent;
    this.recorder.addPose(event, t + 1, 0);
    const drawn = this.display.show(id, t, result.intrinsics, raw, smoothed, result.motionDtMs ?? null, true, result.pose?.usedTagIds, result.detections); // prettier-ignore
    const cam = { position: { x: 0, y: 0, z: 0 }, quaternion: { x: 0, y: 0, z: 0, w: 1 } };
    const d = drawn.boardFromCamera;
    if (d) {
      this.q.setFromRotationMatrix(this.m4.fromArray(d));
      cam.position = { x: d[12]! / 1000, y: d[13]! / 1000, z: d[14]! / 1000 }; // `!`: 16 entries
      cam.quaternion = { x: this.q.x, y: this.q.y, z: this.q.z, w: this.q.w };
    }
    this.recorder.addRender(t + 2, id, drawn.kind !== 'hidden', cam);
    this.recorder.addCameraFrame(t);
    return result;
  }
}
