/**
 * `MatarThree`: drives a three.js camera and background from a matar
 * `Tracker` (ARCHITECTURE.md §7).
 *
 * - Pose: by default the **raw** pose of the shown frame (`pose: 'raw'`): in
 *   synced mode it was fitted to exactly the pixels on screen, so content stays
 *   on the paper with no filter lag. A frame without a pose (still tracking,
 *   per the smoothed pose's loss hold) gets the last two raw poses
 *   extrapolated to its timestamp, not the lagging hold pose; the smoothed
 *   pose only before any raw one. A raw pose more than 20 mm or 5° from the
 *   last two extrapolated to its time (at most 100 ms and 3 intervals ahead)
 *   is a one-frame spike (a frame where blur left 1–3 badly placed tags) and
 *   is treated like a frame without a pose, unless 3 come in a row: then the
 *   motion restarts there (the filter's jump gate, §5.6). A pose from 4 tags
 *   or more that aren't along one line (`trustedPose`) is never one. `pose: 'smoothed'` uses the One Euro output
 *   throughout. Velocities are taken over the frames' **capture intervals**
 *   (`stats.shutter.dtMs`), not their timestamps: a timestamp is the frame's
 *   expected display time, which a 60 Hz screen puts 16.7, 33.3 or 50 ms
 *   after the one before for frames captured 33.3 ms apart, so a velocity
 *   over timestamps is up to twice too fast and carried on up to three times
 *   too far (correct poses were taken for spikes above about 300 mm/s or
 *   75 °/s). Only a tracker that gives no interval is timed on timestamps. `boardFromCamera` (GL, mm, column-major) becomes
 *   `camera.matrix` with the translation × `mmToM`, then `decompose`d (§7.1).
 *   The board is the world, in metres.
 * - Projection: `makePerspective` with the §2.6 frustum of the cover-crop
 *   intrinsics (§7.3) for the canvas size in CSS px, honouring the camera's
 *   `coordinateSystem` and `reversedDepth`.
 * - Background (§7.2): `'synced'`: a ring of 3 `VideoFrameTexture`s, filled
 *   on the tracker's synchronous `grab` event, so pose N is always shown over
 *   the pixels of frame N (the video is one worker time behind the camera).
 *   `'live'`: the newest camera frame (`VideoTexture`), with the latest pose
 *   extrapolated at constant velocity to that frame's time (lowest latency;
 *   content can swim slightly during sudden moves). `'none'`: left to the app.
 * - Taps (§7.3): canvas client coordinates → NDC → a `Raycaster` through the
 *   current camera.
 * - Several boards (§7.4): the world is one board's frame, the reference
 *   (`reference: 'first'`: board 0; `'most-tags'`: the board with the most
 *   tags, with a 3-frame hysteresis). Everything above uses the reference's
 *   poses; a change of reference ends the motion. `update().placements`
 *   gives each board's `referenceFromBoard` in metres, a running mean of the
 *   relative pose (boards on a table lie still) that restarts after a jump of
 *   20 mm or 5° lasting 3 frames.
 *
 * Browser globals are only touched inside methods (SSR-safe import).
 */
import {
  LinearFilter,
  Matrix4,
  Quaternion,
  Raycaster,
  SRGBColorSpace,
  Vector2,
  Vector3,
  VideoFrameTexture,
  VideoTexture,
  type PerspectiveCamera,
  type Scene,
  type WebGLRenderer,
} from 'three';
import type { BoardPose, CameraIntrinsics, GrabEvent, Mat4, PoseEvent, Tracker } from '../types.js';
import { coverFit, frustum } from './fit.js';
import { trustedPose } from './trust.js';
import { mmToM } from './units.js';

/**
 * What `MatarThree` needs from a renderer: `WebGLRenderer` (or any renderer
 * with the same `domElement` and synchronous `initTexture`).
 */
export type MatarThreeRenderer = Pick<WebGLRenderer, 'domElement' | 'initTexture'>;

export interface MatarThreeOptions {
  tracker: Tracker;
  renderer: MatarThreeRenderer;
  /** no parent, or a parent whose world matrix is the identity */
  camera: PerspectiveCamera;
  scene: Scene;
  /**
   * `'synced'` (default): `scene.background` = the analysed frame (§7.2);
   * `'live'`: the newest camera frame with an extrapolated pose; `'none'`: left to the app
   */
  background?: 'synced' | 'live' | 'none';
  /**
   * `'raw'` (default): each frame's own pose (the smoothed one only when a frame has
   * none); `'smoothed'`: the tracker's One Euro output (§5.6)
   */
  pose?: 'raw' | 'smoothed';
  /** upload the grab event's `VideoFrame` (default; the `<video>` if it has none) or always the `<video>` */
  textureSource?: 'frame' | 'video';
  /**
   * Which board's frame is the three.js world (§7.4). `'first'` (default):
   * board 0, always (one board: as before). `'most-tags'`: the board with
   * the most tags in the pose, switched to when another board has had more
   * tags for 3 frames in a row, or at once when the reference is lost; a
   * switch starts a new motion (no extrapolation across it).
   */
  reference?: 'first' | 'most-tags';
}

