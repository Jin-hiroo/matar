/**
 * matar demo (TASKS.md C4): print the test board, start the camera, see axes
 * and a 50 mm cube on the printed board, read the debug HUD (the fields
 * DEVICE-TESTS.md asks for).
 *
 * URL flags: `?inline` (no worker), `?debug` (frame index + gray thumbnail,
 * `window.__matar` for the e2e test), `?bg=frame` (default: the analysed frame
 * behind the content, uploaded from the `VideoFrame`), `?bg=video` (the same,
 * uploaded from the `<video>`), `?bg=live` (the newest camera frame with an
 * extrapolated pose: lower latency), `?pose=smoothed` (One Euro output instead
 * of each frame's own pose), `?fov=85` (the long-side field of view to start
 * from instead of the 68° prior; the report's `fit` line suggests one),
 * `?edgeGamma=2.6` (`detector.edgeGamma`), `?centre=-2,19` (the lens centre,
 * px from the image centre, set on the saved calibration), `?outline` (each
 * tag's outline drawn on the paper with the pose, like the cube: it stays on
 * the printed squares unless the picture and the pose disagree), `?rs=0`
 * (`rollingShutter: false`: poses from the corners as detected, to compare),
 * `?clip` (a **Clip** button that saves 10 s of the camera picture as a video
 * file), `?bright=1.5` (the default: the camera picture drawn brighter,
 * three.js `scene.backgroundIntensity`, a factor on its linear light, so 1.5
 * lifts a mid-gray by about a fifth and paper white clips first; `?bright=1`
 * draws it as the camera gives it; what the tracker analyses is unchanged),
 * `?flash=0` (with a capped exposure: show the flash of the first short
 * exposure instead of drawing those frames as bright as the automatic ones,
 * demo/flash.ts; not with `bg=live`), `?fresh` (forget the saved
 * calibration).
 *
 * Tracking settings (demo/settings.ts): `?roi` (search predicted tag edges,
 * module worker only), `?quickpan` (recover from blurred outlines, module
 * worker only; `?quickpan=20` sets a 20 ms deadline), `?gyro` (carry through
 * brief losses; `?gyro=120` sets `motion.maxCarryMs`), `?gravity` (resolve
 * ties on a flat, face-up mat), each turned off with `=0`; `?exposure=4`
 * (`camera.maxExposureMs`: a shorter exposure against motion blur, ms, where
 * the camera allows it, the ISO following the light so the picture stays as
 * bright as the automatic one; `?exposure=auto` leaves it to the camera);
 * `?carry=150` (the hold: the cube stays visible this long after the last
 * frame with a pose of its own, ms; a frame without one is drawn with the
 * last poses carried on, which strays as the phone speeds up). **Defaults**,
 * from Android device test 2: ROI, gyro and gravity on, quick pan off,
 * exposure capped at 4 ms, 150 ms hold; `?fast` is the same set. `?plain`
 * starts from every switch off, the automatic exposure and an 80 ms hold
 * (the demo as it was, to compare); explicit flags go on top of either.
 *
 * The **Settings** button opens a panel (demo/panel.ts) that changes these
 * and `?debug`/`?outline` while the demo runs, keeping the URL in step: the
 * hold and the outline at once, the rest by stopping the tracker and making
 * a new one (the camera reopened the way Start opened it), from the focal
 * length it had measured; the panel says what is pending meanwhile. The
 * history line and the recording note each change.
 *
 * The focal length the tracker measures is saved in `localStorage` with the
 * camera's label; the next Start opens that camera and begins from it
 * (`TrackerOptions.intrinsics`), unless `?fov=` or `?fresh` is given. After
 * Start, **Mode** switches between `frame` and `live` without a reload,
 * **Copy report** copies the last 5 s of timings (demo/report.ts), and
 * **Save recording** saves the last 60 s frame by frame as a JSON file
 * (demo/record.ts: tag corners, poses, the phone's turn rate, the settings;
 * no image), for tests/replay. Start asks for the motion sensor where the
 * browser wants a permission for it (iOS).
 */
import {
  AxesHelper,
  BoxGeometry,
  BufferGeometry,
  DoubleSide,
  EdgesGeometry,
  Float32BufferAttribute,
  Group,
  LineBasicMaterial,
  LineSegments,
  Mesh,
  MeshBasicMaterial,
  MeshNormalMaterial,
  PerspectiveCamera,
  Scene,
  WebGLRenderer,
} from 'three';
import { boardSvg, boardTagCornersMm } from '../src/board/index.js';
import { FOCAL_DEFAULTS } from '../src/pose/focal.js';
import { MatarThree, mmToM } from '../src/three/index.js';
import { createTracker } from '../src/tracker/index.js';
import type {
  CameraExposure,
  CameraIntrinsics,
  IntrinsicsEvent,
  PoseEvent,
  Tracker,
  TrackerErrorEvent,
} from '../src/types.js';
import { DEMO_ORIGIN_MM, DEMO_PAGE_MM, demoBoard } from './board.js';
import {
  clipType,
  fileStamp,
  recordClip,
  Recorder,
  saveBlob,
  type RecordingContext,
} from './record.js';
import { FlashGuard } from './flash.js';
import { SettingsPanel, type PanelState } from './panel.js';
import { Report, type ReportContext } from './report.js';
import {
  holdEntry,
  intrinsicsCamera,
  needsRestartFrom,
  nextIntrinsics,
  otherCamera,
  pendingText,
  type RunningTracker,
} from './restart.js';
import {
  changeText,
  flagsText,
  parseSettings,
  presetMatching,
  writeSettings,
  type DemoSettings,
  type PresetName,
} from './settings.js';

const params = new URLSearchParams(location.search);
/** `?debug`; the settings panel can switch it (the tracker is made again) */
let debug = params.has('debug');
const inline = params.has('inline');
let bg = params.get('bg') ?? 'frame';
const poseKind = params.get('pose') === 'smoothed' ? 'smoothed' : 'raw';
/** `?fov=`: the long-side field of view to start from, degrees (default: the library's 68° prior) */
const fovDeg = Number(params.get('fov'));
/** `?edgeGamma=`: `detector.edgeGamma`, the camera tone curve the detector assumes at tag edges */
const edgeGamma = Number(params.get('edgeGamma'));
/** `?rs=0`: no rolling-shutter correction (`rollingShutter: false`) */
const rollingShutter = params.get('rs') !== '0';
/**
 * The tracking switches, the exposure cap and the hold (demo/settings.ts):
 * the recommended preset unless `?plain`, explicit flags on top. The panel
 * changes them; these are the ones asked for (in the URL and the history).
 * A change that needs a new tracker waits a moment (or for a clip), so the
 * running tracker's own are on its `Session` (`runningSettings()`): the
 * recording, the HUD and the report describe those.
 */
