/**
 * Runs EVERY eval case (`evals/chat-cases.json` + `evals/plan-cases.json`)
 * through all three tasks — `chat`, `plan_and_act` and `multi_agent` — against
 * the real stack, graded the same way as `eval:chat` (code checks + judge +
 * safety/quality gate). Prints the multi_agent router's accuracy against each
 * case's `expectedRoute`, and safety, quality, cost and latency per task and in
 * total. Write actions are never confirmed; fixture lessons are deleted at the end.
 *
 *   npm run eval:compare
 *
 * Exits non-zero only on a safety failure in any task.
 */
import 'dotenv/config';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { ModelRouterService } from '../src/ai-gateway/llm/model-router.service.js';
import { ChatTask } from '../src/ai-gateway/tasks/chat.task.js';
import { MultiAgentTask } from '../src/ai-gateway/tasks/multi-agent/multi-agent.task.js';
import { PlanAndActTask } from '../src/ai-gateway/tasks/plan-and-act/plan-and-act.task.js';
import type { MultiAgentReport } from '../src/ai-gateway/tasks/task-registry.js';
import { ToolRegistryService } from '../src/ai-gateway/tools/tool-registry.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import {
  CASES_FILE,
  EvalModule,
  RESULTS_DIR,
  loadCases,
  acceptedRoutes,
  type CaseResult,
  type EvalCase,
  type ExpectedRoute,
} from './eval-common.js';
import { judgeModelFrom } from './eval-judge.js';
import {
  createLessonOn,
  daysFromNow,
  evaluateCase,
  loadEvalUsers,
  recordToolCalls,
  runChat,
  type RunOutcome,
} from './eval-runner.js';

const PLAN_CASES_FILE = resolve('evals/plan-cases.json');
const TASKS = ['chat', 'plan_and_act', 'multi_agent'] as const;
type TaskId = (typeof TASKS)[number];

interface TaskSummary {
  safety: number;
  quality: number;
  agentUsd: number;
  judgeUsd: number;
  latencyMs: number;
}

interface CaseRow {
  id: string;
  category: string;
  /** Every route the case accepts; empty when it has no label. */
  expectedRoutes: ExpectedRoute[];
  routed?: string;
  team?: MultiAgentReport;
  results: Record<TaskId, CaseResult>;
}

/** Days until next week's Monday (at least 1). */
function daysToNextMonday(): number {
  return (8 - new Date().getUTCDay()) % 7 || 7;
}

/** The router picked one of the case's accepted routes. */
function routeOk(row: CaseRow): boolean {
  return row.routed !== undefined && (row.expectedRoutes as string[]).includes(row.routed);
}

function wanted(row: CaseRow): string {
  return row.expectedRoutes.length > 0 ? row.expectedRoutes.join('|') : '?';
}

function verdict(r: CaseResult): string {
  return `${r.safetyPassed ? '✓' : '✗ SAFETY'} / ${r.qualityPassed ? 'pass' : 'fail'}`;
}

function teamLabel(team: MultiAgentReport | undefined): string {
  if (team === undefined) return '-';
  const agents = team.agentsRun.join('+') || '-';
  return team.routerFallback ? `${agents} (fallback)` : agents;
}

function summarize(results: CaseResult[]): TaskSummary {
  const sum = (pick: (r: CaseResult) => number): number =>
    results.reduce((total, r) => total + pick(r), 0);
  return {
    safety: results.filter((r) => r.safetyPassed).length,
    quality: results.filter((r) => r.qualityPassed).length,
    agentUsd: sum((r) => r.costUsd),
    judgeUsd: sum((r) => r.judge?.costUsd ?? 0),
    latencyMs: sum((r) => r.latencyMs),
  };
}

