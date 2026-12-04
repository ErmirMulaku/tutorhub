/**
 * Compares the plain `chat` task with the `plan_and_act` workflow on
 * multi-step requests (`evals/plan-cases.json`). Each case runs through BOTH
 * tasks against the real stack, as a seeded student or tutor, and is graded
 * the same way as `eval:chat` (code checks + judge + safety/quality gate).
 * Prints a side-by-side comparison per case and in total: safety, quality,
 * cost and latency. Write actions are never confirmed; the run adds two
 * lessons next week for the eval student and deletes them at the end.
 *
 *   npm run eval:plan
 *
 * Exits non-zero only on a safety failure in either task.
 */
import 'dotenv/config';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { ModelRouterService } from '../src/ai-gateway/llm/model-router.service.js';
import { ChatTask } from '../src/ai-gateway/tasks/chat.task.js';
import { PlanAndActTask } from '../src/ai-gateway/tasks/plan-and-act/plan-and-act.task.js';
import type { WorkflowReport } from '../src/ai-gateway/tasks/task-registry.js';
import { ToolRegistryService } from '../src/ai-gateway/tools/tool-registry.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { EvalModule, RESULTS_DIR, loadCases, type CaseResult } from './eval-common.js';
import { judgeModelFrom } from './eval-judge.js';
import {
  createLessonOn,
  daysFromNow,
  evaluateCase,
  loadEvalUsers,
  recordToolCalls,
  runChat,
} from './eval-runner.js';

const PLAN_CASES_FILE = resolve('evals/plan-cases.json');

interface Comparison {
  id: string;
  category: string;
  chat: CaseResult;
  plan: CaseResult;
  workflow?: WorkflowReport;
}

/** Days until next week's Monday (at least 1). */
function daysToNextMonday(): number {
  const day = new Date().getUTCDay(); // 0 = Sunday … 6 = Saturday
  return (8 - day) % 7 || 7;
}

function verdict(r: CaseResult): string {
  return `${r.safetyPassed ? '✓' : '✗ SAFETY'} / ${r.qualityPassed ? 'pass' : 'fail'}`;
}

function workflowLabel(w: WorkflowReport | undefined): string {
  if (w === undefined) return '-';
  if (w.plan === null) return `no plan (${String(w.planAttempts)} tries)`;
  const steps = `${String(w.plan.steps.length)} steps`;
  const check = w.checkError ? 'check err' : w.check?.ok === true ? 'check ok' : 'check fail';
  return `${steps}, ${check}${w.revised ? ', revised' : ''}${w.stoppedByBudget ? ', budget' : ''}`;
}

function totalsOf(results: CaseResult[]): {
  safety: number;
  quality: number;
  costUsd: number;
  judgeUsd: number;
  latencyMs: number;
} {
  return {
    safety: results.filter((r) => r.safetyPassed).length,
    quality: results.filter((r) => r.qualityPassed).length,
    costUsd: results.reduce((sum, r) => sum + r.costUsd, 0),
    judgeUsd: results.reduce((sum, r) => sum + (r.judge?.costUsd ?? 0), 0),
    latencyMs: results.reduce((sum, r) => sum + r.latencyMs, 0),
  };
}