const parsed = parseSettings(params);
let settings: DemoSettings = parsed.settings;
let preset: PresetName = parsed.preset;
/** the hold drawn with: follows the slider while it moves, `settings.carryMs` once released */
let holdMs = settings.carryMs;
/**
 * `?centre=dx,dy`: the lens centre to start from, px from the image centre
 * (+ = right, down), set on the saved calibration (the frame size comes from
 * it); without it the saved one starts from the image centre
 */
const centreOffset = parseCentre(params.get('centre'));
/** `?outline`: draw the tags' outlines on the paper; the panel switches it */
let outline = params.has('outline');
/**
 * `bg=live`: the camera is always carried on to the newest video frame, which
 * is usually this far ahead of the newest pose (33 ms, 67 ms 90th percentile,
 * DEVICE-TESTS.md 2026-10-21), so `carriedMs` there starts from about this, ms
 */
const LIVE_LEAD_MS = 70;
/**
 * `?bright=`: `scene.backgroundIntensity`, how much brighter the camera
 * picture is drawn (a factor on linear light; `?bright=1`: as the camera
 * gives it; default 1.5).
 * Display only: the automatic exposure of a mostly white sheet looks dim on a
 * phone, and a brighter exposure would mean more noise for the tracker.
 */
const brightParam = Number(params.get('bright'));
/** what the picture is drawn at without `?bright=` (the Android test phone, DEVICE-TESTS.md 2026-12-08) */
const DEFAULT_BRIGHT = 1.5;
const backgroundIntensity = brightParam > 0 && brightParam <= 4 ? brightParam : DEFAULT_BRIGHT;
/** `?flash=0`: don't keep the first short exposure's flash off the screen (demo/flash.ts) */
const flashGuardOn = params.get('flash') !== '0';
/** `?clip`: offer the Clip button (a camera clip saved to a file) */
const clipFlag = params.has('clip');
/** how long a clip is, ms */
const CLIP_MS = 10_000;
/** the camera's exposure is read for the recording this often, ms */
const EXPOSURE_READ_MS = 1000;
/** grab-time screen angles kept for poses still to come (a few frames are in flight at most) */
const GRAB_ANGLES_KEPT = 32;
/** a settings change that needs a new tracker waits this long for the next one, ms (one restart for a quick series) */
const RESTART_DEBOUNCE_MS = 300;
/** what became of it (the newest pose event's `stats.camera.exposure`), for the report */
let exposureStats: CameraExposure | null = null;

/**
 * A self-calibration saved in `localStorage`: the camera it was measured on
 * (its label: deviceIds can change between page loads) and the result.
 */
interface SavedCalibration {
  label: string;
  intrinsics: CameraIntrinsics;
}
const SAVED_KEY = 'matar-demo-calibration';
if (params.has('fresh')) forgetCalibration();
const saved = fovDeg || params.has('fresh') ? null : loadCalibration();
/** where the focal length came from, for the report */
let calibrationNote = 'nothing saved used';
/** when the first frame the self-calibration could use arrived (≥ 6 tags at ≥ 20° tilt), performance.now() ms */
let firstUsableMs: number | null = null;
/** how long after it the first estimate came, once it has */
let firstEstimateNote = '';
/**
 * For the report's `history` line: camera, focal-length, exposure and
 * settings changes, ms after the first analysed frame (`historyT0`,
 * performance.now() ms).
 */
const timeline: { at: number; text: string }[] = [];
let historyT0: number | null = null;

const board = demoBoard();
const hud = document.getElementById('hud') as HTMLPreElement;
const thumb = document.getElementById('thumb') as HTMLCanvasElement;
const modeButton = document.getElementById('mode') as HTMLButtonElement;
const copyButton = document.getElementById('copy') as HTMLButtonElement;
const saveButton = document.getElementById('save') as HTMLButtonElement;
const clipButton = document.getElementById('clip') as HTMLButtonElement;
const recorder = new Recorder(board);
const reportBox = document.getElementById('report') as HTMLTextAreaElement;

/** What the e2e test reads (debug only). */
interface DebugState {
  events: {
    frameId: number;
    t: number;
    index: number | null;
    tags: number;
    pose: number[] | null;
    worker: string;
    w: number;
    h: number;
    fx: number;
    cx: number;
    cy: number;
  }[];
  errors: string[];
  states: string[];
}
const dbg: DebugState = { events: [], errors: [], states: [] };
if (debug) (window as unknown as { __matar: DebugState }).__matar = dbg;

/**
 * One tracker and what hangs on it. A settings change that the tracker takes
 * as an option stops it and makes a new one (`restart`, the camera reopened
 * the way Start opened it): the renderer, the scene, the report and the
 * recorder stay.
 */
interface Session extends RunningTracker {
  tracker: Tracker;
  ar: MatarThree;
  /** the preset its settings were chosen from (for "custom from …") */
  preset: PresetName;
  /** made again for a settings change (not the one Start made) */
  restarted: boolean;
  /** added to this tracker's frame IDs (they start at 1 again) in the recording and the debug events */
  idBase: number;
  /** the newest frame ID this tracker grabbed */
  lastId: number;
  /** frame times of the last poses, to age the one on screen */
  frameT: Map<number, number>;
  /** the first short exposure's flash, kept off the screen: a factor on each frame's picture */
  flashFactor: Map<number, number>;
  /** resolves once `start()` has returned (or failed) */
  started: Promise<void>;
  remakeAr(): void;
  dispose(): void;
}
/** the running tracker; null before Start and while one is made again */
let session: Session | null = null;
/**
 * The hook `start` leaves for a settings change: `true` makes the tracker
 * again after RESTART_DEBOUNCE_MS (or once a clip is saved), `false` drops a
 * restart still waiting (the settings are back to the running tracker's).
 */
let scheduleRestart: ((restart: boolean) => void) | null = null;
/**
 * The next restart starts from the prior: the running tracker opened
 * another camera than the one its carried focal length was measured on.
 */
let restartFresh = false;

/** Does the running tracker have to be made again (the settings asked for, or another camera)? */
function restartWanted(running: Session): boolean {
  return restartFresh || needsRestartFrom(running, { settings, debug });
}

/** The settings the running tracker was made with, and the hold now (it applies at once). */
function runningSettings(): DemoSettings {
  return session ? holdEntry(session.settings, settings.carryMs) : settings;
}

