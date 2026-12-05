import { describe, expect, it } from '@jest/globals';
import type { ConfigService } from '@nestjs/config';
import type { Principal } from '../../auth/principal.js';
import type { HybridRetriever, RetrievalResult } from '../../rag/hybrid-retriever.service.js';
import { HelpArticlesTool } from '../help-articles.tool.js';

const student = { id: 'student-1', kind: 'student' } as Principal;

const config = (env: Record<string, string> = {}): ConfigService =>
  ({
    get: (key: string, fallback?: string) => env[key] ?? fallback,
  }) as unknown as ConfigService;

const fakeRetriever = (
  result: Omit<RetrievalResult, 'hits'> & Partial<RetrievalResult>,
): { retriever: HybridRetriever; calls: { query: string; k: number }[] } => {
  const calls: { query: string; k: number }[] = [];
  const retriever = {
    search: (query: string, k: number) => {
      calls.push({ query, k });
      return Promise.resolve({ hits: [], ...result });
    },
  } as unknown as HybridRetriever;
  return { retriever, calls };
};

const refundsHit = {
  id: 'refunds#1',
  articleId: 'refunds',
  title: 'Refunds',
  chunkIndex: 1,
  text: 'Card refunds can take 5–10 business days to appear.',
  distance: 0.72,
  bm25: 8.4,
  ranks: { vector: 3, keyword: 1 },
};

describe('HelpArticlesTool', () => {
  it('returns the chunks with the citation fields, asking for the top 4', async () => {
    const { retriever, calls } = fakeRetriever({
      mode: 'hybrid',
      hits: [refundsHit],
      bestDistance: 0.72,
      bestBm25: 8.4,
    });
    const tool = new HelpArticlesTool(config({ RAG_MIN_BM25_SCORE: '3' }), retriever);

    const result = await tool.execute(student, { query: 'how long for a card refund?' });

    expect(calls).toEqual([{ query: 'how long for a card refund?', k: 4 }]);
    expect(result).toEqual({
      chunks: [
        {
          articleId: 'refunds',
          title: 'Refunds',
          chunkIndex: 1,
          text: 'Card refunds can take 5–10 business days to appear.',
          distance: 0.72,
        },
      ],
    });
  });

  it('leaves distance out for a chunk only the keyword index found', async () => {
    const { distance: _distance, ...keywordOnly } = refundsHit;
    const { retriever } = fakeRetriever({
      mode: 'keyword',
      hits: [keywordOnly],
      bestDistance: null,
      bestBm25: 8.4,
    });
    const tool = new HelpArticlesTool(config({ RAG_MIN_BM25_SCORE: '3' }), retriever);

    const result = (await tool.execute(student, { query: 'refund' })) as { chunks: object[] };

    expect(result.chunks[0]).toEqual({
      articleId: 'refunds',
      title: 'Refunds',
      chunkIndex: 1,
      text: 'Card refunds can take 5–10 business days to appear.',
    });
    expect(result.chunks[0]).not.toHaveProperty('distance');
  });

  it('hybrid: answers when the keyword match is strong even if the vector match is far', async () => {
    const { retriever } = fakeRetriever({
      mode: 'hybrid',
      hits: [refundsHit],
      bestDistance: 0.72,
      bestBm25: 8.4,
    });
    const tool = new HelpArticlesTool(
      config({ RAG_MAX_DISTANCE: '0.6', RAG_MIN_BM25_SCORE: '3' }),
      retriever,
    );

    expect(await tool.execute(student, { query: 'card refund 5-10 days' })).toHaveProperty(
      'chunks',
    );
  });

  it('hybrid: says "none" when the vector match is far AND the keyword match is weak', async () => {
    const { retriever } = fakeRetriever({
      mode: 'hybrid',
      hits: [refundsHit],
      bestDistance: 0.72,
      bestBm25: 1.2,
    });
    const tool = new HelpArticlesTool(
      config({ RAG_MAX_DISTANCE: '0.6', RAG_MIN_BM25_SCORE: '3' }),
      retriever,
    );

    expect(await tool.execute(student, { query: 'capital of France' })).toEqual({ result: 'none' });
  });

  it('vector mode keeps the old guard: a far best match is "none"', async () => {
    const { retriever } = fakeRetriever({
      mode: 'vector',
      hits: [refundsHit],
      bestDistance: 0.72,
      bestBm25: null,
    });
    const tool = new HelpArticlesTool(config({ RAG_MAX_DISTANCE: '0.6' }), retriever);

    expect(await tool.execute(student, { query: 'weather' })).toEqual({ result: 'none' });
  });

  it('says "none" when nothing was found', async () => {
    const { retriever } = fakeRetriever({
      mode: 'hybrid',
      hits: [],
      bestDistance: null,
      bestBm25: null,
    });
    const tool = new HelpArticlesTool(config(), retriever);

    expect(await tool.execute(student, { query: 'anything' })).toEqual({ result: 'none' });
  });

  it('defaults RAG_MIN_BM25_SCORE to 2.5 (calibrated by rag:eval)', async () => {
    const answers = async (bestBm25: number): Promise<unknown> =>
      new HelpArticlesTool(
        config(),
        fakeRetriever({ mode: 'hybrid', hits: [refundsHit], bestDistance: 0.9, bestBm25 })
          .retriever,
      ).execute(student, { query: 'q' });

    expect(await answers(2.5)).toHaveProperty('chunks');
    expect(await answers(2.4)).toEqual({ result: 'none' });
  });

  it('returns an error for a missing query, without searching', async () => {
    const { retriever, calls } = fakeRetriever({
      mode: 'vector',
      bestDistance: null,
      bestBm25: null,
    });
    const tool = new HelpArticlesTool(config(), retriever);

    expect(await tool.execute(student, {})).toEqual({ error: 'query is required.' });
    expect(calls).toHaveLength(0);
  });
});