export interface MatarThreeUpdate {
  /** the shown frame has a pose: `smoothed !== null` (§5.6) */
  tracking: boolean;
  /** tracker frame ID of the shown pose, −1 before the first */
  frameId: number;
  /**
   * 0 when the shown frame is drawn with its own pose. Otherwise the camera
   * was carried on from earlier frames (the frame had no pose, or its pose was
   * taken for a spike): how long before it the last frame with its own pose
   * was captured, ms; `Infinity` if there is none to count from. A carried
   * camera drifts from the paper as the phone speeds up or slows down, so an
   * app may hide content once this passes a frame or two (§7.2). With
   * `background: 'live'` the camera is always carried on to the newest video
   * frame: this is then how long after the last frame with its own pose that
   * video frame is (the usual lead of the video over the poses included).
   * With `pose: 'smoothed'` a frame counts as drawn with its own pose when
   * the smoothed pose is within the filter's default jump gate (20 mm, 5°) of
   * it: beyond that the filter held its output (§5.6).
   */
  carriedMs: number;
  /**
   * the board whose frame is the world in this update (§7.4): the camera is
   * placed in it, and `tracking` is about it. With `reference: 'first'` it is
   * 0; null before the first pose event (and with `'most-tags'` until a
   * board has had a pose)
   */
  reference: number | null;
  /**
   * per board (in the tracker's order), `referenceFromBoard` in metres
   * (column-major, translation × `mmToM`): put a board's content under a node
   * with this matrix. The identity for the reference while it is tracked;
   * null for a board that isn't tracked (its `smoothed` is null) or not yet
   * seen together with the reference. Smoothed heavily (boards lying on a
   * table don't move against each other): a running mean that restarts after
   * a jump of 20 mm or 5° that lasts 3 frames. The array and its matrices
   * are reused: valid until the next `update()`.
   */
  placements: readonly (Matrix4 | null)[];
}

/** What a pose event puts in the world (§7.4): its reference and the boards' placements (metres). */
interface View {
  ref: number | null;
  /** number of boards */
  n: number;
  has: Uint8Array;
  m: Matrix4[];
}

/** One texture of the ring and the frame it holds. */
interface Slot {
  tex: VideoFrameTexture;
  frameId: number;
  /** grab order (1, 2, …; 0 = empty): survives frame-ID resets on tracker restarts */
  seq: number;
  /** this frame's pose event, once it arrived */
  pose: PoseEvent | null;
  /** the reference and placements of that event */
  view: View;
}

/**
 * One board's `referenceFromBoard` (mm), smoothed (§7.4): a running mean over
 * up to PLACE_FRAMES frames; a pose more than JUMP_M or JUMP_RAD from it is
 * ignored unless JUMP_FRAMES come in a row, which restart the mean there.
 */
class Placement {
  readonly p = new Vector3();
  readonly q = new Quaternion();
  /** frames in the mean (0: none yet) */
  n = 0;
  jumps = 0;

  add(m: Matrix4): void {
    RAW_P.setFromMatrixPosition(m);
    RAW_Q.setFromRotationMatrix(m);
    if (this.n > 0 && !(RAW_P.distanceTo(this.p) <= JUMP_MM && RAW_Q.angleTo(this.q) <= JUMP_RAD)) {
      if (++this.jumps < JUMP_FRAMES) return;
      this.n = 0;
    }
    this.jumps = 0;
    this.n = Math.min(this.n + 1, PLACE_FRAMES);
    const a = 1 / this.n;
    this.p.lerp(RAW_P, a);
    this.q.slerp(RAW_Q, a);
  }
}

function newView(): View {
  const m: Matrix4[] = [];
  for (let i = 0; i < MAX_BOARDS; i++) m.push(new Matrix4());
  return { ref: null, n: 0, has: new Uint8Array(MAX_BOARDS), m };
}

