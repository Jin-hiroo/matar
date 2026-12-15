# matar

**Browser AR for printed paper mats.** Print a sheet of square tags, point a phone at it,
and three.js content stays put on the paper, in iPhone Safari and Android Chrome alike.
No WebXR, no app, no server.

[![npm](https://img.shields.io/npm/v/@jinsa/matar)](https://www.npmjs.com/package/@jinsa/matar)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue)](LICENSE)
[![Runtime dependencies: 0](https://img.shields.io/badge/runtime%20dependencies-0-brightgreen)](package.json)
[![Size: 35 KB min+gzip including the worker](https://img.shields.io/badge/size-35%20KB%20gzip-brightgreen)](.size-limit.json)
[![Real phones: one Android, partly tested](https://img.shields.io/badge/real%20phones-1%20Android%2C%20partly%20tested-orange)](docs/DEVICE-TESTS.md)

[Spec](docs/SPEC.md) · [Architecture](docs/ARCHITECTURE.md) · [Demo](#demo) ·
[Device tests](docs/DEVICE-TESTS.md) · [Changelog](CHANGELOG.md)

<p>
  <a href="docs/images/demo-tracking-synthetic.jpg"><img src="docs/images/demo-tracking-synthetic.jpg" alt="The demo tracking the printed board: 16 square tags around an A4 page, with a 50 mm cube and the board axes drawn on its centre, and the debug HUD showing 16 tags, 0.09 px reprojection error and 0.01 mm jitter" height="300"></a>
  <a href="docs/images/demo-board-a4.png"><img src="docs/images/demo-board-a4.png" alt="The demo board as printed: 16 tags of 32 mm around an A4 page, an origin cross, a 100 mm ruler and an ID-1 card outline for checking the print scale" height="300"></a>
</p>

_Left: the demo in desktop Chromium, tracking a **synthetic** camera video rendered by the
test suite (the same input the end-to-end test uses), with a 50 mm cube on the board origin.
Right: the board the demo prints, A4 at 100 %. Photos from real phones will follow the
device tests._

## Why

WebXR's AR features don't exist in iOS Safari, so web AR on iPhone usually means an app
or an App Clip. matar does the tracking itself with standard web APIs, for the case where
you control what's printed: a mat, a poster, a game board, a museum label.

- **Works on iPhone and Android without WebXR.** Only `getUserMedia`, a Web Worker and
  WebGL: designed for iOS Safari 17+ and current Android Chrome.
- **Predictable, tiny download; nothing uploaded.** ≈ 34 KB min+gzip including the worker,
  zero runtime dependencies, no network requests of its own. Camera frames never leave
  the phone (the e2e test fails on any foreign request or request body).
- **Accurate.** AprilTag tag36h11 detection with sub-pixel, gamma-aware edge refinement
  (0.01 px corner RMS on clean synthetic frames), then IPPE + Levenberg–Marquardt over all
  visible tags. End to end through Chromium's camera pipeline: within 0.5 mm / 0.07° of the
  ground truth.
- **No swimming.** The video behind the scene is the exact frame the pose was computed
  from, so content stays glued to the paper while the phone moves.
- **Calibrates itself.** Browsers don't expose focal length; matar estimates it from the
  board as the phone moves (≤ 0.3 % after 20 views). Save it per device and pass it back.
- **Robust.** One visible tag is enough; misprinted, foreign or misdecoded tags are rejected
  by a consensus step; a One Euro filter smooths with little lag (≈ 11 ms at 100 mm/s).
- **Printable boards.** A layout helper and SVG output in exact millimetres, with a ruler and
  a bank-card outline so users can check they printed at 100 %.
- **Several boards at once.** Up to 8 boards on one table, each with its own pose, placed
  together in one three.js world.

## Installation

Requirements: an ESM bundler that understands `new Worker(new URL(…, import.meta.url))`.
Checked with Next.js 16 (Turbopack and webpack), Vite 8. `three ≥ 0.173` if you use
`@jinsa/matar/three`.

```bash
pnpm add @jinsa/matar three   # or: npm install @jinsa/matar three
```

`three` is needed only for `@jinsa/matar/three`. The npm package is scoped because npm
doesn't accept the bare name `matar` (too close to `tar`).

## Usage

```ts
import { boardSvg, createBoard, createTracker, layoutBorderTags, pickTagIds } from '@jinsa/matar';
import { MatarThree } from '@jinsa/matar/three';
import * as THREE from 'three';

// 1. A board: 16 tags of 32 mm around an A4 page, origin at the page centre.
const page = { x: 0, y: 0, width: 210, height: 297 };
const origin: [number, number] = [105, 148.5];
const ids = pickTagIds('tag36h11', 16, 'my-board'); // seed it per board
const board = createBoard({
  tags: layoutBorderTags({ areaMm: page, originMm: origin, sizeMm: 32, ids }),
});
const svg = boardSvg(board, { pageMm: [210, 297], originMm: origin }); // print at 100 %

// 2. Track it and draw in board coordinates (metres, Y up, origin on the paper).
const tracker = createTracker({ board });
const renderer = new THREE.WebGLRenderer();
renderer.setSize(innerWidth, innerHeight);
document.body.append(renderer.domElement);
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera();
const ar = new MatarThree({ tracker, renderer, scene, camera });

const cube = new THREE.Mesh(
  new THREE.BoxGeometry(0.05, 0.05, 0.05),
  new THREE.MeshNormalMaterial(),
);
cube.position.y = 0.025;
scene.add(cube);

const start = document.querySelector('button')!;
start.onclick = () => tracker.start(); // asks for the camera: call it from a tap
renderer.setAnimationLoop(() => {
  cube.visible = ar.update().tracking;
  renderer.render(scene, camera);
});
```

1. Print the SVG at 100 % ("Actual size") and check the 100 mm ruler. If it's off, scale
   the board with `scaleBoard(board, measuredMm / 100)`.
2. Serve your page over HTTPS (the camera needs a secure context).
3. Open it on the phone, tap Start, allow the camera, point it at the paper.

To skip focal-length calibration on later visits, save `tracker.intrinsics` from the
`'intrinsics'` event and pass it back as `createTracker({ board, intrinsics })`. Raw and
smoothed poses, detections and timings arrive in `'pose'` events.

### Several boards at once

One tracker can follow up to 8 boards lying on one table and give each its own pose.
Give the boards disjoint tag IDs (`pickTagIds` takes the IDs to leave out), and let
`MatarThree` put every board's content in one world:

```ts
const taken: number[] = [];
const boards = ['left-mat', 'right-mat'].map((seed) => {
  const ids = pickTagIds('tag36h11', 16, seed, taken); // none of the IDs already used
  taken.push(...ids);
  return createBoard({
    tags: layoutBorderTags({ areaMm: page, originMm: origin, sizeMm: 32, ids }),
  });
});
const tracker = createTracker({ boards }); // throws if two boards share an ID
const ar = new MatarThree({ tracker, renderer, scene, camera, reference: 'most-tags' });

// one node per board: its content goes under it, in that board's coordinates
const roots = boards.map(() => {
  const root = new THREE.Group();
  root.matrixAutoUpdate = false;
  scene.add(root);
  return root;
});
renderer.setAnimationLoop(() => {
  const { placements } = ar.update();
  roots.forEach((root, i) => {
    const m = placements[i];
    root.visible = !!m;
    if (m) root.matrix.copy(m);
  });
  renderer.render(scene, camera);
});
```

The world is the frame of one board, the reference: with `reference: 'most-tags'` the
board seen with the most tags, so the camera keeps going while any board is in view.
`placements[i]` puts board `i` in that frame (the identity for the reference, null for a
board not tracked; `update().boards` says which boards the indices mean, if you change
them). Each `'pose'` event carries every board's pose in `e.boards`; `e.pose` and
`e.smoothed` stay board 0's, so code written for one board keeps working.
`tracker.setBoards(boards)` changes the boards and keeps what it knows about the ones
that stay; `setBoard(board)` starts afresh, as in 0.3. The tracker keeps frozen copies
of the boards it is given (`tracker.boards` and `e.boards[i].board` are those copies):
editing your board objects later changes nothing until you pass them again. Upgrading
code that implements
`Tracker` or reads `options.board`: see the migration note in the
[CHANGELOG](CHANGELOG.md).

The full API is in
[ARCHITECTURE.md §8](docs/ARCHITECTURE.md#8-public-api-normative), and the known
limitations are in [SPEC.md §7](docs/SPEC.md#7-known-limitations-documented-to-users).

## Demo

```bash
pnpm install
pnpm dev     # HTTPS on your LAN (self-signed): open the printed URL on a phone
```

The demo prints its board (**Print board**), tracks it with a cube on the origin, and shows
a debug HUD (camera, fps, timings, reprojection error, jitter, focal length).
After Start, **Mode** switches between the analysed frame behind the content (`frame`)
and the newest camera frame with an extrapolated pose (`live`), and **Copy report**
copies the last 5 s of timings for a device-test note. **Save recording** saves the last
60 s frame by frame as a JSON file on the device (tag corners, poses, the phone's turn
rate; no image, nothing uploaded); `pnpm replay <file>` prints what happened in it and
runs the pose pipeline on it again. `?clip` adds a **Clip** button that saves 10 s of the
camera picture as a video file, which `pnpm clip <file>` (needs `ffmpeg`) runs through
the detector. `?carry=80` sets how long the cube stays visible after the last frame with a
pose of its own (ms). `?inline` runs without a worker,
`?debug` adds a thumbnail of the analysed frame, `?bg=video` uploads the `<video>`
instead of the `VideoFrame`.

**Privacy.** The demo (including the copy hosted from this repository) processes the
camera picture on your device. It does not upload camera images or tracking data, and the
page loads no analytics, cookies, third-party scripts or fonts. **Copy report** puts text
on your clipboard, and **Save recording** and **Clip** write files to your device for you
to pass on or not. The copied report includes your browser's
user agent, screen size, the page's URL options and the names of the cameras the browser
lists, not only the one in use. A saved recording includes the user agent, screen size,
URL options, the name of the camera in use and the calibration and session notes that can
name other cameras, plus the phone's motion sensor samples; the video clips contain none
of these. The demo keeps one thing in your
browser's `localStorage` (`matar-demo-calibration`): the camera's name and the
calibration measured on it (frame size, focal lengths and principal point). Clear the
site data to remove it. A host may still log ordinary page requests, as any web server
does.

## Status

All maths and vision stages are covered by synthetic tests with explicit tolerances
([TASKS.md](docs/TASKS.md)), and the whole pipeline runs end to end in Chromium with a fake
camera. **Real-phone testing has only started**: one Android phone (Chrome) tracks the
board, and there the default `frame` background felt better than `live`. The full smoke
test and iPhone Safari are still to do. Results are recorded in
[DEVICE-TESTS.md](docs/DEVICE-TESTS.md).

## Development

```bash
pnpm test          # unit + synthetic tests (vitest)
pnpm test:e2e      # Playwright: the demo with a fake camera, WebGL texture readback
pnpm lint && pnpm typecheck
pnpm build         # tsc → dist/
pnpm size          # bundle-size budgets
pnpm smoke         # the packed tarball in Next.js and Vite apps, with the fake camera
pnpm bench         # per-stage timings
```

Contributors (human or AI) start with [CLAUDE.md](CLAUDE.md) and the docs it links.

## Licence

Copyright 2026 Jin-hiroo and the matar contributors. Licensed under the
[Apache License 2.0](LICENSE), see [NOTICE](NOTICE). Includes the AprilTag tag36h11 code
table (BSD-2-Clause, University of Michigan); see [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES),
which also covers the test fixtures and the three.js copy in the hosted demo build.
The `@jinsa/matar` package ships LICENSE, NOTICE and THIRD_PARTY_NOTICES.
