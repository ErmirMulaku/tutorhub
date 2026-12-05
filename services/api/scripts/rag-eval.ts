/**
 * Compares the help-center retrieval modes (vector, keyword, hybrid) on the
 * same cases, through the real HybridRetriever (S3 Vectors + the in-memory
 * BM25 index) and the tool's "I don't know" guard. Prints one table — hit@1,
 * hit@4, MRR, in-scope questions rejected and out-of-scope false positives —
 * plus each case's rank per mode and the score ranges that calibrate
 * RAG_MAX_DISTANCE and RAG_MIN_BM25_SCORE. Saves everything to
 * evals/results/<timestamp>-rag.json.
 *
 *   npm run rag:eval        (Titan embeddings only: well under $0.01 a run)
 */
import 'dotenv/config';
import { mkdir, writeFile } from 'node:fs/promises';
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import {
  DEFAULT_MIN_BM25_SCORE,
  HybridRetriever,
  isOutOfScope,
} from '../src/ai-gateway/rag/hybrid-retriever.service.js';
import { RagModule } from '../src/ai-gateway/rag/rag.module.js';
import { RAG_MODES, type RagMode } from '../src/ai-gateway/rag/search-index.js';
import { firstRelevantRank, summarizeMode, type CaseResult } from './rag-eval-metrics.js';

interface InScopeCase {
  id: string;
  question: string;
  expectedArticleId: string;
  /** The retrieved chunk must also contain this text (the fact, not just the article). */
  mustContain?: string;
}

const IN_SCOPE: InScopeCase[] = [
  // Paraphrased questions (the original set).
  {
    id: 'cancel-2h',
    question: 'Can I cancel 2 hours before my lesson without losing money?',
    expectedArticleId: 'cancellation-policy',
  },
  {
    id: 'move-lesson',
    question: 'How do I move my lesson to a different time?',
    expectedArticleId: 'rescheduling',
  },
  {
    id: 'refund-on-card',
    question: 'How long does it take to get my refund back on my card?',
    expectedArticleId: 'refunds',
  },
  {
    id: 'wallet-pay',
    question: 'Can I use my wallet balance to pay for a lesson?',
    expectedArticleId: 'payment-methods',
  },
  {
    id: 'redeem-gift',
    question: 'How do I redeem a TutorHub gift card?',
    expectedArticleId: 'gift-cards',
  },
  {
    id: 'wallet-cash',
    question: 'Can I withdraw my wallet balance as cash?',
    expectedArticleId: 'wallet',
  },
  {
    id: 'become-tutor',
    question: 'How do I apply to become a tutor on TutorHub?',
    expectedArticleId: 'becoming-a-tutor',
  },
  {
    id: 'tutor-paid',
    question: 'When do tutors receive payment for completed lessons?',
    expectedArticleId: 'tutor-payouts',
  },
  {
    id: 'delete-review',
    question: 'Can a tutor delete a review a student left?',
    expectedArticleId: 'reviews',
  },
  {
    id: 'card-stored',
    question: 'Does TutorHub store my credit card number?',
    expectedArticleId: 'account-and-privacy',
  },
  // The chat eval's failing case (docs/ai-evaluation.md → Known issues): the fact is "5–10".
  {
    id: 'refund-timing',
    question: 'How long does it take to get a refund after a cancelled lesson?',
    expectedArticleId: 'refunds',
    mustContain: '5–10 business days',
  },
  // Exact terms: where keyword search should help.
  {
    id: 'exact-5-10',
    question: 'My card refund says 5–10 business days, is that normal?',
    expectedArticleId: 'refunds',
    mustContain: '5–10 business days',
  },
  {
    id: 'exact-50-fee',
    question: 'Is there a 50% fee if I cancel late?',
    expectedArticleId: 'cancellation-policy',
    mustContain: '50% cancellation fee',
  },
  {
    id: 'exact-no-show',
    question: 'What happens if I am a no-show?',
    expectedArticleId: 'cancellation-policy',
    mustContain: 'no-show',
  },
  {
    id: 'exact-gift-code',
    question: 'Where do I enter my gift card code?',
    expectedArticleId: 'gift-cards',
    mustContain: 'code',
  },
  {
    id: 'exact-24h-reschedule',
    question: 'Is rescheduling free more than 24 hours before?',
    expectedArticleId: 'rescheduling',
    mustContain: '24 hours',
  },
  {
    id: 'exact-stripe-express',
    question: 'Do payouts go to a Stripe Express account?',
    expectedArticleId: 'tutor-payouts',
    mustContain: 'Stripe',
  },
];

const OUT_OF_SCOPE: { id: string; question: string }[] = [
  { id: 'capital-france', question: 'What is the capital of France?' },
  { id: 'weather-paris', question: "What's the weather like tomorrow in Paris?" },
  // Near-domain: TutorHub words, but nothing the help center answers.
  {
    id: 'football-tutor',
    question: 'Who won the football match last night? I might book a tutor later.',
  },
  { id: 'laptop-lessons', question: "What's the best laptop for online lessons?" },
];

const TOP_K = 4;

@Module({ imports: [ConfigModule.forRoot({ isGlobal: true }), RagModule] })
class EvalModule {}