const IDENTITY = new Matrix4();
/** live mode: extrapolate at most this far ahead of the last pose, ms */
const MAX_EXTRAPOLATE_MS = 100;
/** poses further apart than this are not one motion (no velocity across), ms */
const MAX_GAP_MS = 250;
/** raw mode: a pose this far from the extrapolated ones is a spike, unless JUMP_FRAMES in a row (the filter's defaults, §5.6) */
const JUMP_MM = 20;
const JUMP_M = JUMP_MM * mmToM;
const JUMP_RAD = (5 * Math.PI) / 180;
const JUMP_FRAMES = 3;
/** most boards a tracker has (`MAX_BOARDS`, src/board/boards.ts; not imported: core code) */
const MAX_BOARDS = 8;
/** `reference: 'most-tags'`: another board has more tags this many frames in a row → it becomes the reference */
const SWITCH_FRAMES = 3;
/** placements: a running mean over at most this many frames (1 s at 30 fps), then exponential */
const PLACE_FRAMES = 30;
const NO_PLACEMENTS: readonly (Matrix4 | null)[] = Object.freeze([]);

/** A pose in metres at its time on the motion clock, with its frame timestamp (live mode extrapolates to a timestamp). */
interface Sample {
  /** motion clock (`motionOf`), ms */
  t: number;
  /** the frame's timestamp, ms */
  shown: number;
  p: Vector3;
  q: Quaternion;
}

export class MatarThree {
  private readonly tracker: Tracker;
  private readonly renderer: MatarThreeRenderer;
  private readonly camera: PerspectiveCamera;
  private readonly scene: Scene;
  private readonly useVideo: boolean;
  private readonly mode: 'synced' | 'live' | 'none';
  private readonly poseKind: 'raw' | 'smoothed';
  private readonly ring: Slot[] = [];
  private liveTex: VideoTexture | null = null;
  private liveFrameT: number | null = null;
  private liveHandle: number | null = null;
  /** the last two poses that drive the camera, for extrapolation (older first) */
  private readonly samples: Sample[] = [];
  /** frame ID of the last pose event (a smaller one = tracker restart) */
  private lastFrameId = -1;
  /** the motion clock: the pose events' capture intervals summed, ms */
  private motionMs = 0;
  /** timestamp of the last pose event, ms */
  private lastStampMs = NaN;
  /** motion clock of the last frame drawn with its own pose; NaN: none in this motion */
  private lastOwnMs = NaN;
  /** `MatarThreeUpdate.carriedMs` of the pose event on screen */
  private carriedMs = Infinity;
  /** each pose event's time on the motion clock */
  private readonly motionOf = new WeakMap<PoseEvent, number>();
  /** intrinsics of the last pose event (another size = new orientation) */
  private lastK: CameraIntrinsics | null = null;
  /** raw mode: consecutive raw poses taken for spikes */
  private jumps = 0;
  /** raw mode: a pose has matched the samples' prediction since the motion started */
  private checked = false;
  /** pose events queued when the motion ended (`resetMotion`): shown with their own pose, no samples */
  private readonly stale = new WeakSet<PoseEvent>();
  private seq = 0;
  private shown: Slot | null = null;
  /** `background: 'none'`: the newest pose event not applied yet */
  private pending: PoseEvent | null = null;
  /** the pose event on screen */
  private current: PoseEvent | null = null;
  private readonly refMode: 'first' | 'most-tags';
  /** the reference board of the newest pose event (§7.4) */
  private ref: number | null = null;
  /** `'most-tags'`: pose events in a row in which another board had more tags than the reference */
  private challenged = 0;
  /** each pose event's reference */
  private readonly refOf = new WeakMap<PoseEvent, number | null>();
  /** per board: its smoothed `referenceFromBoard`, mm */
  private readonly placed: Placement[] = [];
  /** `background: 'none'`/`'live'`: the view of `pending` */
  private readonly pendingView = newView();
  /** what `update()` returns for the event on screen */
  private outRef: number | null = null;
  private readonly outPlacements: (Matrix4 | null)[] = [];
  private readonly outM: Matrix4[] = [];

  constructor(opts: MatarThreeOptions) {
    this.tracker = opts.tracker;
    this.renderer = opts.renderer;
    this.camera = opts.camera;
    this.scene = opts.scene;
    this.useVideo = opts.textureSource === 'video';
    this.mode = opts.background ?? 'synced';
    this.poseKind = opts.pose ?? 'raw';
    this.refMode = opts.reference ?? 'first';
    for (let i = 0; i < MAX_BOARDS; i++) this.outM.push(new Matrix4());
    this.checkParent();
    if (this.mode === 'synced') {
      for (let i = 0; i < 3; i++) {
        const tex = new VideoFrameTexture();
        tex.colorSpace = SRGBColorSpace;
        tex.generateMipmaps = false;
        tex.minFilter = tex.magFilter = LinearFilter;
        this.ring.push({ tex, frameId: -1, seq: 0, pose: null, view: newView() });
      }
      this.tracker.addEventListener('grab', this.onGrab);
    } else if (this.mode === 'live') {
      const tex = new VideoTexture(this.tracker.video);
      tex.colorSpace = SRGBColorSpace;
      tex.generateMipmaps = false;
      tex.minFilter = tex.magFilter = LinearFilter;
      this.liveTex = tex;
      this.watchVideoFrames();
    }
    this.tracker.addEventListener('pose', this.onPose);
    this.tracker.addEventListener('state', this.onState);
  }

