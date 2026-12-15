/**
 * Boards tracked together (ARCHITECTURE.md §6.5): the rules a list of boards
 * must meet, and which boards of a new list are the same as before.
 *
 * - `checkBoards(boards)`: 1 to MAX_BOARDS boards, one known tag family, every
 *   tag ID an integer of that family, no tag ID on two boards (so the union of
 *   their IDs fits in the family too). Throws a `BoardsError` (src/types.ts)
 *   with the IDs and board indices involved, before the worker sees them: a
 *   bad ID would otherwise only fail there, in the detector.
 * - `sameBoard(a, b)`: same family and the same tag list (IDs, centres, sizes,
 *   rotations, in order). Such a board is the same printed board, so its state
 *   (pose filter, the IPPE `previous`) carries over (§6.5, "setBoards").
 * - `matchBoards(before, after)`: for each new board, the index of the same
 *   board in the old list, or −1. Tag IDs are disjoint within a valid list,
 *   so a board matches at most one.
 *
 * Pure; no browser globals. Board coordinates are mm (§2.1).
 */
import { getFamily } from '../tags/index.js';
import type { Board, BoardsError, BoardsErrorCode, BoardTag } from '../types.js';

/** at most this many boards are tracked together (§6.5) */
export const MAX_BOARDS = 8;

/** IDs listed in one error message before it is cut short */
const MAX_LISTED = 12;

class BoardsErrorImpl extends Error implements BoardsError {
  readonly code: BoardsErrorCode;
  readonly ids: readonly number[];
  readonly boards: readonly number[];
  constructor(
    code: BoardsErrorCode,
    message: string,
    ids: readonly number[],
    boards: readonly number[],
  ) {
    super(`matar: ${message}`);
    this.name = 'MatarError';
    this.code = code;
    this.ids = Object.freeze([...ids]);
    this.boards = Object.freeze([...boards]);
  }
}

/** A `BoardsError`: what `createTracker` and `setBoards` throw. */
export function boardsError(
  code: BoardsErrorCode,
  message: string,
  ids: readonly number[] = [],
  boards: readonly number[] = [],
): BoardsError {
  return new BoardsErrorImpl(code, message, ids, boards);
}

function list(values: readonly number[]): string {
  const shown = values.slice(0, MAX_LISTED).join(', ');
  return values.length > MAX_LISTED ? `${shown}, … (${values.length} in all)` : shown;
}

/**
 * Throws a `BoardsError` unless `boards` can be tracked together: 1 to
 * MAX_BOARDS boards with a tag list, all of one known family, every tag ID an
 * integer in 0 … family size − 1, no tag ID on two of them.
 */
export function checkBoards(boards: readonly Board[]): void {
  if (!Array.isArray(boards) || boards.length === 0) {
    throw boardsError('invalid-boards', 'boards: give at least one board');
  }
  if (boards.length > MAX_BOARDS) {
    const extra = boards.map((_, i) => i).slice(MAX_BOARDS);
    throw boardsError(
      'too-many-boards',
      `boards: at most ${MAX_BOARDS} boards are tracked together (got ${boards.length})`,
      [],
      extra,
    );
  }
  const family = boards[0]?.family;
  const others: number[] = [];
  boards.forEach((b, i) => {
    if (b.family !== family) others.push(i);
  });
  if (others.length) {
    throw boardsError(
      'mixed-families',
      `boards: every board must use the family of board 0 (${family}); boards ${others.join(', ')} don't`,
      [],
      others,
    );
  }
  let count: number;
  try {
    count = getFamily(String(family)).count;
  } catch {
    throw boardsError('invalid-boards', `boards: unknown tag family '${family}'`, [], [0]);
  }
  const noTags: number[] = [];
  boards.forEach((b, i) => {
    if (!Array.isArray(b.tags)) noTags.push(i);
  });
  if (noTags.length) {
    throw boardsError(
      'invalid-boards',
      `boards: the tags of boards ${noTags.join(', ')} aren't a list`,
      [],
      noTags,
    );
  }
  const badIds = new Set<number>();
  const badBoards = new Set<number>();
  boards.forEach((b, i) => {
    for (const t of b.tags) {
      if (!Number.isInteger(t.id) || t.id < 0 || t.id >= count) {
        badIds.add(t.id);
        badBoards.add(i);
      }
    }
  });
  if (badIds.size) {
    const ids = [...badIds].sort((a, b) => a - b);
    const idx = [...badBoards].sort((a, b) => a - b);
    throw boardsError(
      'invalid-boards',
      `boards: tag IDs ${list(ids)} (boards ${idx.join(', ')}) aren't IDs of ${family} (integers 0…${count - 1}); make boards with createBoard`,
      ids,
      idx,
    );
  }
  const owner = new Map<number, number>();
  const shared = new Set<number>();
  const involved = new Set<number>();
  boards.forEach((b, i) => {
    for (const t of b.tags) {
      const o = owner.get(t.id);
      if (o === undefined) owner.set(t.id, i);
      else if (o !== i) {
        shared.add(t.id);
        involved.add(o);
        involved.add(i);
      }
    }
  });
  if (shared.size) {
    const ids = [...shared].sort((a, b) => a - b);
    const idx = [...involved].sort((a, b) => a - b);
    throw boardsError(
      'overlapping-ids',
      `boards: tag IDs ${list(ids)} are on more than one board (boards ${idx.join(', ')}); boards tracked together need disjoint IDs (pickTagIds with exclude)`,
      ids,
      idx,
    );
  }
}

function sameTag(a: BoardTag, b: BoardTag): boolean {
  return (
    a.id === b.id &&
    a.centerMm[0] === b.centerMm[0] &&
    a.centerMm[1] === b.centerMm[1] &&
    a.sizeMm === b.sizeMm &&
    a.rotationDeg === b.rotationDeg
  );
}

/** Same family and the same tags (IDs, centres, sizes, rotations) in the same order. */
export function sameBoard(a: Board, b: Board): boolean {
  if (a === b) return true;
  if (a.family !== b.family || a.tags.length !== b.tags.length) return false;
  for (let i = 0; i < a.tags.length; i++) {
    // `!`: i < length of both
    if (!sameTag(a.tags[i]!, b.tags[i]!)) return false;
  }
  return true;
}

/** For each board of `after`, the index of the same board (`sameBoard`) in `before`, or −1. */
export function matchBoards(before: readonly Board[], after: readonly Board[]): number[] {
  const used = new Uint8Array(before.length);
  return after.map((b) => {
    for (let i = 0; i < before.length; i++) {
      // `!`: i < before.length
      if (!used[i] && sameBoard(before[i]!, b)) {
        used[i] = 1;
        return i;
      }
    }
    return -1;
  });
}
