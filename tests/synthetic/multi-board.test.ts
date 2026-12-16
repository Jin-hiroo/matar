/**
 * Several boards in one rendered frame (ARCHITECTURE.md §6.5, §7.4; TASKS.md
 * M3): three small boards lying on one table, rendered together and run
 * through the worker's `FrameProcessor` with the real stages. Each board's
 * pose is checked against the truth (the pipeline tolerance, 1 mm / 0.2°),
 * each from its own tags only; a board out of view has no pose; and in a
 * pan from one board to another `MatarThree` (`reference: 'most-tags'`)
 * switches the reference 3 frames after the other board first has more tags,
 * keeps the camera on the truth in the reference's frame and places the
 * other board where it lies.
 */
import { Matrix4, PerspectiveCamera, Quaternion, Scene, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { boardTagCornersMm } from '../../src/board/index.js';
import {
  intrinsicsFromFov,
  lookAtPose,
  projectBoardCorners,
  renderBoard,
} from '../../src/synth/index.js';
import { FakeTracker } from '../../src/three/__tests__/fake-tracker.js';
import { MatarThree, type MatarThreeRenderer } from '../../src/three/index.js';
import type { BoardPose, CameraIntrinsics, FrameInfo, Mat4, Vec3 } from '../../src/types.js';
import { FrameProcessor } from '../../src/worker/process.js';
import { defaultStages } from '../../src/worker/stages.js';
import {
  boardFromCameraOf,
  invRigid,
  mul,
  poseError,
  smallBoards,
  tableBoard,
  tableFromBoard,
  type Placement,
} from './multi-board-helpers.js';

const SLOW_MS = 120_000;
const BOARDS = smallBoards(3, 'multi-board-test');
/** where the boards lie on the table (board 0 at the table's origin) */
const PLACES: Placement[] = [
  { xMm: 0, zMm: 0, rotationDeg: 0 },
  { xMm: 300, zMm: 40, rotationDeg: 20 },
  { xMm: 80, zMm: 260, rotationDeg: -35 },
];
const TABLE = tableBoard(BOARDS, PLACES);
const INFO: FrameInfo = {
  path: 'gray',
  format: null,
  codedWidth: 0,
  codedHeight: 0,
  rotationDeg: 0,
};

function processor(k: CameraIntrinsics): FrameProcessor {
  return new FrameProcessor(defaultStages, BOARDS, k, {
    fovPriorDeg: 68,
    autoFocal: false,
    rollingShutter: false,
    debug: false,
  });
}

function render(k: CameraIntrinsics, tableFromCamera: Mat4, seed: number) {
  return renderBoard({
    board: TABLE,
    intrinsics: k,
    boardFromCamera: tableFromCamera,
    blurSigmaPx: 0.8,
    noiseSigma: 2,
    seed,
  });
}

describe('several boards in one frame', () => {
  it('the table board puts every tag where its board and placement say', () => {
    let i = 0;
    for (const [b, board] of BOARDS.entries()) {
      const m = tableFromBoard(PLACES[b]!);
      for (const t of board.tags) {
        const want = boardTagCornersMm(t).map(([x, z]) => [
          m[0]! * x + m[8]! * z + m[12]!,
          m[2]! * x + m[10]! * z + m[14]!,
        ]);
        const got = boardTagCornersMm(TABLE.tags[i++]!);
        for (let c = 0; c < 4; c++) {
          expect(got[c]![0]).toBeCloseTo(want[c]![0]!, 9);
          expect(got[c]![1]).toBeCloseTo(want[c]![1]!, 9);
        }
      }
    }
  });

  /**
   * Renders each view, runs it through one processor and checks every board
   * with 4 tags or more wholly in the frame (by projection) has a pose from its
   * own tags only, within `tol`; one with none in the frame has no pose.
   */
  function checkViews(
    views: readonly { eye: Vec3; target: Vec3; up?: Vec3 }[],
    tol: { mm: number; deg: number },
    label: string,
  ): void {
    const k = intrinsicsFromFov(1280, 720, 68);
    const p = processor(k);
    let worstMm = 0;
    let worstDeg = 0;
    let solved = 0;
    for (const [v, view] of views.entries()) {
      const tableFromCamera = lookAtPose(view.eye, view.target, view.up);
      const truth = boardFromCameraOf(PLACES, tableFromCamera);
      const corners = projectBoardCorners(TABLE, k, tableFromCamera);
      const inView = BOARDS.map(
        (b) =>
          b.tags.filter((t) =>
            corners
              .get(t.id)
              ?.every(([u, w]) => u > 2 && w > 2 && u < k.width - 3 && w < k.height - 3),
          ).length,
      );
      expect(
        inView.filter((n) => n >= 4).length,
        `view ${v}: boards in view`,
      ).toBeGreaterThanOrEqual(2);
      const { result } = p.process(render(k, tableFromCamera, v + 1), v + 1, 2000 * v, INFO, 0);
      const poses = result.poses ?? [];
      expect(poses).toHaveLength(3);
      expect(result.pose).toBe(poses[0]);
      const all = new Set(result.detections.map((d) => d.id));
      for (const [b, pose] of poses.entries()) {
        if (inView[b] === 0) {
          expect(pose, `view ${v}, board ${b} is out of view`).toBeNull();
          continue;
        }
        if (inView[b]! < 4) continue;
        expect(pose, `view ${v}, board ${b}`).not.toBeNull();
        const own = new Set(BOARDS[b]!.tags.map((t) => t.id));
        for (const id of [...pose!.usedTagIds, ...pose!.rejectedTagIds]) {
          expect(own.has(id), `view ${v}, board ${b}: tag ${id}`).toBe(true);
          expect(all.has(id)).toBe(true); // every decoded tag is reported
        }
        // and every decoded tag of this board is in its pose, used or rejected
        // (a rejection itself is pinned in src/worker/process-boards.test.ts)
        const decoded = [...all].filter((id) => own.has(id)).sort((x, y) => x - y);
        const accounted = [...pose!.usedTagIds, ...pose!.rejectedTagIds].sort((x, y) => x - y);
        expect(accounted, `view ${v}, board ${b}`).toEqual(decoded);
        expect(pose!.usedTagIds.length).toBeGreaterThanOrEqual(Math.min(inView[b]!, 4));
        const e = poseError(pose!.boardFromCamera, truth[b]!);
        worstMm = Math.max(worstMm, e.mm);
        worstDeg = Math.max(worstDeg, e.deg);
        solved++;
      }
    }
    console.log(
      `${label}: worst ${worstMm.toFixed(3)} mm, ${worstDeg.toFixed(3)}° over ${solved} board poses in ${views.length} views`,
    );
    expect(worstMm).toBeLessThan(tol.mm);
    expect(worstDeg).toBeLessThan(tol.deg);
  }

  it(
    'two or three boards at 46–53 cm: each pose within 1 mm / 0.2°, from its own tags only',
    () => {
      // the pipeline test's tolerance (tests/synthetic/pipeline.test.ts, A4 at 30–50 cm)
      checkViews(
        [
          { eye: [157, 440, 200], target: [157, 0, 20] }, // boards 0 and 1
          { eye: [60, 400, 400], target: [60, 0, 130], up: [1, 0, 0] }, // 0, 2 and part of 1
          { eye: [250, 420, 330], target: [220, 0, 140], up: [0.6, 0, -0.8] }, // all three
          { eye: [157, 500, -120], target: [157, 0, 40] }, // all three
        ],
        { mm: 1, deg: 0.2 },
        'multi-board near',
      );
    },
    SLOW_MS,
  );

  it(
    'all three boards at 75–85 cm (24 mm tags at 30 px): within 2 mm / 0.5°',
    () => {
      // TASKS.md I2's end-to-end tolerance: the camera is twice as far as above
      checkViews(
        [
          { eye: [140, 700, 620], target: [140, 0, 120] },
          { eye: [380, 650, 520], target: [120, 0, 120] },
        ],
        { mm: 2, deg: 0.5 },
        'multi-board far',
      );
    },
    SLOW_MS,
  );

  it(
    'a board out of view has no pose; the others are unaffected (board 0 out too)',
    () => {
      const k = intrinsicsFromFov(1280, 720, 68);
      const p = processor(k);
      // close over board 1: boards 0 and 2 are outside the frame
      const over1 = lookAtPose([310, 260, 100], [300, 0, 40]);
      const r1 = p.process(render(k, over1, 11), 1, 0, INFO, 0).result;
      expect(r1.pose).toBeNull();
      expect(r1.poses?.[0]).toBeNull();
      expect(r1.poses?.[2]).toBeNull();
      const t1 = boardFromCameraOf(PLACES, over1)[1]!;
      const e1 = poseError(r1.poses![1]!.boardFromCamera, t1);
      expect(e1.mm).toBeLessThan(1);
      expect(e1.deg).toBeLessThan(0.2);
      // over board 0: board 1 and 2 are out
      const over0 = lookAtPose([0, 260, 60], [0, 0, 0]);
      const r0 = p.process(render(k, over0, 12), 2, 2000, INFO, 0).result;
      expect(r0.poses?.map((x) => x !== null)).toEqual([true, false, false]);
      const e0 = poseError(r0.pose!.boardFromCamera, boardFromCameraOf(PLACES, over0)[0]!);
      expect(e0.mm).toBeLessThan(1);
      expect(e0.deg).toBeLessThan(0.2);
    },
    SLOW_MS,
  );

  it(
    "pan from board 0 to board 1: 'most-tags' switches after 3 frames, the camera stays on the truth",
    () => {
      const W = 960;
      const H = 540;
      const k = intrinsicsFromFov(W, H, 68);
      const p = processor(k);
      const video = { videoWidth: W, videoHeight: H } as unknown as HTMLVideoElement;
      const tracker = new FakeTracker(video);
      const camera = new PerspectiveCamera();
      const renderer: MatarThreeRenderer = {
        domElement: {
          width: W,
          height: H,
          getBoundingClientRect: () => ({ left: 0, top: 0, width: W, height: H }),
        } as unknown as HTMLCanvasElement,
        initTexture: () => {},
      };
      const ar = new MatarThree({
        tracker,
        renderer,
        camera,
        scene: new Scene(),
        background: 'none',
        reference: 'most-tags',
      });
      const FRAMES = 12;
      const counts: number[][] = [];
      const refs: (number | null)[] = [];
      /** frames with both boards' raw poses, before and after the switch (each checked placed) */
      const placedOn = { before: 0, after: 0 };
      for (let f = 0; f < FRAMES; f++) {
        // the camera's target slides from board 0's centre to board 1's
        const s = f / (FRAMES - 1);
        const target: Vec3 = [300 * s, 0, 40 * s];
        const tableFromCamera = lookAtPose([target[0], 330, target[2] + 200], target);
        const truth = boardFromCameraOf(PLACES, tableFromCamera);
        const { result } = p.process(render(k, tableFromCamera, 100 + f), f + 1, 33 * f, INFO, 0);
        const poses = result.poses ?? [result.pose];
        counts.push(poses.map((x) => x?.usedTagIds.length ?? 0));
        tracker.poseBoards(
          f + 1,
          k,
          poses.map((x: BoardPose | null) => ({
            raw: x?.boardFromCamera ?? null,
            smoothed: x?.boardFromCamera ?? null,
            usedTagIds: x?.usedTagIds ?? [],
          })),
          { dtMs: 33, detections: result.detections },
        );
        const u = ar.update();
        refs.push(u.reference);
        if (u.reference === null) continue;
        // the camera is the reference board's truth, in metres
        const want = new Vector3(
          truth[u.reference]![12]!,
          truth[u.reference]![13]!,
          truth[u.reference]![14]!,
        ).multiplyScalar(0.001);
        expect(camera.position.distanceTo(want), `frame ${f}`).toBeLessThan(0.001);
        // the other board lies where it does on the table: placed in every
        // frame with both raw poses (and maybe in others, held)
        const other = u.reference === 0 ? 1 : 0;
        const placed = u.placements[other];
        if (poses[0] && poses[1]) {
          expect(placed, `frame ${f}: board ${other} placed`).toBeTruthy();
          placedOn[u.reference === 0 ? 'before' : 'after']++;
        }
        if (placed) {
          const refFromOther = mul(
            invRigid(tableFromBoard(PLACES[u.reference]!)),
            tableFromBoard(PLACES[other]!),
          );
          const m = new Matrix4().fromArray(refFromOther);
          const pt = new Vector3().setFromMatrixPosition(m).multiplyScalar(0.001);
          expect(new Vector3().setFromMatrixPosition(placed).distanceTo(pt)).toBeLessThan(0.003);
          const q = new Quaternion().setFromRotationMatrix(placed);
          expect(q.angleTo(new Quaternion().setFromRotationMatrix(m))).toBeLessThan(
            0.5 * (Math.PI / 180),
          );
        }
      }
      console.log(
        `multi-board pan: tags ${JSON.stringify(counts)}, reference ${JSON.stringify(refs)}`,
      );
      expect(placedOn.before, 'frames placed before the switch').toBeGreaterThan(0);
      expect(placedOn.after, 'frames placed after the switch').toBeGreaterThan(0);
      // the reference rule (§7.4) replayed on the tag counts: the tracked board
      // with the most tags at first or when the reference is lost; one other
      // board takes over on the third frame in a row in which it leads with
      // more tags than the reference
      const expected: (number | null)[] = [];
      let ref: number | null = null;
      let run = 0;
      let leader = -1;
      for (const c of counts) {
        const best = (skip: number | null) => {
          let i = -1;
          for (let j = 0; j < c.length; j++)
            if (j !== skip && c[j]! > 0 && (i < 0 || c[j]! > c[i]!)) i = j;
          return i;
        };
        if (ref === null || c[ref] === 0) {
          run = 0;
          leader = -1;
          const i = best(null);
          if (i >= 0) ref = i;
        } else {
          const i = best(ref);
          if (i >= 0 && c[i]! > c[ref]!) {
            run = i === leader ? run + 1 : 1;
            leader = i;
            if (run >= 3) {
              ref = i;
              run = 0;
              leader = -1;
            }
          } else {
            run = 0;
            leader = -1;
          }
        }
        expected.push(ref);
      }
      expect(refs).toEqual(expected);
      expect(refs[0]).toBe(0);
      expect(refs.at(-1)).toBe(1);
      // the switch came 2 frames after board 1 first had more tags (hysteresis)
      const firstMore = counts.findIndex((c) => c[1]! > c[0]!);
      const switched = refs.indexOf(1);
      expect(firstMore).toBeGreaterThan(0);
      // board 0 stays in view through the switch: the hysteresis, not a loss, decides it
      expect(counts.slice(firstMore, firstMore + 3).every((c) => c[0]! > 0 && c[1]! > c[0]!)).toBe(
        true,
      );
      expect(switched).toBe(firstMore + 2);
    },
    SLOW_MS,
  );
});