  /**
   * Applies the newest pose whose frame is in the texture ring (any newest pose
   * with `background: 'none'`): background, camera pose, projection for the
   * current canvas size. Call once per rendered frame, before `render`.
   * Throws if the camera has a parent with a non-identity world matrix.
   */
  update(): MatarThreeUpdate {
    this.checkParent();
    let next = this.pending;
    let view: View | null = next ? this.pendingView : null;
    this.pending = null;
    let slot: Slot | null = null;
    const shownSeq = this.shown ? this.shown.seq : 0;
    for (const s of this.ring) {
      if (s.pose && s.seq > shownSeq && (!slot || s.seq > slot.seq)) slot = s;
    }
    if (slot) {
      this.shown = slot;
      next = slot.pose;
      view = slot.view;
      this.scene.background = slot.tex;
    }
    const cam = this.camera;
    if (next) {
      this.current = next;
      this.applyPose(next);
      if (view) this.showView(view);
    }
    let carriedMs = this.carriedMs;
    if (this.liveTex) {
      this.scene.background = this.liveTex;
      // the newest video frame's timestamp, on the motion clock: as far after the
      // newest pose as its timestamp is after that pose's
      const newest = this.samples[this.samples.length - 1];
      if (newest) {
        const target = newest.t + (this.liveFrameT ?? performance.now()) - newest.shown;
        this.applyExtrapolated(target);
        // the camera stands for that video frame, however old the last pose event is
        carriedMs = Number.isNaN(this.lastOwnMs) ? Infinity : Math.max(0, target - this.lastOwnMs);
      }
    }
    const e = this.current;
    if (!e) {
      this.fitBackground(
        this.liveTex,
        this.tracker.video.videoWidth,
        this.tracker.video.videoHeight,
      );
      return {
        tracking: false,
        frameId: -1,
        carriedMs: Infinity,
        reference: null,
        placements: NO_PLACEMENTS,
      };
    }

    const el = this.renderer.domElement;
    const rect = el.getBoundingClientRect();
    const w = rect.width || el.width;
    const h = rect.height || el.height;
    if (w > 0 && h > 0) {
      const fit = coverFit(e.intrinsics, w, h);
      const [l, r, t, b] = frustum(fit.k, cam.near);
      cam.projectionMatrix.makePerspective(
        l,
        r,
        t,
        b,
        cam.near,
        cam.far,
        cam.coordinateSystem,
        cam.reversedDepth,
      );
      cam.projectionMatrixInverse.copy(cam.projectionMatrix).invert();
      const tex = this.liveTex ?? this.shown?.tex ?? null;
      if (tex) {
        tex.repeat.set(fit.rx, fit.ry);
        tex.offset.set((1 - fit.rx) / 2, (1 - fit.ry) / 2);
      }
    }
    return {
      tracking: smoothedOf(e, this.refOf.get(e) ?? null) !== null,
      frameId: e.frameId,
      carriedMs,
      reference: this.outRef,
      placements: this.outPlacements,
    };
  }

  /** Copies a pose event's view (§7.4) into what `update()` returns. */
  private showView(v: View): void {
    this.outRef = v.ref;
    const out = this.outPlacements;
    out.length = v.n;
    for (let i = 0; i < v.n; i++) {
      // `!`: i < n ≤ MAX_BOARDS, the length of both matrix lists
      out[i] = v.has[i] ? this.outM[i]!.copy(v.m[i]!) : null;
    }
  }

  /**
   * The reference board of a new pose event (§7.4). `'first'`: 0.
   * `'most-tags'`: the reference so far while it is tracked, unless another
   * board has had more tags (`pose.usedTagIds`) for SWITCH_FRAMES events in
   * a row; when it isn't tracked, the tracked board with the most tags (the
   * first on a tie); while none is, the old one.
   */
  private chooseRef(e: PoseEvent): number | null {
    if (this.refMode === 'first') return 0;
    const n = boardCount(e);
    let ref = this.ref !== null && this.ref < n ? this.ref : null;
    if (ref !== null && smoothedOf(e, ref) === null) ref = null;
    let best = -1;
    let bestTags = -1;
    for (let i = 0; i < n; i++) {
      if (i === ref || smoothedOf(e, i) === null) continue;
      const tags = tagsOf(e, i);
      if (tags > bestTags) {
        best = i;
        bestTags = tags;
      }
    }
    if (ref === null) {
      this.challenged = 0;
      return best >= 0 ? best : this.ref;
    }
    if (best >= 0 && bestTags > tagsOf(e, ref)) {
      if (++this.challenged >= SWITCH_FRAMES) {
        this.challenged = 0;
        return best;
      }
    } else {
      this.challenged = 0;
    }
    return ref;
  }

