/**
 * Seeded tag-ID sets (ARCHITECTURE.md §3.1): different boards should use
 * different random subsets of the family so a neighbour's tags rarely match.
 * Two random 40-of-587 sets share 40² / 587 ≈ 2.73 IDs on average. Boards
 * tracked together must not share any (§6.5): `exclude` picks around the IDs
 * already taken.
 *
 * Algorithm: `hashString32(seed)` seeds `mulberry32`, then a Fisher–Yates
 * shuffle over all IDs 0 … count − 1 of the family, run step by step: each
 * step fixes the next ID of the seed's permutation of the family (and draws
 * one random number), whatever is excluded. The result is the first `count`
 * IDs of that permutation not in `exclude`. So an empty `exclude` gives the
 * partial shuffle of matar 0.3.0 exactly, and excluding IDs never changes the
 * order of the others. Pure and deterministic: the same (family, count, seed,
 * exclude) gives the same list on every platform.
 */
import { getFamily } from '../tags/index.js';
import { hashString32, mulberry32 } from './random.js';

/**
 * `count` distinct IDs of `family`, picked at random but deterministically from
 * `seed`, none of them in `exclude`. Returned in pick order (not sorted): the
 * first `count` IDs of the seed's permutation of the family that aren't
 * excluded. A longer list for the same seed and `exclude` starts with the
 * shorter one, and `exclude = []` (the default) gives what matar 0.3.0 gave.
 * Throws on an unknown family, a non-string seed, a count that is not an
 * integer in 0 … family size, or fewer than `count` IDs left after `exclude`.
 * Entries of `exclude` that aren't IDs of the family are ignored.
 */
export function pickTagIds(
  family: string,
  count: number,
  seed: string,
  exclude: readonly number[] = [],
): number[] {
  const n = getFamily(family).count;
  if (!Number.isInteger(count) || count < 0 || count > n) {
    throw new Error(
      `matar: pickTagIds: count must be an integer in 0…${n} for ${family} (got ${count})`,
    );
  }
  if (typeof seed !== 'string') throw new Error('matar: pickTagIds: seed must be a string');
  const excluded = new Uint8Array(n);
  let left = n;
  for (const id of exclude) {
    if (Number.isInteger(id) && id >= 0 && id < n && !excluded[id]) {
      excluded[id] = 1;
      left--;
    }
  }
  if (count > left) {
    throw new Error(
      `matar: pickTagIds: only ${left} IDs of ${family} are left after exclude (asked for ${count})`,
    );
  }
  const rng = mulberry32(hashString32(seed));
  const pool = new Uint32Array(n);
  for (let i = 0; i < n; i++) pool[i] = i;
  const out: number[] = [];
  for (let i = 0; out.length < count; i++) {
    // i < n holds: count ≤ left, and every step fixes one more of the n IDs
    const j = i + Math.floor(rng() * (n - i));
    const t = pool[i] as number;
    pool[i] = pool[j] as number;
    pool[j] = t;
    const id = pool[i] as number;
    if (!excluded[id]) out.push(id);
  }
  return out;
}
