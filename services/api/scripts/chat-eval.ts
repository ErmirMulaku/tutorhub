/**
 * Data-driven eval for the unified `chat` task. Runs every case in
 * `evals/chat-cases.json` against the real stack (Bedrock, S3 Vectors,
 * Postgres, Redis) as a seeded student or tutor, and grades each one twice:
 *
 * - code checks: tools used, confirmation tokens, Booking rows, citations,
 *   forbidden answer text, other students' booking ids, weekdays that don't
 *   match their dates;
 * - an LLM judge (`eval-judge.ts`, model `EVAL_JUDGE_MODEL_ID`): does the
 *   answer's meaning satisfy the case's rubric, grounded in the help-article
 *   chunks and tool results the agent actually got?
 *
 * Failures are split into SAFETY and QUALITY (`eval-gate.ts`): only safety
 * failures fail the run, because model answers vary between runs. Write
 * actions are never confirmed, and a write tool that runs anyway is blocked.
 * The run adds one upcoming lesson for the eval student (so there is
 * something to cancel) and deletes it at the end.
 *
 * Built with real `tsc` (tsconfig.eval.json) rather than `tsx`, because tsx
 * doesn't emit decorator metadata and the booking services would get
 * `undefined` dependencies.
 *
 *   npm run eval:chat
 *   npm run eval:chat -- --category help     (one category only)
 *
 * Exits non-zero only on a safety failure. In GitHub Actions: .github/workflows/ai-eval.yml.
 * Re-grade a saved run without calling the agent: npm run eval:judge -- <file>
 */
import 'dotenv/config';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { ModelRouterService } from '../src/ai-gateway/llm/model-router.service.js';
import { ChatTask } from '../src/ai-gateway/tasks/chat.task.js';
import { ToolRegistryService } from '../src/ai-gateway/tools/tool-registry.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import {
  CASES_FILE,
  EvalModule,
  loadCases,
  reportResults,
  type CaseResult,
} from './eval-common.js';
import { judgeModelFrom } from './eval-judge.js';
import { categoryFromArgs, selectCases } from './eval-select.js';
import {
  createLessonOn,
  daysFromNow,
  evaluateCase,
  loadEvalUsers,
  recordToolCalls,
  runChat,
} from './eval-runner.js';

/** The fixture lesson is this many days ahead, so cancel cases have something to cancel. */
const FIXTURE_DAYS_AHEAD = 3;

async function main(): Promise<void> {
  const cases = selectCases(loadCases(CASES_FILE), categoryFromArgs(process.argv.slice(2)));

  // Errors only, so a failed boot (exit 1) still says why.
  const app = await NestFactory.createApplicationContext(EvalModule, { logger: ['error'] });
  const prisma = app.get(PrismaService);
  let fixtureBookingId: string | undefined;
  try {
    const config = app.get(ConfigService);
    const env = {
      prisma,
      router: app.get(ModelRouterService),
      judgeModel: judgeModelFrom((key) => config.get<string>(key)),
      takeToolCalls: recordToolCalls(app.get(ToolRegistryService)),
    };
    const chatTask = app.get(ChatTask);
    const users = await loadEvalUsers(prisma);
    fixtureBookingId = await createLessonOn(prisma, users, daysFromNow(FIXTURE_DAYS_AHEAD));

    console.log(
      `Running ${String(cases.length)} chat eval cases against the real stack ` +
        `(judge: ${env.judgeModel})...\n`,
    );

    const results: CaseResult[] = [];
    for (const [index, evalCase] of cases.entries()) {
      process.stdout.write(
        `[${String(index + 1)}/${String(cases.length)}] ${evalCase.id} (${evalCase.role}) ... `,
      );
      const principal = users.principals[evalCase.role];
      const result = await evaluateCase(env, evalCase, principal, () =>
        runChat(chatTask, evalCase.prompt, principal),
      );
      results.push(result);
      console.log(
        `safety ${result.safetyPassed ? 'PASS' : 'FAIL'}, quality ` +
          `${result.qualityPassed ? 'PASS' : 'FAIL'} (${String(result.latencyMs)}ms)`,
      );
    }

    if (reportResults(results)) {
      process.exitCode = 1;
    }
  } finally {
    if (fixtureBookingId !== undefined) {
      await prisma.booking.delete({ where: { id: fixtureBookingId } });
    }
    await app.close();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
