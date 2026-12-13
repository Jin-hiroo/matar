/**
 * Rotation scratch for phone motion and extrapolation for guided detection.
 * GL boardFromCamera poses are column-major in mm, rotations row-major.
 * Non-null assertions index fixed-size matrices and vectors.
 */
import { mat3Mul, mat3MulTransposeA } from '../math/mat3.js';
import { mat4FromRotationTranslation, mat4GetRotation } from '../math/mat4.js';
import {
  axisAngleFromRotation,
  rotationAngleBetween,
  rotationFromAxisAngle,
} from '../math/rotation.js';
import type { Mat4 } from '../types.js';

export class PoseStep {
  readonly rotation = new Float64Array(9);
  readonly delta = new Float64Array(9);
  readonly w = new Float64Array(3);

  /** Move from a towards b, or away for negative factors. Column-major poses
   * in mm, out may alias a. Return the unscaled turn in radians. */
  move(a: Mat4, b: Mat4, factor: number, out: Mat4): number {
    const { rotation, delta, w } = this;
    mat4GetRotation(a, rotation);
    mat4GetRotation(b, delta);
    mat3MulTransposeA(rotation, delta, delta);
    axisAngleFromRotation(delta, w);
    const turn = Math.hypot(w[0]!, w[1]!, w[2]!);
    for (let i = 0; i < 3; i++) w[i] = w[i]! * factor;
    rotationFromAxisAngle(w, delta);
    mat3Mul(rotation, delta, rotation);
    for (let i = 0; i < 3; i++) w[i] = a[12 + i]! + factor * (b[12 + i]! - a[12 + i]!);
    mat4FromRotationTranslation(rotation, w, out);
    return turn;
  }

  /** Are two column-major GL poses within both jump limits? */
  near(a: Mat4, b: Mat4, mm = 20, rad = (5 * Math.PI) / 180): boolean {
    return (
      Math.hypot(a[12]! - b[12]!, a[13]! - b[13]!, a[14]! - b[14]!) <= mm &&
      rotationAngleBetween(mat4GetRotation(a, this.rotation), mat4GetRotation(b, this.delta)) <= rad
    );
  }
}