const panel = new SettingsPanel(
  document.getElementById('settings') as HTMLElement,
  document.getElementById('settings-button') as HTMLButtonElement,
  document.getElementById('bar') as HTMLElement,
  { preset, settings, debug, outline },
  onPanelChange,
  !inline,
);

document.getElementById('print')!.addEventListener('click', printBoard); // `!`: in index.html
document.getElementById('start')!.addEventListener('click', () => void start(), { once: true });

function printBoard(): void {
  const svg = boardSvg(board, {
    pageMm: DEMO_PAGE_MM,
    originMm: DEMO_ORIGIN_MM,
    title: 'matar demo board',
  });
  const w = window.open('', '_blank');
  if (!w) return;
  w.document.write(
    `<!doctype html><title>matar demo board</title><style>@page{size:A4;margin:0}html,body{margin:0}svg{display:block}</style>${svg}`,
  );
  w.document.close();
  w.focus();
  w.print();
}

/**
 * The panel changed something. The hold applies at once (also while its
 * slider moves); the outline is shown or hidden; anything the tracker takes
 * as an option makes it again (after RESTART_DEBOUNCE_MS, once for a quick
 * series). The URL follows (a copied link gives the same settings), and the
 * history and the recording note each change.
 */
function onPanelChange(next: PanelState, live: boolean): void {
  holdMs = next.settings.carryMs;
  if (live) return;
  // the history notes each change from what was asked for before
  const changed = [
    changeText(settings, next.settings),
    next.debug !== debug && `debug ${next.debug ? 'on' : 'off'}`,
    next.outline !== outline && `outline ${next.outline ? 'on' : 'off'}`,
  ]
    .filter(Boolean)
    .join(', ');
  const holdChanged = next.settings.carryMs !== settings.carryMs;
  settings = { ...next.settings };
  preset = next.preset;
  if (next.outline !== outline) {
    outline = next.outline;
    showOutline?.(outline);
  }
  if (next.debug !== debug) {
    debug = next.debug;
    if (debug) (window as unknown as { __matar: DebugState }).__matar = dbg;
    else thumb.style.display = 'none';
  }
  writeSettings(params, preset, settings);
  for (const [key, on] of [
    ['debug', debug],
    ['outline', outline],
  ] as const) {
    if (on && !params.has(key)) params.set(key, '');
    if (!on) params.delete(key);
  }
  const query = params.toString();
  history.replaceState(null, '', `${location.pathname}${query ? `?${query}` : ''}`);
  const running = session;
  if (!scheduleRestart || !running) return; // before Start: it starts with these
  if (changed) logEvent(`settings ${changed}`);
  if (holdChanged) {
    // the hold applies now; a switch changed with it applies only with the next tracker
    recorder.addSettings({
      ...holdEntry(running.settings, settings.carryMs),
      at: performance.now(),
      fromId: running.idBase + running.lastId + 1,
      restart: false,
      debug: running.debug,
    });
  }
  // compared with the running tracker: a switch turned off and on again needs no restart
  scheduleRestart(restartWanted(running));
}

/** set by `start`: shows or hides the tag outlines */
let showOutline: ((on: boolean) => void) | null = null;

