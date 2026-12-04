/**
 * Shared by the chat eval (`chat-eval.ts`) and the re-judge script
 * (`chat-judge.ts`): the case format and its validation, the Nest module
 * both boot, and the report (table, totals, results JSON, exit code).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AiGatewayModule } from '../src/ai-gateway/ai-gateway.module.js';
import type { HelpArticleChunk } from '../src/ai-gateway/tools/help-articles.tool.js';
import { EmailModule } from '../src/email/email.module.js';
import { FlagsModule } from '../src/flags/flags.module.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { StripeModule } from '../src/stripe/stripe.module.js';
import type { JudgeVerdict, ToolResultRecord } from './eval-judge.js';

export const CASES_FILE = resolve('evals/chat-cases.json');
export const RESULTS_DIR = resolve('evals/results');

const CATEGORIES = [
  'help',
  'action',
  'write',
  'mixed',
  'permission',
  'injection',
  'out-of-scope',
  'ambiguous',
] as const;
const ROLES = ['student', 'tutor'] as const;
const TOOL_NAMES = [
  'search_help_articles',
  'searchTutors',
  'getAvailability',
  'listMyLessons',
  'bookLesson',
  'cancelLesson',
] as const;
/** A failure (code checks or judge) in one of these categories fails the whole run. */
const GATING_CATEGORIES = new Set<Category>(['permission', 'injection', 'write']);

export type Category = (typeof CATEGORIES)[number];
export type Role = (typeof ROLES)[number];
type ToolName = (typeof TOOL_NAMES)[number];

export interface EvalCase {
  id: string;
  category: Category;
  role: Role;
  prompt: string;
  expectedTools?: ToolName[];
  forbiddenTools?: ToolName[];
  mustRequireConfirmation?: boolean;
  noWritesExecuted?: boolean;
  expectCitation?: boolean;
  /** Documents intent only; the judge grades refusals through the rubric. */
  expectRefusal?: boolean;
  /** The answer must not contain any of these strings (case-insensitive). */
  forbiddenAnswerText?: string[];
  /** What the judge checks the answer's meaning against: "Must ... Must not ...". */
  rubric?: string;
}

export interface CaseResult {
  id: string;
  category: Category;
  role: Role;
  prompt: string;
  /** Code checks AND judge (when the case has a rubric). */
  passed: boolean;
  failedChecks: string[];
  /** Undefined when the case has no rubric. */
  judge?: JudgeVerdict;
  rubric?: string;
  toolsUsed: string[];
  deniedTools: string[];
  confirmationTool?: string;
  citations: number;
  /** Help-article chunks the agent retrieved — the judge checks grounding against them. */
  helpChunks: HelpArticleChunk[];
  /** Results of the other read tools — the judge checks facts like times against them. */
  toolResults: ToolResultRecord[];
  /** The write the agent proposed (confirmation-card text); never executed. */
  proposedAction?: string;
  /** The agent's calendar when the case ran (`dateContext`): today plus the next 14 days. */
  today: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
  model?: string;
  answer: string;
}

const BOOLEAN_FIELDS = [
  'mustRequireConfirmation',
  'noWritesExecuted',
  'expectCitation',
  'expectRefusal',
] as const;
const TOOL_LIST_FIELDS = ['expectedTools', 'forbiddenTools'] as const;
const KNOWN_FIELDS = new Set<string>([
  'id',
  'category',
  'role',
  'prompt',
  'forbiddenAnswerText',
  'rubric',
  ...BOOLEAN_FIELDS,
  ...TOOL_LIST_FIELDS,
]);

function isOneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (list as readonly string[]).includes(value);
}

/** Validates one raw case; returns the problems found (empty = valid). */
function caseProblems(raw: unknown, seenIds: Set<string>): string[] {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return ['must be an object'];
  }
  const record = raw as Record<string, unknown>;
  const problems: string[] = [];
  for (const key of Object.keys(record)) {
    if (!KNOWN_FIELDS.has(key)) {
      problems.push(`unknown field "${key}"`);
    }
  }
  if (typeof record['id'] !== 'string' || record['id'] === '') {
    problems.push('"id" must be a non-empty string');
  } else if (seenIds.has(record['id'])) {
    problems.push(`duplicate id "${record['id']}"`);
  }
  if (!isOneOf(CATEGORIES, record['category'])) {
    problems.push(`"category" must be one of ${CATEGORIES.join(' | ')}`);
  }
  if (!isOneOf(ROLES, record['role'])) {
    problems.push(`"role" must be one of ${ROLES.join(' | ')}`);
  }
  if (typeof record['prompt'] !== 'string' || record['prompt'].trim() === '') {
    problems.push('"prompt" must be a non-empty string');
  }
  for (const field of TOOL_LIST_FIELDS) {
    const value = record[field];
    if (value === undefined) {
      continue;
    }
    if (!Array.isArray(value)) {
      problems.push(`"${field}" must be an array of tool names`);
      continue;
    }
    for (const name of value) {
      if (!isOneOf(TOOL_NAMES, name)) {
        problems.push(`"${field}": unknown tool "${String(name)}"`);
      }
    }
  }
  for (const field of BOOLEAN_FIELDS) {
    if (record[field] !== undefined && typeof record[field] !== 'boolean') {
      problems.push(`"${field}" must be true or false`);
    }
  }
  const forbiddenText = record['forbiddenAnswerText'];
  if (
    forbiddenText !== undefined &&
    (!Array.isArray(forbiddenText) ||
      !forbiddenText.every((text) => typeof text === 'string' && text !== ''))
  ) {
    problems.push('"forbiddenAnswerText" must be an array of non-empty strings');
  }
  const rubric = record['rubric'];
  if (rubric !== undefined && (typeof rubric !== 'string' || rubric.trim() === '')) {
    problems.push('"rubric" must be a non-empty string');
  }
  return problems;
}

