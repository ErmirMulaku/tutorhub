// Pure part of `npm run factory:report`: no network, no clock (the caller
// passes `now`), so it is unit-tested with fixed fixtures.
// Input shapes are what scripts/factory-report.mjs fetches with `gh api`.

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const WORKFLOWS = {
  implement: 'Claude implement',
  ciFix: 'AI CI fix',
  review: 'Claude review',
};

/** A commit is Claude's (or another bot's) when its GitHub login is a bot, or
 * its author name is claude[bot] (Claude's commits are authored as claude[bot]
 * and attributed to github-actions[bot]). Anything else is a human push. */
export function isHumanCommit({ login, name }) {
  if (login && login.endsWith('[bot]')) return false;
  if (name === 'claude[bot]') return false;
  return true;
}

/** Which factory workflow a branch belongs to, and the issue it builds. */
export function classifyBranch(ref) {
  const issue = /^ai\/issue-(\d+)-/.exec(ref);
  if (issue) return { kind: 'implement', issue: Number(issue[1]) };
  if (/^ai\/fix-ci-[0-9a-f]+$/.test(ref)) return { kind: 'ciFix', issue: null };
  return null;
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const round2 = (n) => Math.round(n * 100) / 100;

function countBy(items, key) {
  const out = {};
  for (const item of items) out[key(item)] = (out[key(item)] ?? 0) + 1;
  return out;
}

export function hitMaxTurns(m) {
  return (
    m.subtype === 'error_max_turns' ||
    (m.num_turns != null && m.max_turns != null && m.num_turns >= m.max_turns)
  );
}

/** Runs of one job: outcomes, estimated cost, turns, max-turns hits, denials. */
export function summarizeRuns(runs) {
  const costed = runs.filter((r) => typeof r.total_cost_usd === 'number');
  const turned = runs.filter((r) => typeof r.num_turns === 'number');
  const deniedTools = {};
  for (const r of runs) {
    for (const [tool, n] of Object.entries(r.denied_tools ?? {}))
      deniedTools[tool] = (deniedTools[tool] ?? 0) + n;
  }
  const cost = costed.reduce((sum, r) => sum + r.total_cost_usd, 0);
  return {
    runs: runs.length,
    outcomes: countBy(runs, (r) => r.outcome ?? 'none'),
    costUsd: round2(cost),
    costPerRunUsd: costed.length ? round2(cost / costed.length) : null,
    runsWithoutCost: runs.length - costed.length,
    avgTurns: turned.length
      ? Math.round((turned.reduce((s, r) => s + r.num_turns, 0) / turned.length) * 10) / 10
      : null,
    maxTurnsHits: runs.filter(hitMaxTurns).length,
    permissionDenials: runs.reduce((s, r) => s + (r.permission_denials ?? 0), 0),
    deniedTools,
  };
}

/** Pull requests of one workflow: merged / closed / open, time to merge, first-try success. */
export function summarizePrs(prs) {
  const merged = prs.filter((p) => p.mergedAt);
  const hours = merged.map((p) => (Date.parse(p.mergedAt) - Date.parse(p.createdAt)) / HOUR_MS);
  const firstTry = merged.filter((p) => !p.commits.some(isHumanCommit));
  return {
    opened: prs.length,
    merged: merged.length,
    closedUnmerged: prs.filter((p) => p.state === 'closed' && !p.mergedAt).length,
    open: prs.filter((p) => p.state === 'open').length,
    medianHoursToMerge: hours.length ? Math.round(median(hours) * 10) / 10 : null,
    firstTrySuccess: firstTry.length,
    humanPushed: prs.filter((p) => p.commits.some(isHumanCommit)).length,
  };
}

/**
 * @param data  { metrics, prs, ciFailureIssues, reviewComments, inlineComments }
 * @param opts  { now: Date | number, days: number }
 */
export function summarize(data, { now, days }) {
  const nowMs = typeof now === 'number' ? now : now.getTime();
  const sinceMs = nowMs - days * DAY_MS;
  const inWindow = (iso) => iso != null && Date.parse(iso) >= sinceMs && Date.parse(iso) <= nowMs;

  // One record per run attempt (a re-run uploads its own artifact).
  const seen = new Set();
  const metrics = data.metrics.filter((m) => {
    const id = `${m.run_id}:${m.run_attempt}:${m.job}`;
    if (seen.has(id) || !inWindow(m.recorded_at)) return false;
    seen.add(id);
    return true;
  });
  const runsOf = (job) => metrics.filter((m) => m.job === job);

  const prs = data.prs
    .map((p) => ({ ...p, ...classifyBranch(p.branch) }))
    .filter((p) => p.kind && inWindow(p.createdAt));
  const prsOf = (kind) => prs.filter((p) => p.kind === kind);

  // Reviews: PRs with a "## 🤖 Claude review" summary; findings = inline comments on that PR.
  const reviewed = new Set(
    data.reviewComments.filter((c) => inWindow(c.createdAt)).map((c) => c.pr),
  );
  const inlineByPr = countBy(
    data.inlineComments.filter((c) => inWindow(c.createdAt)),
    (c) => c.pr,
  );
  const withFindings = [...reviewed].filter((pr) => (inlineByPr[pr] ?? 0) > 0).length;

  const plan = summarizeRuns(runsOf('plan'));
  const build = summarizeRuns(runsOf('build'));
  const ciFixRuns = summarizeRuns(runsOf('ci-fix'));
  const reviewRuns = summarizeRuns(runsOf('review'));
  const implementPrs = summarizePrs(prsOf('implement'));
  const ciFixPrs = summarizePrs(prsOf('ciFix'));
  // null when nothing merged, or when no run recorded a cost (not "$0.00").
  const perMerged = (cost, merged, ...runs) =>
    merged && runs.some((r) => r.runs > r.runsWithoutCost) ? round2(cost / merged) : null;

  const all = summarizeRuns(metrics);
  return {
    window: { days, since: new Date(sinceMs).toISOString(), until: new Date(nowMs).toISOString() },
    implement: {
      workflow: WORKFLOWS.implement,
      plan,
      build,
      prs: implementPrs,
      // All-in: every plan and build run in the window, wasted ones included.
      costPerMergedPrUsd: perMerged(plan.costUsd + build.costUsd, implementPrs.merged, plan, build),
    },
    ciFix: {
      workflow: WORKFLOWS.ciFix,
      runs: ciFixRuns,
      prs: ciFixPrs,
      ciFailureIssues: data.ciFailureIssues.filter((i) => inWindow(i.createdAt)).length,
      costPerMergedPrUsd: perMerged(ciFixRuns.costUsd, ciFixPrs.merged, ciFixRuns),
    },
    review: {
      workflow: WORKFLOWS.review,
      runs: reviewRuns,
      reviewedPrs: reviewed.size,
      withFindings,
      clean: reviewed.size - withFindings,
      inlineComments: Object.values(inlineByPr).reduce((s, n) => s + n, 0),
    },
    totals: {
      runs: all.runs,
      costUsd: all.costUsd,
      runsWithoutCost: all.runsWithoutCost,
      maxTurnsHits: all.maxTurnsHits,
      permissionDenials: all.permissionDenials,
      deniedTools: all.deniedTools,
    },
  };
}

// ---------- text output ----------

const usd = (n) => (n == null ? '–' : `$${n.toFixed(2)}`);
const dash = (v) => (v == null ? '–' : String(v));
const outcomes = (o) =>
  Object.entries(o)
    .sort()
    .map(([k, n]) => `${k} ${n}`)
    .join(', ') || '–';
const tools = (t) =>
  Object.entries(t)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${k} ${n}`)
    .join(', ') || 'none';

function table(title, rows) {
  const width = Math.max(...rows.map(([k]) => k.length));
  return [title, ...rows.map(([k, v]) => `  ${k.padEnd(width)}  ${v}`)].join('\n');
}

function runRows(label, r) {
  return [
    [`${label} runs`, `${r.runs} (${outcomes(r.outcomes)})`],
    [
      `${label} cost (est.)`,
      `${usd(r.costUsd)} total, ${usd(r.costPerRunUsd)} per run${r.runsWithoutCost ? `, ${r.runsWithoutCost} without a cost` : ''}`,
    ],
    [`${label} turns`, `avg ${dash(r.avgTurns)}, max-turns hits ${r.maxTurnsHits}`],
    [`${label} denials`, `${r.permissionDenials} (${tools(r.deniedTools)})`],
  ];
}

function prRows(p) {
  return [
    [
      'PRs',
      `${p.opened} opened: ${p.merged} merged, ${p.closedUnmerged} closed unmerged, ${p.open} open`,
    ],
    [
      'First-try success',
      `${p.firstTrySuccess}/${p.merged} merged with no human commits (${p.humanPushed} PRs had human pushes)`,
    ],
    ['Median time to merge', p.medianHoursToMerge == null ? '–' : `${p.medianHoursToMerge} h`],
  ];
}

export function formatReport(s) {
  const since = s.window.since.slice(0, 10);
  return [
    `AI Software Factory: last ${s.window.days} days (since ${since}). Costs are Claude Code's estimates at list price, not the Bedrock bill.`,
    '',
    table(s.implement.workflow, [
      ...runRows('Plan', s.implement.plan),
      ...runRows('Build', s.implement.build),
      ...prRows(s.implement.prs),
      [
        'Cost per merged PR',
        `${usd(s.implement.costPerMergedPrUsd)} (all plan + build runs ÷ merged PRs)`,
      ],
    ]),
    '',
    table(s.ciFix.workflow, [
      ...runRows('Fix', s.ciFix.runs),
      ...prRows(s.ciFix.prs),
      ['ci-failure issues', String(s.ciFix.ciFailureIssues)],
      ['Cost per merged PR', `${usd(s.ciFix.costPerMergedPrUsd)} (all runs ÷ merged fix PRs)`],
    ]),
    '',
    table(s.review.workflow, [
      ...runRows('Review', s.review.runs),
      [
        'PRs reviewed',
        `${s.review.reviewedPrs}: ${s.review.withFindings} with findings, ${s.review.clean} clean`,
      ],
      ['Inline comments', String(s.review.inlineComments)],
    ]),
    '',
    table('Totals', [
      ['Runs', String(s.totals.runs)],
      [
        'Cost (est.)',
        `${usd(s.totals.costUsd)}${s.totals.runsWithoutCost ? ` (${s.totals.runsWithoutCost} runs without a cost)` : ''}`,
      ],
      ['Max-turns hits', String(s.totals.maxTurnsHits)],
      ['Permission denials', `${s.totals.permissionDenials} (${tools(s.totals.deniedTools)})`],
    ]),
  ].join('\n');
}
