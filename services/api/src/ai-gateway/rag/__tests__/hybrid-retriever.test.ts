import { describe, expect, it } from '@jest/globals';
import type { ConfigService } from '@nestjs/config';
import { HybridRetriever, isOutOfScope } from '../hybrid-retriever.service.js';
import { parseRagMode, type IndexName, type SearchHit, type SearchIndex } from '../search-index.js';

const hit = (articleId: string, chunkIndex: number, extra: Partial<SearchHit> = {}): SearchHit => ({
  id: `${articleId}#${chunkIndex}`,
  articleId,
  title: articleId,
  chunkIndex,
  text: `${articleId} text ${chunkIndex}`,
  ...extra,
});

/** A fake index that records calls and can be slowed down or made to fail. */
class FakeIndex implements SearchIndex {
  readonly calls: { query: string; k: number; at: number }[] = [];
  constructor(
    readonly name: IndexName,
    private readonly hits: SearchHit[] | Error,
    private readonly delayMs = 0,
  ) {}
  async search(query: string, k: number): Promise<SearchHit[]> {
    this.calls.push({ query, k, at: Date.now() });
    await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    if (this.hits instanceof Error) {
      throw this.hits;
    }
    return this.hits.slice(0, k);
  }
}

const config = (mode?: string): ConfigService =>
  ({ get: (key: string) => (key === 'RAG_MODE' ? mode : undefined) }) as unknown as ConfigService;

describe('HybridRetriever', () => {
  const vectorHits = [
    hit('cancellation-policy', 1, { distance: 0.31 }),
    hit('refunds', 1, { distance: 0.35 }),
    hit('rescheduling', 0, { distance: 0.4 }),
  ];
  const keywordHits = [hit('refunds', 0, { bm25: 9.1 }), hit('refunds', 1, { bm25: 6.2 })];

  it('fuses both indexes with RRF, dedupes by chunk id and keeps both measures and ranks', async () => {
    const retriever = new HybridRetriever(
      config('hybrid'),
      new FakeIndex('vector', vectorHits),
      new FakeIndex('keyword', keywordHits),
    );

    const result = await retriever.search('how long does a card refund take?', 4);

    expect(result.mode).toBe('hybrid');
    // refunds#1 is in both lists (2nd and 2nd) → first; then the two list leaders.
    expect(result.hits.map((h) => h.id)).toEqual([
      'refunds#1',
      'cancellation-policy#1',
      'refunds#0',
      'rescheduling#0',
    ]);
    expect(result.hits[0]).toMatchObject({
      distance: 0.35,
      bm25: 6.2,
      ranks: { vector: 2, keyword: 2 },
    });
    expect(result.hits[2]).toMatchObject({ bm25: 9.1, ranks: { keyword: 1 } });
    expect(result.hits[2]?.distance).toBeUndefined();
    expect(result.bestDistance).toBe(0.31);
    expect(result.bestBm25).toBe(9.1);
  });

  it('queries both indexes in parallel, with a deeper candidate list than k', async () => {
    const vector = new FakeIndex('vector', vectorHits, 50);
    const keyword = new FakeIndex('keyword', keywordHits, 50);
    const retriever = new HybridRetriever(config('hybrid'), vector, keyword);

    const started = Date.now();
    await retriever.search('refund', 2);

    expect(Date.now() - started).toBeLessThan(95); // sequential would take ≥ 100 ms
    expect(Math.abs(vector.calls[0]!.at - keyword.calls[0]!.at)).toBeLessThan(20);
    expect(vector.calls[0]?.k).toBeGreaterThanOrEqual(10);
    expect(keyword.calls[0]?.k).toBeGreaterThanOrEqual(10);
  });

  it('falls back to keyword results when the vector search fails in hybrid mode', async () => {
    const retriever = new HybridRetriever(
      config('hybrid'),
      new FakeIndex('vector', new Error('S3 Vectors unavailable')),
      new FakeIndex('keyword', keywordHits),
    );

    const result = await retriever.search('refund', 4);

    expect(result.degraded).toBe(true);
    expect(result.hits.map((h) => h.id)).toEqual(['refunds#0', 'refunds#1']);
    expect(result.bestDistance).toBeNull();
  });

  it('fails when both indexes fail', async () => {
    const retriever = new HybridRetriever(
      config('hybrid'),
      new FakeIndex('vector', new Error('vector down')),
      new FakeIndex('keyword', new Error('keyword down')),
    );

    await expect(retriever.search('refund', 4)).rejects.toThrow('vector down');
  });

  it('defaults to hybrid when RAG_MODE is not set', () => {
    const retriever = new HybridRetriever(
      config(undefined),
      new FakeIndex('vector', vectorHits),
      new FakeIndex('keyword', keywordHits),
    );

    expect(retriever.mode).toBe('hybrid');
  });

  it('uses only the vector index in vector mode', async () => {
    const keyword = new FakeIndex('keyword', keywordHits);
    const retriever = new HybridRetriever(
      config('vector'),
      new FakeIndex('vector', vectorHits),
      keyword,
    );

    const result = await retriever.search('refund', 2);

    expect(result.mode).toBe('vector');
    expect(result.hits.map((h) => h.id)).toEqual(['cancellation-policy#1', 'refunds#1']);
    expect(result.hits[0]?.ranks).toEqual({ vector: 1 });
    expect(result.bestDistance).toBe(0.31);
    expect(result.bestBm25).toBeNull();
    expect(keyword.calls).toHaveLength(0);
  });

  it('uses only the keyword index in keyword mode, and a per-call mode overrides the default', async () => {
    const vector = new FakeIndex('vector', vectorHits);
    const retriever = new HybridRetriever(
      config('vector'),
      vector,
      new FakeIndex('keyword', keywordHits),
    );

    const result = await retriever.search('refund', 4, 'keyword');

    expect(result.mode).toBe('keyword');
    expect(result.hits.map((h) => h.id)).toEqual(['refunds#0', 'refunds#1']);
    expect(result.bestBm25).toBe(9.1);
    expect(vector.calls).toHaveLength(0);
  });

  it('does not fall back in vector mode: the error reaches the caller', async () => {
    const retriever = new HybridRetriever(
      config('vector'),
      new FakeIndex('vector', new Error('S3 Vectors unavailable')),
      new FakeIndex('keyword', keywordHits),
    );

    await expect(retriever.search('refund', 4)).rejects.toThrow('S3 Vectors unavailable');
  });
});

