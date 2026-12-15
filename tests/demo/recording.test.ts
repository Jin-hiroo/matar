/**
 * The demo's recording rows (demo/recording.ts) with several boards: a
 * board-0 recording keeps only board 0's tags, so replaying it sees the same
 * tags its pose was solved from.
 */
import { describe, expect, it } from 'vitest';
import { frameRow } from '../../demo/recording.js';
import type { PoseEvent, TagDetection, TrackerStats } from '../../src/types.js';

const STATS = {
  workerMs: 3,
  focal: { fx: 500, source: 'prior', stdDevPct: null },
  shutter: { readoutMs: [0, 0], dtMs: 33, speedPxS: 0 },
  camera: { brightness: null },
} as unknown as TrackerStats;

function det(id: number): TagDetection {
  return {
    id,
    corners: [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ],
    hammingBits: 0,
    margin: 40,
  };
}

const EVENT = {
  frameId: 7,
  timestampMs: 233,
  pose: null,
  detections: [det(1), det(20), det(2), det(21)],
  intrinsics: { width: 640, height: 480, fx: 500, fy: 500, cx: 319.5, cy: 239.5 },
  stats: STATS,
} as unknown as PoseEvent;

describe('demo recording rows', () => {
  it("keep only the recorded board's tags; all of them without a list", () => {
    expect(frameRow(EVENT, 250, 0, new Set([1, 2])).tags.map((t) => t[0])).toEqual([1, 2]);
    expect(frameRow(EVENT, 250, 0).tags.map((t) => t[0])).toEqual([1, 20, 2, 21]);
  });
});
