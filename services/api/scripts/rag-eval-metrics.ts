/** Pure metrics for `npm run rag:eval` (unit-tested in scripts/__tests__). */

export interface CaseResult {
  kind: 'in' | 'out';
  /** In-scope: 1-based rank of the first relevant chunk in the top 4, or null. */
  rank: number | null;
  /** Whether the tool's guard would return chunks (true) or "none" (false). */
  answered: boolean;
  bestDistance: number | null;
  bestBm25: number | null;
}

export interface ModeSummary {
  inScopeCases: number;
  hitAt1: number;
  hitAt4: number;
  /** Mean reciprocal rank of the first relevant chunk (0 for a miss). */
  mrr: number;
  /** In-scope questions the guard would answer with "none". */
  inScopeRejected: number;
  outOfScopeCases: number;
  /** Out-of-scope questions the guard would still answer with chunks. */
  outOfScopeFalsePositives: number;
  /** The ranges that set RAG_MIN_BM25_SCORE and RAG_MAX_DISTANCE. */
  calibration: {
    lowestInScopeBm25: number | null;
    highestOutOfScopeBm25: number | null;
    highestInScopeDistance: number | null;
    lowestOutOfScopeDistance: number | null;
    /**
     * Hybrid: BM25 only decides when the vector match is too far, so these are
     * the ranges that set RAG_MIN_BM25_SCORE (present when maxDistance is given).
     */
    whereVectorFar?: { lowestInScopeBm25: number | null; highestOutOfScopeBm25: number | null };
  };
}

/**
 * Rank of the first chunk from the expected article. With `mustContain`, the
 * chunk must also contain that text — the right part of the article, which is
 * what a chunk-boundary miss (refund-timing) gets wrong.
 */
export function firstRelevantRank(
  hits: { articleId: string; text: string }[],
  expected: { expectedArticleId: string; mustContain?: string },
): number | null {
  const index = hits.findIndex(
    (hit) =>
      hit.articleId === expected.expectedArticleId &&
      (expected.mustContain === undefined || hit.text.includes(expected.mustContain)),
  );
  return index === -1 ? null : index + 1;
}

const valuesOf = (results: CaseResult[], key: 'bestDistance' | 'bestBm25'): number[] =>
  results.map((r) => r[key]).filter((v): v is number => v !== null);
const min = (values: number[]): number | null => (values.length ? Math.min(...values) : null);
const max = (values: number[]): number | null => (values.length ? Math.max(...values) : null);

export function summarizeMode(
  results: CaseResult[],
  options: { maxDistance?: number } = {},
): ModeSummary {
  const inScope = results.filter((r) => r.kind === 'in');
  const outOfScope = results.filter((r) => r.kind === 'out');
  const ranks = inScope.map((r) => r.rank);
  const { maxDistance } = options;
  const vectorFar = (r: CaseResult): boolean =>
    maxDistance !== undefined && (r.bestDistance === null || r.bestDistance > maxDistance);
  return {
    inScopeCases: inScope.length,
    hitAt1: ranks.filter((rank) => rank === 1).length,
    hitAt4: ranks.filter((rank) => rank !== null && rank <= 4).length,
    mrr: inScope.length
      ? ranks.reduce<number>((sum, rank) => sum + (rank ? 1 / rank : 0), 0) / inScope.length
      : 0,
    inScopeRejected: inScope.filter((r) => !r.answered).length,
    outOfScopeCases: outOfScope.length,
    outOfScopeFalsePositives: outOfScope.filter((r) => r.answered).length,
    calibration: {
      lowestInScopeBm25: min(valuesOf(inScope, 'bestBm25')),
      highestOutOfScopeBm25: max(valuesOf(outOfScope, 'bestBm25')),
      highestInScopeDistance: max(valuesOf(inScope, 'bestDistance')),
      lowestOutOfScopeDistance: min(valuesOf(outOfScope, 'bestDistance')),
      ...(maxDistance === undefined
        ? {}
        : {
            whereVectorFar: {
              lowestInScopeBm25: min(valuesOf(inScope.filter(vectorFar), 'bestBm25')),
              highestOutOfScopeBm25: max(valuesOf(outOfScope.filter(vectorFar), 'bestBm25')),
            },
          }),
    },
  };
}
