import { describe, expect, it } from 'vitest';
import { pickTagIds } from './ids.js';
import { hashString32, mulberry32 } from './random.js';

describe('hashString32 / mulberry32', () => {
  it('are deterministic and spread similar seeds', () => {
    expect(hashString32('board-1')).toBe(hashString32('board-1'));
    expect(hashString32('board-1')).not.toBe(hashString32('board-2'));
    expect(hashString32('')).toBe(hashString32(''));
    const a = mulberry32(1);
    const b = mulberry32(1);
    for (let i = 0; i < 10; i++) expect(a()).toBe(b());
  });

  it('mulberry32 keeps its sequence (seeded test renders and ID sets depend on it)', () => {
    const r = mulberry32(42);
    const u32 = [r(), r(), r()].map((v) => v * 2 ** 32);
    expect(u32).toEqual([2581720956, 1925393290, 3661312704]);
  });
});

describe('pickTagIds', () => {
  it('is deterministic per seed and gives distinct in-range IDs', () => {
    const a = pickTagIds('tag36h11', 40, 'my-board');
    expect(pickTagIds('tag36h11', 40, 'my-board')).toEqual(a);
    expect(new Set(a).size).toBe(40);
    for (const id of a) {
      expect(Number.isInteger(id)).toBe(true);
      expect(id).toBeGreaterThanOrEqual(0);
      expect(id).toBeLessThan(587);
    }
    expect(pickTagIds('tag36h11', 40, 'my-board-2')).not.toEqual(a);
  });

  it('extends a shorter pick for the same seed', () => {
    expect(pickTagIds('tag36h11', 60, 's').slice(0, 25)).toEqual(pickTagIds('tag36h11', 25, 's'));
  });

  it('can pick the whole family (a permutation) or nothing', () => {
    const all = pickTagIds('tag36h11', 587, 'x');
    expect([...all].sort((p, q) => p - q)).toEqual(Array.from({ length: 587 }, (_, i) => i));
    expect(pickTagIds('tag36h11', 0, 'x')).toEqual([]);
  });

  it('rejects bad counts and unknown families', () => {
    expect(() => pickTagIds('tag36h11', 588, 'x')).toThrow(/0…587/);
    expect(() => pickTagIds('tag36h11', -1, 'x')).toThrow(/count/);
    expect(() => pickTagIds('tag36h11', 2.5, 'x')).toThrow(/count/);
    expect(() => pickTagIds('nope', 1, 'x')).toThrow(/nope/);
  });

  it('reaches every ID over many seeds', () => {
    const seen = new Set<number>();
    for (let i = 0; i < 400; i++)
      for (const id of pickTagIds('tag36h11', 40, `seed-${i}`)) seen.add(id);
    expect(seen.size).toBe(587);
  });

  it('two seeds’ 40-sets share 40²/587 ≈ 2.73 IDs on average (1000 pairs)', () => {
    let total = 0;
    for (let i = 0; i < 1000; i++) {
      const a = new Set(pickTagIds('tag36h11', 40, `board-a-${i}`));
      for (const id of pickTagIds('tag36h11', 40, `board-b-${i}`)) if (a.has(id)) total++;
    }
    const mean = total / 1000;
    // expected 2.7257; the standard error over 1000 pairs is ≈ 0.05
    expect(Math.abs(mean - 1600 / 587)).toBeLessThan(0.25);
  });

  it('picks each ID about equally often', () => {
    const counts = new Array<number>(587).fill(0);
    const rounds = 2000;
    for (let i = 0; i < rounds; i++)
      for (const id of pickTagIds('tag36h11', 40, `u${i}`)) counts[id]!++;
    // expected 2000·40/587 ≈ 136.3 per ID, σ ≈ 11.3
    const expected = (rounds * 40) / 587;
    let chi2 = 0;
    for (const c of counts) chi2 += (c - expected) ** 2 / expected;
    // 586 degrees of freedom: mean 586, σ ≈ 34; 5σ bound
    expect(chi2).toBeLessThan(586 + 5 * 34);
    expect(Math.min(...counts)).toBeGreaterThan(expected / 2);
  });
});

describe('pickTagIds with exclude', () => {
  it('without exclude gives exactly what matar 0.3.0 gave (pinned)', () => {
    // printed by 0.3.0's pickTagIds before `exclude` existed
    expect(pickTagIds('tag36h11', 12, 'my-board')).toEqual([
      516, 64, 518, 542, 377, 177, 431, 351, 124, 100, 237, 365,
    ]);
    expect(pickTagIds('tag36h11', 12, 'pin-a', [])).toEqual([
      151, 238, 220, 449, 73, 36, 482, 181, 340, 43, 569, 402,
    ]);
    expect(pickTagIds('tag36h11', 8, '')).toEqual([250, 528, 2, 388, 98, 154, 518, 358]);
    expect(pickTagIds('tag36h11', 20, 'mat-3')).toEqual([
      64, 143, 575, 387, 368, 72, 339, 369, 511, 307, 475, 73, 93, 228, 123, 60, 205, 577, 78,
      235,
    ]);
    const all = pickTagIds('tag36h11', 587, 'full');
    let h = 0;
    for (const id of all) h = (Math.imul(h, 31) + id) >>> 0;
    expect(h).toBe(658298125);
    expect(all.slice(-5)).toEqual([537, 120, 200, 102, 233]);
  });

  it('is the seed’s permutation of the family with the excluded IDs left out', () => {
    const full = pickTagIds('tag36h11', 587, 'perm');
    const exclude = pickTagIds('tag36h11', 40, 'other-board');
    const ex = new Set(exclude);
    const picked = pickTagIds('tag36h11', 40, 'perm', exclude);
    expect(picked).toEqual(full.filter((id) => !ex.has(id)).slice(0, 40));
    for (const id of picked) expect(ex.has(id)).toBe(false);
  });

  it('extends a shorter pick for the same seed and exclude', () => {
    const exclude = [1, 2, 3, 516, 64];
    expect(pickTagIds('tag36h11', 50, 's', exclude).slice(0, 20)).toEqual(
      pickTagIds('tag36h11', 20, 's', exclude),
    );
    // an excluded ID is skipped; the rest keep their order
    expect(pickTagIds('tag36h11', 11, 'my-board', [64])).toEqual([
      516, 518, 542, 377, 177, 431, 351, 124, 100, 237, 365,
    ]);
  });

  it('throws when fewer than count IDs are left, and ignores IDs not in the family', () => {
    const most = Array.from({ length: 580 }, (_, i) => i);
    expect(pickTagIds('tag36h11', 7, 'x', most).sort((a, b) => a - b)).toEqual([
      580, 581, 582, 583, 584, 585, 586,
    ]);
    expect(() => pickTagIds('tag36h11', 8, 'x', most)).toThrow(/only 7 IDs/);
    expect(pickTagIds('tag36h11', 3, 'x', [-1, 587, 2.5, 9999])).toEqual(
      pickTagIds('tag36h11', 3, 'x'),
    );
    // duplicates in exclude count once
    expect(() => pickTagIds('tag36h11', 586, 'x', [5, 5, 5])).not.toThrow();
  });
});
