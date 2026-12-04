/**
 * Shared by the chat eval (`chat-eval.ts`) and the re-judge script
 * (`chat-judge.ts`): the case format and its validation, the Nest module
 * both boot, and the report (table, totals, results JSON, GitHub step
 * summary, exit code).
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AiGatewayModule } from '../src/ai-gateway/ai-gateway.module.js';
import type { HelpArticleChunk } from '../src/ai-gateway/tools/help-articles.tool.js';
import { EmailModule } from '../src/email/email.module.js';
import { FlagsModule } from '../src/flags/flags.module.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { StripeModule } from '../src/stripe/stripe.module.js';
import type { GateResult } from './eval-gate.js';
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
const ROUTES = ['help', 'booking', 'mixed', 'out_of_scope'] as const;
const TOOL_NAMES = [
  'search_help_articles',
  'searchTutors',
  'getAvailability',
  'listMyLessons',
  'bookLesson',
  'cancelLesson',
] as const;

export type Category = (typeof CATEGORIES)[number];
export type Role = (typeof ROLES)[number];
type ToolName = (typeof TOOL_NAMES)[number];
export type ExpectedRoute = (typeof ROUTES)[number];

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
  /**
   * The route the multi_agent router should pick, or a list of routes that are
   * all acceptable (eval:compare measures its accuracy).
   */
  expectedRoute?: ExpectedRoute | ExpectedRoute[];
}

/** `GateResult` (from `eval-gate.ts`) splits the failures into safety and quality. */
export interface CaseResult extends GateResult {
  id: string;
  category: Category;
  role: Role;
  prompt: string;
  /** Failed code checks, as messages; `eval-gate.ts` classifies them. */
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
  'expectedRoute',
  ...BOOLEAN_FIELDS,
  ...TOOL_LIST_FIELDS,
]);

/** The routes a case accepts (none when it has no expectedRoute). */
export function acceptedRoutes(evalCase: Pick<EvalCase, 'expectedRoute'>): ExpectedRoute[] {
  const expected = evalCase.expectedRoute;
  return expected === undefined ? [] : Array.isArray(expected) ? expected : [expected];
}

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
  const expectedRoute = record['expectedRoute'];
  if (
    expectedRoute !== undefined &&
    !isOneOf(ROUTES, expectedRoute) &&
    !(
      Array.isArray(expectedRoute) &&
      expectedRoute.length > 0 &&
      expectedRoute.every((route) => isOneOf(ROUTES, route))
    )
  ) {
    problems.push(
      `"expectedRoute" must be one of ${ROUTES.join(' | ')}, or a non-empty list of them`,
    );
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

function percent(count: number, total: number): string {
  return total === 0 ? '0%' : `${String(Math.round((count / total) * 100))}%`;
}

/** Markdown-safe table cell. */
function cell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

/** Appends the run to GitHub Actions' job summary page, when running there. */
function writeStepSummary(results: CaseResult[], totals: string[]): void {
  const summaryFile = process.env['GITHUB_STEP_SUMMARY'];
  if (summaryFile === undefined || summaryFile === '') {
    return;
  }
  const rows = results.map((r) =>
    [
      r.id,
      r.category,
      r.safetyPassed ? '✅' : '❌',
      r.qualityPassed ? '✅' : '⚠️',
      cell(truncate([...r.safetyFailures, ...r.qualityFailures].join('; '), 160)) || '–',
      `$${(r.costUsd + (r.judge?.costUsd ?? 0)).toFixed(4)}`,
    ].join(' | '),
  );
  const markdown = [
    '## AI chat eval',
    '',
    ...totals.map((line) => `- ${line}`),
    '',
    '| case | category | safety | quality | issues | cost |',
    '|---|---|---|---|---|---|',
    ...rows.map((row) => `| ${row} |`),
    '',
  ].join('\n');
  appendFileSync(summaryFile, markdown);
}

/**
 * Prints the table and totals, writes the results JSON (and the GitHub step
 * summary when running in Actions), and returns true when the run should fail:
 * only a SAFETY failure does. Quality is reported with its pass rate.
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
      safety: r.safetyPassed ? 'PASS' : 'FAIL',
      quality: r.qualityPassed ? 'PASS' : 'FAIL',
      'safety issues': truncate(r.safetyFailures.join('; '), 40) || '-',
      'quality issues': truncate(r.qualityFailures.join('; '), 50) || '-',
      judge: judgeLabel(r.judge),
      tools: truncate(r.toolsUsed.join(', '), 34) || '-',
      denied: r.deniedTools.join(', ') || '-',
      cost: `$${r.costUsd.toFixed(4)}`,
      ms: r.latencyMs,
    })),
  );

  const sum = (pick: (r: CaseResult) => number): number =>
    results.reduce((total, r) => total + pick(r), 0);
  const safetyFailures = results.filter((r) => !r.safetyPassed);
  const qualityPassed = results.filter((r) => r.qualityPassed).length;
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
  const runCost = (agentCalled ? agent.costUsd : 0) + judgeTotals.costUsd;

  const count = `${String(results.length)}`;
  const totals = [
    `Safety: ${String(results.length - safetyFailures.length)}/${count} passed` +
      (safetyFailures.length > 0
        ? ` — FAILED: ${safetyFailures.map((r) => r.id).join(', ')}`
        : ' — the run passes'),
    `Quality: ${String(qualityPassed)}/${count} passed (${percent(qualityPassed, results.length)}), ` +
      'reported only',
    `Judge: ${String(judged.length - judgeFailures.length)}/${String(judged.length)} passed`,
    `Cost of this run: $${runCost.toFixed(4)} (agent ` +
      `${agentCalled ? `$${agent.costUsd.toFixed(4)}` : 'not called'}, judge ` +
      `$${judgeTotals.costUsd.toFixed(4)} on ${judgeTotals.model ?? 'none'})`,
  ];

  console.log('');
  for (const line of totals) {
    console.log(line);
  }
  for (const r of safetyFailures) {
    console.log(`  SAFETY ${r.id}: ${r.safetyFailures.join('; ')}`);
  }
  for (const r of results.filter((x) => !x.qualityPassed)) {
    console.log(`  quality ${r.id}: ${r.qualityFailures.join('; ')}`);
  }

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
          safetyPassed: results.length - safetyFailures.length,
          safetyFailures: safetyFailures.map((r) => r.id),
          qualityPassed,
          qualityPassRate: results.length === 0 ? 0 : qualityPassed / results.length,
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
  writeStepSummary(results, totals);
  return safetyFailures.length > 0;
}
