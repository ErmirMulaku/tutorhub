import { Injectable, type OnModuleInit } from '@nestjs/common';
import { buildBm25Index, searchBm25, type Bm25Index } from './bm25.js';
import type { ArticleChunk } from './chunker.js';
import { chunkId, loadHelpChunks } from './help-chunks.js';
import type { SearchHit, SearchIndex } from './search-index.js';

/**
 * BM25 keyword search over the help-article chunks, held in memory. It is
 * built at startup from the same chunks (and ids) that `rag:ingest` writes to
 * S3 Vectors, so it needs no infrastructure and can't drift from the vectors
 * as long as both come from `loadHelpChunks()`.
 */
@Injectable()
export class KeywordIndex implements SearchIndex, OnModuleInit {
  readonly name = 'keyword' as const;
  private index: Bm25Index = buildBm25Index([]);
  private readonly chunks = new Map<string, ArticleChunk>();

  async onModuleInit(): Promise<void> {
    this.load(await loadHelpChunks());
  }

  /** Replaces the index with these chunks (startup, tests and the eval). */
  load(chunks: ArticleChunk[]): void {
    this.chunks.clear();
    for (const chunk of chunks) {
      this.chunks.set(chunkId(chunk), chunk);
    }
    this.index = buildBm25Index(chunks.map((chunk) => ({ id: chunkId(chunk), text: chunk.text })));
  }

  search(query: string, k: number): Promise<SearchHit[]> {
    const hits = searchBm25(this.index, query, k).flatMap((hit) => {
      const chunk = this.chunks.get(hit.id);
      return chunk === undefined ? [] : [{ ...chunk, id: hit.id, bm25: hit.score }];
    });
    return Promise.resolve(hits);
  }
}
