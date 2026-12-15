/**
 * Type-level checks of `TrackerOptions` (src/types.ts, a union since 0.4):
 * single-board code written for matar 0.3.0 still compiles, and giving both
 * `board` and `boards`, or neither, is a compile error. `pnpm typecheck`
 * runs them (an unused `@ts-expect-error` fails it); the test only makes sure
 * the file is loaded. The fixtures are never called.
 */
import { describe, expect, it } from 'vitest';
import type { Board, PoseEvent, Tracker, TrackerOptions } from '../types.js';
import { createTracker } from './tracker.js';

declare const board: Board;
declare const boards: readonly Board[];
declare const video: HTMLVideoElement;

function fixtures(): unknown[] {
  return [
    // 0.3.0 usage: one board, with any other options
    createTracker({ board }),
    createTracker({ board, video, smoothing: false, worker: false, fovPriorDeg: 70 }),
    // several boards
    createTracker({ boards }),
    createTracker({ boards: [board, board], debug: true }),
    // options typed ahead of the call, either kind
    ((): TrackerOptions => ({ board, autoFocal: false }))(),
    ((): TrackerOptions => (boards.length > 1 ? { boards } : { board }))(),
    // @ts-expect-error both board and boards
    createTracker({ board, boards }),
    // @ts-expect-error neither
    createTracker({ video }),
    // @ts-expect-error neither (empty)
    createTracker({}),
  ];
}

/** 0.3.0 consumers reading a pose event and the tracker: unchanged */
function reading(t: Tracker, e: PoseEvent): unknown[] {
  t.setBoard(board);
  const x: number | undefined = e.pose?.boardFromCamera[12];
  const tracking: boolean = e.smoothed !== null;
  const first: Board | undefined = e.boards[0]?.board;
  return [x, tracking, first, t.boards.length];
}

describe('TrackerOptions types', () => {
  it('compile-time fixtures (checked by pnpm typecheck)', () => {
    expect(typeof fixtures).toBe('function');
    expect(typeof reading).toBe('function');
  });
});
