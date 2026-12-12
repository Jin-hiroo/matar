/**
 * 4×4 matrices, **column-major** (`Mat4`, three.js `Matrix4.elements` order,
 * ARCHITECTURE.md §2.5): element (row r, column c) is `m[4c + r]`, the
 * translation of a rigid transform is `m[12…14]`. Every `out` may alias an
 * input unless noted otherwise.
 *
 * Non-null assertions (`!`) are on fixed-size typed-array reads (indices
 * 0…15), in range by construction.
 */
import type { Mat3, Mat4 } from '../types.js';

/** Identity (column-major). */
export function mat4Identity(out: Mat4 = new Float64Array(16)): Mat4 {
  out.fill(0);
  out[0] = out[5] = out[10] = out[15] = 1;
  return out;
}

/** `a · b` (column-major). `out` may alias `a` or `b`. */
export function mat4Mul(a: Mat4, b: Mat4, out: Mat4 = new Float64Array(16)): Mat4 {
  const r = out === a || out === b ? scratch : out;
  for (let c = 0; c < 4; c++) {
    // prettier-ignore
    const b0 = b[4 * c]!, b1 = b[4 * c + 1]!, b2 = b[4 * c + 2]!, b3 = b[4 * c + 3]!;
    for (let i = 0; i < 4; i++) {
      r[4 * c + i] = a[i]! * b0 + a[4 + i]! * b1 + a[8 + i]! * b2 + a[12 + i]! * b3;
    }
  }
  if (r !== out) out.set(r);
  return out;
}

const scratch = new Float64Array(16);

/**
 * Inverse of a rigid transform [R t; 0 1] (column-major): [Rᵀ −Rᵀt; 0 1].
 * Assumes the upper-left 3×3 is a rotation.
 */
export function mat4InvertRigid(a: Mat4, out: Mat4 = new Float64Array(16)): Mat4 {
  // prettier-ignore
  const r00 = a[0]!, r10 = a[1]!, r20 = a[2]!;
  // prettier-ignore
  const r01 = a[4]!, r11 = a[5]!, r21 = a[6]!;
  // prettier-ignore
  const r02 = a[8]!, r12 = a[9]!, r22 = a[10]!;
  // prettier-ignore
  const tx = a[12]!, ty = a[13]!, tz = a[14]!;
  out[0] = r00;
  out[1] = r01;
  out[2] = r02;
  out[3] = 0;
  out[4] = r10;
  out[5] = r11;
  out[6] = r12;
  out[7] = 0;
  out[8] = r20;
  out[9] = r21;
  out[10] = r22;
  out[11] = 0;
  out[12] = -(r00 * tx + r10 * ty + r20 * tz);
  out[13] = -(r01 * tx + r11 * ty + r21 * tz);
  out[14] = -(r02 * tx + r12 * ty + r22 * tz);
  out[15] = 1;
  return out;
}

/** Rigid transform from a rotation (`Mat3`, row-major) and a translation → `Mat4` (column-major). */
export function mat4FromRotationTranslation(
  r: Mat3,
  t: ArrayLike<number>,
  out: Mat4 = new Float64Array(16),
): Mat4 {
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) out[4 * col + row] = r[3 * row + col]!;
    out[12 + row] = t[row]!;
  }
  out[3] = out[7] = out[11] = 0;
  out[15] = 1;
  return out;
}

/** Upper-left 3×3 of a `Mat4` (column-major) as a `Mat3` (row-major). */
export function mat4GetRotation(m: Mat4, out: Mat3 = new Float64Array(9)): Mat3 {
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) out[3 * row + col] = m[4 * col + row]!;
  }
  return out;
}

/** `m · v` for a homogeneous 4-vector. */
export function mat4MulVec4(
  m: Mat4,
  v: ArrayLike<number>,
  out: Float64Array = new Float64Array(4),
): Float64Array {
  // prettier-ignore
  const x = v[0]!, y = v[1]!, z = v[2]!, w = v[3]!;
  for (let i = 0; i < 4; i++) {
    out[i] = m[i]! * x + m[4 + i]! * y + m[8 + i]! * z + m[12 + i]! * w;
  }
  return out;
}