describe('isOutOfScope', () => {
  const limits = { maxDistance: 0.6, minBm25: 3 };
  const near = 0.4;
  const far = 0.8;

  it('vector mode: only the distance counts', () => {
    expect(isOutOfScope({ mode: 'vector', bestDistance: near, bestBm25: null }, limits)).toBe(
      false,
    );
    expect(isOutOfScope({ mode: 'vector', bestDistance: far, bestBm25: 50 }, limits)).toBe(true);
    expect(isOutOfScope({ mode: 'vector', bestDistance: null, bestBm25: null }, limits)).toBe(true);
  });

  it('keyword mode: only the BM25 score counts', () => {
    expect(isOutOfScope({ mode: 'keyword', bestDistance: null, bestBm25: 5 }, limits)).toBe(false);
    expect(isOutOfScope({ mode: 'keyword', bestDistance: near, bestBm25: 1 }, limits)).toBe(true);
    expect(isOutOfScope({ mode: 'keyword', bestDistance: null, bestBm25: null }, limits)).toBe(
      true,
    );
  });

  it('hybrid mode: "none" only when the vector is too far AND the keyword score too low', () => {
    expect(isOutOfScope({ mode: 'hybrid', bestDistance: far, bestBm25: 1 }, limits)).toBe(true);
    expect(isOutOfScope({ mode: 'hybrid', bestDistance: far, bestBm25: 5 }, limits)).toBe(false);
    expect(isOutOfScope({ mode: 'hybrid', bestDistance: near, bestBm25: 1 }, limits)).toBe(false);
    // Vector search failed (degraded): the keyword score decides.
    expect(isOutOfScope({ mode: 'hybrid', bestDistance: null, bestBm25: 1 }, limits)).toBe(true);
    expect(isOutOfScope({ mode: 'hybrid', bestDistance: null, bestBm25: 5 }, limits)).toBe(false);
  });

  it('treats the limits as inclusive bounds of "in scope"', () => {
    expect(isOutOfScope({ mode: 'vector', bestDistance: 0.6, bestBm25: null }, limits)).toBe(false);
    expect(isOutOfScope({ mode: 'keyword', bestDistance: null, bestBm25: 3 }, limits)).toBe(false);
  });
});

describe('parseRagMode', () => {
  it('defaults to hybrid (chosen by rag:eval) and accepts the three modes, case-insensitively', () => {
    expect(parseRagMode(undefined)).toBe('hybrid');
    expect(parseRagMode('vector')).toBe('vector');
    expect(parseRagMode('keyword')).toBe('keyword');
    expect(parseRagMode(' Hybrid ')).toBe('hybrid');
  });

  it('rejects anything else', () => {
    expect(() => parseRagMode('semantic')).toThrow(
      /RAG_MODE must be one of vector, keyword, hybrid/,
    );
  });
});
