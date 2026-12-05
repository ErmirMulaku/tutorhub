import { describe, expect, it } from '@jest/globals';
import type { ArticleChunk } from '../chunker.js';
import { chunkId, loadHelpChunks } from '../help-chunks.js';
import { KeywordIndex } from '../keyword-index.service.js';

const chunk = (articleId: string, chunkIndex: number, text: string): ArticleChunk => ({
  articleId,
  title: articleId,
  chunkIndex,
  text,
});

describe('KeywordIndex', () => {
  it('returns chunks with their id, fields and BM25 score, best first', async () => {
    const index = new KeywordIndex();
    index.load([
      chunk('refunds', 0, 'Wallet refunds are instant.'),
      chunk('refunds', 1, 'Card refunds can take 5–10 business days to appear.'),
      chunk('payouts', 0, 'Tutors are paid weekly.'),
    ]);

    const hits = await index.search('card refund 5-10 days', 4);

    expect(hits[0]).toMatchObject({
      id: 'refunds#1',
      articleId: 'refunds',
      title: 'refunds',
      chunkIndex: 1,
      text: 'Card refunds can take 5–10 business days to appear.',
    });
    expect(hits[0]?.bm25).toBeGreaterThan(0);
    expect(hits.map((h) => h.id)).not.toContain('payouts#0');
  });

  it('is empty before it is loaded', async () => {
    expect(await new KeywordIndex().search('refund', 4)).toEqual([]);
  });

  it('indexes the real help articles with the same ids as the vector store', async () => {
    const chunks = await loadHelpChunks();
    const index = new KeywordIndex();
    await index.onModuleInit();

    const hits = await index.search('card refund 5–10 business days', 4);

    expect(hits[0]?.articleId).toBe('refunds');
    expect(hits[0]?.text).toContain('5–10 business days');
    // Every hit id is one of the chunk ids rag:ingest writes.
    const ids = new Set(chunks.map(chunkId));
    expect(hits.every((h) => ids.has(h.id))).toBe(true);
  });
});