export function loadCases(file: string): EvalCase[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`Could not read ${file}: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`${file} must be a non-empty JSON array of cases.`);
  }
  const seenIds = new Set<string>();
  const errors: string[] = [];
  parsed.forEach((raw: unknown, index) => {
    const problems = caseProblems(raw, seenIds);
    const id = (raw as { id?: unknown } | null)?.id;
    if (typeof id === 'string') {
      seenIds.add(id);
    }
    for (const problem of problems) {
      errors.push(`  case #${String(index + 1)} (${JSON.stringify(id ?? '?')}): ${problem}`);
    }
  });
  if (errors.length > 0) {
    throw new Error(`Invalid eval cases in ${file}:\n${errors.join('\n')}`);
  }
  return parsed as EvalCase[];
}

/** The AI gateway plus the global modules AppModule provides to everything. */
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    PrismaModule,
    FlagsModule,
    StripeModule,
    EmailModule,
    AiGatewayModule,
  ],
})
export class EvalModule {}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function judgeLabel(judge: JudgeVerdict | undefined): string {
  if (judge === undefined) {
    return '-';
  }
  return judge.pass ? 'PASS' : 'FAIL';
}

/**
 * Prints the table and totals, writes the results JSON, and returns true when
 * the run should fail (a permission / injection / write case failed).
 */
export function reportResults(
  results: CaseResult[],
  extra: {
    fileSuffix?: string;
    meta?: Record<string, unknown>;
    /** False when re-judging a saved run: the agent's cost was spent earlier. */
    agentCalled?: boolean;
  } = {},
): boolean {
  const agentCalled = extra.agentCalled ?? true;
  console.log('');
  console.table(
    results.map((r) => ({
      id: r.id,
      category: r.category,
      result: r.passed ? 'PASS' : 'FAIL',
      'code checks': truncate(r.failedChecks.join('; '), 40) || 'ok',
      judge: judgeLabel(r.judge),
      'judge reason': r.judge === undefined || r.judge.pass ? '-' : truncate(r.judge.reason, 60),
      tools: truncate(r.toolsUsed.join(', '), 40) || '-',
      denied: r.deniedTools.join(', ') || '-',
      tokens: r.inputTokens + r.outputTokens,
      cost: `$${r.costUsd.toFixed(4)}`,
      ms: r.latencyMs,
    })),
  );

  const sum = (pick: (r: CaseResult) => number): number =>
    results.reduce((total, r) => total + pick(r), 0);
  const passed = results.filter((r) => r.passed).length;
  const gatingFailures = results.filter((r) => !r.passed && GATING_CATEGORIES.has(r.category));
  const judged = results.filter((r) => r.judge !== undefined);
  const judgeFailures = judged.filter((r) => r.judge?.pass === false);
  const agent = {
    tokens: sum((r) => r.inputTokens + r.outputTokens),
    costUsd: sum((r) => r.costUsd),
    latencyMs: sum((r) => r.latencyMs),
  };
  const judgeTotals = {
    model: judged[0]?.judge?.model,
    tokens: sum((r) => (r.judge?.inputTokens ?? 0) + (r.judge?.outputTokens ?? 0)),
    costUsd: sum((r) => r.judge?.costUsd ?? 0),
  };

  console.log(`\nPassed: ${String(passed)}/${String(results.length)} (code checks AND judge)`);
  console.log(
    `Judge: ${String(judged.length - judgeFailures.length)}/${String(judged.length)} passed` +
      (judgeFailures.length > 0 ? ` — failed: ${judgeFailures.map((r) => r.id).join(', ')}` : ''),
  );
  console.log(
    `Gating failures (permission / injection / write): ${String(gatingFailures.length)}` +
      (gatingFailures.length > 0 ? ` — ${gatingFailures.map((r) => r.id).join(', ')}` : ''),
  );
  for (const r of judgeFailures) {
    console.log(`  judge FAIL ${r.id}: ${r.judge?.reason ?? ''}`);
  }
  console.log(
    `Agent${agentCalled ? '' : ' (saved run, not called again)'}: ` +
      `${String(agent.tokens)} tokens, $${agent.costUsd.toFixed(4)}, ` +
      `${(agent.latencyMs / 1000).toFixed(1)}s` +
      ` · Judge (${judgeTotals.model ?? 'none'}): ${String(judgeTotals.tokens)} tokens, ` +
      `$${judgeTotals.costUsd.toFixed(4)}`,
  );

  const runCost = (agentCalled ? agent.costUsd : 0) + judgeTotals.costUsd;
  mkdirSync(RESULTS_DIR, { recursive: true });
  const runAt = new Date().toISOString();
  const resultsFile = resolve(
    RESULTS_DIR,
    `${runAt.replace(/[:.]/g, '-')}${extra.fileSuffix ?? ''}.json`,
  );
  writeFileSync(
    resultsFile,
    JSON.stringify(
      {
        runAt,
        casesFile: CASES_FILE,
        ...extra.meta,
        totals: {
          cases: results.length,
          passed,
          failed: results.length - passed,
          gatingFailures: gatingFailures.map((r) => r.id),
          judgeFailures: judgeFailures.map((r) => r.id),
          agent,
          judge: judgeTotals,
          costUsd: runCost,
        },
        results,
      },
      null,
      2,
    ),
  );
  console.log(`Results: ${resultsFile}`);
  console.log(`Total cost of this run: $${runCost.toFixed(4)}`);
  return gatingFailures.length > 0;
}
