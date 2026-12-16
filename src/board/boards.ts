/**
 * Boards tracked together (ARCHITECTURE.md §6.5): the rules a list of boards
 * must meet, and which boards of a new list are the same as before.
 *
 * - `checkBoards(boards)`: 1 to MAX_BOARDS boards, one known tag family (a
 *   string), every tag ID an integer of that family with a finite geometry
 *   (centre, size > 0, rotation), no tag ID on two boards (so the union of
 *   their IDs fits in the family too). Throws a `BoardsError` (src/types.ts)
 *   with the IDs and board indices involved. The tracker runs it before the
 *   worker sees the boards, and the worker again before it takes them.
 * - `snapshotBoard(board)`: a deep-frozen copy of a board's data fields
 *   (family; each tag's ID, centre, size, rotation), not throwing on plain
 *   data and keeping malformed data malformed, so that
 *   `checkBoards` judges, and everything after uses, data the caller can no
 *   longer change.
 * - `sameBoard(a, b)`: same family and the same tag list (IDs, centres, sizes,
 *   rotations, in order). Such a board is the same printed board, so its state
 *   (pose filter, the IPPE `previous`) carries over (§6.5, "setBoards").
 * - `matchBoards(before, after)`: for each new board, the index of the same
 *   board in the old list, or −1. Tag IDs are disjoint within a valid list,
 *   so a board with tags matches at most one; boards with empty tag lists are
 *   all equal, and are matched in order (each old board at most once).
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
    const extra = Array.from({ length: boards.length - MAX_BOARDS }, (_, i) => MAX_BOARDS + i);
    throw boardsError(
      'too-many-boards',
      `boards: at most ${MAX_BOARDS} boards are tracked together (got ${boards.length})`,
      [],
      extra,
    );
  }
  // every index, not forEach: a missing slot ([a, , b]) is no board either
  const notBoards: number[] = [];
  for (let i = 0; i < boards.length; i++) {
    const b: unknown = boards[i];
    if (typeof b !== 'object' || b === null || typeof (b as Board).family !== 'string') {
      notBoards.push(i);
    }
  }
  if (notBoards.length) {
    throw boardsError(
      'invalid-boards',
      `boards: boards ${notBoards.join(', ')} aren't boards (an object with a family name and tags)`,
      [],
      notBoards,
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
    count = getFamily(family as string).count; // `as`: checked to be a string above
  } catch {
    throw boardsError('invalid-boards', `boards: unknown tag family '${family}'`, [], [0]);
  }
  const noTags: number[] = [];
  boards.forEach((b, i) => {
    if (!isTagList(b.tags)) noTags.push(i);
  });
  if (noTags.length) {
    throw boardsError(
      'invalid-boards',
      `boards: the tags of boards ${noTags.join(', ')} aren't a list of tags with a numeric ID, a finite centre [x, z], size > 0 and rotation`,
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

/** every index, not `every`: a missing slot (`new Array(1)`) is no tag */
function isTagList(tags: unknown): boolean {
  if (!Array.isArray(tags)) return false;
  for (let j = 0; j < tags.length; j++) if (!isTagShape(tags[j])) return false;
  return true;
}

/**
 * The ID only has to be a number here (so the error lists numbers, never
 * coerces an object): the range check after this names the bad ones.
 */
function isTagShape(t: unknown): boolean {
  if (typeof t !== 'object' || t === null) return false;
  const { id, centerMm: c, sizeMm, rotationDeg } = t as BoardTag;
  return (
    typeof id === 'number' &&
    Array.isArray(c) &&
    c.length === 2 &&
    Number.isFinite(c[0]) &&
    Number.isFinite(c[1]) &&
    Number.isFinite(sizeMm) &&
    sizeMm > 0 &&
    Number.isFinite(rotationDeg)
  );
}

/**
 * A deep-frozen copy of a board's data fields: `family`, and per tag `id`,
 * `centerMm`, `sizeMm`, `rotationDeg` (anything else, e.g. an app's own
 * fields, is left out). A malformed board gives a copy `checkBoards`
 * rejects: a centre that isn't an array of exactly two values (`[x, y, z]`,
 * `{ 0: x, 1: z }`) gets a centre of NaN, never a pair taken from it, and a
 * tag list with a missing or non-object tag becomes `INVALID_TAGS` (copying
 * stops there, so a preallocated `new Array(100000)` costs nothing). It
 * doesn't throw on plain data (fields that read without throwing), and
 * doesn't call the tag list's own `map`.
 */
export function snapshotBoard(b: Board): Board {
  const src = b as Partial<Board> | null | undefined;
  const tags: unknown = src?.tags;
  return Object.freeze({
    family: src?.family as string,
    tags: Array.isArray(tags) ? snapshotTags(tags) : (tags as readonly BoardTag[]),
  });
}

function snapshotTags(tags: readonly unknown[]): readonly BoardTag[] {
  const out: BoardTag[] = [];
  for (let j = 0; j < tags.length; j++) {
    const t = tags[j];
    if (typeof t !== 'object' || t === null) return INVALID_TAGS;
    out.push(snapshotTag(t));
  }
  return Object.freeze(out);
}

/** a tag list `checkBoards` rejects (a tag with no ID or geometry) */
const INVALID_TAGS: readonly BoardTag[] = Object.freeze([snapshotTag(undefined)]);

function snapshotTag(t: unknown): BoardTag {
  const s = t as Partial<BoardTag> | null | undefined;
  const c: unknown = s?.centerMm;
  const pair: unknown[] = Array.isArray(c) && c.length === 2 ? [c[0], c[1]] : [NaN, NaN];
  return Object.freeze({
    id: s?.id as number,
    centerMm: Object.freeze(pair) as unknown as BoardTag['centerMm'],
    sizeMm: s?.sizeMm as number,
    rotationDeg: s?.rotationDeg as number,
  });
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
