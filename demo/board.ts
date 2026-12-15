/**
 * The demo's test board (also rendered into the e2e fake camera video by
 * scripts/make-fake-video.ts): 16 tags of 32 mm around an A4 portrait page,
 * board origin at the page centre, IDs seeded from 'matar-demo'. With
 * `?boards=N` the demo tracks N such boards at once (`demoBoards`): board 0
 * is this one, the others are seeded from 'matar-demo-1', … with the IDs
 * taken before them excluded, so no two share an ID.
 */
import { createBoard, layoutBorderTags, pickTagIds } from '../src/board/index.js';
import type { Board, Vec2 } from '../src/types.js';

export const DEMO_PAGE_MM: Vec2 = [210, 297];
export const DEMO_ORIGIN_MM: Vec2 = [105, 148.5];

export function demoBoard(): Board {
  return pageBoard(pickTagIds('tag36h11', 16, 'matar-demo'));
}

/** `count` demo boards with disjoint IDs; the first is `demoBoard()`. */
export function demoBoards(count: number): Board[] {
  const boards = [demoBoard()];
  const taken = boards[0]!.tags.map((t) => t.id); // `!`: one board
  for (let i = 1; i < count; i++) {
    const b = pageBoard(pickTagIds('tag36h11', 16, `matar-demo-${i}`, taken));
    taken.push(...b.tags.map((t) => t.id));
    boards.push(b);
  }
  return boards;
}

function pageBoard(ids: number[]): Board {
  return createBoard({
    tags: layoutBorderTags({
      areaMm: { x: 0, y: 0, width: DEMO_PAGE_MM[0], height: DEMO_PAGE_MM[1] },
      originMm: DEMO_ORIGIN_MM,
      sizeMm: 32,
      ids,
    }),
  });
}
