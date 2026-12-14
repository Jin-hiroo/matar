# matar: Architecture (the "how")

Normative for v0.1. SPEC.md says what; this says how. RESEARCH.md holds the
sources behind the platform and algorithm choices.

## 1. Pipeline at a glance

```
main thread                                   worker
───────────                                   ──────
getUserMedia (rear main lens)
  │  <video playsinline muted>
  │
  ├─ per new video frame (requestVideoFrameCallback)
  │    grab frame N ──────────── transfer ──▶  to gray (§6)
  │    'grab' event N: matar/three           detect tags (§4)
  │      uploads the same frame for display      │ quads → decode → sub-pixel corners
  │      (texture ring, §7.2)                    rolling-shutter correction (§5.7)
  │                                              pose (§5)
  │                                              │ homography → IPPE → LM, outliers
  │                                              focal self-calibration (§5.5)
  │  ◀──────────────── result N ─────────────────┘
  ├─ smoothing (One Euro, §5.6)
  └─ 'pose' event N  ──▶  matar/three: background = frame N, camera = pose N
```

- One frame in flight: a frame is grabbed only when the worker is idle. Late
  frames are dropped, never queued (lowest latency, bounded memory). One
  exception: when a result comes back and the newest frame that came during the
  wait is still the video's current frame, it is grabbed then (§6.2).
- The overlay is drawn on the frame that was analysed (§7.2), so content can't
  "swim" against the video by the worker latency.
- Everything per frame is preallocated: typed-array buffers are transferred
  back and forth, never re-created.

## 2. Frames and units

### 2.1 Board frame (the world)

Right-handed, **Y up** (out of the paper), paper on the **XZ** plane, **+X to
the right**, **+Z toward the bottom edge of the printed page**, millimetres.
Seen from above (+Y) with the page upright: X right, Z down the page.

### 2.2 Page frame (print)

SVG user units = mm, x right, y down, origin at the page's top-left. A board is
printed with a chosen **board origin** `originMm` (page coordinates):

```
board (x, z) = page (x, y) − originMm        board y = 0 on the paper
```

No flips, no scale. Multi-page (tiled) boards: each page has its own offset;
the library only ever sees board coordinates.

### 2.3 Tags

- `BoardTag.sizeMm` is the outer edge of the black square (the black border
  included, the white quiet zone excluded).
- Unrotated corners in page-local coordinates (y down), relative to the centre:
  TL (−h, −h), TR (h, −h), BR (h, h), BL (−h, h), with h = sizeMm / 2.
- `rotationDeg` θ rotates clockwise on the printed page, like SVG `rotate(θ)`:
  `x' = x cos θ − y sin θ`, `y' = x sin θ + y cos θ` (in y-down page axes).
  In the board frame that is a rotation by **−θ about +Y** (right-hand rule),
  since board (x, z) = page (x, y).
- `boardTagCornersMm(tag)` returns the four corners in board [x, z] in the order
  TL, TR, BR, BL (clockwise on the page, clockwise seen from +Y). Detections
  (`TagDetection.corners`) use the same order, so corner i ↔ corner i.
- Cells: `tagCells(family, id)` returns `squareCells²` values, row-major from the
  printed top-left of the unrotated tag, `1 = white`. It is the **single source
  of truth** for the SVG writer, the synthetic renderer and the decoder's code
  table. Its bit order follows the source family exactly (§3), so tags print
  identically to the reference generator.

### 2.4 Camera and image

- **CV camera** (internal): +X right, +Y down, +Z forward (into the scene).
- **GL camera** (public): +X right, +Y up, −Z forward. `GL = CV · diag(1, −1, −1)`.
  Conversions live only in `src/pose/frames.ts`.
- **Image**: pixels, x right, y down. Pixel centres are at integer coordinates;
  an image of width w spans [−0.5, w − 0.5].
- **Projection** (CV, no distortion): `u = fx·X/Z + cx`, `v = fy·Y/Z + cy`.
- Default principal point: `cx = (w − 1)/2`, `cy = (h − 1)/2`.

### 2.5 Matrices and poses

- `Mat3` row-major (9), `Mat4` column-major (16, three.js order).
- Internally the solver works with `cameraFromBoard` in CV (R, t: board mm →
  camera mm). Public results are `boardFromCamera` in GL, mm:
  `boardFromCamera = inverse(cameraFromBoard_CV) · diag(1, −1, −1, 1)`.
- With the board as the world, `boardFromCamera` is the camera's world matrix.
  `matar/three` scales its translation by `mmToM` (§7).

### 2.6 three.js projection from intrinsics

For a frame of w × h px with intrinsics (fx, fy, cx, cy), near n, far f, the
GL projection (column-major `P[col*4 + row]`, written here as rows):

```
[ 2fx/w   0       1 − 2(cx + 0.5)/w      0          ]
[ 0       2fy/h   2(cy + 0.5)/h − 1      0          ]
[ 0       0       −(f + n)/(f − n)       −2fn/(f − n)]
[ 0       0       −1                     0          ]
```

Derivation: NDC x = 2(u + 0.5)/w − 1, NDC y = 1 − 2(v + 0.5)/h, with
X = x, Y = −y, Z = −z (GL camera coordinates x, y, z). Unit test: projecting
board points with this matrix must match `u, v` from §2.4 to 1e-9 px.

