---
description: Implement a task end to end from a description or a spec section — plan, wait for my OK, build it test-first, verify, and open a PR with a test plan. Never merges.
argument-hint: '<task description or spec reference>'
disable-model-invocation: true
---

Implement this task in TutorHub:

<task>
$ARGUMENTS
</task>

## 1. Understand

- If the task above is empty, stop and ask me what to build.
- If it points to a spec or doc (e.g. `docs/AI_GATEWAY_RAG_SPEC.md §3`), read that section in full;
  it is the source of the acceptance criteria.
- Read the code it touches, `AGENTS.md`, and the relevant skill (`tdd` always; `ai-gateway-change`
  for `services/api/src/ai-gateway`; `angular-dashboard` for `apps/dashboard-ng`,
  `apps/dashboard-reviews`, `packages/dashboard-kit`).

## 2. Plan, then wait

Show me a short plan: the acceptance criteria as you understand them, what changes in which
files, the tests you will write first, how you will verify it (commands, and manual checks such as
running the app), and any open questions. If the task is too big for one PR, propose how to split it.
**Stop and wait for my OK before changing anything.**

## 3. Build (after my OK)

- Create a branch from the latest `origin/master`: `git fetch -q origin` then
  `git switch -c feat/<short-slug> origin/master` (`fix/...` for bugs). Never work on `master`.
- Follow the `tdd` skill: failing test → see it fail → implement → related tests pass.
- Small commits in Conventional Commits style (subject imperative, capitalised, ≤ 50 characters;
  commitlint enforces it). Stage files by name, never `git add -A`.

## 4. Verify

- For each project you touched: `npm run lint`, `npm run typecheck`, `npm test` with `-w <project>`.
- Behaviour you can run, run (the API, the dashboard in a browser, an eval for AI changes — tell
  me the cost first).
- Run `/review-security` and fix any Critical or High finding.

## 5. Pull request

- Push the branch (`git push -u origin <branch>`) and open a PR with
  `gh pr create --base master --title "<commit-style title>" --body-file <file>`. Body:
  - **Summary** — what and why, quoting the task (and the spec section, if any).
  - **Changes** — per file or area.
  - **Test plan** — a checklist of the tests added and the commands run, with results, plus
    manual checks done; and anything not verified, stated plainly.
  - **AI assistance** — what Claude Code drafted and what was checked by hand (see `AGENTS.md`).
- **Never merge the PR** and never push to `master`. Give me the PR link and stop.