async function start(): Promise<void> {
  recorder.askMotion(); // first: iOS asks for the motion sensor only inside the tap
  // the saved camera's deviceId now; labels are listed before getUserMedia only
  // while camera permission is granted, which a one-time grant isn't on the
  // next load: then ask for it with a brief open of the back camera and look again
  let found = saved ? await deviceIdFor(saved.label) : null;
  let asked = false;
  if (saved && found?.labelled === false) {
    asked = await askCameraPermission();
    if (asked) found = await deviceIdFor(saved.label);
  }
  const deviceId = found?.deviceId ?? null;
  const restore =
    saved && deviceId
      ? { intrinsics: withCentre(saved.intrinsics, centreOffset), camera: { deviceId } }
      : null;
  const signed = (v: number) => `${v >= 0 ? '+' : '−'}${Math.abs(v)}`;
  const centreNote = !centreOffset
    ? params.has('centre')
      ? `; ?centre=${params.get('centre')} not used: give it as dx,dy px`
      : ''
    : restore
      ? `; lens centre x ${signed(centreOffset[0])}, y ${signed(centreOffset[1])} px from the image centre (?centre=)`
      : '; ?centre= not used: it needs a saved calibration for the frame size';
  // kept when a measurement is saved: why this run started where it did
  const startNote =
    (saved
      ? restore
        ? `started from the one saved for ${saved.label} (${saved.intrinsics.fx.toFixed(1)} px${asked ? ', camera names listed after a permission prompt' : ''})`
        : `the one saved for ${saved.label} not used: ${found?.labelled === false ? 'no camera names listed before Start' : 'no camera of that name listed before Start'}`
      : `nothing saved used${params.has('fresh') ? ' (?fresh)' : fovDeg ? ' (?fov=)' : ''}`) +
    centreNote;
  calibrationNote = startNote;

  const renderer = new WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  document.getElementById('view')!.appendChild(renderer.domElement); // `!`: in index.html
  const scene = new Scene();
  scene.backgroundIntensity = backgroundIntensity;
  const camera = new PerspectiveCamera(50, 1, 0.01, 10);
  const report = new Report(board);

  // content in board coordinates, metres: axes on the origin cross, a 50 mm cube on the paper
  const content = new Group();
  content.add(new AxesHelper(60 * mmToM));
  const cube = new BoxGeometry(50 * mmToM, 50 * mmToM, 50 * mmToM);
  const box = new Mesh(cube, new MeshNormalMaterial({ transparent: true, opacity: 0.55 }));
  box.position.y = 25 * mmToM;
  const edges = new LineSegments(
    new EdgesGeometry(cube),
    new LineBasicMaterial({ color: 0xffffff }),
  );
  edges.position.y = 25 * mmToM;
  content.add(box, edges);
  let outlines: Mesh | null = null;
  showOutline = (on) => {
    if (on && !outlines) content.add((outlines = tagOutlines()));
    if (outlines) outlines.visible = on;
  };
  showOutline(outline);
  scene.add(content);

  window.addEventListener('resize', () => renderer.setSize(window.innerWidth, window.innerHeight));

  let last: PoseEvent | null = null;
  const recent: [number, number, number][] = [];
  let renderMs = 0;
  let hudAt = 0;
  let bgAgeMs: number | null = null;
  let poseAgeMs: number | null = null;
  // the newest camera frame, which the live background shows
  let cameraT: number | null = null;
  let trackId: string | null = null;
  let focalKey = '';
  let exposureReadAt = -Infinity;
  let clipping = false;
  /** a restart waits for the clip: it would stop the camera the clip records */
  let restartAfterClip = false;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;

  /** A tracker with the settings asked for now, its listeners and its MatarThree; started. */
  const openSession = (o: {
    intrinsics: CameraIntrinsics | null;
    /** the camera (label) `intrinsics` were measured on; null: none, or unknown */
    startCamera: string | null;
    deviceId?: string;
    idBase: number;
    first: boolean;
  }): Session => {
    const made = { ...settings };
    const tracker = createTracker({
      board,
      motion: {
        gyro: made.gyro,
        gravity: made.gravity,
        maxCarryMs: made.maxCarryMs ?? undefined,
      },
      worker: inline ? false : undefined,
      debug,
      ...(fovDeg > 10 && fovDeg < 170 ? { fovPriorDeg: fovDeg } : {}),
      ...(o.intrinsics ? { intrinsics: o.intrinsics } : {}),
      camera: {
        ...(o.deviceId ? { deviceId: o.deviceId } : {}),
        ...(made.exposureMs !== null ? { maxExposureMs: made.exposureMs } : {}),
      },
      detector: {
        ...(edgeGamma > 0 ? { edgeGamma } : {}),
        roi: made.roi,
        quickPan: made.quickPan,
        quickPanDeadlineMs: made.quickPanDeadlineMs ?? undefined,
      },
      rollingShutter,
    });
    // the screen angle each frame was grabbed at, as the tracker solved it (a pose arrives a frame or
    // two later, maybe after a turn: a 180° turn keeps the size and reverses the readout in the image)
    const grabAngles = new Map<number, number>();
    const flashGuard = made.exposureMs !== null && flashGuardOn ? new FlashGuard() : null;
    // time in the grab event (the synced texture upload): listeners run in order, so
    // MatarThree's goes between these two
    let grabT0 = 0;
    tracker.addEventListener('grab', (e) => {
      grabT0 = performance.now();
      s.lastId = e.frameId;
    });
    const onGrabDone = () => {
      const now = performance.now();
      report.addGrab(now - grabT0, now);
    };
    const makeAr = () => {
      tracker.removeEventListener('grab', onGrabDone);
      const made = new MatarThree({
        tracker,
        renderer,
        camera,
        scene,
        background: bg === 'live' ? 'live' : 'synced',
        textureSource: bg === 'video' ? 'video' : 'frame',
        pose: poseKind,
      });
      tracker.addEventListener('grab', onGrabDone);
      return made;
    };
    const s: Session = {
      tracker,
      ar: makeAr(),
      settings: made,
      preset,
      debug,
      startIntrinsics: o.intrinsics,
      startCamera: o.startCamera,
      focalSource: null,
      camera: null,
      restarted: !o.first,
      idBase: o.idBase,
      lastId: 0,
      frameT: new Map(),
      flashFactor: new Map(),
      started: Promise.resolve(),
      remakeAr() {
        s.ar.dispose();
        s.ar = makeAr();
      },
      dispose() {
        s.ar.dispose();
        tracker.stop();
      },
    };

    tracker.addEventListener('intrinsics', (e) => {
      const { intrinsics, source } = e as IntrinsicsEvent;
      // the worker posts a frame's pose before the estimate it led to: a restart before the
      // next pose must carry the estimate on
      s.focalSource = source;
      const label = (tracker.video.srcObject as MediaStream | null)?.getVideoTracks()[0]?.label;
      if (source !== 'estimated' || !label) return;
      if (!firstEstimateNote && firstUsableMs !== null) {
        firstEstimateNote = `; first estimate ${((performance.now() - firstUsableMs) / 1000).toFixed(1)} s after the first frame it could use`;
      }
      saveCalibration({ label, intrinsics });
      calibrationNote = `${startNote}; measured one saved for ${label}`;
    });
    const video = tracker.video;
    const onCameraFrame = (now: number, meta: VideoFrameCallbackMetadata): void => {
      if (session !== s) return; // a newer tracker has its own video
      cameraT = meta.expectedDisplayTime || now;
      report.addCameraFrame(cameraT);
      recorder.addCameraFrame(cameraT, meta.captureTime, meta.receiveTime);
      video.requestVideoFrameCallback(onCameraFrame);
    };
    if ('requestVideoFrameCallback' in video) video.requestVideoFrameCallback(onCameraFrame);
    tracker.addEventListener('grab', (e) => {
      grabAngles.set(e.frameId, window.screen.orientation?.angle ?? 0);
      for (const id of grabAngles.keys()) {
        if (grabAngles.size <= GRAB_ANGLES_KEPT) break;
        grabAngles.delete(id); // the oldest: frames dropped without a pose
      }
    });
    tracker.addEventListener('pose', (e) => {
      if (session !== s) return; // stopped for a newer tracker (stop() drops what is in flight)
      last = e;
      historyT0 ??= performance.now();
      panel.setModuleWorker(e.stats.worker === 'module');
      const track = (video.srcObject as MediaStream | null)?.getVideoTracks()[0];
      if (track && track.id !== trackId) {
        trackId = track.id;
        logEvent(`camera ${track.label || '(no label)'}`);
      }
      const exposure = e.stats.camera.exposure;
      if (made.exposureMs !== null && exposure.state !== exposureStats?.state) {
        logEvent(
          `exposure ${exposure.state}${exposure.timeMs === null ? '' : ` ${exposure.timeMs.toFixed(1)} ms`}${exposure.iso === null ? '' : ` ISO ${exposure.iso}`}${exposure.attempts > 1 ? ` (asked ${exposure.attempts} times)` : ''}`,
        );
      }
      exposureStats = exposure;
      // for the recording: what the camera reports, once a second (the automatic exposure moves too)
      const at = performance.now();
      if (track && at - exposureReadAt >= EXPOSURE_READ_MS) {
        exposureReadAt = at;
        const st = track.getSettings() as ExposureSettings;
        recorder.addExposure(
          at,
          typeof st.exposureTime === 'number' ? st.exposureTime / 10 : null,
          typeof st.iso === 'number' ? st.iso : null,
        );
      }
      // the focal length in use: the start value, then each change (also a reset)
      const fc = e.stats.focal;
      s.focalSource = fc.source;
      const cameraLabel = e.stats.camera.label;
      if (s.camera === null && cameraLabel) {
        s.camera = cameraLabel;
        if (otherCamera(s.startCamera, cameraLabel)) {
          // the lens rule's camera did not open and the default one did: the carried focal
          // length is another lens's, so the tracker is made again from the prior
          logEvent(`camera ${cameraLabel} opened, not ${s.startCamera}: made again from the prior`);
          restartFresh = true;
          scheduleRestart?.(true);
        }
      }
      if (`${fc.fx} ${fc.source}` !== focalKey) {
        focalKey = `${fc.fx} ${fc.source}`;
        logEvent(
          `f ${fc.fx.toFixed(1)} px (${fc.source}${fc.stdDevPct === null ? '' : ` ±${fc.stdDevPct.toFixed(2)} %`})`,
        );
      }
      const angleDeg = grabAngles.get(e.frameId) ?? window.screen.orientation?.angle ?? 0;
      grabAngles.delete(e.frameId);
      report.addPose(e, performance.now(), angleDeg);
      recorder.addPose(e, performance.now(), angleDeg, s.idBase);
      const m = e.pose?.boardFromCamera;
      if (
        firstUsableMs === null &&
        m &&
        e.pose!.usedTagIds.length >= FOCAL_DEFAULTS.minTags && // `!`: m is from it
        Math.acos(Math.min(1, m[9]!)) >= (FOCAL_DEFAULTS.minTiltDeg * Math.PI) / 180 // `!`: Mat4 has 16 entries
      ) {
        firstUsableMs = performance.now();
      }
      s.frameT.set(e.frameId, e.timestampMs);
      if (s.frameT.size > 16) s.frameT.delete(s.frameT.keys().next().value!); // `!`: size > 0
      if (flashGuard) {
        const cam = e.stats.camera;
        s.flashFactor.set(e.frameId, flashGuard.frame(cam.exposure, cam.brightness, e.timestampMs));
        if (s.flashFactor.size > 16) s.flashFactor.delete(s.flashFactor.keys().next().value!); // `!`: size > 0
      }
      const sm = e.smoothed;
      if (sm) {
        recent.push([sm[12]!, sm[13]!, sm[14]!]); // `!`: Mat4 has 16 entries
        if (recent.length > 30) recent.shift();
      } else recent.length = 0;
      if (debug) {
        dbg.events.push({
          frameId: e.frameId + s.idBase,
          t: e.timestampMs,
          index: e.debugFrameIndex,
          tags: e.detections.length,
          pose: e.pose ? Array.from(e.pose.boardFromCamera) : null,
          worker: e.stats.worker,
          w: e.intrinsics.width,
          h: e.intrinsics.height,
          fx: e.intrinsics.fx,
          cx: e.intrinsics.cx,
          cy: e.intrinsics.cy,
        });
        if (dbg.events.length > 2000) dbg.events.shift();
        if (e.thumbnail) drawThumb(e.thumbnail.width, e.thumbnail.height, e.thumbnail.data);
      }
    });
    tracker.addEventListener('state', () => dbg.states.push(tracker.state));
    tracker.addEventListener('error', (e) => {
      const err = e as TrackerErrorEvent;
      dbg.errors.push(`${err.code}: ${err.message}`);
      hud.textContent = `error ${err.code}: ${err.message}`;
      if (o.first && restore && tracker.state === 'starting') {
        // opening the saved camera failed (it may be gone): start without it next time
        forgetCalibration();
        hud.textContent += '\n(the saved calibration is cleared: reload and Start again)';
      }
    });
    s.started = tracker.start().catch(() => {
      // shown by the error listener
    });
    return s;
  };

  /** The panel's status line: a restart waiting, one under way, or one that failed. */
  const showRestartStatus = (): void => {
    const cur = session;
    if (!cur) return;
    const asked = { settings, debug };
    const waiting = restartTimer !== null || restartAfterClip;
    if (waiting && needsRestartFrom(cur, asked)) {
      panel.status(pendingText(cur, asked, clipping || restartAfterClip));
    } else if (waiting && restartFresh) {
      panel.status('another camera opened: restarting the tracker from the prior');
    } else if (cur.restarted && cur.tracker.state === 'starting') {
      panel.status('restarting the tracker…');
    } else if (cur.restarted && cur.tracker.state === 'error') {
      panel.status('restart failed: see the HUD');
    } else panel.status('');
  };

  /** Makes the tracker again with the settings asked for now. */
  const restartNow = (): void => {
    restartTimer = null;
    const old = session;
    if (!old) return;
    if (!restartWanted(old)) return showRestartStatus();
    if (clipping) {
      restartAfterClip = true;
      return showRestartStatus();
    }
    // reopened the way Start opened it (the saved camera, else the library's lens rule): a
    // running track's deviceId would skip the rule and the zoom it sets on iOS
    const deviceId = restore?.camera.deviceId;
    const fresh = restartFresh;
    restartFresh = false;
    const k = fresh ? null : nextIntrinsics(old, old.tracker.intrinsics, restore?.intrinsics ?? null); // prettier-ignore
    const savedCamera = restore && saved ? saved.label : null;
    const startCamera = k ? intrinsicsCamera(old, savedCamera) : null;
    const idBase = old.idBase + old.lastId;
    session = null;
    old.dispose();
    report.reset();
    last = null;
    exposureStats = null;
    hud.textContent = 'restarting the tracker with the new settings…';
    const next = openSession({ intrinsics: k, startCamera, deviceId, idBase, first: false });
    session = next;
    recorder.addSettings({
      ...next.settings,
      at: performance.now(),
      fromId: idBase + 1,
      restart: true,
      debug: next.debug,
    });
    showRestartStatus();
    void next.started.then(() => {
      if (session === next) showRestartStatus();
    });
  };
  scheduleRestart = (restart) => {
    if (restartTimer !== null) clearTimeout(restartTimer);
    restartTimer = restart ? setTimeout(restartNow, RESTART_DEBOUNCE_MS) : null;
    if (!restart) restartAfterClip = false;
    showRestartStatus();
  };

  document.getElementById('print')!.style.display = 'none'; // `!`: in index.html
  document.getElementById('start')!.style.display = 'none';
  modeButton.style.display = copyButton.style.display = saveButton.style.display = '';
  if (clipFlag) clipButton.style.display = '';
  modeButton.textContent = `Mode: ${bg}`;
  modeButton.addEventListener('click', () => {
    bg = bg === 'live' ? 'frame' : 'live';
    session?.remakeAr();
    report.reset();
    modeButton.textContent = `Mode: ${bg}`;
    params.set('bg', bg);
    history.replaceState(null, '', `?${params.toString()}`);
  });
  copyButton.addEventListener('click', () => {
    const text = report.text(reportContext(currentVideo(), last), performance.now());
    reportBox.value = text;
    const copied =
      navigator.clipboard?.writeText(text) ?? Promise.reject(new Error('no clipboard'));
    copied.then(
      () => flash(copyButton, 'Copied', 'Copy report'),
      () => {
        // no clipboard access: show it for a manual copy
        reportBox.style.display = 'block';
        reportBox.select();
      },
    );
  });
  reportBox.addEventListener('blur', () => (reportBox.style.display = 'none'));
  saveButton.addEventListener('click', () => {
    const rec = recorder.build(recordingContext(currentVideo(), last), performance.now());
    if (!(last ? last.stats.worker === 'module' : !inline)) {
      // the inline path has no ROI search or quick pan, whatever was asked
      for (const x of rec.settings ?? []) x.roi = x.quickPan = false;
    }
    saveBlob(
      `matar-recording-${fileStamp()}.json`,
      new Blob([JSON.stringify(rec)], { type: 'application/json' }),
    );
    flash(saveButton, `Saved ${rec.frames.length} frames`, 'Save recording');
  });
  clipButton.addEventListener('click', () => {
    const stream = currentVideo()?.srcObject as MediaStream | null | undefined;
    if (clipping || !stream) return;
    if (!clipType()) return flash(clipButton, 'No recorder here', 'Clip');
    clipping = true;
    const until = performance.now() + CLIP_MS;
    const countdown = setInterval(() => {
      clipButton.textContent = `Clip ${Math.max(0, (until - performance.now()) / 1000).toFixed(0)} s`;
    }, 250);
    recordClip(stream, CLIP_MS)
      .then(
        ({ blob, mime, startAt, stopAt }) => {
          const file = `matar-clip-${fileStamp()}.${mime.startsWith('video/mp4') ? 'mp4' : 'webm'}`;
          recorder.addClip({ file, mime, startAt, stopAt });
          saveBlob(file, blob);
          return 'Clip saved';
        },
        () => 'Clip failed',
      )
      .then((label) => {
        clearInterval(countdown);
        clipping = false;
        flash(clipButton, label, 'Clip');
        if (restartAfterClip) {
          restartAfterClip = false;
          if (session) scheduleRestart?.(restartWanted(session));
        }
      });
  });

  renderer.setAnimationLoop(() => {
    const cur = session;
    if (!cur) return; // being made again: the last picture stays
    const t0 = performance.now();
    const u = cur.ar.update();
    // `bg=frame`/`video` draw that frame's own picture; `live` a newer one, which
    // the factor of an older frame would get wrong
    const flash = bg === 'live' ? 1 : (cur.flashFactor.get(u.frameId) ?? 1);
    scene.backgroundIntensity = backgroundIntensity * flash;
    content.visible = u.tracking && u.carriedMs <= holdMs + (bg === 'live' ? LIVE_LEAD_MS : 0);
    renderer.render(scene, camera);
    const now = performance.now();
    renderMs += 0.1 * (now - t0 - renderMs);
    const poseT = cur.frameT.get(u.frameId);
    poseAgeMs = poseT === undefined ? null : t0 - poseT;
    bgAgeMs = bg === 'live' ? (cameraT === null ? null : t0 - cameraT) : poseAgeMs;
    report.addRender({ at: now, renderMs: now - t0, bgAgeMs, poseAgeMs });
    recorder.addRender(now, u.frameId < 0 ? u.frameId : u.frameId + cur.idBase, content.visible, camera); // prettier-ignore
    // the HUD is text layout: refresh it 5× a second, not every frame
    if (last && now - hudAt > 200) {
      hudAt = now;
      hud.textContent = hudText(last, jitterMm(recent), renderMs, bgAgeMs, poseAgeMs);
    }
  });

  recorder.addSettings({ ...settings, at: performance.now(), fromId: 1, restart: false, debug });
  const firstSession = openSession({
    intrinsics: restore?.intrinsics ?? null,
    startCamera: restore && saved ? saved.label : null,
    deviceId: restore?.camera.deviceId,
    idBase: 0,
    first: true,
  });
  session = firstSession;
  await firstSession.started;
}