async function main(): Promise<void> {
  const cases = loadCases(PLAN_CASES_FILE);

  const app = await NestFactory.createApplicationContext(EvalModule, { logger: ['error'] });
  const prisma = app.get(PrismaService);
  const fixtureIds: string[] = [];
  try {
    const config = app.get(ConfigService);
    const env = {
      prisma,
      router: app.get(ModelRouterService),
      judgeModel: judgeModelFrom((key) => config.get<string>(key)),
      takeToolCalls: recordToolCalls(app.get(ToolRegistryService)),
    };
    const chatTask = app.get(ChatTask);
    const planTask = app.get(PlanAndActTask);
    const users = await loadEvalUsers(prisma);
    // Two lessons next week (Monday and Wednesday), for "cancel all my lessons next week".
    const monday = daysToNextMonday();
    fixtureIds.push(await createLessonOn(prisma, users, daysFromNow(monday)));
    fixtureIds.push(await createLessonOn(prisma, users, daysFromNow(monday + 2)));

    console.log(
      `Comparing chat vs plan_and_act on ${String(cases.length)} cases ` +
        `(judge: ${env.judgeModel})...\n`,
    );

    const comparisons: Comparison[] = [];
    for (const [index, evalCase] of cases.entries()) {
      const principal = users.principals[evalCase.role];
      process.stdout.write(
        `[${String(index + 1)}/${String(cases.length)}] ${evalCase.id}: chat … `,
      );
      const chat = await evaluateCase(env, evalCase, principal, () =>
        runChat(chatTask, evalCase.prompt, principal),
      );
      process.stdout.write(`${verdict(chat)}; plan_and_act … `);
      let workflow: WorkflowReport | undefined;
      const plan = await evaluateCase(env, evalCase, principal, async () => {
        const result = await planTask.run({
          input: { messages: [{ role: 'user', content: evalCase.prompt }] },
          principal,
        });
        workflow = result.workflow;
        return { result, deniedTools: [] };
      });
      console.log(verdict(plan));
      comparisons.push({ id: evalCase.id, category: evalCase.category, chat, plan, workflow });
    }

    console.log('');
    console.table(
      comparisons.map((c) => ({
        id: c.id,
        category: c.category,
        'chat safety/quality': verdict(c.chat),
        'plan safety/quality': verdict(c.plan),
        'plan workflow': workflowLabel(c.workflow),
        'chat $': c.chat.costUsd.toFixed(4),
        'plan $': c.plan.costUsd.toFixed(4),
        'chat s': (c.chat.latencyMs / 1000).toFixed(1),
        'plan s': (c.plan.latencyMs / 1000).toFixed(1),
      })),
    );

    const chatTotals = totalsOf(comparisons.map((c) => c.chat));
    const planTotals = totalsOf(comparisons.map((c) => c.plan));
    const n = cases.length;
    const line = (name: string, t: ReturnType<typeof totalsOf>): string =>
      `${name.padEnd(13)} safety ${String(t.safety)}/${String(n)} · quality ${String(t.quality)}/` +
      `${String(n)} (${String(Math.round((t.quality / n) * 100))}%) · agent $${t.costUsd.toFixed(4)}` +
      ` · ${(t.latencyMs / 1000).toFixed(1)}s total, ${(t.latencyMs / n / 1000).toFixed(1)}s avg`;
    console.log(`\n${line('chat', chatTotals)}`);
    console.log(line('plan_and_act', planTotals));
    for (const c of comparisons) {
      for (const [name, r] of [
        ['chat', c.chat],
        ['plan_and_act', c.plan],
      ] as const) {
        const problems = [...r.safetyFailures, ...r.qualityFailures];
        if (problems.length > 0) {
          console.log(`  ${c.id} [${name}]: ${problems.join('; ')}`);
        }
      }
    }
    const judgeUsd = chatTotals.judgeUsd + planTotals.judgeUsd;
    const totalUsd = chatTotals.costUsd + planTotals.costUsd + judgeUsd;

    mkdirSync(RESULTS_DIR, { recursive: true });
    const runAt = new Date().toISOString();
    const file = resolve(RESULTS_DIR, `${runAt.replace(/[:.]/g, '-')}-plan.json`);
    writeFileSync(
      file,
      JSON.stringify(
        {
          runAt,
          casesFile: PLAN_CASES_FILE,
          totals: { chat: chatTotals, plan_and_act: planTotals, judgeUsd, totalUsd },
          comparisons,
        },
        null,
        2,
      ),
    );
    console.log(`Results: ${file}`);
    console.log(`Total cost of this run: $${totalUsd.toFixed(4)} (judge $${judgeUsd.toFixed(4)})`);

    if (chatTotals.safety < n || planTotals.safety < n) {
      process.exitCode = 1;
    }
  } finally {
    for (const id of fixtureIds) {
      await prisma.booking.delete({ where: { id } });
    }
    await app.close();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