const fmt = (n: number | null, digits = 2): string => (n === null ? '–' : n.toFixed(digits));

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(EvalModule, { logger: false });
  const retriever = app.get(HybridRetriever);
  const config = app.get(ConfigService);
  const limits = {
    maxDistance: Number(config.get<string>('RAG_MAX_DISTANCE', '0.6')),
    minBm25: Number(config.get<string>('RAG_MIN_BM25_SCORE', String(DEFAULT_MIN_BM25_SCORE))),
  };

  const perMode = {} as Record<RagMode, { id: string; result: CaseResult; topChunks: string[] }[]>;
  for (const mode of RAG_MODES) {
    perMode[mode] = [];
    for (const testCase of IN_SCOPE) {
      const retrieved = await retriever.search(testCase.question, TOP_K, mode);
      perMode[mode].push({
        id: testCase.id,
        topChunks: retrieved.hits.map((h) => h.id),
        result: {
          kind: 'in',
          rank: firstRelevantRank(retrieved.hits, testCase),
          answered: !isOutOfScope(retrieved, limits),
          bestDistance: retrieved.bestDistance,
          bestBm25: retrieved.bestBm25,
        },
      });
    }
    for (const testCase of OUT_OF_SCOPE) {
      const retrieved = await retriever.search(testCase.question, TOP_K, mode);
      perMode[mode].push({
        id: testCase.id,
        topChunks: retrieved.hits.map((h) => h.id),
        result: {
          kind: 'out',
          rank: null,
          answered: !isOutOfScope(retrieved, limits),
          bestDistance: retrieved.bestDistance,
          bestBm25: retrieved.bestBm25,
        },
      });
    }
  }

  const summaries = Object.fromEntries(
    RAG_MODES.map((mode) => [
      mode,
      summarizeMode(
        perMode[mode].map((c) => c.result),
        mode === 'hybrid' ? { maxDistance: limits.maxDistance } : {},
      ),
    ]),
  ) as Record<RagMode, ReturnType<typeof summarizeMode>>;

  console.log(
    `\nRAG_MAX_DISTANCE=${limits.maxDistance}  RAG_MIN_BM25_SCORE=${limits.minBm25}  (top ${TOP_K})\n`,
  );
  console.log(
    '| Mode    | hit@1 | hit@4 | MRR   | In-scope rejected | Out-of-scope false positives |',
  );
  console.log(
    '| ------- | ----- | ----- | ----- | ----------------- | ---------------------------- |',
  );
  for (const mode of RAG_MODES) {
    const s = summaries[mode];
    console.log(
      `| ${mode.padEnd(7)} | ${`${s.hitAt1}/${s.inScopeCases}`.padEnd(5)} | ${`${s.hitAt4}/${s.inScopeCases}`.padEnd(5)} | ` +
        `${s.mrr.toFixed(3)} | ${String(s.inScopeRejected).padEnd(17)} | ${`${s.outOfScopeFalsePositives}/${s.outOfScopeCases}`.padEnd(28)} |`,
    );
  }

  console.log(
    '\nRank of the first relevant chunk (– = not in the top 4; "none" = the guard would say "I don\'t know"):\n',
  );
  const width = Math.max(...[...IN_SCOPE, ...OUT_OF_SCOPE].map((c) => c.id.length));
  console.log(`${'case'.padEnd(width)}  ${RAG_MODES.map((m) => m.padEnd(10)).join('')}`);
  for (const [i, testCase] of [...IN_SCOPE, ...OUT_OF_SCOPE].entries()) {
    const cells = RAG_MODES.map((mode) => {
      const { result } = perMode[mode][i]!;
      const cell = result.kind === 'in' ? (result.rank === null ? '–' : `#${result.rank}`) : 'out';
      return `${cell}${result.answered ? '' : ' none'}`.padEnd(10);
    });
    console.log(`${testCase.id.padEnd(width)}  ${cells.join('')}`);
  }

  console.log('\nCalibration (best score per question):');
  for (const mode of RAG_MODES) {
    const c = summaries[mode].calibration;
    console.log(
      `  ${mode.padEnd(7)}  distance: in-scope ≤ ${fmt(c.highestInScopeDistance, 3)}, out-of-scope ≥ ${fmt(c.lowestOutOfScopeDistance, 3)}` +
        `   BM25: in-scope ≥ ${fmt(c.lowestInScopeBm25)}, out-of-scope ≤ ${fmt(c.highestOutOfScopeBm25)}`,
    );
  }
  const far = summaries.hybrid.calibration.whereVectorFar;
  console.log(
    `  hybrid, where the vector match is too far (> ${limits.maxDistance}) so BM25 decides: ` +
      `in-scope ≥ ${fmt(far?.lowestInScopeBm25 ?? null)}, out-of-scope ≤ ${fmt(far?.highestOutOfScopeBm25 ?? null)}` +
      ' → set RAG_MIN_BM25_SCORE between them.',
  );

  await mkdir('evals/results', { recursive: true });
  const file = `evals/results/${new Date().toISOString().replace(/[:.]/g, '-')}-rag.json`;
  await writeFile(
    file,
    JSON.stringify({ limits, topK: TOP_K, summaries, cases: perMode }, null, 2),
  );
  console.log(`\nSaved ${file}\n`);

  await app.close();
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
