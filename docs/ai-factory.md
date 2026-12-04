# AI Software Factory: self-healing CI

How `.github/workflows/ai-ci-fix.yml` works, its safety rules, and the one-time setup it needs.
The local half of the factory (skills, subagents, commands and hooks in `.claude/`) is described
in `AGENTS.md`.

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