  /**
   * Feeds the event's raw poses to the placements (§7.4): each tracked board
   * seen in the same frame as the tracked reference gives
   * `referenceFromBoard = referenceFromCamera · boardFromCamera⁻¹` (mm). A
   * board that isn't tracked, or all of them while the reference isn't,
   * starts afresh.
   */
  private place(e: PoseEvent, ref: number | null): void {
    const n = boardCount(e);
    while (this.placed.length < n) this.placed.push(new Placement());
    const refRaw = ref !== null && smoothedOf(e, ref) ? rawOf(e, ref) : null;
    for (let i = 0; i < this.placed.length; i++) {
      const p = this.placed[i]!; // `!`: i < length
      if (i === ref) continue;
      if (ref === null || i >= n || !smoothedOf(e, ref) || !smoothedOf(e, i)) {
        p.n = p.jumps = 0;
        continue;
      }
      const raw = rawOf(e, i);
      if (!refRaw || !raw) continue;
      TMP_M.fromArray(raw.boardFromCamera).invert();
      p.add(TMP_M.premultiply(TMP_M2.fromArray(refRaw.boardFromCamera)));
    }
  }

  /** Writes the event's reference and placements (metres) into a view. */
  private writeView(v: View, e: PoseEvent, ref: number | null): void {
    const n = Math.min(boardCount(e), MAX_BOARDS);
    v.ref = ref;
    v.n = n;
    const refTracked = ref !== null && smoothedOf(e, ref) !== null;
    for (let i = 0; i < n; i++) {
      const m = v.m[i]!; // `!`: i < MAX_BOARDS
      const p = this.placed[i];
      let has = refTracked && smoothedOf(e, i) !== null;
      if (i === ref) m.identity();
      else if (has && p && p.n > 0) {
        m.compose(TMP_V.copy(p.p).multiplyScalar(mmToM), p.q, ONE);
      } else has = false;
      v.has[i] = has ? 1 : 0;
    }
  }

  /**
   * A new pose event: remember its pose for extrapolation and, unless live, put
   * the camera there. A frame without a raw pose (raw mode, still tracking)
   * gets the last raw poses extrapolated to its time: the hold pose lags
   * behind the frame on screen, which made content jump during fast moves.
   * So does a raw pose taken for a spike (`isJump`). An event queued before
   * the motion ended (`resetMotion`) gets its own pose and nothing else.
   */
  private applyPose(e: PoseEvent): void {
    // the reference board's poses (§7.4): its frame is the world
    const ref = this.refOf.get(e) ?? null;
    const pose = rawOf(e, ref);
    const smoothed = smoothedOf(e, ref);
    const m = this.poseKind === 'smoothed' ? smoothed : (pose?.boardFromCamera ?? null);
    if (this.stale.has(e)) {
      const own = m ?? smoothed;
      if (own) setPose(this.camera, own);
      this.carriedMs = pose ? 0 : Infinity;
      return;
    }
    const t = this.motionOf.get(e) ?? e.timestampMs; // every event went through onPose
    let own = false;
    // a quick turn changes speed by more than the gate allows from one frame to the
    // next: a pose from enough tags is taken as it is (DEVICE-TESTS.md 2026-11-13)
    const trusted = this.poseKind === 'raw' && trustedPose({ pose, detections: e.detections });
    if (m && (this.poseKind === 'smoothed' || !this.isJump(t, m, trusted))) {
      this.addSample(t, e.timestampMs, m);
      if (this.mode !== 'live') setPose(this.camera, m);
      // smoothed mode: the filter holds its output for a frame without a pose and for
      // one whose pose jumped; a held output is further from the pose than the gate
      own = pose !== null && (this.poseKind === 'raw' || isNear(m, pose.boardFromCamera));
    } else if (smoothed) {
      // nothing to extrapolate from (e.g. built during a loss hold): the hold pose
      if (!this.samples.length) setPose(this.camera, smoothed);
      else if (this.mode !== 'live') this.applyExtrapolated(t);
    }
    if (own) this.lastOwnMs = t;
    // NaN (no frame with its own pose in this motion) compares false: Infinity
    this.carriedMs = own ? 0 : t - this.lastOwnMs >= 0 ? t - this.lastOwnMs : Infinity;
  }

