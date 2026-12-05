import { loadHelpArticles } from './articles.js';
import { chunkArticle, type ArticleChunk } from './chunker.js';

/**
 * One chunk id for every index: the S3 Vectors key, the keyword index and the
 * evals all use `${articleId}#${chunkIndex}`, so their results can be fused.
 */
export function chunkId(chunk: Pick<ArticleChunk, 'articleId' | 'chunkIndex'>): string {
  return `${chunk.articleId}#${chunk.chunkIndex}`;
}

/** Every help article, chunked: the same chunks `rag:ingest` embeds. */
export async function loadHelpChunks(): Promise<ArticleChunk[]> {
  const articles = await loadHelpArticles();
  return articles.flatMap((article) => chunkArticle(article));
}
