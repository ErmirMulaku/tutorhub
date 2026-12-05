import type { ArticleChunk } from './chunker.js';

export type IndexName = 'vector' | 'keyword';

/** A chunk found by one index, with that index's own measure of the match. */
export interface SearchHit extends ArticleChunk {
  /** `${articleId}#${chunkIndex}` (see `chunkId`). */
  id: string;
  /** Vector index: cosine distance (lower is closer). */
  distance?: number;
  /** Keyword index: BM25 score (higher is better). */
  bm25?: number;
}

export interface SearchIndex {
  readonly name: IndexName;
  /** The `k` best hits, best first. */
  search(query: string, k: number): Promise<SearchHit[]>;
}

export const RAG_MODES = ['vector', 'keyword', 'hybrid'] as const;
export type RagMode = (typeof RAG_MODES)[number];

/**
 * `RAG_MODE`, defaulting to `hybrid` (it beat vector-only on every metric in
 * `npm run rag:eval`; see docs/ai-evaluation.md); an unknown value fails at startup.
 */
export function parseRagMode(value: string | undefined): RagMode {
  const mode = (value ?? 'hybrid').trim().toLowerCase();
  if (!(RAG_MODES as readonly string[]).includes(mode)) {
    throw new Error(`RAG_MODE must be one of ${RAG_MODES.join(', ')} (got "${value}").`);
  }
  return mode as RagMode;
}