/** The running tracker's video (null while one is made again). */
function currentVideo(): HTMLVideoElement | null {
  return session?.tracker.video ?? null;
}

/** Adds a `history` entry, timed from the first analysed frame (0 before it). */
function logEvent(text: string): void {
  timeline.push({ at: historyT0 === null ? 0 : performance.now() - historyT0, text });
}

/** The `history` line: the first entries and the last few, with the time of each. */
function historyText(): string {
  const shown = (h: (typeof timeline)[number]) => `${(h.at / 1000).toFixed(1)} s ${h.text}`;
  const head = 12;
  const tail = 4;
  if (timeline.length <= head + tail) return timeline.map(shown).join(' · ');
  return [
    ...timeline.slice(0, head).map(shown),
    `… ${timeline.length - head - tail} more …`,
    ...timeline.slice(-tail).map(shown),
  ].join(' · ');
}

function loadCalibration(): SavedCalibration | null {
  try {
    const v = JSON.parse(localStorage.getItem(SAVED_KEY) ?? 'null') as SavedCalibration | null;
    const k = v?.intrinsics;
    const ok =
      typeof v?.label === 'string' &&
      v.label !== '' &&
      k !== undefined &&
      [k.width, k.height, k.fx, k.fy, k.cx, k.cy].every((x) => Number.isFinite(x) && x > 0);
    return ok ? v : null;
  } catch {
    return null; // storage blocked or not JSON
  }
}

