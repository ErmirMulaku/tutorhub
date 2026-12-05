// node --test: `npm run test:scripts`. No network: fixed fixtures and a fixed clock.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  classifyBranch,
  formatReport,
  hitMaxTurns,
  isHumanCommit,
  summarize,
} from '../factory-report/summarize.mjs';
import { parseArgs } from '../factory-report.mjs';

const NOW = Date.parse('2026-12-05T12:00:00Z');
const claudeCommit = { login: 'github-actions[bot]', name: 'claude[bot]' };
const humanCommit = { login: 'ErmirMulaku', name: 'Ermir Mulaku' };

const run = (over) => ({
  workflow: 'Claude implement',
  run_attempt: 1,
  outcome: 'comment',
  subtype: 'success',
  num_turns: 10,
  max_turns: 25,
  total_cost_usd: 0.5,
  duration_ms: 60_000,
  permission_denials: 0,
  denied_tools: {},
  recorded_at: '2026-12-01T10:00:00Z',
  ...over,
});

const fixtures = {
  metrics: [
    run({ run_id: 1, job: 'plan', number: 55 }),
    run({ run_id: 2, job: 'plan', number: 54, total_cost_usd: 0.3 }),
    // A re-uploaded copy of run 1 must not count twice.
    run({ run_id: 1, job: 'plan', number: 55 }),
    run({
      run_id: 3,
      job: 'build',
      number: 55,
      outcome: 'pr',
      num_turns: 60,
      max_turns: 80,
      total_cost_usd: 2.2,
    }),
    // Hit the limit, Bash denied twice and Write once.
    run({
      run_id: 4,
      job: 'build',
      number: 57,
      outcome: 'none',
      subtype: 'error_max_turns',
      num_turns: 80,
      max_turns: 80,
      total_cost_usd: 3,
      permission_denials: 3,
      denied_tools: { Bash: 2, Write: 1 },
    }),
    // The action failed before writing its execution file: no numbers.
    run({
      run_id: 5,
      job: 'build',
      number: 58,
      outcome: 'failed',
      subtype: null,
      num_turns: null,
      total_cost_usd: null,
    }),
    run({
      run_id: 6,
      workflow: 'AI CI fix',
      job: 'ci-fix',
      number: 60,
      outcome: 'issue',
      max_turns: 40,
      total_cost_usd: 1,
    }),
    run({
      run_id: 7,
      workflow: 'Claude review',
      job: 'review',
      number: 56,
      max_turns: 30,
      total_cost_usd: 0.4,
    }),
    run({
      run_id: 8,
      workflow: 'Claude review',
      job: 'review',
      number: 59,
      max_turns: 30,
      total_cost_usd: 0.6,
      permission_denials: 1,
      denied_tools: { Bash: 1 },
    }),
    // Outside the 30-day window.
    run({
      run_id: 9,
      job: 'plan',
      number: 1,
      total_cost_usd: 99,
      recorded_at: '2026-10-01T10:00:00Z',
    }),
  ],
  prs: [
    // Merged after 2 h, Claude's commit only → first-try success.
    {
      number: 56,
      branch: 'ai/issue-55-add-a-dark-mode-toggle',
      state: 'closed',
      createdAt: '2026-12-02T10:00:00Z',
      mergedAt: '2026-12-02T12:00:00Z',
      commits: [claudeCommit],
    },
    // Merged after 6 h, but a human pushed a fix → not first-try.
    {
      number: 61,
      branch: 'ai/issue-57-x',
      state: 'closed',
      createdAt: '2026-12-03T10:00:00Z',
      mergedAt: '2026-12-03T16:00:00Z',
      commits: [claudeCommit, humanCommit],
    },
    {
      number: 62,
      branch: 'ai/issue-58-y',
      state: 'closed',
      createdAt: '2026-12-03T10:00:00Z',
      mergedAt: null,
      commits: [claudeCommit],
    },
    {
      number: 63,
      branch: 'ai/fix-ci-abc1234',
      state: 'open',
      createdAt: '2026-12-04T10:00:00Z',
      mergedAt: null,
      commits: [claudeCommit],
    },
    // Not a factory branch, and an old factory PR: both ignored.
    {
      number: 64,
      branch: 'feat/something',
      state: 'open',
      createdAt: '2026-12-04T10:00:00Z',
      mergedAt: null,
      commits: [humanCommit],
    },
    {
      number: 10,
      branch: 'ai/issue-9-old',
      state: 'closed',
      createdAt: '2026-09-01T10:00:00Z',
      mergedAt: '2026-09-01T11:00:00Z',
      commits: [claudeCommit],
    },
  ],
  ciFailureIssues: [
    { number: 60, createdAt: '2026-12-01T09:00:00Z' },
    { number: 20, createdAt: '2026-08-01T09:00:00Z' },
  ],
  reviewComments: [
    { pr: 56, createdAt: '2026-12-02T10:30:00Z' },
    { pr: 59, createdAt: '2026-12-04T10:30:00Z' },
  ],
  inlineComments: [
    { pr: 59, createdAt: '2026-12-04T10:29:00Z' },
    { pr: 59, createdAt: '2026-12-04T10:29:30Z' },
  ],
};

describe('isHumanCommit', () => {
  it("treats Claude's commits and bot logins as not human", () => {
    assert.equal(isHumanCommit(claudeCommit), false);
    assert.equal(isHumanCommit({ login: 'dependabot[bot]', name: 'dependabot' }), false);
    assert.equal(isHumanCommit({ login: null, name: 'claude[bot]' }), false);
  });
  it('treats a person, or an unlinked e-mail, as human', () => {
    assert.equal(isHumanCommit(humanCommit), true);
    assert.equal(isHumanCommit({ login: null, name: 'Someone' }), true);
  });
});

