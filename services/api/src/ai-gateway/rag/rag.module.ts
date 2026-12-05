import { Module } from '@nestjs/common';
import { LlmModule } from '../llm/llm.module.js';
import { EmbeddingsService } from './embeddings.service.js';
import { HybridRetriever } from './hybrid-retriever.service.js';
import { KeywordIndex } from './keyword-index.service.js';
import { VectorIndex } from './vector-index.service.js';
import { VectorStoreService } from './vector-store.service.js';

/**
 * The RAG building blocks (embeddings, vector store, the vector and keyword
 * indexes and the hybrid retriever over them), reused
 * both by the running API (via AiGatewayModule) and by the standalone
 * ingest/eval scripts (via NestFactory.createApplicationContext) — one
 * place that knows how to talk to Bedrock embeddings and S3 Vectors.
 */
@Module({
  imports: [LlmModule],
  providers: [EmbeddingsService, VectorStoreService, VectorIndex, KeywordIndex, HybridRetriever],
  exports: [EmbeddingsService, VectorStoreService, VectorIndex, KeywordIndex, HybridRetriever],
})
export class RagModule {}