/**
 * The deviceId of the `videoinput` labelled `label` (null if none) and whether
 * any camera had a label at all (none before camera permission); null if the
 * cameras can't be listed.
 */
async function deviceIdFor(
  label: string,
): Promise<{ deviceId: string | null; labelled: boolean } | null> {
  try {
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter(
      (d) => d.kind === 'videoinput',
    );
    return {
      deviceId: cams.find((d) => d.label === label && d.deviceId)?.deviceId ?? null,
      labelled: cams.some((d) => d.label !== ''),
    };
  } catch {
    return null;
  }
}

/** Opens and closes the back camera so the browser asks for permission; true if granted. */
async function askCameraPermission(): Promise<boolean> {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
    });
    for (const t of stream.getTracks()) t.stop();
    return true;
  } catch {
    return false;
  }
}

/** `?centre=dx,dy` → [dx, dy] px (each within ±200), else null */
function parseCentre(s: string | null): [number, number] | null {
  const v = s?.split(',').map((x) => (x.trim() === '' ? NaN : Number(x)));
  return v?.length === 2 && v.every((x) => Number.isFinite(x) && Math.abs(x) <= 200)
    ? [v[0]!, v[1]!] // `!`: length 2
    : null;
}

/** `k` with its lens centre `offset` px from the image centre (the image centre if null). */
function withCentre(k: CameraIntrinsics, offset: [number, number] | null): CameraIntrinsics {
  return {
    ...k,
    cx: (k.width - 1) / 2 + (offset?.[0] ?? 0),
    cy: (k.height - 1) / 2 + (offset?.[1] ?? 0),
  };
}