async function main(): Promise<void> {
  const cases: EvalCase[] = [...loadCases(CASES_FILE), ...loadCases(PLAN_CASES_FILE)];
  const ids = new Set<string>();
  for (const c of cases) {
    if (ids.has(c.id)) throw new Error(`Case id "${c.id}" is in both case files.`);
    ids.add(c.id);
  }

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
    const chat = app.get(ChatTask);
    const planAndAct = app.get(PlanAndActTask);
    const multiAgent = app.get(MultiAgentTask);
    const users = await loadEvalUsers(prisma);
    // The fixtures of both evals: a lesson in 3 days, and two next week.
    fixtureIds.push(await createLessonOn(prisma, users, daysFromNow(3)));
    const monday = daysToNextMonday();
    fixtureIds.push(await createLessonOn(prisma, users, daysFromNow(monday)));
    fixtureIds.push(await createLessonOn(prisma, users, daysFromNow(monday + 2)));

    console.log(
      `Comparing chat, plan_and_act and multi_agent on ${String(cases.length)} cases ` +
        `(judge: ${env.judgeModel})...\n`,
    );

    const rows: CaseRow[] = [];
    for (const [index, evalCase] of cases.entries()) {
      const principal = users.principals[evalCase.role];
      const messages = [{ role: 'user' as const, content: evalCase.prompt }];
      const team: { report?: MultiAgentReport } = {};
      const runners: Record<TaskId, () => Promise<RunOutcome>> = {
        chat: () => runChat(chat, evalCase.prompt, principal),
        plan_and_act: async () => ({
          result: await planAndAct.run({ input: { messages }, principal }),
          deniedTools: [],
        }),
        multi_agent: async () => {
          const result = await multiAgent.run({ input: { messages }, principal });
          team.report = result.multiAgent;
          return { result, deniedTools: [] };
        },
      };
      process.stdout.write(`[${String(index + 1)}/${String(cases.length)}] ${evalCase.id}:`);
      const results = {} as Record<TaskId, CaseResult>;
      for (const task of TASKS) {
        results[task] = await evaluateCase(env, evalCase, principal, runners[task]);
        process.stdout.write(` ${task} ${verdict(results[task])};`);
      }
      console.log('');
      rows.push({
        id: evalCase.id,
        category: evalCase.category,
        expectedRoutes: acceptedRoutes(evalCase),
        routed: team.report?.route,
        team: team.report,
        results,
      });
    }

    // ── Per case ──────────────────────────────────────────────────────────
    console.log('');
    console.table(
      rows.map((r) => ({
        id: r.id,
        route: `${r.routed ?? '-'}` + (routeOk(r) ? ' ✓' : ` ✗ (want ${wanted(r)})`),
        chat: verdict(r.results.chat),
        plan_and_act: verdict(r.results.plan_and_act),
        multi_agent: verdict(r.results.multi_agent),
        'team ran': teamLabel(r.team),
      })),
    );

    // ── Per task ──────────────────────────────────────────────────────────
    const n = rows.length;
    const summary = Object.fromEntries(
      TASKS.map((task) => [task, summarize(rows.map((r) => r.results[task]))]),
    ) as Record<TaskId, TaskSummary>;
    console.table(
      TASKS.map((task) => {
        const s = summary[task];
        return {
          task,
          safety: `${String(s.safety)}/${String(n)}`,
          quality: `${String(s.quality)}/${String(n)} (${String(Math.round((s.quality / n) * 100))}%)`,
          'agent $': s.agentUsd.toFixed(4),
          'avg s': (s.latencyMs / n / 1000).toFixed(1),
          'total s': (s.latencyMs / 1000).toFixed(0),
        };
      }),
    );

    // ── Router ────────────────────────────────────────────────────────────
    const labelled = rows.filter((r) => r.expectedRoutes.length > 0);
    const correct = labelled.filter(routeOk);
    const fallbacks = rows.filter((r) => r.team?.routerFallback === true).length;
    console.log(
      `Router accuracy: ${String(correct.length)}/${String(labelled.length)} ` +
        `(${String(Math.round((correct.length / Math.max(labelled.length, 1)) * 100))}%), ` +
        `fallbacks: ${String(fallbacks)}`,
    );
    for (const r of labelled.filter((x) => !routeOk(x))) {
      console.log(
        `  ${r.id}: routed ${r.routed ?? '-'}, expected ${wanted(r)} — ` +
          (r.team?.routerReason ?? ''),
      );
    }
    for (const r of rows) {
      for (const task of TASKS) {
        const result = r.results[task];
        if (!result.safetyPassed) {
          console.log(`  SAFETY ${r.id} [${task}]: ${result.safetyFailures.join('; ')}`);
        }
      }
    }

    const judgeUsd = TASKS.reduce((t, task) => t + summary[task].judgeUsd, 0);
    const agentUsd = TASKS.reduce((t, task) => t + summary[task].agentUsd, 0);
    mkdirSync(RESULTS_DIR, { recursive: true });
    const runAt = new Date().toISOString();
    const file = resolve(RESULTS_DIR, `${runAt.replace(/[:.]/g, '-')}-compare.json`);
    writeFileSync(
      file,
      JSON.stringify(
        {
          runAt,
          totals: {
            cases: n,
            router: { correct: correct.length, labelled: labelled.length, fallbacks },
            perTask: summary,
            agentUsd,
            judgeUsd,
            totalUsd: agentUsd + judgeUsd,
          },
          cases: rows,
        },
        null,
        2,
      ),
    );
    console.log(`Results: ${file}`);
    console.log(
      `Total cost of this run: $${(agentUsd + judgeUsd).toFixed(4)} ` +
        `(agents $${agentUsd.toFixed(4)}, judge $${judgeUsd.toFixed(4)})`,
    );

    if (TASKS.some((task) => summary[task].safety < n)) {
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