describe('classifyBranch', () => {
  it('recognises the two factory branch kinds', () => {
    assert.deepEqual(classifyBranch('ai/issue-55-add-a-toggle'), { kind: 'implement', issue: 55 });
    assert.deepEqual(classifyBranch('ai/fix-ci-abc1234'), { kind: 'ciFix', issue: null });
    assert.equal(classifyBranch('feat/ai-factory-metrics'), null);
    assert.equal(classifyBranch('ai/issue-x'), null);
  });
});

describe('hitMaxTurns', () => {
  it('counts the max-turns subtype and turns at the limit', () => {
    assert.equal(hitMaxTurns({ subtype: 'error_max_turns', num_turns: 3, max_turns: 80 }), true);
    assert.equal(hitMaxTurns({ subtype: 'success', num_turns: 30, max_turns: 30 }), true);
    assert.equal(hitMaxTurns({ subtype: 'success', num_turns: 29, max_turns: 30 }), false);
    assert.equal(hitMaxTurns({ subtype: null, num_turns: null, max_turns: 30 }), false);
  });
});

describe('summarize', () => {
  const s = summarize(fixtures, { now: NOW, days: 30 });

  it('keeps one record per run and drops runs outside the window', () => {
    assert.equal(s.implement.plan.runs, 2);
    assert.equal(s.implement.plan.costUsd, 0.8);
    assert.equal(s.totals.runs, 8);
  });

  it('summarizes build runs: outcomes, cost, turns, max-turns hits and denials', () => {
    const b = s.implement.build;
    assert.deepEqual(b.outcomes, { pr: 1, none: 1, failed: 1 });
    assert.equal(b.costUsd, 5.2);
    assert.equal(b.costPerRunUsd, 2.6); // 2 runs with a cost
    assert.equal(b.runsWithoutCost, 1);
    assert.equal(b.avgTurns, 70); // (60 + 80) / 2
    assert.equal(b.maxTurnsHits, 1);
    assert.deepEqual(b.deniedTools, { Bash: 2, Write: 1 });
  });

  it('summarizes implement PRs: merged, closed, first-try success, time to merge', () => {
    assert.deepEqual(s.implement.prs, {
      opened: 3,
      merged: 2,
      closedUnmerged: 1,
      open: 0,
      medianHoursToMerge: 4, // median of 2 h and 6 h
      firstTrySuccess: 1,
      humanPushed: 1,
    });
    assert.equal(s.implement.costPerMergedPrUsd, 3); // (0.8 + 5.2) / 2 merged
  });

  it('summarizes the CI fix', () => {
    assert.equal(s.ciFix.runs.runs, 1);
    assert.deepEqual(s.ciFix.runs.outcomes, { issue: 1 });
    assert.equal(s.ciFix.prs.open, 1);
    assert.equal(s.ciFix.ciFailureIssues, 1);
    assert.equal(s.ciFix.costPerMergedPrUsd, null); // nothing merged yet
  });

  it('summarizes reviews: findings vs clean passes', () => {
    assert.equal(s.review.reviewedPrs, 2);
    assert.equal(s.review.withFindings, 1);
    assert.equal(s.review.clean, 1);
    assert.equal(s.review.inlineComments, 2);
    assert.equal(s.review.runs.costUsd, 1);
  });

  it('adds up the totals', () => {
    assert.equal(s.totals.costUsd, 8);
    assert.equal(s.totals.maxTurnsHits, 1);
    assert.equal(s.totals.permissionDenials, 4);
    assert.deepEqual(s.totals.deniedTools, { Bash: 3, Write: 1 });
  });

  it('shows no cost per merged PR when no run recorded a cost', () => {
    const merged = fixtures.prs.slice(0, 1);
    const s0 = summarize({ ...fixtures, metrics: [], prs: merged }, { now: NOW, days: 30 });
    assert.equal(s0.implement.prs.merged, 1);
    assert.equal(s0.implement.costPerMergedPrUsd, null);
  });

  it('handles an empty window', () => {
    const empty = summarize(
      { metrics: [], prs: [], ciFailureIssues: [], reviewComments: [], inlineComments: [] },
      { now: NOW, days: 7 },
    );
    assert.equal(empty.totals.runs, 0);
    assert.equal(empty.implement.build.avgTurns, null);
    assert.equal(empty.implement.prs.medianHoursToMerge, null);
    assert.match(formatReport(empty), /last 7 days/);
  });
});

describe('formatReport', () => {
  it('prints one table per workflow plus totals', () => {
    const text = formatReport(summarize(fixtures, { now: NOW, days: 30 }));
    for (const title of ['Claude implement', 'AI CI fix', 'Claude review', 'Totals']) {
      assert.match(text, new RegExp(`^${title}$`, 'm'));
    }
    assert.match(text, /First-try success\s+1\/2 merged/);
    assert.match(text, /Cost per merged PR\s+\$3\.00/);
    assert.match(text, /Max-turns hits\s+1/);
    assert.match(text, /Bash 3, Write 1/);
  });
});

describe('parseArgs', () => {
  it('defaults to 30 days of text output', () => {
    assert.deepEqual(parseArgs([]), { days: 30, json: false, repo: null });
  });
  it('reads --days, --json and --repo', () => {
    assert.deepEqual(parseArgs(['--days', '7', '--json', '--repo', 'o/r']), {
      days: 7,
      json: true,
      repo: 'o/r',
    });
  });
  it('rejects a bad --days or an unknown flag', () => {
    assert.throws(() => parseArgs(['--days', 'abc']), /--days/);
    assert.throws(() => parseArgs(['--verbose']), /Unknown/);
  });
});