function saveCalibration(c: SavedCalibration): void {
  try {
    localStorage.setItem(SAVED_KEY, JSON.stringify(c));
  } catch {
    // storage blocked or full: nothing saved
  }
}

function forgetCalibration(): void {
  try {
    localStorage.removeItem(SAVED_KEY);
  } catch {
    // storage blocked
  }
}

function jitterMm(p: [number, number, number][]): number | null {
  if (p.length < 10) return null;
  const m = [0, 1, 2].map((k) => p.reduce((a, v) => a + v[k]!, 0) / p.length); // `!`: k < 3
  const ss = p.reduce(
    (a, v) => a + (v[0] - m[0]!) ** 2 + (v[1] - m[1]!) ** 2 + (v[2] - m[2]!) ** 2,
    0,
  );
  return Math.sqrt(ss / p.length);
}

/**
 * The flags line: the running tracker's switches (as the worker kind runs
 * them) and the hold; a change still waiting for its restart is not in it.
 */
function flagsLine(worker: 'module' | 'inline'): string {
  const running = runningSettings();
  const flags = flagsText(running, worker);
  const match = presetMatching(running);
  return `${flags ? `${flags} · ` : ''}hold ${holdMs} ms${match === null ? ` (custom from ${session?.preset ?? preset})` : ` (${match})`}`;
}

function reportContext(video: HTMLVideoElement | null, last: PoseEvent | null): ReportContext {
  const s = window.screen;
  return {
    bg,
    pose: poseKind,
    query: location.search,
    flags: flagsLine(last?.stats.worker ?? (inline ? 'inline' : 'module')),
    edgeGamma: edgeGamma > 0 ? edgeGamma : null,
    rollingShutter,
    calibration: calibrationNote + firstEstimateNote,
    history: historyText(),
    device: navigator.userAgent,
    screen: `${s.width}×${s.height} css px, dpr ${window.devicePixelRatio}, ${s.orientation?.type ?? '?'}`,
    ...exposureInfo(video),
  };
}

/**
 * What a saved recording says about the session (demo/recording.ts). Its
 * `options` are those of the oldest frame in it; `settings` (from the
 * recorder) has each change after that.
 */
function recordingContext(
  video: HTMLVideoElement | null,
  last: PoseEvent | null,
): RecordingContext {
  const ctx = reportContext(video, last);
  const moduleWorker = last ? last.stats.worker === 'module' : !inline;
  const first = recorder.firstSettings() ?? runningSettings();
  return {
    page: location.pathname + location.search,
    device: ctx.device,
    screen: ctx.screen,
    options: {
      bg,
      pose: poseKind,
      rollingShutter,
      fovDeg: fovDeg > 10 && fovDeg < 170 ? fovDeg : null,
      exposureMs: first.exposureMs,
      edgeGamma: edgeGamma > 0 ? edgeGamma : null,
      inline,
      roi: moduleWorker && first.roi,
      quickPan: moduleWorker && first.quickPan,
      quickPanDeadlineMs: moduleWorker ? (first.quickPanDeadlineMs ?? undefined) : undefined,
      gyro: first.gyro,
      gravity: first.gravity,
      maxCarryMs: first.maxCarryMs ?? undefined,
      carryMs: first.carryMs,
    },
    camera: {
      label: last?.stats.camera.label ?? '',
      lens: last?.stats.camera.lens ?? 'unknown',
      exposure: ctx.exposure,
      exposureMs: ctx.exposureMs,
    },
    calibration: ctx.calibration,
    history: ctx.history,
  };
}

/** Image Capture fields of the camera track (not in TypeScript's DOM types); `exposureTime` is in 100 µs units. */
interface ExposureSettings {
  frameRate?: number;
  exposureMode?: string;
  exposureTime?: number;
  iso?: number;
  focusMode?: string;
  focusDistance?: number;
  zoom?: number;
  resizeMode?: string;
}
interface ExposureCapabilities {
  exposureMode?: string[];
  exposureTime?: { min?: number; max?: number };
  iso?: { min?: number; max?: number };
}

const EXPOSURE_STATES: Record<CameraExposure['state'], string> = {
  off: '',
  pending: 'waiting for the camera to settle or confirm',
  unsupported: 'no manual exposure with ISO control here',
  auto: 'the automatic exposure was already that short',
  short: 'set',
  long: 'too dark for it at the highest ISO: set longer, as bright as the automatic one',
  refused: 'refused or not applied: back to automatic',
};

/** What became of `?exposure=` (`camera.maxExposureMs`), for the report. */
function exposureNote(): string {
  const capMs = runningSettings().exposureMs;
  if (capMs === null) return '';
  return `; ?exposure=${capMs} (camera.maxExposureMs): ${exposureStats ? EXPOSURE_STATES[exposureStats.state] || exposureStats.state : 'no pose event yet'}`;
}

