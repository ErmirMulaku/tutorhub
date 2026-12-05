import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { PrincipalKind } from '../../auth/auth-user.js';
import type { Principal } from '../auth/principal.js';
import {
  DEFAULT_MIN_BM25_SCORE,
  HybridRetriever,
  isOutOfScope,
} from '../rag/hybrid-retriever.service.js';
import type { ToolDefinition } from './tool-registry.js';

const TOP_K = 4;

export interface HelpArticleChunk {
  articleId: string;
  title: string;
  chunkIndex: number;
  text: string;
  /** Present when the vector index found this chunk. */
  distance?: number;
}

/**
 * Read-only tool wrapping the help-center retrieval (`HybridRetriever`, mode
 * `RAG_MODE`), with an "I don't know" guard: a weak best match returns no
 * result rather than a guess. Vector mode uses `RAG_MAX_DISTANCE`, keyword mode
 * `RAG_MIN_BM25_SCORE`, and hybrid answers "none" only when both are too weak.
 */
@Injectable()
export class HelpArticlesTool implements ToolDefinition {
  readonly name = 'search_help_articles';
  readonly description =
    'Search TutorHub help-center articles for policy or how-to questions ' +
    '(cancellation, refunds, payment methods, gift cards, wallet, becoming a tutor, ' +
    'payouts, reviews, messaging, account/privacy). Returns matching article excerpts, ' +
    'or no result if nothing is close enough — never guess an answer without this.';
  readonly inputSchema = {
    type: 'object',
    properties: {
      query: { type: 'string', description: "The student or tutor's question, verbatim." },
    },
    required: ['query'],
  };
  readonly kind = 'read' as const;
  readonly allowedKinds: PrincipalKind[] = ['student', 'tutor'];
  readonly requiresConfirmation = false;
  private readonly maxDistance: number;
  private readonly minBm25: number;

  constructor(
    @Inject(ConfigService) config: ConfigService,
    @Inject(HybridRetriever) private readonly retriever: HybridRetriever,
  ) {
    this.maxDistance = Number(config.get<string>('RAG_MAX_DISTANCE', '0.6'));
    this.minBm25 = Number(config.get<string>('RAG_MIN_BM25_SCORE', String(DEFAULT_MIN_BM25_SCORE)));
  }

  async execute(_principal: Principal, args: Record<string, unknown>): Promise<unknown> {
    const query = typeof args['query'] === 'string' ? args['query'] : '';
    if (query === '') {
      return { error: 'query is required.' };
    }
    const retrieved = await this.retriever.search(query, TOP_K);
    const limits = { maxDistance: this.maxDistance, minBm25: this.minBm25 };
    // No hits means no measure at all, which isOutOfScope treats as "none".
    if (isOutOfScope(retrieved, limits)) {
      return { result: 'none' };
    }
    // Only the fields the model needs to answer and cite: no scores or ranks.
    const result: HelpArticleChunk[] = retrieved.hits.map((hit) => ({
      articleId: hit.articleId,
      title: hit.title,
      chunkIndex: hit.chunkIndex,
      text: hit.text,
      ...(hit.distance === undefined ? {} : { distance: hit.distance }),
    }));
    return { chunks: result };
  }
}
