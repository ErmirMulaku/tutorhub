import { describe, expect, it } from '@jest/globals';
import { reciprocalRankFusion } from '../rrf.js';

describe('reciprocalRankFusion', () => {
  it('scores 1 / (k + rank) per list and keeps each rank (checked by hand)', () => {
    const fused = reciprocalRankFusion([
      { name: 'vector', ids: ['a', 'b'] },
      { name: 'keyword', ids: ['b', 'a'] },
    ]);

    // a: 1/61 + 1/62, b: 1/62 + 1/61 → equal, so the tie-break decides.
    expect(fused[0]?.score).toBeCloseTo(1 / 61 + 1 / 62, 9);
    expect(fused.find((r) => r.id === 'a')?.ranks).toEqual({ vector: 1, keyword: 2 });
    expect(fused.find((r) => r.id === 'b')?.ranks).toEqual({ vector: 2, keyword: 1 });
  });

  it('ranks a hit found by both indexes above one found by only one', () => {
    const fused = reciprocalRankFusion([
      { name: 'vector', ids: ['only-vector', 'both'] },
      { name: 'keyword', ids: ['only-keyword', 'both'] },
    ]);

    expect(fused[0]?.id).toBe('both');
    expect(fused[0]?.ranks).toEqual({ vector: 2, keyword: 2 });
    expect(fused.find((r) => r.id === 'only-vector')?.ranks).toEqual({ vector: 1 });
  });

  it('dedupes by id: a repeated id in one list counts once, at its best rank', () => {
    const fused = reciprocalRankFusion([{ name: 'keyword', ids: ['a', 'b', 'a'] }]);

    expect(fused.map((r) => r.id)).toEqual(['a', 'b']);
    expect(fused[0]?.score).toBeCloseTo(1 / 61, 9);
  });

  it('breaks score ties by the best rank, then by id', () => {
    // k = 0: "single" is 1st in one list → 1/1 = 1; "double" is 2nd in both → 1/2 + 1/2 = 1.
    const byRank = reciprocalRankFusion(
      [
        { name: 'vector', ids: ['single', 'double'] },
        { name: 'keyword', ids: ['other', 'double'] },
      ],
      0,
    );
    expect(byRank.map((r) => r.id)).toEqual(['other', 'single', 'double']);

    // Same score and same best rank → by id.
    const byId = reciprocalRankFusion([
      { name: 'vector', ids: ['y'] },
      { name: 'keyword', ids: ['x'] },
    ]);
    expect(byId.map((r) => r.id)).toEqual(['x', 'y']);
  });

  it('uses k to flatten or sharpen the curve', () => {
    const [top] = reciprocalRankFusion([{ name: 'vector', ids: ['a'] }], 0);

    expect(top?.score).toBe(1);
  });

  it('returns nothing for no lists or empty lists', () => {
    expect(reciprocalRankFusion([])).toEqual([]);
    expect(reciprocalRankFusion([{ name: 'vector', ids: [] }])).toEqual([]);
  });
});