  /** Remember a pose (metres) at `t` on the motion clock, of the frame stamped `shown`, for extrapolation. */
  private addSample(t: number, shown: number, m: Mat4): void {
    const s = this.samples.length === 2 ? this.samples.shift()! : null; // `!`: length 2
    const sample = s ?? { t: 0, shown: 0, p: new Vector3(), q: new Quaternion() };
    sample.t = t;
    sample.shown = shown;
    TMP_M.fromArray(m);
    sample.p.setFromMatrixPosition(TMP_M).multiplyScalar(mmToM);
    sample.q.setFromRotationMatrix(TMP_M);
    const last = this.samples[this.samples.length - 1];
    if (last && (t <= last.t || t - last.t > MAX_GAP_MS)) this.samples.length = 0; // gap or restart
    this.samples.push(sample);
  }

  /**
   * Raw mode: is `m` (at `t` on the motion clock) a spike? True if it is more than JUMP_M
   * or JUMP_RAD from the last two poses extrapolated to `t`, unless it is the
   * JUMP_FRAMES-th such pose in a row: then the motion restarts there. Until a
   * pose has matched the prediction, the velocity may come from a bad first or
   * second pose (nothing to compare them with): a pose near the last one is
   * taken, and one near only the one before drops the last from the velocity.
   * False where the prediction doesn't reach: without a velocity (one pose),
   * or `t` beyond what `predict` extrapolates (MAX_EXTRAPOLATE_MS, 3
   * intervals), as after a dropout during fast motion. And false for a
   * `trusted` pose (`trustedPose`). One that is off the prediction leaves the
   * velocity unconfirmed again: the poses after it are held against the last
   * two poses as well, as after a first or second pose.
   */
  private isJump(t: number, m: Mat4, trusted: boolean): boolean {
    const [s0, s1] = this.samples;
    if (!s0 || !s1 || !(t > s1.t && t - s1.t <= Math.min(MAX_EXTRAPOLATE_MS, 3 * (s1.t - s0.t)))) {
      // after spikes the motion restarts here
      if (this.jumps > 0) this.samples.length = 0;
      this.jumps = 0;
      this.checked = false;
      return false;
    }
    this.predict(t, PRED_P, PRED_Q);
    TMP_M.fromArray(m);
    RAW_P.setFromMatrixPosition(TMP_M).multiplyScalar(mmToM);
    RAW_Q.setFromRotationMatrix(TMP_M);
    const predicted = near(PRED_P, PRED_Q);
    if (predicted) {
      this.checked = true;
      this.jumps = 0;
      return false;
    }
    const nearLast = near(s1.p, s1.q);
    const nearBefore = near(s0.p, s0.q);
    if (trusted || (!this.checked && (nearLast || nearBefore))) {
      if (!this.checked && !nearLast && nearBefore) this.samples.pop(); // s1 was the spike
      // a trusted pose off the prediction: the turn may be real or the pose a little
      // off, so the next ones aren't judged by the velocity it leaves alone
      this.checked = false;
      this.jumps = 0;
      return false;
    }
    if (++this.jumps < JUMP_FRAMES) return true;
    this.jumps = 0;
    this.samples.length = 0;
    return false;
  }

  /** The camera at the newest pose moved forward to `target` on the motion clock (`predict`). */
  private applyExtrapolated(target: number): void {
    const cam = this.camera;
    if (!this.predict(target, cam.position, cam.quaternion)) return;
    cam.scale.set(1, 1, 1);
    cam.updateMatrix();
    cam.updateMatrixWorld();
  }

  /**
   * The newest pose moved forward at constant velocity to `target` (motion
   * clock, ms): at most MAX_EXTRAPOLATE_MS and 3 pose intervals ahead.
   * Writes `p`, `q`; false without a pose.
   */
  private predict(target: number, p: Vector3, q: Quaternion): boolean {
    const n = this.samples.length;
    const s1 = this.samples[n - 1];
    if (!s1) return false;
    p.copy(s1.p);
    q.copy(s1.q);
    const s0 = n > 1 ? this.samples[0] : undefined;
    const ahead = Math.min(Math.max(target - s1.t, 0), MAX_EXTRAPOLATE_MS);
    if (s0 && ahead > 0) {
      const k = Math.min(ahead / (s1.t - s0.t), 3);
      p.addScaledVector(TMP_V.subVectors(s1.p, s0.p), k);
      // rotation: q1 · (q0⁻¹ q1)^k
      TMP_Q.copy(s0.q).invert().multiply(s1.q);
      if (TMP_Q.w < 0) TMP_Q.set(-TMP_Q.x, -TMP_Q.y, -TMP_Q.z, -TMP_Q.w);
      const angle = 2 * Math.acos(Math.min(1, TMP_Q.w));
      if (angle > 1e-9) {
        TMP_V.set(TMP_Q.x, TMP_Q.y, TMP_Q.z).normalize();
        q.multiply(TMP_Q.setFromAxisAngle(TMP_V, angle * k));
      }
    }
    return true;
  }