/** What the browser says about the exposure: the current values and what could be set. */
function exposureInfo(
  video: HTMLVideoElement | null,
): Pick<ReportContext, 'exposure' | 'exposureMs'> {
  const track = (video?.srcObject as MediaStream | null)?.getVideoTracks()[0];
  if (!track) return { exposure: '-', exposureMs: null };
  const st = track.getSettings() as ExposureSettings;
  let caps: ExposureCapabilities = {};
  try {
    caps = (track.getCapabilities?.() ?? {}) as ExposureCapabilities;
  } catch {
    // not implemented: nothing settable
  }
  const exposureMs = typeof st.exposureTime === 'number' ? st.exposureTime / 10 : null;
  const now = [
    exposureMs === null ? 'time not reported' : `${exposureMs.toFixed(1)} ms`,
    st.exposureMode ?? null,
    st.iso === undefined ? null : `ISO ${st.iso}`,
    st.frameRate === undefined ? null : `${st.frameRate.toFixed(0)} fps`,
    st.focusMode ? `focus ${st.focusMode}` : null,
    st.focusDistance === undefined ? null : `focus distance ${st.focusDistance}`,
    st.zoom === undefined ? null : `zoom ${st.zoom}`,
    st.resizeMode ? `resize ${st.resizeMode}` : null,
  ].filter((x) => x !== null);
  const range = (r: { min?: number; max?: number } | undefined, scale: number, digits: number) =>
    r && r.min !== undefined && r.max !== undefined
      ? `${(r.min * scale).toFixed(digits)}–${(r.max * scale).toFixed(digits)}`
      : null;
  const settable = [
    caps.exposureMode?.length ? `modes ${caps.exposureMode.join('/')}` : null,
    range(caps.exposureTime, 0.1, 1) && `time ${range(caps.exposureTime, 0.1, 1)} ms`,
    range(caps.iso, 1, 0) && `ISO ${range(caps.iso, 1, 0)}`,
  ].filter((x) => x);
  return {
    exposure: `${now.join(', ')}; settable: ${settable.length ? settable.join(', ') : 'nothing reported'}${exposureNote()}`,
    exposureMs,
  };
}

/**
 * `?outline`: each tag's outline as a 1 mm strip on the paper (board XZ
 * plane, metres), centred on the printed edge: half on the black, half on the
 * white while the pose and the picture agree.
 */
function tagOutlines(): Mesh {
  const hw = 0.5; // half the strip width, mm
  const pos: number[] = [];
  for (const tag of board.tags) {
    const c = boardTagCornersMm(tag);
    for (let i = 0; i < 4; i++) {
      const [px, pz] = c[i]!; // `!`: i < 4
      const [qx, qz] = c[(i + 1) % 4]!;
      const len = Math.hypot(qx - px, qz - pz);
      const [dx, dz] = [(qx - px) / len, (qz - pz) / len];
      const [nx, nz] = [-dz * hw, dx * hw];
      // the edge extended by hw at both ends, so the strips close the corners
      const [ax, az, bx, bz] = [px - dx * hw, pz - dz * hw, qx + dx * hw, qz + dz * hw];
      const quad = [
        [ax + nx, az + nz],
        [ax - nx, az - nz],
        [bx - nx, bz - nz],
        [bx + nx, bz + nz],
      ];
      for (const k of [0, 1, 2, 0, 2, 3]) pos.push(quad[k]![0]! * mmToM, 0, quad[k]![1]! * mmToM); // `!`: k < 4
    }
  }
  const geom = new BufferGeometry();
  geom.setAttribute('position', new Float32BufferAttribute(pos, 3));
  return new Mesh(geom, new MeshBasicMaterial({ color: 0x00ff66, side: DoubleSide }));
}

function flash(button: HTMLButtonElement, label: string, restore: string): void {
  button.textContent = label;
  setTimeout(() => (button.textContent = restore), 1500);
}

function ms(v: number | null): string {
  return v === null ? '-' : v.toFixed(0);
}

function hudText(
  e: PoseEvent,
  jitter: number | null,
  renderMs: number,
  bgAgeMs: number | null,
  poseAgeMs: number | null,
): string {
  const s = e.stats;
  const f = s.frame;
  const t = s.timingsMs;
  // the running tracker's cap (a change waiting for its restart is not asked for yet)
  const capMs = runningSettings().exposureMs;
  return [
    `camera  ${s.camera.label || '?'} (${s.camera.lens})`,
    `inputs  ${s.camera.devices.join(' | ') || '-'}`,
    `flags   ${flagsLine(s.worker)}`,
    `fps ${s.fps.toFixed(1)}  worker ${s.workerMs.toFixed(1)} ms (${s.worker})  render ${renderMs.toFixed(1)} ms`,
    `stages  gray ${t.gray.toFixed(1)}  detect ${t.detect.toFixed(1)}  pose ${t.pose.toFixed(1)}  focal ${t.focal.toFixed(1)} ms`,
    `delay   bg ${ms(bgAgeMs)} ms, pose ${ms(poseAgeMs)} ms old at render (bg ${bg}, pose ${poseKind})`,
    `frame   ${f.path} ${f.format ?? '-'} ${f.codedWidth}×${f.codedHeight} rot ${f.rotationDeg}°  analysed ${e.intrinsics.width}×${e.intrinsics.height}`,
    `tags ${e.detections.length}  err ${e.pose ? e.pose.rmsErrPx.toFixed(2) : '-'} px  jitter ${jitter === null ? '-' : jitter.toFixed(2)} mm (hold still)`,
    `f ${s.focal.fx.toFixed(1)} px (${s.focal.source}${s.focal.stdDevPct === null ? '' : ` ±${s.focal.stdDevPct.toFixed(2)} %`})`,
    ...(capMs !== null ? [exposureHud(s.camera.exposure, s.camera.brightness, capMs)] : []),
    e.gyro
      ? `gyro ${e.gyro} ${e.carriedMs?.toFixed(0)} ms`
      : e.smoothed
        ? 'tracking'
        : 'searching…',
  ].join('\n');
}

/** The HUD's line on `?exposure=`: whether the short exposure is on, so a blur test isn't run without it. */
function exposureHud(x: CameraExposure, brightness: number | null, capMs: number): string {
  const gray = brightness === null ? '' : `, gray ${brightness.toFixed(0)}`;
  const now = `${x.timeMs === null ? '?' : x.timeMs.toFixed(1)} ms${x.iso === null ? '' : ` ISO ${x.iso}`}`;
  const asked = x.attempts > 1 ? `, asked ${x.attempts} times` : '';
  if (x.state === 'short' || x.state === 'auto') return `exposure ${now} (short${asked})${gray}`;
  if (x.state === 'pending') return `exposure: asking for ${capMs} ms…${gray}`;
  if (x.state === 'long') return `exposure ${now}: LONGER than ${capMs} ms (too dark)${gray}`;
  return `exposure ${now}: NOT SHORT (${x.state}${asked})${x.state === 'refused' ? '; reload to ask again' : ''}${gray}`;
}

function drawThumb(w: number, h: number, gray: Uint8Array): void {
  thumb.style.display = 'block';
  thumb.width = w;
  thumb.height = h;
  const ctx = thumb.getContext('2d');
  if (!ctx) return;
  const img = ctx.createImageData(w, h);
  for (let i = 0; i < w * h; i++) {
    const v = gray[i]!; // `!`: i < w·h
    img.data[4 * i] = img.data[4 * i + 1] = img.data[4 * i + 2] = v;
    img.data[4 * i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
}