The same matrix as a frustum (`glFrustum`, three's `makePerspective`), which is
how `matar/three` sets it so three's `coordinateSystem` (WebGL/WebGPU) and
`reversedDepth` are respected:

```
l = −n(cx + 0.5)/fx      r = n(w − cx − 0.5)/fx
t =  n(cy + 0.5)/fy      b = −n(h − cy − 0.5)/fy
```

`projectionFromIntrinsics(k, near, far)` (core, `src/pose/frames.ts`) returns
the WebGL matrix above; `near`/`far` are in the units of camera space (mm for
core poses, metres in three.js).

When the frame is shown cropped/scaled in a canvas (object-fit "cover"), the
same formula is applied to the **effective intrinsics of the visible crop**
(§7.3). Getting this wrong is the usual cause of overlays that drift toward
the screen edges.

## 3. Tag family (`src/tags/`)

**AprilTag tag36h11** is the only family in v0.1 (`DEFAULT_FAMILY =
'tag36h11'`; choice and alternatives in RESEARCH.md §2.1).

- 36 data bits, minimum Hamming distance 11 over all rotations, 587 IDs.
- Geometry: 10 × 10 cells in total = a 1-cell white ring around an 8 × 8 black
  square, whose 1-cell black border surrounds the 6 × 6 data cells.
  `TagFamily = { name: 'tag36h11', dataCells: 6, squareCells: 8, minHamming: 11,
maxCorrectedBits: 2, count: 587 }`.
- Code table: `codedata[587]` and `bit_x[]`/`bit_y[]` copied from AprilTag 3
  [`tag36h11.c` @ a29f685f](https://github.com/AprilRobotics/apriltag/blob/a29f685ff40564e951f3ea276e518e7d541cdd05/tag36h11.c)
  (BSD-2-Clause, University of Michigan). The file `src/tags/tag36h11.ts`
  starts with a `/*! @license BSD-2-Clause … */` header with the full notice
  (minifiers keep `/*!` comments), and `THIRD_PARTY_NOTICES` repeats it.
- Bit order, as in AprilTag's own renderer: bit i (0 = most significant of the 36) is the cell at column `bit_x[i]`, row `bit_y[i]` of the 8 × 8 black-square
  grid (data cells are 1…6), `1 = white`. `tagCells()` implements exactly this;
  a test checks IDs 0, 1, 42 and 586 against the official
  [apriltag-imgs](https://github.com/AprilRobotics/apriltag-imgs) renders
  (patterns transcribed into the test as text, source noted).
- Internal representation (not public): `FamilyDef { family: TagFamily;
codesHi: Uint32Array; codesLo: Uint32Array /* 36-bit codes split 4 + 32 */;
bitX: Uint8Array; bitY: Uint8Array }` via `getFamilyDef(name)`.
- **Decoding against the board only**: the detector matches codes against the
  IDs on the current board (≤ ~40), not all 587. The false-positive rate scales
  with the number of codes in use (RESEARCH.md §2.1), and matching 160 rotated
  codes by popcount is cheap. A debug option matches the whole family.
- Corrected bits: up to 2 (default). False positives that survive decoding are
  removed by the pose consensus (§5.4).

### 3.1 Board design rules (enforced by `createBoard`, applied by `layoutBorderTags`)

- IDs unique within a board. Different boards should use different seeded ID
  sets (`pickTagIds`); random 40-of-587 sets share ≈ 2.7 IDs on average, and
  the consensus step (§5.4) rejects a neighbour's tags that slip in.
- Black squares + their 1-cell white rings must not overlap (validated, with
  rotated squares tested exactly, not by bounding boxes).
- **Layout** (`layoutBorderTags`): a tag's footprint is its black square plus
  its white ring (`sizeMm · 10/8`). The ring of tags fills the border band of
  `areaMm`: footprints ≥ `marginMm` (default 8) from the area edge, measured to
  the outer edge of the white ring; neighbouring footprints at least one cell
  (`sizeMm/8`, RESEARCH.md §2.8) or `minGapMm` apart, whichever is larger. The
  four corner positions are shared by two edges; each edge gets the most tags
  that fit at the minimum pitch, spaced evenly. Order: clockwise on the page
  from the top-left corner tag; `ids` are used in that order and layout stops
  when they run out. Tags whose footprint intersects a `keepOutMm` rectangle
  are dropped (not moved) without consuming an ID. A4 with 32 mm tags → 4 per
  short edge, 6 per long edge, **16 tags**. An inner ring around an object is
  a second call whose `areaMm` is the object's footprint rectangle grown
  outward.
- Recommended (docs, not enforced): ≤ 40 tags per board; the A4 border ring of
  16 × 32 mm tags (free interior 114 × 201 mm), plus an inner ring of 20 mm
  tags around the object for close-ups. On A4 the inner ring fits only around
  footprints up to ≈ 55 × 140 mm; larger objects need A3 or no inner ring; A3 for objects ≳ 10 cm; matte paper; a 100 mm ruler and an ID-1
  card outline (85.60 × 53.98 mm) for the print-scale check.
- Tiled (multi-page) boards: tiles must be aligned to ≲ 1 mm; misalignment is
  overlay error. Per-tile offset estimation is future work.

## 4. Detector (`src/detect/`)

Input: `GrayImage` (analysis resolution, default 1280 × 720 or 720 × 1280).
Output: `TagDetection[]` with sub-pixel corners. Pure functions, preallocated
state object (`createDetector(opts: DetectorOptions)` returns
an object whose `detect(gray)` reuses its buffers; it reallocates only when the
frame size changes; `setIds(ids)` swaps the board's code set).

A hybrid (RESEARCH.md §2.3): ArUco-style candidate search (simple, small),
AprilTag-style edge refinement and decoding (accurate). Pixel centres at
integer coordinates throughout (§2.4). AprilTag's code uses +0.5 centres:
**don't port its offsets verbatim**.

### 4.1 Steps

1. **Decimation** (optional): quad search on a 2 × 2 box-averaged image when
   `decimate: 2`. Decimated → full coordinates: `full = (p + 0.5)·d − 0.5`.
   Steps 4–5 always run on the full-resolution image. `'auto'` (the default):
   ×1 whenever the previous frame detected nothing, after `setIds()`, for
   frames too small to halve, and on every 8th frame unless the previous one
   found every ID looked for (then no small tag is left to find, and the ×1
   frame was just the slowest one in eight: likely the 90th-percentile worker
   time on the second Android test, 27 ms against a 20 ms median); otherwise
   ×2 if the previous frame's smallest detected cell (shortest side / 8) was
   ≥ 5 px at full resolution, else ×1. (×2 still finds 99.6 % of tags at
   3–4 px/cell.)
2. **Adaptive threshold** (AprilTag 3): 4 × 4 px tiles, each tile's min and
   max **over its four 2 × 2 block means** (halves the noise in max − min, so
   flat paper with sensor noise stays "unknown" instead of turning into large
   black clusters; real edges keep their extrema), extrema dilated over the
   3 × 3 tile neighbourhood, threshold halfway between min and max **in
   linear light** (a 256 × 256 table built from the `edgeGamma` LUT, one
   lookup per tile; with ink 30 and paper 210 DN it is 154 DN, not 120), but
   never within 24 DN of max unless the encoded midpoint already is (dark,
   low-contrast tiles keep the encoded midpoint, so noise doesn't break the
   white ring). Every pixel is compared at full resolution. AprilTag's encoded
   midpoint (min + max)/2 sits at ≈ 20 % of the ink-to-paper range in linear
   light, so under motion blur longer than about a cell the black border faded
   past it before the white gaps did, and all tags of a frame were lost at once
   (second Android device test; tests/synthetic/detect-motion.test.ts). Pixels whose local max − min < `minContrast` (default 15)
   are "unknown" (neither black nor white); this holds up to ≈ 4 DN of noise. Output: `Uint8Array` labels
   (0 black, 255 white, 127 unknown).
3. **Candidates**: border following (Suzuki–Abe 1985) on black regions,
   outer borders only, perimeter ≥ 32 px; Douglas–Peucker (ε = 0.03 ×
   perimeter); drop near-collinear vertices (Douglas–Peucker can split a
   straight edge into two), then keep convex 4-gons with every side ≥ 8 px
   (both constants internal, measured on the decimated image; an odd last row
   or column is dropped when decimating), interior angles 20°–160°, not touching the image border. Corners ordered clockwise in the image (y down). The tag's black
   border is a black component whose outer border is the square; the white ring
   keeps it apart from other ink.
4. **Edge refinement** (AprilTag `refine_edges`, integer-centre convention):
   for each side, sample points along the line; at each, search ±(d + 1) px
   along the normal at 4 steps/px in the **full-res gray image** (bilinear),
   **linearised** first through a 256-entry LUT `lin[v] = (v/255)^edgeGamma`
   (option `edgeGamma`, default 2.2, 1 = off), weight each step by the squared
   gradient, discard steps whose gradient has the wrong sign (must go black
   inside → white outside); the weighted mean is the edge point. Two passes;
   sample points stay ≈ 4 px (at most 20 % of the side) away from the corners. Why linearise:
   optics blur in linear light and the camera then gamma-encodes, so gradients
   of the encoded values peak on the ink side; that biases edges ≈ 0.5 px inward
   and corners ≈ 0.7 px at blur σ 0.8–1.2 px (measured on `renderBoard`, which
   models the same; linearised: ≤ 0.03 px). Fit a line per side (weighted total least squares);
   corners = intersections of adjacent lines. Reject if a corner moved > 3 px
   or the quad became non-convex.
5. **Decode**: homography (8 unknowns, h33 = 1) from the 8 × 8 cell grid to
   the refined corners; bilinear samples at each cell centre, with 0.25
   Laplacian sharpening over the cell grid (AprilTag). Per-tag threshold:
   midpoint of the means of the black border cells and the white ring cells
   (sampled just outside the square). Cells are sampled through the same
   `edgeGamma` linearisation; `margin` is reported in encoded DN. Reject
   unless ≥ 75 % of the white-ring samples are bright and ring − border
   contrast ≥ `minContrast`. Build the 36-bit code (§3 bit order),
   match against the board's codes in all four rotations by popcount
   (`src/detect/decode.ts`); accept if distance ≤ `maxCorrectedBits` and
   ≥ 75 % of border samples are dark. `margin` = mean |sample − threshold| over
   data cells.
6. **Corner order**: the matched rotation tells which image corner is the
   printed TL; rotate so corners are TL, TR, BR, BL (§2.3).
7. **Duplicates**: the same ID twice → keep the higher-margin one.

### 4.2 Performance

Target on an M-series Mac: median ≤ 4 ms for 1280 × 720 with ~15 tags (phones
are typically 2–3× slower; the device budget is ≤ 12 ms for the whole worker
step). Measured (D5, M2, Node 24, `pnpm bench --silent=false`): 50 cm clean
3.4 ms at ×1 / 2.0 ms at ×2; with clutter + 2 DN noise 3.8 / 2.4 ms; a 30 cm
close-up 4.7 / 3.3 ms (auto: 3.2 ms, p99 3.5 ms; it was 4.9 ms while every
8th frame ran ×1 even with all 15 tags found). Hot loops bind imported constants locally (vitest wraps imported
bindings in getters, which made the bench 7× slower). No published phone timings exist for JS tag detectors (RESEARCH.md
§2.3): benchmark early (`tests/bench`). WASM SIMD threshold and contour
stages remain possible later optimisations.

### 4.3 Predicted regions

`TrackerOptions.detector.roi` (default false) enables a module-worker
shortcut. After a fit with at least 6 inliers and RMS ≤ 1.5 px, project every
board tag at the last pose, extrapolating position and rotation with the
last two poses when available (§7.2, capture clock, 4 to 100 ms, at most
3 previous intervals). Use the same prediction clock as §5.8, including
on canvas with no sensor readings. Search only strips padded by 10 px
across the four predicted edges. For each side, locate the strongest
outward step in the average of 16 linear-light profiles, then fit a line
to the gradient centres near that step. Intersect the lines and require
the usual border, contrast and code checks, including the predicted ID
and rotation.

Run the full detector on the same frame if fewer than 6 tags or under
80% of predictions with four sampleable strips decode. Check the extreme
samples of each strip before reading pixels. Stop when 80% support is
impossible. ROI and quick pan share a budget of 43,008 bilinear samples
per frame (32 sharp quads). Reserve all four strips before starting a
sampleable quad. If the budget runs out during ROI, discard the partial
result and scan the whole image. If it runs out during outline recovery,
keep the empty full scan. After two failed ROI searches, use full detection
for 2 frames, doubling up to 32 between retries until success or prediction
reset. Also scan the whole frame every 16th tracking attempt, after loss
or a clock discontinuity, and when the board, intrinsics, source, frame
size or orientation changes. This includes accepted focal estimates and
a switch from VideoFrame to canvas at the same size. The full detector
and guided search share one code table, cell reader and gamma table.
Decimation applies to full scans, using the preceding frame's decoded
tags and counting ROI frames for the periodic ×1 check.
The worker reuses the results until the next frame. The module transport
copies them before reuse. Inline processing keeps the full detector.

**Quick pans.** `TrackerOptions.detector.quickPan` (default false) uses
the same prediction with or without the ROI shortcut. Only try it after
a full search returns zero IDs, starting with two consecutive good poses
and a turn of at least 1 rad/s (at most 0.25 rad in the previous step).
Stop 235 ms after the last decoded fit, or immediately on failure.
Start recovery only when elapsed time since gray input is strictly below
`detector.quickPanDeadlineMs` (default 12 ms). A larger value allows slower
scans to recover. `Infinity` removes the deadline and zero skips recovery.
The mandatory full scan always runs after a failed ROI search. The
deadline limits when recovery starts. The whole frame can take longer.

1. For sides at least 32 px long, sample 10 px inward and 22 px outward
   around their predicted middle halves. Estimate paper from the brightest
   mean across all four sides (background can blur into the white ring).
   Find the outward crossing at 80% of that linear-light level, where
   even a thin border survives. Require 12 of 16 profiles to support it.
2. Blur broadens both opposite edges. Keep the observed shift of the
   pair's centre (at most 8 px), subtract their common expansion and
   intersect the four lines. The prediction supplies direction and extent.
   Require a broad ramp on both edges of at least one expanded pair.
   No data bits are read for these correspondences.
3. Fit just the outlines with the usual robust solver. Require at least
   6 inliers covering at least 80% of sampleable predictions, spread of half a side or more about the
   best-fit line, RMS ≤ 1 px and a pose within 8 mm and 0.02 rad of the
   prediction. The fit uses raw image corners. No outline contributes to
   shutter correction, readout learning or focal estimation.
4. Reject a repeated layout if a nonzero board translation maps all or
   all but one inlier (at least six) onto other tags, even outside the
   predicted crop. Compare centres and sizes within 1/8 cell. A matching
   translation of the camera gives the same projection for such a grid.

On success `pose.usedTagIds` identifies the geometrically matched tags.
`detections` is empty, so §7.2 still checks for spikes and cannot grant
trust on inferred IDs. A corners-only recording cannot reconstruct this
fit. Rapid acceleration, significant readout skew or too few well-spread
outlines can still lose a frame. Repeated patterns at identical predicted
positions cannot be distinguished by outline alone.

## 5. Pose (`src/pose/`, `src/math/`)

Inputs: detections, the board, intrinsics. All maths in float64.

### 5.1 Correspondences

For every detected tag present in the board: four pairs
`board (x, 0, z) ↔ image (u, v)`. Detections whose ID isn't on the board are
`rejectedTagIds`. Image points are normalised: `x = (u − cx)/fx`, `y = (v − cy)/fy`.

### 5.2 Initial pose: homography + IPPE

1. Planar homography from board (x, z) to normalised image points by DLT with
   Hartley normalisation (≥ 4 points; one tag is enough).
2. **IPPE** (Collins & Bartoli 2014, "Infinitesimal Plane-Based Pose
   Estimation") from the homography: two candidate rotations, each with its
   translation. One method for every case, including a single tag.
3. Refine both candidates (§5.3); keep the one with lower reprojection error.
   Treat the solutions as ambiguous when the second RMS is below 1.5 times
   the first (Schweighofer & Pinz 2006). For one tag the ratio is noisy.
   With n = 4 corners, 2n − 6 = 2 residual degrees of freedom and coordinate
   noise σ = 0.3 px, expected squared RMS is σ² (2n − 6) / n. With gravity
   tracking and samples, or with an up cue, give the threshold a floor of
   three times its square root (0.64 px). Visual and gyro-only tracking
   keep the ratio. An explicit `ambiguityRatio` selects a fixed ratio
   without the floor.
   In a tie prefer the board normal nearest `PoseOptions.upCamera` (unit
   up in GL camera axes, horizontal mat only) if its dot product exceeds
   0.94 and beats the other by over 0.02. Otherwise prefer the rotation
   nearest the previous pose if given. With gravity tracking this prior expires
   after 250 ms. If only the floor keeps the prior branch for three
   consecutive frames, take the better fit on the third. A missing fit
   breaks the streak. In 500 seeded views of a 20 mm tag
   at 60 cm with 0.3 px noise, the correct branch was chosen 391 times
   without a cue, 437 with a previous pose and fixed ratio, and 500 with
   either the previous pose and floor or up alone and floor (2° cue error).

The OpenCV IPPE port (`ippe.cpp`, BSD-3, Toby Collins) is a valid reference;
if code is ported rather than re-derived from the paper, add its notice to
`THIRD_PARTY_NOTICES`.

### 5.3 Refinement

Levenberg–Marquardt over 6 DoF (rotation as a local axis-angle increment,
translation) minimising pixel reprojection error with a Huber loss
(δ = 1.5 px). Analytic Jacobian of the pinhole projection; 6 × 6 normal
equations solved by Cholesky. ≤ 10 iterations, stop when the step < 1e-6.

### 5.4 Outlier tags

A tag can be wrong for real reasons: a misprint, a tile page placed crooked, a
neighbouring board sharing an ID, or a false decode. With ≥ 3 tags: RANSAC over
**tag pairs**, exhaustively (≤ 780 pairs for 40 visible tags; ~45 for a typical
10): each pair's 8 corners give a pixel homography, and each tag is judged by
its 4 corner errors under it. Two tests, in two passes: **strict**, every
corner within `inlierPx` (default 4 px); **relaxed**, the tag's shift (the
mean of its 4 error vectors) within `inlierPx` and every corner within 3 ×
`inlierPx`. Each pass keeps its largest inlier set (ties: lower total error).
Each pass can finish at the first pair that keeps every tag, since the
inlier mask is then the same for every possible winner.
The strict set goes to §5.2–5.3 unless it leaves tags out, the relaxed set is
larger, and either the strict set has fewer than half the tags or the relaxed
set's tags don't lie along one line (their centres' RMS distance from their
best-fit line ≥ half a tag side).
With 1–2 tags: no consensus, use them as they are. After the fit, drop any tag
whose RMS > max(3 px, 3 × median tag RMS) and refit once. Stateless per frame,
so results are deterministic.

Why relaxed: motion blur longer than a cell moves both edges across the motion
outward by ≈ (blur − cell) / 2 px, so every tag looks stretched while it barely
shifts. Rendered with 12–16 px of blur at 0–60° to the tag edges, corners were
up to 5.2 px off and shifts ≤ 1.5 px. The strict test split such frames into
small consensus sets: 5 of 11–13 tags kept, the camera 26–58 mm and 3–8° off.
Now all are kept and the pose is within 3.1 mm and 0.4°
(tests/synthetic/pipeline.test.ts). Wrong or displaced tags shift, and a tag
turned in place (a misprint) moves its corners past 3 × `inlierPx` once
turned far enough.

Why not relaxed alone: along one line of tags, the homography of a pair that
includes a misprinted tag is free to tilt about that line and can pass the
others. Tags 17, 42 and 101 of a test board in view, 101 turned by 6°: the
camera was 145 mm and 20° off; tilted, with tag 3 too and 101 turned by 20°:
765 mm and 88°. The strict test keeps the good tags; a tag off the line
exposes the tilt, hence the spread condition. On random views with 3–6 tags
(half of them runs along one edge, turns up to 20°, tilts up to 45°), the two
passes are exactly as good as strict alone with a misprinted tag, with or
without the spread condition.

What blur still costs. A homography from one pair of stretched tags is
slightly sheared, so a few far tags drop out. Full board, stretch 3.7 px
(tests/synthetic/pose.test.ts): 95 % of tags kept, camera ≤ 10.7 mm off,
content 100 mm above the board ≤ 3.0 mm (relaxed alone: the same). Without
the spread condition, keeping the strict set whenever it had half the tags or
more, its tags were a biased subset: 87 %, 18.6 mm and 5.6 mm (strict alone
21 mm for the content).

`BoardPose.rmsErrPx` is over inlier corners; `usedTagIds` / `rejectedTagIds`
report the split.

### 5.5 Focal-length self-calibration

Browsers don't expose focal length (RESEARCH.md §1). Start from a prior,
refine from the board:

1. **Prior**: `fx = fy = (L/2) / tan(fovDeg/2)` where L is the frame's long side
   and `fovPriorDeg` the long-side field of view (default **68°**, RESEARCH.md
   §1.3; Android EIS crops make it narrower). Principal point at the centre
   ((w − 1)/2, (h − 1)/2), square pixels, no skew, no distortion.
2. **Keyframes** (worker): frames with ≥ 6 inlier tags, an RMS < 1 px or
   < 1 mm on the paper of the frame's **own homography fit** (not
   `pose.rmsErrPx`: the pose was solved with the current, possibly wrong f, so
   its RMS mostly measures the focal error and would refuse the most tilted,
   most informative views) and board tilt ≥ 20°, each differing from the kept
   ones by ≥ 10° in viewing direction; keep up to 20 (drop the least tilted).
   The mm are the px over the corners' image scale: their RMS distance from
   their centroid in the image over that on the board (from the points, so a
   poor homography can't inflate it). Up close a pixel is less paper, and a
   phone at 291 mm and 47–54° tilt had fits of 1.1–1.5 px, none under 1 px
   (DEVICE-TESTS.md, 2026-10-23).
   The worker offers only frames that a rolling shutter can't have skewed by
   more than 0.18 % of the long side (§5.7 step 6): a moving frame's skew
   reads as another focal length, and the corners offered are the corrected
   ones.
3. **Closed form** (RESEARCH.md §2.5): per keyframe, the homography H (DLT,
   §5.2) from board (x, z) mm to **centred, scaled pixels**
   ((u − cx)/L, (v − cy)/L), L = the frame's long side, gives two linear
   equations in w = (L/f)²; least squares over all keyframes gives w, and
   f = L/√w (reject w ≤ 0). (The equations are homogeneous in H, so its scale
   and the board origin don't matter.) Never free f in the per-frame pose LM
   (f and depth are coupled). A joint bundle over f and the keyframe poses is
   not needed in v0.1: in simulation the closed form's error is 0.22 % against
   the bundle's 0.19 % (RESEARCH.md §2.5).
4. **Uncertainty**: solve each keyframe on its own too (wᵢ, fᵢ); the standard
   deviation of the estimate is `std(fᵢ)/√N` as a % of f (N keyframes).
5. **Accept** when ≥ 3 keyframes, the deviation < 1 %, and f ∈ [0.7, 1.4] ×
   prior. Emit `intrinsics` with `source: 'estimated'`. Keep refining until the
   deviation < 0.3 % with at least 10 keyframes (with fewer, the spread has too
   few degrees of freedom and < 0.3 % happens by chance); once accepted, never
   move more than 2 % per update. `provided` intrinsics start accepted.
6. **Jumps**: if 5 consecutive keyframe-quality frames each give a closed-form f
   more than 10 % from the one in use (e.g. a lens switch) and agree within 5 %
   of their median, drop the keyframes and start again: the median is used at
   once (not accepted; step 5 accepts later as usual), becomes the reference
   for the [0.7, 1.4] window, and those frames seed the new keyframe set. This
   runs in every state: from the prior, and after a jump before acceptance (a
   lens switch back), only if the median is inside the [0.7, 1.4] window, and
   the frames count as keyframes too. Step 2's viewing directions need the
   phone moved round the board; a phone held at one angle stayed on a prior
   20 % short, err 3.4 px against 0.64 px (DEVICE-TESTS.md, 2026-10-23).
7. Integrators may persist `{ width, height, fx, fy, cx, cy }` per device and
   pass it back (`source: 'provided'`); calibration then only refines it.
   Intrinsics are reused only for the same frame size and orientation.

Why this is enough: 1 % focal error moves a point 10 cm above the mat by
≤ 0.15 mm, 3 % by ≤ 0.4 mm (RESEARCH.md §2.5). The principal point matters more
(20 px off → 1.3 mm at 10 cm height) but isn't estimated in v0.1; device
tests measure the overlay offset at height to see whether it needs to be.
Print scale is unobservable (SPEC.md §7); `scaleBoard()` applies a user-measured
correction.

### 5.6 Smoothing (`src/pose/filter.ts`, main thread)

Lag costs more than jitter (27 ms at 100 mm/s ≈ 2.7 mm; iid corner noise
gives < 0.1 mm, RESEARCH.md §2.7), so the filter must be nearly transparent in
motion, and same-frame display (§7.2) matters more than smoothing.

One Euro filter (Casiez et al. 2012) on the camera position (mm) and on
rotation (quaternion: q̂ ← q̂ · exp(α · log(q̂⁻¹ q)), hemisphere-aligned).
Position and rotation each compute their cutoff fc = `minCutoffHz` + `beta` ·
|speed| from their own filtered speed, but **one α per step** is used for both,
from fc = max(fc_pos, fc_rot). With separate α's, orbiting the board (fast
rotation, slow translation) lets the position lag and the content slides
≈ 1 mm.
Defaults (to be tuned on device): position `minCutoffHz` 1.5, `beta` 0.1 Hz per
mm/s; rotation `minCutoffHz` 1.5, `beta` 20 Hz per rad/s; `dCutoffHz` 1. At
30 fps these give ≈ 0.47 mm / 0.09° output RMS for 1 mm / 0.2° input noise on a
static pose (TASKS.md P5).
**Jump gating**: a raw pose > `jumpMm` (20) or > `jumpDeg` (5°) from the
filtered one is ignored (the output holds) unless the jump persists for
`jumpFrames` (3) frames, then the filter resets to it. dt comes from frame
timestamps, not wall-clock.

**Loss** (`PoseFilter.update(null, t)`, `src/types.ts`): a frame without a pose
holds the last output until `lostAfterMs` (default 300 ms) has passed since the
last pose; then the output is null and the filter resets. The tracker emits a
`pose` event for every analysed frame: `pose` is that frame's raw estimate
(null if none), `smoothed` the filter output. Apps (and `MatarThree`) treat
`smoothed !== null` as tracking. `smoothing: false` → `smoothed` is the raw
pose, no hold. During a gyro gap (§5.8) the display can override this
output while the visual filter continues on its usual clock.

### 5.7 Rolling shutter (`src/pose/shutter.ts`, worker)

A phone sensor reads its rows out one after another over a readout time T
(10–33 ms), so a board that moves in the image comes out skewed. A homography
takes the skew up: the pose still fits the tags, and pays for it with the
camera position, so content above the paper slides while the phone moves. The
skew also reads as another focal length (the one-frame f moves by ±10–20 % at
600–1200 px/s with a 30 ms readout; simulated, DEVICE-TESTS.md 2026-10-24).
Browsers don't report T, so it is measured from the tags' own motion, and each
frame's corners are moved to one instant before the pose is solved
(`TrackerOptions.rollingShutter`, default true).

1. **Model.** A corner at image position a along the readout axis is captured
   T · (a − a_ref) / size after the corners' centroid a_ref. The axis and the
   sign depend on the sensor and on how the phone is held, so there is one
   signed T per image axis: `readoutMs` = [Tx, Ty] across the frame's width
   and height (+ = read out towards +x / +y). The one the sensor doesn't have
   comes out near 0. The worker keeps one estimator per frame size and screen
   angle; a new board keeps the readout (it is the camera's).
2. **Motion** (`correct`, before the pose). The corners' shifts since the
   previous frame, over the tags seen in both, are fitted with an affine field
   Δ = a + B (p − centroid) (least squares; one tag: its mean shift); over
   the frame interval that is each corner's velocity, and tags new in this
   frame get one too. A frame has no motion, is passed on as detected and
   teaches nothing when there is no previous frame 4–150 ms before, no tag in
   both, the shifts don't fit the field (RMS above 1.5 px at a long side of
   1280 px plus 10 % of the mean shift: a cut to another view, a wrong
   timestamp), or the correction would move a corner by more than 5 % of the
   long side. A previous frame 150–1000 ms before gives no velocities to
   correct with, only a speed for step 6.
3. **Correction.** Every corner is moved to the centroid's instant:
   c − v · (Tx (u − u_ref) / width + Ty (v − v_ref) / height). The pose
   (§5.2–5.4) and the focal keyframes (§5.5) use these corners;
   `result.detections` stay as detected, and `pose.rmsErrPx` is against the
   corrected ones.
4. **Self-calibration** (`add`, after the pose). With the pose fitted to the
   corrected corners, the residuals as a function of the readout are
   r(T) = r + D (T − T̂): D's two columns are the corners' velocities times
   their readout positions, T̂ the readout in use. The pose would refit, and
   so would the focal length (a wrong one leaves its own residuals on tilted
   views), so only the part of D outside the column space of
   J = ∂r/∂(pose, ln f) counts: A = Dᵀ P D, g = Dᵀ P r with
   P = I − J (JᵀJ)⁻¹ Jᵀ, corners weighted like the pose's Huber loss. Over
   frames, (ΣA + ridge · I) T = Σ (A T̂ − g). The ridge keeps T at 0 until the
   frames have said enough; the sums are scaled down to `infoCap` before each
   addition, so newer frames overrule older ones. A frame counts with ≥ 4 tags
   that the pose used and the previous frame saw, and a pose RMS ≤ 3 px (at
   1280 px). A frame holding still adds nothing (D ≈ 0), a fast one the most.
   |T| ≤ 40 ms per axis.
5. **Time between frames** (`FrameProcessor`). `timestampMs` is the expected
   display time, which a 60 Hz screen moves to 16.7, 33 or 50 ms after the
   frame before for a camera that delivers one every 33 ms; a velocity from
   it is off by up to a factor of two. Where the frame carries a capture time
   (`VideoFrame.timestamp`) and its interval is 0.4–2.5 × the display
   interval, that one is used; otherwise the display interval.
6. **What is left, and the focal gate.** `skewPx` is how far apart the readout
   may still leave a frame's corners across the frame: its speed (the RMS of
   the fitted field over the corners of the tags in both frames: a turn about
   the view axis or an approach moves them with no mean shift, and the
   corners' noise stays out) times the larger of what isn't known of
   the readout (30 ms / √(1 + information / ridge)) and what isn't taken out
   (a quarter of |T|: the velocity is a backward difference, half a frame
   old). The focal self-calibration is offered a frame only when that is
   ≤ 0.18 % of the long side (2.3 px at 1280 px): frames under 77 px/s before
   the readout is measured, and with a 20 ms readout measured, under about
   460 px/s. With `rollingShutter: false` nothing is measured, so it stays at
   frames held nearly still. A device that analyses only 5 frames a second
   still calibrates when held still (the speed over the gap); with frames
   more than 1 s apart nothing is offered. Before this gate the jump rule (§5.5 step 6)
   followed moving frames: 949 → 1333 → 1002 → … px in the simulated session
   below, and the demo saved whichever value was in use.

**What it costs.** One pose per frame is right for one instant. Content near
the middle of the tags in view, on the paper or above it, is drawn where the
frame shows it. Content on the paper far from there is off against the frame
by its speed × T × its distance from the centroid as a share of the frame,
where the uncorrected pose kept the paper's outline and put the error into the
height. Simulated at a median 800 px/s with a 20 ms readout: the cube's top
5.1 → 0.9 px RMS and the board origin 1.0 → 0.3 px, the tags' centres round
the page 0.9 → 3.1 px. Apps whose content is flat and spread over the whole
mat may prefer `rollingShutter: false`.

**Simulated** (tests/synthetic/pose-shutter.test.ts, shutter-pipeline.test.ts:
the demo board at 720 × 1280, hand-held at 520 mm, 0.2 px corner noise, 3 % of
tags missed, the focal length 2 % long): readouts of 20 and −30 ms along x and
25 and −12 ms along y are found within 1 ms after 12 s of quick movement, the
other axis within 2.5 ms; with the focal length 14 % short or 16 % long, 20 ms
is found within 0.3 ms; with a global shutter |T| stays under 1.5 ms. The top
of the demo's 50 mm cube against the frame: 1.4 → 0.4 px RMS moved slightly
(median 220 px/s), 5.1 → 0.9 px moved quickly (median 800 px/s). A whole
session through `FrameProcessor` (still, slight and quick stretches from four
sides): from the 68° prior the focal length goes 949 → 1134 px and then stays
within 1 %, from a saved 1282 px likewise; the readout comes out at 18–19 ms
and the cube's top while moving at 1.1 px instead of 3.7 px. On display times
alone (frames 0–67 ms apart for a true 33 ms) a 20 ms readout is measured as
about 15 ms.

**On a phone** (Android test phone, Chrome 157, one 54 s recording replayed,
DEVICE-TESTS.md 2026-11-13): its frames show little rolling shutter. A direct
search over fixed readouts on the 267 frames moving at 300–1500 px/s puts the
best fit at 0 ms along x and 5–10 ms along y, where the pose's reprojection
error is 0.85 px against 0.87 px with no correction; a 20 ms readout along x
gives 1.38 px. The estimator settled at −8 ms along y and wandered from −10
to −4.5 ms along x, and the fit with its correction was slightly worse than
without (0.83 against 0.73 px at 600–1000 px/s). The correction moved the
cube's top by 0.9 px (median) at 300–600 px/s and 2.9 px above 1000 px/s. So on
that phone the correction has no measurable benefit and its x readout is not
real. Still open: why the estimator finds an x readout there, a phone whose
frames are skewed more, and whether `VideoFrame.timestamp` is a capture clock
on iOS Safari (if not, step 5 falls back to display times there).

### 5.8 Optional DeviceMotion cues (`src/tracker/motion.ts`, `src/pose/motion.ts`)

Both `motion.gyro` and `motion.gravity` default off. The integrator handles
permission in a user gesture (RESEARCH.md §1.6). Only while running with
either enabled, the tracker listens to `devicemotion`. Each frame sends only
new readings, at most 32, in a reusable buffer sized to the batch. A row
holds seven doubles (56 bytes). Once readings start, a frame with no new
events still sends its timing and filter feedback. No sensor messages
between frames. The worker keeps the latest 64 readings for delayed
captures (the widest timing window below at 200 Hz), integrates them and transfers each independent carry
matrix to the tracker. A pause, a new board, a camera restart,
an orientation change or a non-forward clock breaks the chain.

1. Use the frame callback's `captureTime` on the event clock when available,
   including late grabs. Consecutive capture times determine the rotation
   span and carry age. Otherwise anchor at display time less
   `motion.captureLagMs` (default 0), advance by the §5.7 intervals and
   restart on a clock source change or disagreement over 40 ms. A source
   restart or loss of `captureTime` starts a fresh fallback estimate even
   within that tolerance. Never subtract a sensor timestamp from a
   `VideoFrame.timestamp` whose origin is unknown. A wrong delay can
   shift the predicted turn, especially when the phone reverses.
2. For a rear camera, rotate device x, y by the screen angle into GL camera
   axes. For `gravity` use the nearest acceleration including gravity within
   40 ms, magnitude 8.8–10.8 m/s² and |z| > 1 m/s². Assuming a level sheet
   and a downward view, orient up towards GL +Z and normalize it for §5.2.
   A rotation rate is unnecessary. Linear acceleration can bias this cue.
3. Every decode ends the current carry, even if fitting fails. A new
   anchor needs a successful fit from decoded tags that passes §5.6.
   The filter reports acceptance only when it integrates a measurement
   or resets to it. A jump held by the gate or a non-advancing timestamp
   that leaves the pose unchanged cannot seed carry. With one frame in
   flight, the next sensor batch vetoes any unaccepted measurement before
   its first use. With smoothing off, the tracker accepts the raw fit.
   Multiple fitted tags suffice. With one tag, require a single viable
   solution, a decisive gravity tie-break (§5.2), or a runner-up RMS at
   least 1.5 times the best and at least the §5.2 noise floor (0.64 px)
   above it. This extra margin only limits carry. Neither continuity nor
   repeated observations can resolve a tie for carry.
   For `gyro`, integrate alpha, beta, gamma (x, y, z in °/s) over each
   capture interval. Split at sample midpoints and right-multiply each
   local Rodrigues rotation into the last GL camera rotation. Keep the
   camera centre fixed in mm. Require two samples and coverage within
   40 ms throughout. The integration window sits `offsetMs` before the
   prediction clock and the turn is scaled by `gain` (0 to 1), both fitted
   to the anchors: whenever an anchor follows another anchor (not a carry)
   within 100 ms, integrate the samples over their interval at each offset
   from −30 to 150 ms in 15 ms steps and compare the small-angle turn
   vectors (rad) with the turn between the two fits. An offset without
   samples over the interval, or with a sensed turn over 10°, counts as
   sensing no turn. Pairs where every turn stays under 0.3° are skipped,
   pairs no offset covers too, and pairs whose fits differ by over 10° (a
   bad fit). A pair is learned at the next frame, and only if the tracker
   accepted its second fit (the veto below). Sums decay by 0.9 per pair.
   The offset whose sensed turns correlate best with the fitted ones,
   Σ g·v / √(Σ g² Σ v²), wins (0 on ties, the start). Unlike the error at
   full gain, the correlation still finds the offset when the sheet shares
   most of the turn. The gain is √(Σ fitted² / Σ sensed²) at that offset,
   capped at 1, and 0 unless the turns point the same way. Below 1 it
   means the sheet turned with the phone, so part of the sensed turn is
   not relative to the sheet. A ratio of sizes, unlike a regression slope,
   isn't shrunk by timing noise, but noise in the fits inflates it. Below
   a gain of 0.1 no carry starts and the ordinary visual hold applies, as
   with the gyro off: such a carry would hardly turn and would end at
   `maxCarryMs`, before the hold would. The offset and gain restart at
   0 ms and 1 when the prediction clock switches between `captureTime` and
   the display estimate, on every prediction reset the tracker requests
   (a pause or resume, `stop`, a worker error on a frame, a frame path
   change or a reopened camera), and on a new board. Other clock breaks and orientation changes keep them: the
   device timing stays the same. On the 2026-12 Android test the sensor matched the fits about
   90 ms before the display time (docs/improve-progress/device-test-1.md).
   Missing rates before a carry leave §5.6 and §7.2
   unchanged. After carry starts, lost coverage or expiry ends tracking.
   The tracker keeps `smoothed` null until a visual fit arrives, even if
   the worker resets its predictions on a clock or frame source change.
   A decode without a fit ends active carry with the ordinary visual
   hold. It cannot restore an expired display.
   `maxCarryMs` defaults to 150 ms and cannot exceed 250 ms.
4. During carry the visual filter still times its loss hold. The tracker
   supplies the predicted matrix as `smoothed` in both smoothing modes,
   leaves `pose` null and reports `gyro: 'carried'` and the capture age in
   `carriedMs`. During carry and the ensuing loss, `visualHold` gives the
   visual output that would have been displayed without gyro, including
   null when the hold expires or smoothing is disabled. The filter copies
   each accepted output into a reusable buffer separate from published
   `smoothed` matrices. Outside this gap `visualHold` is undefined.
   The next decode goes directly through the ordinary visual
   pipeline, including shutter and focal calibration, smoothing and spike
   checks. There is no return blend or confirmation scan.

With §4.3, a validated outline fit can continue visual prediction during
a pan. It cannot start or refresh a gyro carry. On a subsequent blank
image, integrate from the last accepted decoded pose and count the whole
interval against the carry limit. Region prediction uses only visual
fits. A missing fit clears the lock and the first return uses a full
scan. Filter feedback affects only the gyro anchor. Changing intrinsics
invalidates both prediction histories.

Demo flags `?gyro&carry=150` and `?gravity` enable the respective cues.
`?gyro=200` sets a 200 ms prediction limit independently of the visibility
limit `?carry=`. The recorder's Start tap already handles permission. Tests
are synthetic. The November Android recording has no rotation rates, and
the replay command reprocesses visual detections only.

## 6. Camera, frames and the worker (`src/camera/`, `src/worker/`, `src/tracker/`)

Sources for everything below: RESEARCH.md §1.

### 6.1 Opening the camera

Constraints: `{ audio: false, video: { facingMode: { ideal: 'environment' },
width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } } }`.
Never ask for > 30 fps by default (Safari may lower the resolution to meet it;
high-fps formats are heavily cropped). The `<video>` is `playsinline muted
autoplay`, and `play()` is called in `start()`. A video the tracker creates
itself stays in the DOM (1 × 1 px, `opacity: 0`, `pointer-events: none`):
detached or `display: none` videos may stop delivering frames on some browsers
(a DEVICE-TESTS row checks this).

**Lens pinning.** A lens switch silently changes the intrinsics, so the tracker
tries to stay on one lens:

1. `camera.deviceId` given → use it (`exact`), nothing else.
2. Open with the constraints above. After permission, `enumerateDevices()`
   has labels.
3. **iOS / WebKit**: `facingMode` opens a virtual multi-lens device
   (it switches to the ultra-wide close up). If a `videoinput` is labelled
   exactly `Back Camera` (English; labels are localised), reopen on that
   device (the plain wide lens). Otherwise stay on the virtual device and
   apply `zoom: 1` if the capabilities offer `zoom.min < 1` (wide framing).
   Report `lens: 'pinned' | 'virtual' | 'unknown'` (`LensKind`) in stats and
   the chosen label. More
   locales are added from device-test data, not guessed.
4. **Android / Chrome**: back cameras are labelled `camera N, facing back`
   (`camera2 N, …` in older Chrome; not localised; infrared ones end in
   `, infrared` and are skipped). Choose the lowest N; reopen if the current
   track isn't it.
5. Expose `listCameras()` (labels + deviceIds after permission) so apps can
   offer a picker and persist the choice.

The demo HUD shows every `videoinput` label and the chosen one, so device
tests collect real labels (DEVICE-TESTS.md).

**Exposure** (`camera.maxExposureMs`, opt-in; src/camera/exposure.ts). Motion
blur longer than about a tag cell loses tags; the automatic exposure on the
Android test phone was 10–30 ms. A shorter one costs light, so the ISO goes up.
About 1 s after each camera opens (start or reacquire,
for the automatic exposure to settle), if the track offers Image Capture's
`exposureMode: 'manual'` with `exposureTime` (100 µs units) and `iso`, and its
current exposure is longer than the maximum: set `exposureTime` to the
maximum and `iso` to current × old / new time × 0.5 (`FIRST_STEP_GAIN`), each
clamped to its range and rounded to its `step` if it has one (a camera that
rounds an ISO between steps would report more than 10 % from the one asked). The half aims low: the test phone's ISO report under its
automatic exposure was about twice the gain in use, so the full factor drew the
picture too bright (mean gray 137 → 178) until the keeper below brought the ISO
back to about half (624 → 318), and the brightest parts of the picture clipped
meanwhile, which showed as a brief colour change after Start (DEVICE-TESTS.md
2026-12-08). On a camera whose report is the gain, the first step is half as
bright and the keeper raises it in one step; a picture too dark loses nothing
the keeper can't bring back.
0.5 s later read the settings back; if the exposure time isn't the one asked
for (± 100 µs), or the ISO reported is more than 10 % from the one asked for,
ask again, up to 4 times in all (`EXPOSURE_ATTEMPTS`), then go
back to `exposureMode: 'continuous'`. On the Android test phone Chrome
resolved `applyConstraints` and took the ISO but sometimes kept 10 ms, and at
other times took both, with the same request (4 ms held on 2026-10-28 and not
on 2026-11-13, DEVICE-TESTS.md); asking once left that session at 10 ms, where
a quick pan blurs past the detector. Whether a repeat takes on that phone is
not measured yet. The outcome is
`stats.camera.exposure` (`ExposureState`: `off`, `pending`, `unsupported`,
`auto` when it was already that short, `short`, `refused`; `attempts`: how
many times the exposure in use was asked; `asking`: a request is with the camera,
sent and not yet confirmed or refused, while the frames may already show it).

A manual exposure doesn't follow the light by itself, and the ISO the phone
reports under its automatic exposure isn't always the gain in use (the first
step then gives a picture darker or brighter than the automatic one). So the
brightness is held from the image (`ExposureKeeper`): the worker reports each
frame's mean gray value (`meanGray`: every 8th pixel each way, 0–255;
`result.brightness`, `stats.camera.brightness`), its running mean while the
exposure was still automatic is the reference (unless it is under 24 or over
240: a covered lens or a burnt-out picture is nothing to hold, and the first
usable window under the manual exposure is taken instead, as when no frame came
before the first step: it aimed low, so that may be darker than the automatic
picture, never clipped), and under the manual exposure
the mean over each 0.5 s (at least 5 frames; 0.25 s from the first step until the
picture is first as bright as the reference, so a wrong first step shows less long)
is compared with it. More than 6 % off, time × ISO is changed by
(reference / mean)^p, at most × or ÷ 2 a step. p starts at 2.5; after each change
it is what that change showed (the gray value's change against the exposure's, from
the window before it to the one after), within 1–4. A gray value goes with the
light to a power of about 1 / 2.2 in a plain tone curve, and to 1 / 2 to 1 / 3.4 on
the test phone's picture of the sheet, where a fixed 1.6 took three steps and 3.2 s
to settle a too-bright first step; a fixed power more than twice the camera's own
swings for ever, which the measured one doesn't (simulated:
src/camera/exposure.test.ts). The ISO asked for is divided by what the camera made
of the last one asked for (within the 10 % that counts as taken): a camera that
always lands 8 % high would otherwise be asked for the same ISO for ever, 8 % too
bright. The change goes to the ISO first, at the maximum time (or the camera's shortest, if
that is longer); with the
ISO at its lowest the time gets shorter; with it at its highest the time gets
longer than the maximum, up to 33 ms (`long`: the blur comes back, the
brightness stays). Every change is confirmed like the first step, and a
camera that stops taking the time is left on automatic (`refused`). An
exposure left automatic (`auto`) is read again every second and shortened
once it is longer than the maximum. Simulated only (a camera whose gray value
follows light × time × gain, src/camera/exposure.test.ts): the brightness is
held within 6.5 % through four changes of light between × 0.5 and × 1.4, in
at most 12 requests; not measured on a phone.

A camera track has one exposure, and the picture behind the content is made
of the same frames the tracker analyses: the short exposure is what the user
sees too, as bright as the automatic one but grainier from the higher ISO. A
browser gives no second exposure for the preview. The maintainer on the
Android phone's picture at a fixed 4 ms and ISO 624 (2026-11-13): hard to see
clearly, and it should follow small changes of light. On the phone's own
automatic exposure the same pans lost the pose on 21 % of the frames, at
image speeds (measured end to end across each loss, so lower bounds) that a
4 ms exposure keeps under the detector's 12 px of blur for at most 58 of 62
losses (DEVICE-TESTS.md 2026-11-13, second recording): hence the short
exposure, held as bright as the automatic one. The option stays opt-in.
Chrome on Android offers it; iOS Safari has
no exposure constraints (RESEARCH.md §1.4). On the test phone, 4 ms (ISO 624)
kept a pose on 150 / 150 frames at 442 / 958 px/s where 10 ms lost 21 of 150
at 289 / 753 px/s, with the same corner error when held still (DEVICE-TESTS.md,
2026-10-23; measured with the demo's own version of this).

### 6.2 Frame path

**v0.1 path (iOS 17+, Android Chrome; one code path):** in the main-thread
`requestVideoFrameCallback`, when the worker is idle:

1. `frame = new VideoFrame(video)`.
2. Dispatch the **`grab` event** synchronously (`GrabEvent { frameId, video,
frame }`): `MatarThree` uploads `frame` into its texture ring here (§7.2).
3. `postMessage({ type: 'frame', …, displayWidth: video.videoWidth,
displayHeight: video.videoHeight, screenAngleDeg:
screen.orientation?.angle ?? 0, videoFrame: frame }, [frame])`. After the
   transfer the frame is unusable on the main thread.
4. Worker: `frame.allocationSize()` → `copyTo(buffer)` into a reused buffer;
   then `frame.close()`.
   - `NV12` / `I420` / `I420A` (and other planar YUV): the **Y plane is the
     gray image** (respect `layout[0].offset` and `stride`). WebKit camera
     frames are full-range NV12 (no conversion at all).
   - `RGBA` / `RGBX` / `BGRA` / `BGRX`: luma = (77 R + 150 G + 29 B) >> 8.
   - `format === null` (opaque, e.g. GPU-backed frames): `copyTo(buffer,
{ format: 'RGBA' })` where supported, else the tracker switches to the
     canvas path for this stream.
   - Size from the frame (`visibleRect`, `codedWidth`/`codedHeight`), **never
     from `getSettings()`** (it can report landscape for portrait frames).
   - Orientation: if `frame.rotation` (Chrome 138+) is non-zero, rotate by it.
     Otherwise, if the frame's size is the transpose of `displayWidth ×
displayHeight`, rotate by `screenAngleDeg` (the direction is confirmed by
     a DEVICE-TESTS row). The analysed image always has the orientation of
     what `<video>` shows.

Canvas `getImageData` is **never** used on the hot path when `VideoFrame` works
(Safari's fingerprinting protection can make it ~60× slower). The canvas path
(`drawImage(video)` → gray → `gray` message variant) exists for browsers
without `VideoFrame` and for opaque frames that can't be copied; there the
`grab` event has `frame: null`.

**Later (v0.2, measure first):** iOS 18+ can run `MediaStreamTrackProcessor` in
the worker on a transferred track clone (no main-thread work per frame), and
Chrome can transfer a main-thread processor's `readable`. Both need a way to
match worker frames to displayed frames (timestamps), so they aren't in v0.1.

Frame timing: `rVFC` metadata `mediaTime`/`presentedFrames` identify frames;
`timestampMs` is `performance.now()`-based (`metadata.expectedDisplayTime` or
`now`), used for filter dt. The worker times the tags' motion on the frame's
own `VideoFrame.timestamp` where that is usable (§5.7 step 5); the canvas path
has only `timestampMs`.

**Late grab.** Camera frames are presented on display refreshes, so at 30 fps on
a 60 Hz screen some arrive 16.7 ms after the previous one. A worker that takes
about 20 ms (Android, 720 × 1280) missed each of those, the likely cause of the
gap on the second Android test (29.9 fps from the camera, 26.8 analysed; the
p90 interval between analysed frames was 50 ms). The tracker remembers the newest
frame whose callback came while one was in flight (its `expectedDisplayTime` and
`mediaTime`). When the result arrives, it grabs `new VideoFrame(video)` and sends
it, with that timestamp, only if `frame.timestamp` is that `mediaTime`
(± 0.5 ms). Otherwise a newer frame is already current and its own callback is
coming, so the grabbed frame is closed unsent. This is the `videoframe` path
only, and a browser whose two timestamps differ just drops frames as before.
Still one frame in flight, never queued.

### 6.3 Worker protocol

Messages are plain objects with a `type`; buffers are transferred. The
normative types are `MainToWorker`, `WorkerToMain` and `WorkerOptions` in
`src/types.ts`:

- main → worker: `init` (board, intrinsics or null → prior from the first
  frame, options), `board`, `intrinsics` (provided/prior), `frame` (frameId,
  timestampMs, display size and screen angle, optional `motion` samples (§5.8),
  optional `captureTimeMs` for guided detection without samples, a
  `resetPrediction` flag on the first frame after a source change or pause,
  and exactly one of a transferred `videoFrame` or a transferred `gray`
  buffer), `dispose`.
- worker → main: `ready`; `result` (frameId, timestampMs, analysed size,
  detections as detected, the raw pose, optional `gyroPose` and `carriedMs`
  (§5.8), **the intrinsics and `focalSource` the
  frame was solved with**, `readoutMs` (the rolling-shutter readout in use,
  §5.7; absent means [0, 0]), `motionDtMs` (the interval to the frame before
  that its motion was timed over, §5.7 step 5; null for the first frame or a
  clock that didn't advance) and `speedPxS` (the estimator's image speed
  after this frame), which the tracker reports as `stats.shutter.dtMs` and
  `.speedPxS`, `brightness` (the frame's mean gray value, §6.1;
  `stats.camera.brightness`), timings, the gray buffer back for reuse, and
  with `debug` the test video's `debugFrameIndex`); `intrinsics` (a new estimate); `error`
  (code, message); `fallback` (the frame was opaque and can't be copied:
  the tracker switches to the canvas path). Every `frame` gets exactly one
  reply (`result`, `fallback` or `error`), so the in-flight flag always
  clears. Results also carry `frame: FrameInfo` (path, format, coded size,
  applied rotation) and, with `debug`, a ≤ 160 px gray thumbnail.

The worker is spawned with
`new Worker(new URL('../worker/main.js', import.meta.url), { type: 'module' })`
so bundlers (Vite, webpack, Turbopack) emit it as a separate same-origin chunk,
the only thing the library ever loads (CLAUDE.md core idea 1). Integrators
may pass their own `Worker` (`createTracker({ worker })`), or `worker: false`
to run inline on the main thread (tests, debugging, environments without
module workers). The inline path loads the processing code with a dynamic
`import()`, so it costs nothing when unused. If the worker fails to start (the
constructor throws, or an `error` arrives before `ready`), the tracker emits a
`worker-failed` error event and falls back to inline. The worker and inline
paths call the same `processFrame()`.

**Bundler safety**: no browser globals (`window`, `document`, `navigator`,
`Worker`, `VideoFrame`, `screen`) at module top level anywhere in `src/`;
touch them only inside functions. Importing `matar` during server-side
rendering must not throw.

### 6.4 Tracker lifecycle

`idle → starting → running ⇄ paused → stopped`, plus `error`.

- `start()` asks for the camera (permission prompt), starts the video, the
  worker and the frame loop. Call it from a user gesture.
- `document.visibilitychange` hidden, or the track fires `mute` → `paused`
  (frame loop stops; tracks stay open). Visible / `unmute` → resume; if the
  track `ended` meanwhile (iOS does this), re-acquire the camera with the same
  device and settings.
- iOS Low Power Mode caps animation frames at 30 fps; nothing assumes more.
- Every state change fires a `state` event (`StateEvent { state, previous }`).
- Errors surface as `error` events (`TrackerErrorEvent`) with a stable `code`
  (`TrackerErrorCode`): `insecure-context`, `no-camera-api`,
  `permission-denied`, `no-camera`, `camera-in-use`, `overconstrained`,
  `worker-failed`, `unknown`. An error the tracker recovers from (worker →
  inline) doesn't change the state.

## 7. `matar/three` (`src/three/`)

Peer `three ≥ 0.173` (the first release with `VideoFrameTexture`). ≤ 8 KB. The only place that knows metres:
`src/three/units.ts` exports `mmToM` (0.001).

### 7.1 Usage

```ts
const ar = new MatarThree({ tracker, renderer, camera, scene });
renderer.setAnimationLoop(() => {
  ar.update(); // applies the newest finished frame
  renderer.render(scene, camera);
});
```

The board is the world: content added to `scene` in metres in board
coordinates sits on the paper. `ar.update()`:

1. takes the newest pose event whose frame is in the texture ring;
2. sets `scene.background` to that frame's texture with the cover crop (§7.3);
3. copies the frame's own `pose.boardFromCamera` (option `pose: 'raw'`, the
   default; for a frame without one that is still tracking, the last two raw
   poses carried on to its capture time (§7.2, Timing) as in `live` below, or
   the smoothed pose before any raw one) or the smoothed pose (`pose: 'smoothed'`),
   translation × `mmToM`, into
   `camera.matrix` and `decompose`s it into `position`/`quaternion`/`scale`
   (three recomputes `matrixWorld` from these on every render, so setting
   `matrixWorld` directly would be overwritten). `matrixAutoUpdate` stays
   `true`. The camera must have no parent or an identity-transform parent;
   `MatarThree` checks this and throws otherwise.
4. sets `camera.projectionMatrix` with `makePerspective(l, r, t, b, n, f,
camera.coordinateSystem, camera.reversedDepth)` from §2.6 with the crop
   intrinsics of §7.3, `n`/`f` = `camera.near`/`camera.far` (metres), and
   `projectionMatrixInverse` = its inverse. Calling
   `camera.updateProjectionMatrix()` overwrites this until the next `update()`.
5. returns `{ tracking: smoothed !== null, frameId, carriedMs }` so apps can
   hide content when lost, or when the camera has been carried on too long
   without a pose of the frame's own (`carriedMs`, §7.2 "Carried poses").

### 7.2 Same-frame display (texture ring)

A ring of 3 `VideoFrameTexture`s (`colorSpace = SRGBColorSpace`,
`generateMipmaps = false`, linear filtering). A plain `Texture` with a video
image doesn't work (three sizes its storage from `image.width`, which is 0 for
a video), and a live `VideoTexture` re-uploads on its own frame callback, so
the frame shown would no longer be the frame analysed.

On the tracker's `grab` event for frame N (synchronous, before the transfer,
§6.2): `tex` = the oldest ring slot that isn't on screen (by a grab counter,
so frame-ID gaps and tracker restarts never overwrite the shown texture);
`tex.setFrame(e.frame ?? e.video); renderer.initTexture(tex)`, which uploads
now. Inside the frame callback the
`<video>` shows the same frame, so `e.video` is the fallback when there is no
`VideoFrame` (or, if a device test shows WebKit can't upload `VideoFrame`s to
WebGL, the only source). When pose N arrives, `update()` shows texture N with
pose N; a pose whose frame is no longer in the ring, or is older than the frame
on screen, is skipped and the last shown frame stays. With one frame in flight, 3 textures always cover "shown" and
"pending". Display latency = worker time + up to one frame, and video and
overlay always match. `background: 'none'` leaves the background to the app.

**Why raw by default.** In synced mode the pose was fitted to exactly the pixels
on screen, so it needs no smoothing to stay on the paper; the One Euro filter's
lag at slow and moderate motion (30–100 ms) made content trail the paper on the
first Android device test. Jitter of the raw pose is small for content near the
paper (RESEARCH.md §2.7). Frames without a pose (23–31 % while moving on that
phone) don't use the loss hold either. The hold is the filter state of an
older frame and lags behind it, so content jumped back for a frame during
fast moves, which looked like shaking. For example, turning at 30°/s, a hold
60 ms behind the shown frame is ≈ 2° off: ≈ 30 px at f ≈ 950 px. These frames
get the raw poses extrapolated to their own timestamp instead, and `live`
takes only raw poses as velocity samples for the same reason.

**Spikes.** Without the filter, nothing stopped a bad raw pose from reaching
the screen. Heavy motion blur can leave 1–3 badly placed tags, and one blurred
tag can put the camera tens of degrees off. So a raw pose more than 20 mm or
5° from the last two raw poses extrapolated to its timestamp is drawn like a
frame without a pose (extrapolated) and isn't a velocity
sample. On the third such pose in a row, the motion restarts there. These are
the filter's jump-gate numbers (§5.6), measured against the predicted pose
rather than the lagging filtered one. Until a pose has matched the
prediction, the velocity can come from a bad first or second pose, which had
nothing to be compared with: a pose near the last one is taken, and one near
only the pose before drops the last from the velocity. Only where the
prediction reaches: with two poses (a velocity) and at most 100 ms and 3 pose
intervals ahead, the extrapolation limits, so the first pose after a dropout
during fast motion is taken. And not for a trusted pose (`trustedPose`,
src/three/trust.ts): one fitted to 4 tags or more (`pose.usedTagIds`) whose
centres in the image lie at least half a tag side (RMS) off their best-fit
line, the "not along one line" of §5.4. It is drawn as it is, however far
from the prediction. A quick turn changes speed from one frame to the next by
more than the gate allows (at 240 °/s a frame is 8° on from the last: where
the turn slows to a third within a frame, the next pose is more than 5° from
a constant velocity), and the pose then replaced was a correct one. On the
Android test phone at a 4 ms exposure (2026-11-13: a pose on every frame) 22
poses in 48 s were replaced by the prediction, 21 of them fitted to 4–16
tags; on 19 the cube's top was drawn more than 80 px from its own pose's
(164 px median over the 22, 283 px at most). Replayed with the rule, 2 are
(from 3 tags, and from 4 in a row). In the three recordings of that day no
pose from 4 tags or more was more than 80 px from the middle of its
neighbours' (cube top; 3171 poses from 4 or more with a pose on both sides),
and the two that were came from 1 and 2 tags. Tags in one row are left to the
gate because the board's tilt about the row is held only by the tags' own
width: four 32 mm tags in a row, seen from 600 mm with 0.3 px of corner noise,
put the camera more than 20 mm off in 7 of 400 fits; with the middle two a
tag side off the row, in 1 of 400. A trusted pose can be that far off too, so
one that is off the prediction leaves the velocity unconfirmed: the poses
after it are held against the last poses as well as the prediction (as after
a first or second pose), and a pose near the one before it drops it from the
velocity. Poses more than 250 ms apart, a visual loss, a new
orientation (other intrinsics size) and a tracker state change (stop, pause,
restart) start a new motion; pose events queued before then are shown with
their own pose but add nothing to the velocity. `setBoard()`
isn't visible to `MatarThree`: if the new board puts the camera elsewhere, its
first two poses are taken for spikes and the third restarts the motion.

**Timing.** Velocities, the 100 ms and 250 ms limits and the 3-interval reach
are measured on a motion clock: the sum of the pose events' capture intervals
(`stats.shutter.dtMs`, the interval the worker timed the frame's motion over,
§5.7 step 5), not the frames' timestamps. A timestamp is the frame's expected
display time. The camera and the screen aren't in step, so a 60 Hz screen puts
frames captured 33.3 ms apart 16.7, 33.3 or 50 ms apart (in one run of the
demo in Chromium with the 30 fps fake camera, 38 of 337 intervals were 16.7 ms
and 37 were 50 ms).
A velocity over a 16.7 ms timestamp interval is twice too fast, and carried
over a following 50 ms interval it lands three capture steps on instead of one.
Above about 10 mm or 2.5° per frame (300 mm/s, 75 °/s) that prediction was
more than 20 mm or 5° from the next, correct, pose, which was then taken for a
spike and replaced by the prediction. In a simulated pan with those display
intervals (tests/replay), 5, 15 and 20 of 360 poses were replaced at peak turn
rates of 84, 126 and 188 °/s, each drawing the cube's top 100–235 px off for
that frame; on the motion clock 0, 0 and 2 are, and the cube's top stays
within 2.5, 3.7 and 5.5 px. An event without an interval (the first frame, a
tracker that reports none) advances the clock by its timestamp's step, and a
step that isn't forward (a clock running backwards) ends the motion like a
tracker restart: nothing is carried on across it. Where the frames carry no capture
clock (the canvas path, §6.2), `dtMs` is itself the timestamps' interval and
nothing changes. On the Android test phone (2026-11-13, with this timing) 52
of 1158 poses were still taken for spikes, all in quick pans, on frames where
blur had left 1–6 tags; replayed with the trusted poses above, 20 are (18 from
1–3 tags).

**Carried poses.** A null `smoothed` means display loss, even if the event
has a diagnostic raw fit. Ignore that fit, including in queued draws.
The visual output (`visualHold` when defined, otherwise `smoothed`) alone
determines visual loss. Clear velocity on receipt of a visual loss even
if the draw is skipped. A gyro carry can outlast the visual hold, or
expire while it is still active. In either case the raw spike gate keeps
exactly the visual history it would have without gyro. In smoothed mode
a drawn hold samples the actual filtered matrix at that frame's time,
even if the preceding fit was never drawn. Both pose modes display a
gyro prediction directly at capture time. Live mode adds the video lead
to its age and leaves the camera at its capture pose.
Otherwise a frame without a pose of its own (and one whose pose was
taken for a spike) is drawn with the last two poses carried on at constant
velocity, for as long as the filter's loss hold keeps `tracking` true
(300 ms). That is right for a frame or two of steady motion and wrong when the
phone speeds up or slows down. In a quick pan recorded on the Android test
phone (±17° every 0.7 s, a 10 ms exposure) the frames in the middle of every
swing found no tag for 130–230 ms: the last poses, at the turn where the phone
is nearly still, held the camera there, so the cube stood still on the screen
while the paper swung across it, and was 290–330 px (median; 720 px wide
frame) from the next measured pose when that came. `update()` returns
`carriedMs`: 0 when the frame is drawn with its own pose, otherwise how long
before it the last such frame was captured (motion clock; `Infinity` if there
is none in this motion). With `background: 'live'` the camera always stands
for the newest video frame, so there it is how long after the last frame with
its own pose that video frame is, the usual lead of the video over the poses
(33 ms, 67 ms 90th percentile, on the Android test phone) included. With
`pose: 'smoothed'` a frame counts as drawn with its own pose while the
smoothed pose is within the filter's default jump gate (20 mm, 5°) of it:
beyond that the filter held its output (§5.6). Hiding content beyond some
`carriedMs` is the app's choice. The demo hides it after 80 ms (`?carry=`; plus 70 ms in `live`
mode): in a simulation of that
pan (tests/synthetic/pan.test.ts) the cube's top is then drawn 42 px off
(median; 47 px 90th percentile) on the 2 carried frames of each loss and not
at all on the rest, against 138 px (262 px) when shown throughout.

**`background: 'live'`** trades exact registration for latency: a
`VideoTexture` of the tracker's `<video>` shows the newest camera frame (no
worker delay), and `update()` extrapolates the newest pose at constant
velocity (position linearly, rotation as `q₁ · (q₀⁻¹ q₁)^k`; the velocity
over the capture interval, see Timing) to that frame's
`expectedDisplayTime`: as far past the newest pose as that time is past the
pose's own timestamp, at most 100 ms and 3 pose intervals ahead; no
extrapolation across a gap > 250 ms. Content can swim slightly during sudden
moves. On the first Android device test (DEVICE-TESTS.md, 2026-10-21) `synced`
felt better: its background was ≈ 36 ms old at render, but `live` content
lagged its current background by 33 ms (p90 67 ms), and that showed more.
`synced` stays the default; `live` is opt-in.
Accepted by a real-three test in Chromium (Playwright,
`playwright.three.config.ts`): render, read pixels back, and check the
background is frame N's content when pose N is applied, for both texture
sources. three logs (doesn't throw) failed `texImage2D` uploads, so a WebKit
failure would show as a black or stale background: DEVICE-TESTS checks
`?bg=frame` and `?bg=video`. Whether uploads honour `VideoFrame.rotation`
(Chrome 138+) is unverified; the `video` source avoids the question.

Other behaviour: the canvas size is `renderer.domElement.getBoundingClientRect()`
(the same rect taps use), falling back to the drawing-buffer size when the
canvas isn't laid out; `update()` returns `frameId: -1` before the first
pose; `dispose()` removes the listeners, disposes the textures and clears
`scene.background` if it is matar's; `raycaster()` returns a new object.

### 7.3 Canvas fit

The canvas (Wc × Hc, CSS pixels) usually has a different aspect from the frame
(w × h). matar uses "cover": scale s = max(Wc/w, Hc/h), crop offsets
ox = (Wc − s·w)/2, oy = (Hc − s·h)/2 (≤ 0). Effective intrinsics of the visible
crop, used with W = Wc, H = Hc in §2.6:

```
fx' = s·fx    fy' = s·fy
cx' = s(cx + 0.5) + ox − 0.5    cy' = s(cy + 0.5) + oy − 0.5
```

Background texture: `repeat = (Wc/(s·w), Hc/(s·h))`, `offset = ((1 −
repeat.x)/2, (1 − repeat.y)/2)`. Taps: `ndc.x = 2(clientX − rect.left)/rect.width
− 1`, `ndc.y = 1 − 2(clientY − rect.top)/rect.height`; `ar.pointerToNdc(event)`
and `ar.raycaster(event)` use exactly this, with the projection above, so a tap
on the projection of a board point gives a ray through it.

## 8. Public API (normative)

Types not spelled out here (options, events, the tracker interface, worker
messages) are defined in `src/types.ts`, which is part of this section.

```ts
// 'matar'
export type {
  Vec2,
  Vec3,
  Mat3,
  Mat4,
  GrayImage,
  TagFamily,
  BoardTag,
  Board,
  TagDetection,
  CameraIntrinsics,
  BoardPose,
  DetectorOptions,
  Detector,
  OneEuroParams,
  PoseFilterOptions,
  PoseFilter,
  FocalSource,
  FocalEstimate,
  FocalEstimator,
  ShutterEstimator, // §5.7: the worker's stage; no factory is exported yet
  TrackerState,
  TrackerErrorCode,
  LensKind,
  ExposureState,
  CameraExposure,
  MotionOptions,
  MotionSamples,
  TrackerOptions,
  TrackerStats,
  Tracker,
  TrackerEventMap,
  PoseEvent,
  GrabEvent,
  IntrinsicsEvent,
  StateEvent,
  TrackerErrorEvent,
} from './types.js';

// tags (src/tags)
export function getFamily(name: string): TagFamily; // throws on unknown
export const DEFAULT_FAMILY: string; // §3
export function tagCells(family: string, id: number): Uint8Array; // squareCells², 1 = white

// boards (src/board)
export function createBoard(input: { family?: string; tags: readonly BoardTag[] }): Board;
// validates: family known, IDs unique and in range, sizeMm > 0, tags (with their
// white rings) don't overlap; errors name the tag IDs; returns a deep-frozen copy
export function boardTagCornersMm(tag: BoardTag): [Vec2, Vec2, Vec2, Vec2]; // board [x, z]
export function pickTagIds(family: string, count: number, seed: string): number[];
// deterministic seeded random subset, distinct (§3.1)
export function scaleBoard(board: Board, s: number): Board;
// positions and sizes × s: the print-scale correction (measured ruler / 100 mm)
export interface RectMm {
  x: number;
  y: number;
  width: number;
  height: number;
} // page mm, y down
export function layoutBorderTags(opts: {
  areaMm: RectMm; // the ring fills this rectangle's border band (§3.1)
  originMm: Vec2; // page mm of the board origin
  sizeMm: number; // tag edge (black square)
  ids: readonly number[]; // used in order (clockwise from top-left); stops when they run out
  marginMm?: number; // area edge → outer edge of the white ring, default 8
  minGapMm?: number; // between white rings, default (and at least) one cell
  keepOutMm?: readonly RectMm[]; // tags touching these are dropped
  family?: string;
}): BoardTag[]; // board coordinates, rotationDeg 0
export function tagSvg(
  family: string,
  id: number,
  opts: { sizeMm: number; quietZone?: boolean /* white ring, default true */; label?: boolean },
): string; // an <svg> element string in mm units, black square sizeMm wide
export function boardSvg(
  board: Board,
  opts: {
    pageMm: Vec2; // page width, height
    originMm: Vec2;
    rulerMm?: number; // default 100, 0 = none
    cardOutline?: boolean; // ID-1 card, default true
    title?: string;
    keepOutMm?: readonly RectMm[]; // keep the print-check block off these (the object)
  },
): string; // one page; tiled boards call it per page with that page's originMm
// The print-check block (title, note, ruler, card) goes as close to the page's
// bottom-centre as fits: ≥ 5 mm inside the page, ≥ 3 mm clear of tags, the
// origin cross and keep-outs. Throws if it can't fit (use rulerMm: 0 /
// cardOutline: false or a larger page).

// tracking (src/tracker, src/camera)
export function createTracker(opts: TrackerOptions): Tracker; // sync; start() opens the camera
// (a second, internal `env` argument injects the browser for unit tests)
export function listCameras(): Promise<{ deviceId: string; label: string; rear: boolean }[]>;
// labels are empty until camera permission was granted once

// pure stages (also usable without the tracker)
export function createDetector(opts: DetectorOptions): Detector;
export function estimatePose(
  detections: readonly TagDetection[],
  board: Board,
  intrinsics: CameraIntrinsics,
  previous?: Mat4, // boardFromCamera of the previous frame, for the ambiguity rule (§5.2)
  options?: PoseOptions, // inlierPx 4, huberPx 1.5, ambiguityRatio and upCamera (§5.2), maxIterations 10,
  //                        dropMinPx 3, dropMedianFactor 3 (§5.2–5.4)
): BoardPose | null; // not re-entrant (module-level scratch buffers); one call at a time
export function createPoseFilter(opts?: PoseFilterOptions): PoseFilter; // §5.6
export function createFocalEstimator(
  initial: { intrinsics: CameraIntrinsics; source: 'prior' | 'provided' },
  options?: Partial<FocalEstimatorOptions>, // thresholds of §5.5 (FOCAL_DEFAULTS)
): FocalEstimator; // §5.5
export function focalPrior(width: number, height: number, fovPriorDeg?: number): CameraIntrinsics;
export function projectionFromIntrinsics(k: CameraIntrinsics, near: number, far: number): Mat4;
// WebGL projection, column-major; near/far in camera-space units (§2.6)

// 'matar/three'
export class MatarThree {
  constructor(opts: {
    tracker: Tracker;
    renderer: MatarThreeRenderer; // Pick<WebGLRenderer, 'domElement' | 'initTexture'>
    camera: PerspectiveCamera; // no parent, or an identity-transform parent
    scene: Scene;
    background?: 'synced' | 'live' | 'none'; // default 'synced' (§7.2)
    pose?: 'raw' | 'smoothed'; // default 'raw': the shown frame's own pose (§7.1)
    textureSource?: 'frame' | 'video'; // upload the VideoFrame (default) or the <video>
  });
  update(): MatarThreeUpdate; // { tracking: smoothed !== null; frameId (−1 before the first pose); carriedMs (§7.2) }
  pointerToNdc(e: { clientX: number; clientY: number }): Vector2;
  raycaster(e: { clientX: number; clientY: number }): Raycaster;
  dispose(): void;
}
export const mmToM: number; // 0.001
export type { MatarThreeOptions, MatarThreeRenderer, MatarThreeUpdate };

// 'matar/testing' (src/synth/index.ts)
export function renderBoard(opts: RenderBoardOptions): GrayImage; // §9.1
export interface RenderBoardOptions {
  /* §9.1 */
}
export interface SynthPatch {
  centerMm: Vec2;
  sizeMm: Vec2;
  rotationDeg: number;
  cells?: Uint8Array; // n × n, 1 = white: a tag-like square; else a solid rectangle
  albedo?: number; // 0 … 1 of the way from ink to paper, default 0 (ink)
}
export function randomPatches(rng: () => number, opts: RandomPatchesOptions): SynthPatch[];
// strokes, blocks and tag-like squares ≥ minHammingToFamily (5) bits from every code
export function intrinsicsFromFov(width: number, height: number, hfovDeg: number): CameraIntrinsics;
export function lookAtPose(eyeMm: Vec3, targetMm: Vec3, upHint?: Vec3): Mat4; // GL boardFromCamera
export function rollPose(boardFromCamera: Mat4, rollDeg: number): Mat4;
export function randomViewPose(rng: () => number, opts: RandomViewOptions): Mat4;
export function projectBoardPoint(k: CameraIntrinsics, boardFromCamera: Mat4, p: Vec3): Vec2 | null;
export function projectBoardCorners(
  board: Board,
  k: CameraIntrinsics,
  boardFromCamera: Mat4,
): Map<number, [Vec2, Vec2, Vec2, Vec2]>;
export function mulberry32(seed: number): () => number;
export function normalSampler(rng: () => number): () => number;
export function uniform(rng: () => number, lo: number, hi: number): number;
```

`src/synth` keeps its own projection maths, independent of `src/pose`: it is
the test oracle the pose code is checked against.

Changing this section is an API change: bump the minor version while < 1.0,
note it in the commit, and update SPEC.md §4 if the shape changes.

## 9. Testing

### 9.1 Synthetic renderer (`src/synth/`)

`renderBoard(opts: RenderBoardOptions): GrayImage` (normative list in
`src/synth/render.ts`). The output size is `intrinsics.width × height`.

| Option            | Default       | Meaning                                                            |
| ----------------- | ------------- | ------------------------------------------------------------------ |
| `board`           |               | tags to draw                                                       |
| `intrinsics`      |               | camera and output size                                             |
| `boardFromCamera` |               | GL, mm; an array of poses = motion blur (averaged in linear light) |
| `supersample`     | 8             | s × s stratified samples for pixels on an edge                     |
| `blurSigmaPx`     | 0             | Gaussian blur, linear light                                        |
| `noiseSigma`      | 0             | Gaussian noise after encoding, DN (seeded)                         |
| `seed`            | 1             | noise seed (`mulberry32`)                                          |
| `inkLevel`        | 30            | encoded ink level, DN                                              |
| `paperLevel`      | 210           | encoded paper level, DN                                            |
| `backgroundLevel` | 90            | beyond the page or above the horizon, DN                           |
| `gamma`           | 2.2           | encoding gamma, 1 = linear                                         |
| `pageMm`          | endless paper | paper extent `{ min, max }`, board [x, z] mm                       |
| `patches`         | none          | `SynthPatch[]` distractors drawn below the tags (`randomPatches`)  |

- For each pixel, rays through its sample positions (pixel centres at
  integers, §2.4) hit the board plane y = 0, and the albedo there is looked up
  analytically: tag cells via `tagCells`, white ring and paper elsewhere,
  patches, background beyond the page. Adaptive: a pixel whose 4 corners and
  centre see the same value gets that value (keeps 1280 × 720 renders fast).
- Linear light throughout: average samples, Gaussian blur, map to the ink …
  paper levels, gamma-encode, add noise, clamp, quantise to `Uint8`. Blurring
  after encoding would shift edges; real cameras blur before encoding too,
  which is why the detector linearises before its edge search (§4.1 step 4).
- `randomPatches` makes text-like strokes, dark blocks and tag-like squares;
  tag-like squares are redrawn until they are ≥ 5 bits from every code of the
  family in every rotation, so zero-detection tests can't flake.
- Ground truth: `projectBoardCorners` / `projectBoardPoint` with the same
  camera. Because the rendering is exact geometry, corner errors measured
  against it are the detector's own error. `src/synth` has its own projection
  maths on purpose (independent oracle).
- Pitfalls to test for explicitly (RESEARCH.md §2.9): H vs H⁻¹, the page y-down
  vs board z, corner order, rotation sense, the 0.5 px centre convention.

### 9.2 Test layers

| Layer     | Where                                        | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit      | next to the code, `*.test.ts`                | maths identities, family table checksums, SVG structure, protocol                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Synthetic | `tests/synthetic/*.test.ts`                  | detector and pose accuracy over seeded random poses (tolerances in TASKS.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Bench     | `tests/bench/*.bench.ts` (`vitest bench`)    | per-stage timing on 1280 × 720 synthetic frames                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| e2e       | `tests/e2e/*.spec.ts` (Playwright, Chromium) | demo page with a fake camera: Chromium's `--use-fake-device-for-media-stream --use-file-for-fake-video-capture=<y4m>` fed by a Y4M rendered from `renderBoard` (`scripts/make-fake-video.ts`, output in `tests/out/`, gitignored). Each frame carries its index as 16 black/white 8 × 8 px blocks along the top-left edge (bit 15 first, white = 1); with `debug` the worker reads it into `debugFrameIndex`, so poses are compared with the right frame's ground truth. Asserts pose events near ground truth and **no network requests** beyond the page's own origin, and no request bodies at all |
| Replay    | `tests/replay/*.ts`, `tests/recordings/`     | session recordings (§9.3): simulated sessions recorded, saved and replayed; every recording from a phone in `tests/recordings/` replayed                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Device    | `docs/DEVICE-TESTS.md`                       | maintainer, real phones                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

All randomness is seeded; tests print the seed on failure.

### 9.3 Session recordings and replay (`demo/recording.ts`, `tests/replay/`)

A phone's motion can't be rendered, so the demo records it. None of this is
in the published package.

- **Recording** (format `matar-recording/1`, `demo/recording.ts`). The demo
  keeps the last 60 s and **Save recording** writes them as a JSON file on the
  device (a download; nothing is sent). Per analysed frame: frame ID,
  timestamp, arrival time, analysed size, screen angle, the intrinsics and
  focal source it was solved with, `stats.shutter` (readout, `dtMs`,
  `speedPxS`), worker time, the mean gray value (`lu`), every detection (id, 4 corners to 0.001 px,
  hamming bits, margin), the pose (`boardFromCamera`, RMS, used and rejected
  tags) and whether a smoothed pose existed. Per render whose camera changed:
  time, the frame on screen, content visible or not, the three.js camera's
  position and quaternion. Also every camera frame's display time, the motion
  sensor (`devicemotion` rotation rate and acceleration including gravity, at
  most about 100 a second; where the browser wants a permission for it, as
  iOS does, the demo asks in the Start tap), the
  board, the URL flags, the user-agent string, the camera's label and the
  report's calibration and history lines. **No image.**
- **Replay** (`tests/replay/replay.ts`; `pnpm replay <file>` with
  `--rs on|off`, `--pose raw|smoothed`, `--lost-after <ms>`, `--carry <ms>`:
  the demo's `?carry=`, recorded as `options.carryMs`). The recorded detections go
  through `FrameProcessor` again (a detector stage that hands them back; the
  motion clock rebuilt from the recorded `dt`), then the pose filter and a
  `MatarThree` without a background, which gives the camera each frame would
  be drawn with: its own pose (`measured`), a carried-on one (`predicted`),
  the smoothed one, or none (`hidden`). Frames the session never had on
  screen (two results between two renders: only the newer is shown) are
  passed over in the replay too (`skipped`), so the velocity the next
  frames are checked against is the phone's. The drawing is always the
  `frame` background's; a session recorded in `live` mode is replayed as
  `frame` would have drawn it. So a change to the shutter correction,
  the pose, the focal calibration, the filter or `MatarThree` can be tried on
  a real motion. The detector isn't run. A replay starts without the phone's
  readout and focal-estimator state: a recording that begins at Start
  (`fromStart`) replays to the recorded poses (simulated: within 0.05 mm and
  1e-4 rad, every frame drawn the same way; the demo in Chromium: within
  0.05 mm); a later one differs until the readout is measured again.
- **Analysis** (`tests/replay/analyse.ts`). Frames with a pose, how each was
  drawn, by turn-rate band; every run of frames without a pose with the
  turn rate, the blur that makes at the recorded exposure, tags found, and
  the tags that ought to have been in view (the last pose carried through
  the motion sensor's rotations), which tells blur ("not found though in
  view") from the sheet leaving the picture; and how far the cube's top was
  drawn from there on carried-on frames. The sensor's axes are not assumed
  to match the camera's: its turn rate is compared with the one between
  frames that have poses (correlation, gain, lag), and that match is printed.
- **Simulated sessions** (`tests/replay/synthetic.ts`, `session.ts`): a camera
  path with a rolling shutter through the same pipeline into the demo's own
  `Recorder`, stamped on 60 Hz refreshes about 70 ± 5 ms after capture, with
  the motion sensor that path would give. `tests/synthetic/pan.test.ts` uses
  them for a pan (the phone turning where it stands).
- **Clips** (`?clip`; `pnpm clip <clip>`, optionally `--recording <file>`;
  `scripts/clip-to-recording.ts`). The demo's **Clip** button saves 10 s of
  the camera as a video file with `MediaRecorder`, only when tapped; the
  script decodes it with `ffmpeg` (a tool for this script, not a dependency),
  runs the real detector and the pipeline on every frame and writes a
  recording. This is the only way to try a detector change on a phone's
  picture. The clip has been through the phone's video encoder, so it is
  softer than what the tracker saw.

## 10. Packaging and size

- ESM only, `tsc -p tsconfig.build.json` → `dist/` mirroring `src/` (tree-
  shakeable, `sideEffects: false`). Entry points: `matar` (`src/index.ts`),
  `matar/three` (`src/three/index.ts`), `matar/testing` (`src/synth/index.ts`),
  and the worker `dist/worker/main.js`.
- `pnpm size` (size-limit, `.size-limit.json`) checks: core entry + worker ≤ 50 KB,
  `matar/three` ≤ 8 KB (three.js excluded), min+gzip.
- The tag code table ships as a compact hex string in source, no binary asset
  fetches (core idea 1).