  /** live: track the presentation time of the newest video frame (same clock as pose timestamps). */
  private watchVideoFrames(): void {
    const v = this.tracker.video;
    if (typeof v.requestVideoFrameCallback !== 'function') return;
    const tick = (now: number, meta: VideoFrameCallbackMetadata) => {
      this.liveFrameT = meta.expectedDisplayTime || now;
      if (this.liveTex) this.liveHandle = v.requestVideoFrameCallback(tick);
    };
    this.liveHandle = v.requestVideoFrameCallback(tick);
  }

  /** Cover-crop a background texture for a frame size before any pose arrived. */
  private fitBackground(tex: VideoTexture | null, w: number, h: number): void {
    const el = this.renderer.domElement;
    const rect = el.getBoundingClientRect();
    const cw = rect.width || el.width;
    const ch = rect.height || el.height;
    if (!tex || !w || !h || !cw || !ch) return;
    const s = Math.max(cw / w, ch / h);
    const rx = cw / (s * w);
    const ry = ch / (s * h);
    tex.repeat.set(rx, ry);
    tex.offset.set((1 - rx) / 2, (1 - ry) / 2);
  }

  /** Normalised device coordinates of a pointer position over the canvas (§7.3). */
  pointerToNdc(e: { clientX: number; clientY: number }): Vector2 {
    const r = this.renderer.domElement.getBoundingClientRect();
    return new Vector2(
      (2 * (e.clientX - r.left)) / r.width - 1,
      1 - (2 * (e.clientY - r.top)) / r.height,
    );
  }

  /** A new `Raycaster` from the camera through a pointer position, with the projection of the last `update()`. */
  raycaster(e: { clientX: number; clientY: number }): Raycaster {
    const ray = new Raycaster();
    ray.setFromCamera(this.pointerToNdc(e), this.camera);
    return ray;
  }

  /** Removes the tracker listeners and disposes the ring; clears `scene.background` if it is ours. */
  dispose(): void {
    this.tracker.removeEventListener('grab', this.onGrab);
    this.tracker.removeEventListener('pose', this.onPose);
    this.tracker.removeEventListener('state', this.onState);
    for (const s of this.ring) {
      if (this.scene.background === s.tex) this.scene.background = null;
      s.tex.dispose();
    }
    this.ring.length = 0;
    this.shown = this.pending = null;
    if (this.liveTex) {
      if (this.scene.background === this.liveTex) this.scene.background = null;
      this.liveTex.dispose();
      this.liveTex = null;
      const v = this.tracker.video;
      if (this.liveHandle !== null) v.cancelVideoFrameCallback?.(this.liveHandle);
      this.liveHandle = null;
    }
  }

  /** `grab` (synchronous, before the frame is transferred): upload into the oldest slot not on screen. */
  private readonly onGrab = (e: GrabEvent): void => {
    let slot: Slot | null = null;
    for (const s of this.ring) if (s !== this.shown && (!slot || s.seq < slot.seq)) slot = s;
    if (!slot) return; // disposed
    slot.frameId = e.frameId;
    slot.seq = ++this.seq;
    slot.pose = null;
    slot.tex.setFrame(this.useVideo || !e.frame ? e.video : e.frame);
    this.renderer.initTexture(slot.tex);
  };

  /** `pose`: remember it with its frame's texture; frames no longer in the ring are skipped. */
  private readonly onPose = (e: PoseEvent): void => {
    // a loss, a tracker restart or a new orientation (the tracker resets its
    // filter) ends the motion the samples describe, even if `update()` never
    // applies this event. So does a change of the reference board (§7.4): the
    // samples are poses in the old one's frame
    const before = this.ref;
    const ref = this.chooseRef(e);
    this.ref = ref;
    this.refOf.set(e, ref);
    const k = this.lastK;
    if (
      (before !== null && ref !== before) ||
      (!smoothedOf(e, ref) && !rawOf(e, ref)) ||
      e.frameId < this.lastFrameId ||
      (k && (k.width !== e.intrinsics.width || k.height !== e.intrinsics.height))
    ) {
      this.resetMotion();
    }
    this.lastFrameId = e.frameId;
    this.lastK = e.intrinsics;
    // the motion clock: the capture interval the tracker timed the frame's motion
    // over; without one, the timestamps'. A step that isn't forward (a clock
    // running backwards) ends the motion: nothing is carried on across it
    const given = e.stats.shutter.dtMs;
    const step = given ?? e.timestampMs - this.lastStampMs;
    this.lastStampMs = e.timestampMs;
    if (step > 0) {
      this.motionMs += step;
    } else {
      this.resetMotion();
      this.motionMs += 2 * MAX_GAP_MS;
    }
    this.motionOf.set(e, this.motionMs);
    this.place(e, ref);
    if (!this.ring.length) {
      this.pending = e;
      this.writeView(this.pendingView, e, ref);
      return;
    }
    let slot: Slot | null = null;
    for (const s of this.ring) {
      if (s.frameId === e.frameId && s.seq > 0 && (!slot || s.seq > slot.seq)) slot = s;
    }
    if (slot) {
      slot.pose = e;
      this.writeView(slot.view, e, ref);
    }
  };

