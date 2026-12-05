import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { KeywordIndex } from './keyword-index.service.js';
import { reciprocalRankFusion } from './rrf.js';
import {
  parseRagMode,
  type IndexName,
  type RagMode,
  type SearchHit,
  type SearchIndex,
} from './search-index.js';
import { VectorIndex } from './vector-index.service.js';

/**
 * Default `RAG_MIN_BM25_SCORE`. From `npm run rag:eval` (2026-12-05): where the
 * vector match was too far, in-scope questions scored BM25 ≥ 3.63 and
 * out-of-scope ones ≤ 1.62; 2.5 sits between them.
 */
export const DEFAULT_MIN_BM25_SCORE = 2.5;

/** How many hits each index contributes to the fusion (RRF needs more than the final k). */
const CANDIDATES = 10;

export interface FusedHit extends SearchHit {
  /** 1-based rank in each index that found this chunk. */
  ranks: Partial<Record<IndexName, number>>;
}

export interface RetrievalResult {
  mode: RagMode;
  hits: FusedHit[];
  /** Closest vector distance among the candidates, or null if the vector index wasn't used (or failed). */
  bestDistance: number | null;
  /** Highest BM25 score among the candidates, or null if the keyword index wasn't used. */
  bestBm25: number | null;
  /** Hybrid only: the vector search failed and only keyword results were used. */
  degraded?: boolean;
}

/**
 * The "I don't know" guard. In hybrid mode a chunk is trusted if EITHER index
 * is confident, so the answer is "none" only when the vector match is too far
 * AND the keyword match is too weak. A missing measure counts as not confident.
 */
export function isOutOfScope(
  result: Pick<RetrievalResult, 'mode' | 'bestDistance' | 'bestBm25'>,
  limits: { maxDistance: number; minBm25: number },
): boolean {
  const vectorFar = result.bestDistance === null || result.bestDistance > limits.maxDistance;
  const keywordWeak = result.bestBm25 === null || result.bestBm25 < limits.minBm25;
  switch (result.mode) {
    case 'vector':
      return vectorFar;
    case 'keyword':
      return keywordWeak;
    case 'hybrid':
      return vectorFar && keywordWeak;
  }
}

/**
 * Help-center retrieval in one of three modes (`RAG_MODE`, default `hybrid`):
 * vector (S3 Vectors), keyword (in-memory BM25) or hybrid — both queried in
 * parallel and fused with Reciprocal Rank Fusion.
 */
@Injectable()
export class HybridRetriever {
  private readonly logger = new Logger(HybridRetriever.name);
  readonly mode: RagMode;

  constructor(
    @Inject(ConfigService) config: ConfigService,
    @Inject(VectorIndex) private readonly vector: SearchIndex,
    @Inject(KeywordIndex) private readonly keyword: SearchIndex,
  ) {
    this.mode = parseRagMode(config.get<string>('RAG_MODE'));
  }

  /** The `k` best chunks. `mode` overrides `RAG_MODE` (the eval compares all three). */
  async search(query: string, k: number, mode: RagMode = this.mode): Promise<RetrievalResult> {
    if (mode !== 'hybrid') {
      const index = mode === 'vector' ? this.vector : this.keyword;
      const hits = await index.search(query, k);
      return {
        mode,
        hits: hits.map((hit, i) => ({ ...hit, ranks: { [index.name]: i + 1 } })),
        bestDistance: mode === 'vector' ? (hits[0]?.distance ?? null) : null,
        bestBm25: mode === 'keyword' ? (hits[0]?.bm25 ?? null) : null,
      };
    }

    const [vectorResult, keywordResult] = await Promise.allSettled([
      this.vector.search(query, Math.max(k, CANDIDATES)),
      this.keyword.search(query, Math.max(k, CANDIDATES)),
    ]);
    if (vectorResult.status === 'rejected' && keywordResult.status === 'rejected') {
      throw vectorResult.reason;
    }
    // One index failing degrades to the other instead of failing the user's question.
    // Never log the query: it is the user's text.
    for (const [name, result] of [
      ['vector', vectorResult],
      ['keyword', keywordResult],
    ] as const) {
      if (result.status === 'rejected') {
        const reason = result.reason instanceof Error ? result.reason.name : 'unknown error';
        this.logger.warn(
          `Hybrid search: the ${name} index failed (${reason}); using the other index only.`,
        );
      }
    }
    const vectorHits = vectorResult.status === 'fulfilled' ? vectorResult.value : [];
    const keywordHits = keywordResult.status === 'fulfilled' ? keywordResult.value : [];

    const byId = new Map<string, SearchHit>();
    for (const hit of [...vectorHits, ...keywordHits]) {
      byId.set(hit.id, { ...byId.get(hit.id), ...hit });
    }
    const fused = reciprocalRankFusion([
      { name: 'vector', ids: vectorHits.map((h) => h.id) },
      { name: 'keyword', ids: keywordHits.map((h) => h.id) },
    ]);

    return {
      mode,
      hits: fused.slice(0, k).flatMap((f) => {
        const hit = byId.get(f.id);
        return hit === undefined ? [] : [{ ...hit, ranks: f.ranks }];
      }),
      bestDistance: vectorHits[0]?.distance ?? null,
      bestBm25: keywordHits[0]?.bm25 ?? null,
      ...(vectorResult.status === 'rejected' || keywordResult.status === 'rejected'
        ? { degraded: true }
        : {}),
    };
  }
}
