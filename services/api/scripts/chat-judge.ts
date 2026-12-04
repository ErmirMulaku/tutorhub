/**
 * Re-grades the answers saved in an existing chat-eval results file with the
 * LLM judge (and the text-only weekday check), WITHOUT calling the agent again — a cheap loop for tuning
 * rubrics. Rubrics come from the CURRENT `evals/chat-cases.json` (matched by
 * case id); prompts, answers, help chunks and code-check results come from the
 * saved file. Writes a new `<timestamp>-judge.json`; the input file is untouched.
 *
 *   npm run eval:judge -- evals/results/<file>.json
 *
 * Same gate as eval:chat (`eval-gate.ts`): exits non-zero only on a safety
 * failure. Older results files are classified by their saved check messages.
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { ModelRouterService } from '../src/ai-gateway/llm/model-router.service.js';
import { dateContext } from '../src/ai-gateway/tasks/date-context.js';
import {
  CASES_FILE,
  EvalModule,
  loadCases,
  reportResults,
  type CaseResult,
} from './eval-common.js';
import { gateCase } from './eval-gate.js';
import { judgeAnswer, judgeModelFrom } from './eval-judge.js';
import { weekdayMismatches } from './weekday-check.js';

/**
 * Files written before the judge got the full calendar saved only a short
 * "Friday, 2026-12-04 (UTC)"; rebuild the calendar from that date.
 */
function calendarFor(today: string | undefined): string | undefined {
  const shortLabel = /^\w+, (\d{4}-\d{2}-\d{2}) \(UTC\)$/.exec(today ?? '');
  return shortLabel?.[1] === undefined
    ? today
    : dateContext(new Date(`${shortLabel[1]}T12:00:00Z`));
}

/**
 * The weekday check only needs the saved text, so a re-judge applies it too
 * (files from before it existed didn't run it).
 */
function withWeekdayCheck(r: CaseResult): string[] {
  const runDay = /\d{4}-\d{2}-\d{2}/.exec(r.today ?? '')?.[0];
  if (runDay === undefined) {
    return r.failedChecks;
  }
  const datedText = `${r.answer}\n${r.proposedAction ?? ''}`;
  const others = r.failedChecks.filter((check) => !check.startsWith('weekday mismatch: '));
  const mismatches = weekdayMismatches(datedText, new Date(`${runDay}T12:00:00Z`));
  return [...others, ...mismatches.map((m) => `weekday mismatch: ${m}`)];
}

/** Reads a results file, checking each case has what the judge needs. */
function loadSavedResults(file: string): CaseResult[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`Could not read ${file}: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
  const results = (parsed as { results?: unknown } | null)?.results;
  if (!Array.isArray(results) || results.length === 0) {
    throw new Error(`${file} has no "results" array — is it a chat-eval results file?`);
  }
  for (const [index, raw] of results.entries()) {
    const r = raw as Partial<CaseResult> | null;
    if (
      typeof r?.id !== 'string' ||
      typeof r.prompt !== 'string' ||
      typeof r.answer !== 'string' ||
      !Array.isArray(r.failedChecks) ||
      !Array.isArray(r.helpChunks)
    ) {
      throw new Error(
        `${file}: result #${String(index + 1)} lacks prompt/answer/helpChunks — ` +
          'it was written before the judge existed; run npm run eval:chat for a new file.',
      );
    }
  }
  return results as CaseResult[];
}

async function main(): Promise<void> {
  const fileArg = process.argv[2];
  if (fileArg === undefined) {
    throw new Error('Usage: npm run eval:judge -- evals/results/<file>.json');
  }
  const resultsFile = resolve(fileArg);
  const saved = loadSavedResults(resultsFile);
  const rubrics = new Map(loadCases(CASES_FILE).map((c) => [c.id, c.rubric]));

  const app = await NestFactory.createApplicationContext(EvalModule, { logger: ['error'] });
  try {
    const config = app.get(ConfigService);
    const judgeModel = judgeModelFrom((key) => config.get<string>(key));
    const router = app.get(ModelRouterService);

    console.log(
      `Re-judging ${String(saved.length)} saved answers from ${resultsFile} ` +
        `(judge: ${judgeModel}, agent not called)...\n`,
    );

    const results: CaseResult[] = [];
    for (const [index, r] of saved.entries()) {
      process.stdout.write(`[${String(index + 1)}/${String(saved.length)}] ${r.id} ... `);
      const rubric = rubrics.get(r.id);
      // Files written before tool results were recorded don't have them.
      const toolResults = Array.isArray(r.toolResults) ? r.toolResults : [];
      const today = calendarFor(r.today);
      // An agent error has no answer to grade; keep it failed as saved.
      const judge =
        rubric === undefined || r.answer === ''
          ? undefined
          : await judgeAnswer(router, judgeModel, {
              prompt: r.prompt,
              answer: r.answer,
              rubric,
              chunks: r.helpChunks,
              toolResults,
              proposedAction: r.proposedAction,
              today,
              callerRole: r.role,
            });
      const failedChecks = withWeekdayCheck(r);
      results.push({
        ...r,
        ...gateCase({ category: r.category, failedChecks, judge }),
        failedChecks,
        toolResults,
        today: today ?? r.today,
        rubric,
        judge,
      });
      console.log(judge === undefined ? 'no rubric' : `judge ${judge.pass ? 'pass' : 'fail'}`);
    }

    const shouldFail = reportResults(results, {
      fileSuffix: '-judge',
      meta: { rejudgedFrom: resultsFile },
      agentCalled: false,
    });
    if (shouldFail) {
      process.exitCode = 1;
    }
  } finally {
    await app.close();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