  /** `state`: a stop, pause or restart ends the motion too (frame IDs keep counting across them). */
  private readonly onState = (): void => this.resetMotion();

  /**
   * Ends the motion: no velocity, and pose events queued before don't start
   * one again. The placements start afresh too (after a change of reference
   * they are relative to another board).
   */
  private resetMotion(): void {
    for (const p of this.placed) p.n = p.jumps = 0;
    this.samples.length = 0;
    this.jumps = 0;
    this.checked = false;
    this.lastOwnMs = NaN;
    if (this.pending) this.stale.add(this.pending);
    for (const s of this.ring) if (s.pose) this.stale.add(s.pose);
  }

  private checkParent(): void {
    const p = this.camera.parent;
    if (!p) return;
    p.updateWorldMatrix(true, false);
    if (!p.matrixWorld.equals(IDENTITY)) {
      throw new Error("matar/three: the camera's parent must have an identity world transform");
    }
  }
}

const TMP_M = new Matrix4();
const TMP_M2 = new Matrix4();
const ONE = new Vector3(1, 1, 1);
const TMP_V = new Vector3();
const TMP_Q = new Quaternion();
const RAW_P = new Vector3();
const RAW_Q = new Quaternion();
const PRED_P = new Vector3();
const PRED_Q = new Quaternion();

/** Are two poses (`boardFromCamera`, mm) within JUMP_M and JUMP_RAD of each other? Uses RAW_P/Q and PRED_P/Q. */
function isNear(a: Mat4, b: Mat4): boolean {
  TMP_M.fromArray(a);
  RAW_P.setFromMatrixPosition(TMP_M).multiplyScalar(mmToM);
  RAW_Q.setFromRotationMatrix(TMP_M);
  TMP_M.fromArray(b);
  PRED_P.setFromMatrixPosition(TMP_M).multiplyScalar(mmToM);
  PRED_Q.setFromRotationMatrix(TMP_M);
  return near(PRED_P, PRED_Q);
}

/** Raw mode: is the pose in RAW_P, RAW_Q within JUMP_M and JUMP_RAD of `p`, `q`? */
function near(p: Vector3, q: Quaternion): boolean {
  return RAW_P.distanceTo(p) <= JUMP_M && RAW_Q.angleTo(q) <= JUMP_RAD;
}

/** `boardFromCamera` (GL, mm, column-major) → camera position/quaternion/scale in metres. */
function setPose(cam: PerspectiveCamera, boardFromCamera: Mat4): void {
  const m = cam.matrix.fromArray(boardFromCamera);
  const el = m.elements; // column-major: translation in 12, 13, 14
  el[12] *= mmToM;
  el[13] *= mmToM;
  el[14] *= mmToM;
  m.decompose(cam.position, cam.quaternion, cam.scale);
  cam.updateMatrixWorld();
}

/** Number of boards in a pose event (an event without `boards`, from an older tracker: 1). */
function boardCount(e: PoseEvent): number {
  return e.boards ? e.boards.length : 1;
}

/** Board `i`'s raw pose in a pose event; null for no board. */
function rawOf(e: PoseEvent, i: number | null): BoardPose | null {
  if (i === null) return null;
  return e.boards ? (e.boards[i]?.pose ?? null) : i === 0 ? e.pose : null;
}

/** Board `i`'s smoothed `boardFromCamera` in a pose event; null for no board. */
function smoothedOf(e: PoseEvent, i: number | null): Mat4 | null {
  if (i === null) return null;
  return e.boards ? (e.boards[i]?.smoothed ?? null) : i === 0 ? e.smoothed : null;
}

/** How many tags board `i`'s raw pose was fitted to (0 without one). */
function tagsOf(e: PoseEvent, i: number): number {
  return rawOf(e, i)?.usedTagIds.length ?? 0;
}
