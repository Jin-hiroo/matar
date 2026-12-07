/**
 * Which raw poses `MatarThree` draws without asking its spike gate
 * (ARCHITECTURE.md §7.2, "Spikes"): `trustedPose(e)` is true for a pose event
 * whose pose was fitted to TRUSTED_TAGS tags or more (`pose.usedTagIds`)
 * that don't lie along one line in the image: their centres' RMS distance
 * from their best-fit line is at least TRUSTED_SPREAD mean tag sides (the
 * measure of src/pose/consensus.ts, there on the board in mm, here in px from
 * `detections`: a view at a steep tilt along the tags' short extent squeezes
 * it, which errs towards the gate).
 *
 * Why both: the poses blur throws tens of degrees off come from 1–3 tags.
 * Along one line the board's tilt about that line is held only by the tags'
 * own width: four 32 mm tags in a row, seen from 600 mm with 0.3 px of corner
 * noise, put the camera more than 20 mm off in 7 of 400 fits (28 mm at most);
 * with the middle two a tag side off the line to either side (spread 0.67) in
 * 1 of 400 (21 mm), and 48 mm off (spread 1.0) in none (15 mm). The threshold
 * is the one src/pose/consensus.ts calls "not along one line". A trusted pose
 * can still be that far off; what the gate does about it is in
 * `MatarThree.isJump` (the velocity it leaves is not relied on).
 */
import type { PoseEvent } from '../types.js';

/** a pose fitted to fewer tags than this is judged by the spike gate */
export const TRUSTED_TAGS = 4;
/** …and so is one whose tags' centres are less than this many tag sides (RMS) off one line */
export const TRUSTED_SPREAD = 0.5;

/** Is the event's raw pose one the spike gate has nothing to say about? */
export function trustedPose(e: Pick<PoseEvent, 'pose' | 'detections'>): boolean {
  const used = e.pose?.usedTagIds;
  if (!used || used.length < TRUSTED_TAGS) return false;
  let n = 0;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  let side = 0;
  for (const id of used) {
    const d = e.detections.find((x) => x.id === id);
    if (!d) continue; // a used tag the event has no corners of
    const [a, b, c, q] = d.corners;
    const x = (a[0] + b[0] + c[0] + q[0]) / 4;
    const y = (a[1] + b[1] + c[1] + q[1]) / 4;
    n++;
    sx += x;
    sy += y;
    sxx += x * x;
    sxy += x * y;
    syy += y * y;
    side +=
      (Math.hypot(b[0] - a[0], b[1] - a[1]) +
        Math.hypot(c[0] - b[0], c[1] - b[1]) +
        Math.hypot(q[0] - c[0], q[1] - c[1]) +
        Math.hypot(a[0] - q[0], a[1] - q[1])) /
      4;
  }
  if (n < TRUSTED_TAGS || !(side > 0)) return false;
  // the centres' covariance; its smaller eigenvalue is their mean squared distance from the best-fit line
  const cxx = (sxx - (sx * sx) / n) / n;
  const cxy = (sxy - (sx * sy) / n) / n;
  const cyy = (syy - (sy * sy) / n) / n;
  const off = Math.sqrt(Math.max((cxx + cyy) / 2 - Math.hypot((cxx - cyy) / 2, cxy), 0));
  return off >= (TRUSTED_SPREAD * side) / n;
}
