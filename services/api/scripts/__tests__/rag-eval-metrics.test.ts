import { describe, expect, it } from '@jest/globals';
import { firstRelevantRank, summarizeMode, type CaseResult } from '../rag-eval-metrics.js';

const chunk = (articleId: string, text = ''): { articleId: string; text: string } => ({
  articleId,
  text,
});

describe('firstRelevantRank', () => {
  it('is the 1-based rank of the first chunk from the expected article', () => {
    const hits = [chunk('cancellation-policy'), chunk('refunds'), chunk('refunds')];

    expect(firstRelevantRank(hits, { expectedArticleId: 'refunds' })).toBe(2);
    expect(firstRelevantRank(hits, { expectedArticleId: 'gift-cards' })).toBeNull();
  });

  it('with mustContain, the chunk must also hold that text (the right part of the article)', () => {
    const hits = [
      chunk('refunds', 'or card issuer; this delay is standard'),
      chunk('refunds', 'can take 5–10 business days'),
    ];

    expect(firstRelevantRank(hits, { expectedArticleId: 'refunds', mustContain: '5–10' })).toBe(2);
    expect(
      firstRelevantRank(hits.slice(0, 1), { expectedArticleId: 'refunds', mustContain: '5–10' }),
    ).toBeNull();
  });
});

describe('summarizeMode', () => {
  const inScope = (
    rank: number | null,
    answered = true,
    bestBm25: number | null = 5,
    bestDistance: number | null = 0.4,
  ): CaseResult => ({
    kind: 'in',
    rank,
    answered,
    bestDistance,
    bestBm25,
  });
  const outOfScope = (
    answered: boolean,
    bestBm25: number | null = 0.5,
    bestDistance: number | null = 0.9,
  ): CaseResult => ({
    kind: 'out',
    rank: null,
    answered,
    bestDistance,
    bestBm25,
  });

  it('computes hit@1, hit@4 and MRR over the in-scope cases (checked by hand)', () => {
    // ranks 1, 2, 4, miss → hit@1 1/4, hit@4 3/4, MRR (1 + 1/2 + 1/4 + 0) / 4 = 0.4375
    const summary = summarizeMode([
      inScope(1),
      inScope(2),
      inScope(4),
      inScope(null),
      outOfScope(false),
    ]);

    expect(summary.inScopeCases).toBe(4);
    expect(summary.hitAt1).toBe(1);
    expect(summary.hitAt4).toBe(3);
    expect(summary.mrr).toBeCloseTo(0.4375, 6);
  });

  it('counts out-of-scope false positives and in-scope questions the guard rejected', () => {
    const summary = summarizeMode([
      inScope(1, true),
      inScope(1, false),
      outOfScope(true),
      outOfScope(false),
      outOfScope(true),
    ]);

    expect(summary.outOfScopeCases).toBe(3);
    expect(summary.outOfScopeFalsePositives).toBe(2);
    expect(summary.inScopeRejected).toBe(1);
  });

  it('reports the score ranges that calibrate the guard', () => {
    const summary = summarizeMode([
      inScope(1, true, 7.5, 0.35),
      inScope(2, true, 2.1, 0.55),
      outOfScope(false, 1.4, 0.82),
      outOfScope(false, null, 0.91),
    ]);

    expect(summary.calibration).toEqual({
      lowestInScopeBm25: 2.1,
      highestOutOfScopeBm25: 1.4,
      highestInScopeDistance: 0.55,
      lowestOutOfScopeDistance: 0.82,
    });
  });

  it('for hybrid, reports BM25 only where the vector match is too far (where BM25 decides)', () => {
    const summary = summarizeMode(
      [
        inScope(1, true, 2.0, 0.4), // vector is near: BM25 doesn't matter
        inScope(1, true, 3.6, 0.63), // vector far: BM25 must keep it
        inScope(1, true, 9.0, 0.79),
        outOfScope(true, 4.7, 0.59), // vector near: BM25 doesn't matter
        outOfScope(false, 1.6, 0.92), // vector far: BM25 must drop it
      ],
      { maxDistance: 0.6 },
    );

    expect(summary.calibration.whereVectorFar).toEqual({
      lowestInScopeBm25: 3.6,
      highestOutOfScopeBm25: 1.6,
    });
  });

  it('handles a mode with no scores and no cases', () => {
    const summary = summarizeMode([]);

    expect(summary.mrr).toBe(0);
    expect(summary.calibration.lowestInScopeBm25).toBeNull();
  });
});
