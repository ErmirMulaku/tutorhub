#!/usr/bin/env node
// npm run factory:report -- [--days 30] [--json] [--repo owner/name]
//
// Reads the AI Software Factory's results from GitHub with `gh api` (REST only)
// and prints a short table per workflow plus totals. See docs/ai-factory.md →
// "Measuring the factory". Needs: gh (logged in) and unzip.
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { formatReport, summarize } from './factory-report/summarize.mjs';

const run = promisify(execFile);
const REPO = 'repos/{owner}/{repo}'; // gh fills these from the current repo or GH_REPO

export function parseArgs(argv) {
  const args = { days: 30, json: false, repo: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') args.json = true;
    else if (arg === '--days') {
      const days = Number(argv[++i]);
      if (!Number.isInteger(days) || days < 1)
        throw new Error('--days needs a whole number of days, e.g. --days 30');
      args.days = days;
    } else if (arg === '--repo') {
      args.repo = argv[++i] ?? null;
      if (!args.repo || !/^[\w.-]+\/[\w.-]+$/.test(args.repo))
        throw new Error('--repo needs owner/name');
    } else throw new Error(`Unknown argument: ${arg}. Use --days N, --json, --repo owner/name.`);
  }
  return args;
}

/** `gh api --paginate … --jq <filter emitting one JSON value per line>` → array. */
async function ghLines(path, jq) {
  const { stdout } = await run('gh', ['api', '--paginate', path, '--jq', jq], {
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function fetchPrs(sinceIso) {
  const prs = await ghLines(
    `${REPO}/pulls?state=all&sort=created&direction=desc&per_page=100`,
    `.[] | select((.head.ref | test("^ai/(issue-[0-9]+-|fix-ci-)")) and .created_at >= "${sinceIso}")
         | {number, branch: .head.ref, state, createdAt: .created_at, mergedAt: .merged_at}`,
  );
  for (const pr of prs) {
    pr.commits = await ghLines(
      `${REPO}/pulls/${pr.number}/commits?per_page=100`,
      '.[] | {login: .author.login, name: .commit.author.name}',
    );
  }
  return prs;
}

async function fetchCiFailureIssues(sinceIso) {
  return ghLines(
    `${REPO}/issues?labels=ci-failure&state=all&since=${sinceIso}&per_page=100`,
    '.[] | select(.pull_request | not) | {number, createdAt: .created_at}',
  );
}

async function fetchReviewComments(sinceIso) {
  return ghLines(
    `${REPO}/issues/comments?since=${sinceIso}&per_page=100`,
    `.[] | select(.user.login == "claude[bot]" and (.body | startswith("## 🤖 Claude review")))
         | {pr: (.issue_url | split("/") | last | tonumber), createdAt: .created_at}`,
  );
}

async function fetchInlineComments(sinceIso) {
  return ghLines(
    `${REPO}/pulls/comments?since=${sinceIso}&per_page=100`,
    `.[] | select(.user.login == "claude[bot]")
         | {pr: (.pull_request_url | split("/") | last | tonumber), createdAt: .created_at}`,
  );
}

/** Each run uploads one "factory-metrics" artifact holding factory-metrics.json. */
async function fetchMetrics(sinceIso) {
  const artifacts = await ghLines(
    `${REPO}/actions/artifacts?name=factory-metrics&per_page=100`,
    `.artifacts[] | select((.expired | not) and .created_at >= "${sinceIso}") | {id}`,
  );
  const dir = await mkdtemp(join(tmpdir(), 'factory-report-'));
  try {
    const metrics = [];
    for (const { id } of artifacts) {
      const { stdout: zip } = await run('gh', ['api', `${REPO}/actions/artifacts/${id}/zip`], {
        encoding: 'buffer',
        maxBuffer: 16 * 1024 * 1024,
      });
      const file = join(dir, `${id}.zip`);
      await writeFile(file, zip);
      try {
        const { stdout } = await run('unzip', ['-p', file, 'factory-metrics.json']);
        metrics.push(JSON.parse(stdout));
      } catch {
        console.error(`Skipped artifact ${id}: no readable factory-metrics.json in it.`);
      }
    }
    return metrics;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.repo) process.env.GH_REPO = args.repo;
  const now = Date.now();
  const sinceIso = new Date(now - args.days * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');

  const [metrics, prs, ciFailureIssues, reviewComments, inlineComments] = await Promise.all([
    fetchMetrics(sinceIso),
    fetchPrs(sinceIso),
    fetchCiFailureIssues(sinceIso),
    fetchReviewComments(sinceIso),
    fetchInlineComments(sinceIso),
  ]);
  const summary = summarize(
    { metrics, prs, ciFailureIssues, reviewComments, inlineComments },
    { now, days: args.days },
  );
  console.log(args.json ? JSON.stringify(summary, null, 2) : formatReport(summary));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`factory:report failed: ${err.stderr?.toString().trim() || err.message}`);
    process.exit(1);
  });
}
