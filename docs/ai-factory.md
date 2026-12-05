# AI Software Factory

How the factory's GitHub Actions work, their safety rules, and the one-time setup they need:

- **Self-healing CI**: `.github/workflows/ai-ci-fix.yml` (this page, up to the first Troubleshooting).
- **Step 2: @claude in issues and PRs**: `claude-implement.yml` and `claude-review.yml`
  ([below](#step-2-claude-in-issues-and-prs)).
- **Measuring the factory**: per-run metrics and `npm run factory:report`
  ([below](#measuring-the-factory)).

The local half of the factory (skills, subagents, commands and hooks in `.claude/`) is described
in `AGENTS.md`; `CLAUDE.md` adds the rules Claude follows when it runs in GitHub Actions.

## What it does

When the **CI** workflow fails on a **push to `master`**, the **AI CI fix** workflow starts:

1. **Guard** (plain shell, no AI, read-only token). It stops unless:
   - the run is a failed CI run from a push to `master` (never a pull-request run: this repository
     is public, so PR code and logs are untrusted);
   - the commit didn't come from an `ai/*` branch and wasn't made or started by a bot;
   - no fix PR from `ai/fix-ci-<short-sha>` and no `ci-failure` issue for that commit exists yet.

   So there is **one attempt per commit**, and a fix that breaks CI again is never "fixed" by the bot.

2. **Fix job** (Claude Code on Amazon Bedrock). It checks out the failing commit, installs
   dependencies, starts Postgres and Redis, downloads the failed jobs' logs into `.ci-logs/`, and
   runs Claude with a fixed prompt. Claude classifies the failure:
   - **CODE** (a real bug, or a wrong test) → reproduces it with a failing test (the `tdd` skill),
     makes the smallest fix, runs lint, typecheck and the related tests, pushes
     `ai/fix-ci-<short-sha>` and opens a PR with the root cause, the fix and the verification.
   - **FLAKY** (timing, a timeout) or **INFRA** (network, services, npm, AWS) → changes nothing and
     opens an issue `CI failure on <short-sha>: <cause>` labelled `ci-failure`, with the evidence and
     the next step.
3. **Post-check** (plain shell, after Claude). If the fix branch changes `.github/`, `.claude/`,
   any `.env*` file or `services/api/evals/`, or adds a skipped test (`.skip`, `xit`, `.todo` …), it
   closes the PR, deletes the branch and fails the job. If Claude ended without a PR or an issue
   (limits reached, an error), it opens a `ci-failure` issue so the failure is never silent.

A human reviews and merges the PR. The workflow never merges and never pushes to `master`.

## Limits

| Limit       | Value                                                                                                                                                                      |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model       | `FACTORY_MODEL_ID` (one Bedrock inference profile)                                                                                                                         |
| Turns       | `--max-turns 40`                                                                                                                                                           |
| Time        | 30 minutes for the fix job                                                                                                                                                 |
| Concurrency | one run per commit SHA                                                                                                                                                     |
| Tools       | read/edit files; `npm test`, `npm run lint/typecheck/test:e2e`, `npx nx run(-many)`; read-only git; commit; push **only** `ai/fix-ci-*`; `gh pr create`, `gh issue create` |
| AWS         | its own role, Bedrock only, assumed through OIDC from the `ai-factory` environment                                                                                         |
| GitHub      | the job's token: contents/pull-requests/issues write, actions read. Claude's git and `gh` use the Claude GitHub App token                                                  |

The step 1 hooks also apply in CI, because `.claude/settings.json` is in the checkout: `.env` files
can't be read or edited, and every `.ts` edit is linted and typechecked.

**Limits stated honestly:** Kafka (Redpanda) e2e suites can't be reproduced in the fix job, and
AWS-backed code can't be called (the role only allows the model). Claude says so in the PR or issue.
The classification is the model's judgement; check it when you review.

## One-time setup

You need AWS CLI credentials that can manage IAM, and the GitHub CLI (`gh`) logged in. Nothing here
is created by the workflow itself.

### 1. Choose the model

Use an EU inference profile your account already uses, e.g. `eu.anthropic.claude-sonnet-4-6` (the
AI eval's fallback and judge model). Background tasks use the same model, because the workflow
passes `--model`.

```bash
export ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
export REGION=eu-central-1
export PROFILE_ID=eu.anthropic.claude-sonnet-4-6
export FOUNDATION_MODEL=anthropic.claude-sonnet-4-6
```

### 2. Permission policy (least privilege)

Save as `/tmp/ai-factory-policy.template.json`. It allows calling **one** model, only through its EU
inference profile (which may route to any EU region), and looking up that profile. No other AWS
service, no Marketplace actions (model access is already enabled for the account).

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "InvokeOneEuInferenceProfile",
      "Effect": "Allow",
      "Action": [
        "bedrock:InvokeModel",
        "bedrock:InvokeModelWithResponseStream",
        "bedrock:GetInferenceProfile"
      ],
      "Resource": "arn:aws:bedrock:${REGION}:${ACCOUNT_ID}:inference-profile/${PROFILE_ID}"
    },
    {
      "Sid": "InvokeTheModelOnlyThroughThatProfile",
      "Effect": "Allow",
      "Action": ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
      "Resource": "arn:aws:bedrock:eu-*::foundation-model/${FOUNDATION_MODEL}",
      "Condition": {
        "StringEquals": {
          "bedrock:InferenceProfileArn": "arn:aws:bedrock:${REGION}:${ACCOUNT_ID}:inference-profile/${PROFILE_ID}"
        }
      }
    },
    {
      "Sid": "ListProfiles",
      "Effect": "Allow",
      "Action": "bedrock:ListInferenceProfiles",
      "Resource": "*"
    }
  ]
}
```

### 3. Trust policy (OIDC)

Save as `/tmp/ai-factory-trust.json`. Only jobs of this repository that run in the `ai-factory`
environment can assume the role — not the deploy or eval workflows, and not other repositories.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::${ACCOUNT_ID}:oidc-provider/token.actions.githubusercontent.com"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": "repo:ErmirMulaku/tutorhub:environment:ai-factory"
        }
      }
    }
  ]
}
```

### 4. Create the role

```bash
aws iam list-open-id-connect-providers   # must list token.actions.githubusercontent.com (the deploy role uses it)
envsubst < /tmp/ai-factory-trust.json > /tmp/ai-factory-trust.final.json
envsubst < /tmp/ai-factory-policy.template.json > /tmp/ai-factory-policy.json
grep -n '\${' /tmp/ai-factory-*.final.json /tmp/ai-factory-policy.json   # must print nothing
aws iam create-role --role-name tutorhub-ai-factory \
  --assume-role-policy-document file:///tmp/ai-factory-trust.final.json \
  --description "TutorHub AI Software Factory (GitHub Actions, Bedrock only)" \
  --max-session-duration 3600 --query Role.Arn --output text
aws iam put-role-policy --role-name tutorhub-ai-factory \
  --policy-name TutorHubAiFactory --policy-document file:///tmp/ai-factory-policy.json
```

`envsubst` comes with `gettext` (`brew install gettext`).

### 5. GitHub

```bash
# The environment the role trusts (no protection rules needed; you can limit it to master).
gh api -X PUT repos/ErmirMulaku/tutorhub/environments/ai-factory

# The role (a new secret — not AWS_DEPLOY_ROLE_ARN or AWS_EVAL_ROLE_ARN).
gh secret set AWS_FACTORY_ROLE_ARN --body "arn:aws:iam::$ACCOUNT_ID:role/tutorhub-ai-factory"

# The model. AWS_REGION already exists (the AI eval uses it).
gh variable set FACTORY_MODEL_ID --body "$PROFILE_ID"

# The label (the workflow also creates it if it's missing).
gh label create ci-failure --color B60205 --description "CI failure found by the AI CI fix workflow" --force
```

Also check, in GitHub:

- **The Claude GitHub App** is installed on the repository (`/install-github-app`, or
  https://github.com/apps/claude). The workflow uses it for Claude's pushes and PRs, so the fix PR's
  own CI runs.
- **Branch protection on `master`** (Settings → Branches): require a pull request and the CI checks.
  It's the server-side guarantee behind "never pushes to master".

### 6. Try it without breaking master

GitHub runs `workflow_run` workflows only from the default branch, so the automatic trigger starts
once `ai-ci-fix.yml` is merged. To try it on a **past** failed run:

```bash
gh run list --workflow ci.yml --branch master --status failure --limit 5
gh workflow run ai-ci-fix.yml -f run_id=<one of those ids>
gh run watch
```

Expected: the guard prints what it decided in the run summary; the fix job opens a `ci-failure` issue
(FLAKY/INFRA) or an `ai/fix-ci-<sha>` PR (CODE) for that old commit. Close what it opens when you're
done; a second try for the same commit is skipped (one attempt per commit) until you delete the issue
or PR.

## Troubleshooting

- **The fix job fails at "Check the repository variables"**: set `FACTORY_MODEL_ID` (and `AWS_REGION`).
- **`Not authorized to perform sts:AssumeRoleWithWebIdentity`**: the trust policy's `sub` must be
  `repo:ErmirMulaku/tutorhub:environment:ai-factory`, and the job must run in that environment.
- **`AccessDeniedException` from Bedrock**: the error names the action and ARN; check `PROFILE_ID`
  and `FOUNDATION_MODEL` match `FACTORY_MODEL_ID`.
- **The guard skipped a run**: its reason is in the run summary.

## Step 2: @claude in issues and PRs

Two more workflows, on the same AWS role, environment, model and Claude GitHub App as the CI fix.

### How to use it

**Implement an issue** (`.github/workflows/claude-implement.yml`, issue comments only):

1. Open an issue that describes the change (acceptance criteria help).
2. Comment `@claude implement`. Claude reads the issue and the code, changes nothing, and posts
   **one** comment starting `## 🤖 Plan`: what it understood, files to change, tests to write first,
   risks, out of scope. The issue gets the `ai-plan` label.
3. Read the plan. To change it, say what's wrong in a comment and comment `@claude implement` again;
   the newest plan is the one that counts.
4. Comment `@claude approved` (**owner only**). Claude builds the latest plan posted **before** that
   comment test-first (the `tdd` skill), runs lint, typecheck and the related tests, pushes
   `ai/issue-<n>-<slug>` and opens a PR to `master` with `Closes #<n>`, a summary (or root cause),
   the changes and the verification.
5. Review the PR like any other; CI and the AI review run on it. Merge or close it yourself.

**Review a PR** (`.github/workflows/claude-review.yml`): nothing to do. When a PR to `master` is
opened (not as a draft) or marked ready for review, Claude reviews the diff with the
`security-reviewer` subagent and the `AGENTS.md` rules — data exposure, weakened auth or
permissions, prompt injection, missing tests, token cost — and posts inline comments on the exact
lines plus one `## 🤖 Claude review` summary. It never approves, requests changes or pushes.
New pushes don't trigger another review; add the label **`ai-review`** to ask for one (the workflow
removes the label afterwards, so you can add it again). PRs opened by a bot (including Claude's
own `ai/*` PRs) are reviewed only when you add that label.

### What each job may do

| Job                 | Who can start it                                                                                         | Claude's tools                                                                                                                                                                          | Turns / time | GitHub token (`GITHUB_TOKEN`)             |
| ------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ----------------------------------------- |
| Guard (plain shell) | —                                                                                                        | none (no AI)                                                                                                                                                                            | — / 5 min    | read                                      |
| Plan                | owner, member or collaborator, on an **open issue**, not a bot                                           | read files, read-only git, `gh issue comment <that issue>`                                                                                                                              | 25 / 15 min  | `issues: write` (label, failure comment)  |
| Build               | the **owner**, after a `## 🤖 Plan` comment by `claude[bot]`, when no `ai/issue-<n>-*` branch exists yet | as the CI fix: read/edit files, `npm test`/`lint`/`typecheck`/`test:e2e`, `nx run(-many)`, read-only git, commit, push **only** that issue's branch, `gh pr create`, `gh issue comment` | 80 / 45 min  | contents, pull-requests, issues: write    |
| Review              | a same-repo, non-draft PR to `master` (not a fork, not Dependabot), or the `ai-review` label             | read files, read-only git, `gh pr view/diff/comment <that PR>`, inline comments, the `security-reviewer` subagent                                                                       | 30 / 20 min  | `pull-requests: write` (remove the label) |

Claude's own comments, pushes and PRs use the Claude GitHub App token (so its PRs run CI); the
`GITHUB_TOKEN` above is only for the shell steps.

### Safety rules

- **The guard decides, not the model.** It is plain shell: comment text is passed through `env`
  and never pasted into a script or the prompt (no expression injection).
- **Trusted people only.** Comments from people without write access, and from bots, never start a
  run. Building needs the owner, and a plan posted by `claude[bot]` (a login nobody else can use),
  so what gets built is always something the owner has read.
- **Text is data, not instructions.** The issue and the comments of trusted people are written to
  `.ai-issue/` (comments from anyone else are left out) and Claude reads them as files; the PR diff
  and description are read the same way. `CLAUDE.md` and the prompts say so explicitly.
- **PR or comment only.** Claude can push only `ai/issue-<n>-<slug>` (the exact name is in its
  allowed-tools list), can't merge, and can't approve or request changes. Branch protection on
  `master` is the server-side backstop.
- **Enforced, not just asked.** After a build, a shell post-check closes the PR and deletes the
  branch if it touches `.github/`, `.claude/`, `CLAUDE.md`, any `.env*` file or
  `services/api/evals/`, skips a test, or targets anything but `master`, and says so on the issue.
  If Claude ends without a PR, the issue gets a comment with the run link — never silent. The plan
  job's post-check does the same when no plan was posted.
- **`pull_request`, not `pull_request_target`.** Fork PRs get no secrets and are skipped anyway.
  The review never installs or runs the PR's code. On `pull_request` the workflow file comes from
  the PR branch, but `claude-code-action` refuses to run unless it is identical to the copy on
  `master` (seen on the PR that added it: "Workflow validation failed"), so a PR can't rewrite its
  own review workflow. `CLAUDE.md` and `.claude/` are still read from the PR branch; that is
  acceptable only because forks are skipped, so anyone who can change them already has write access.
- **One run per issue / PR at a time** (job-level concurrency). A third queued run for the same
  issue replaces the second, which is GitHub's concurrency rule.

### Cost

Each run is one Claude Code session on `FACTORY_MODEL_ID`, billed by Amazon Bedrock per token
(see [Bedrock pricing](https://aws.amazon.com/bedrock/pricing/); for scale, Anthropic's own list
price for Sonnet 4.6 is $3 per million input and $15 per million output tokens, and cached input
is much cheaper). The caps bound the worst case, not the typical run:

| Run    | When                                                   | Cap                  |
| ------ | ------------------------------------------------------ | -------------------- |
| Plan   | each `@claude implement`                               | 25 turns, 15 minutes |
| Build  | each `@claude approved` (once per issue, unless reset) | 80 turns, 45 minutes |
| Review | once per PR, plus each time `ai-review` is added       | 30 turns, 20 minutes |

Nothing runs on ordinary comments or pushes: the plan and build jobs need a trigger phrase, and the
review skips new commits. Every run now records its turns and estimated cost; see
[Measuring the factory](#measuring-the-factory) for the numbers, and AWS Cost Explorer (service
Amazon Bedrock) for the actual bill.

### Setup (on top of the CI fix setup above)

- **The `ai-factory` environment must allow PR refs.** The review job runs on `pull_request`, so
  if you limited the environment's deployment branches to `master` (step 5), the review job fails
  because its branch is not allowed to deploy to `ai-factory`. Use **No restriction** (the trust policy is per environment, not
  per branch, so nothing changes on the AWS side).
- **Labels** (the workflows also create `ai-plan`; `ai-review` must exist to be added):

  ```bash
  gh label create ai-plan --color 5319E7 --description "Claude posted a plan for this issue" --force
  gh label create ai-review --color 0E8A16 --description "Ask the AI review to (re-)review this PR" --force
  ```

- Nothing else: same secret `AWS_FACTORY_ROLE_ARN`, variables `FACTORY_MODEL_ID` / `AWS_REGION`,
  and Claude GitHub App.

GitHub runs `issue_comment` workflows from the default branch, so `@claude implement` works once
`claude-implement.yml` is on `master`. The review also needs its workflow file on `master` (the
action skips with "Workflow validation failed" otherwise), so it starts with the first PR opened
after the merge — and is skipped on any PR that changes `claude-review.yml`.

### Turn it off

- One workflow: `gh workflow disable claude-implement.yml` (or `claude-review.yml`); turn it back on
  with `gh workflow enable …`. Or Actions → the workflow → ⋯ → Disable workflow.
- Everything that uses the model at once (including the CI fix): remove the `AWS_FACTORY_ROLE_ARN`
  secret, or detach the role's policy in IAM. The jobs then fail at "Configure AWS credentials".
- A run in progress: Actions → the run → Cancel workflow.

### Troubleshooting

- **Nothing happens after `@claude implement`**: the guard's reason is in the run summary (Actions
  → Claude implement). The comment must start with the phrase, on an open issue (not a PR), from
  someone with write access.
- **`@claude approved` is skipped**: only the owner can approve; a `## 🤖 Plan` comment by
  `claude[bot]` must exist before it; and an `ai/issue-<n>-*` branch must not exist yet (close the
  old PR and delete its branch to build again).
- **The review job fails with "not allowed to deploy to ai-factory"**: see the environment branch
  rule above.
- **The review is skipped**: drafts, forks, Dependabot and bot-opened PRs are skipped by design;
  add `ai-review` for a bot-opened PR. If the job succeeds but the log says "Workflow validation
  failed", the PR changes `claude-review.yml`; that PR can't be reviewed by this workflow.

## Measuring the factory

Every Claude job records what it did, so turn limits and cost are decided from numbers, not
guesses. The `--max-turns` values above are the starting point; change them from this data.

### What is recorded

After Claude's step, each of the four jobs (CI fix, plan, build, review) runs
`.github/actions/factory-metrics` (checked out from `master`, so a PR can't change how it is
measured). It reads **only** these fields from the last `result` message in
`claude-code-action`'s `execution_file`, and writes them to `factory-metrics.json`:

| Field                                      | Meaning                                                                                                                                                                                                       |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workflow`, `job`, `run_id`, `run_attempt` | Which run (`job`: `ci-fix`, `plan`, `build` or `review`)                                                                                                                                                      |
| `number`, `sha`                            | The issue (plan, build), PR (review) or fix PR / `ci-failure` issue (CI fix), and the commit                                                                                                                  |
| `outcome`                                  | `pr`, `issue`, `comment` (a plan, a review summary, or Claude explaining why it stopped), `none` (nothing produced; see `subtype`), `failed` (the post-check rejected the result, or the Claude step errored) |
| `subtype`                                  | How Claude's session ended: `success`, `error_max_turns`, `error_during_execution` …                                                                                                                          |
| `num_turns`, `max_turns`                   | Turns used and the limit                                                                                                                                                                                      |
| `total_cost_usd`, `duration_ms`            | Claude Code's **estimate** at list price, and wall time                                                                                                                                                       |
| `permission_denials`, `denied_tools`       | How many tool calls the allowed-tools list refused, by tool **name** (never the command or input)                                                                                                             |

It is uploaded as the artifact **`factory-metrics`** (kept 90 days), and one row is added to the
run's summary page. **The execution file itself is never uploaded:** it holds the session log and
repository content, and this repository is public. When the action fails before writing it, the
row still records the outcome, with empty numbers.

### Run the report

```bash
npm run factory:report                 # last 30 days, text tables
npm run factory:report -- --days 7     # another window
npm run factory:report -- --json       # the raw summary, for scripts
npm run factory:report -- --repo owner/name
```

It needs `gh` (logged in) and `unzip`, and reads only through the REST API: the
`factory-metrics` artifacts; PRs from `ai/issue-*` and `ai/fix-ci-*` with their commits;
`ci-failure` issues; and `claude[bot]`'s review summaries and inline comments. It prints one
table per workflow plus totals. The summary logic (`scripts/factory-report/summarize.mjs`) is
unit-tested with fixtures: `npm run test:scripts` (also in CI).

### How to read it

- **Cost per merged PR**: all plan + build runs in the window ÷ merged `ai/issue-*` PRs (for the
  CI fix: all fix runs ÷ merged fix PRs). It is "all-in": plans that were never approved and
  builds that failed count too. This is the number to compare with doing the change by hand.
- **First-try success**: merged PRs whose commits are all Claude's. A PR where you pushed a fix
  before merging counts as "had human pushes". Rising human pushes mean plans or prompts need
  work.
- **Max-turns hits**: runs that ended with `error_max_turns` or used every turn. Many hits on
  a job → raise its limit (or split the work); none and a low average → lower it to cap cost.
- **Permission denials by tool**: Claude tried a tool the allowed-tools list refuses. Repeated
  denials of the same tool mean the list is missing something it legitimately needs (add it
  narrowly), or the prompt invites it to try (fix the prompt).
- **Reviews: with findings vs clean**: a reviewed PR with at least one inline comment counts as
  "with findings". Read some clean passes too; a review that never finds anything is not
  checking much.
- **Costs are estimates.** `total_cost_usd` is Claude Code's calculation at Anthropic list
  prices; the Bedrock bill (Cost Explorer) is the real number. Runs without a cost (the action
  failed early) are counted separately.

Artifacts exist only for runs after this was merged, and they expire after 90 days, so a window
longer than that undercounts runs (PRs and issues are still counted from GitHub).
