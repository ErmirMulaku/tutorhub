---
description: Implement a GitHub issue end to end — read it, plan, wait for my OK, build it test-first, verify, and open a PR with a test plan. Never merges.
argument-hint: '<issue-number>'
disable-model-invocation: true
---

Implement GitHub issue #$ARGUMENTS in this repository.

## 1. Understand

- Read the issue: `gh issue view $ARGUMENTS --comments`. If `$ARGUMENTS` is empty or the issue
  doesn't exist, stop and ask me for the number.
- Read the code it touches, `AGENTS.md`, and the relevant skill (`tdd` always; `ai-gateway-change`
  for `services/api/src/ai-gateway`; `angular-dashboard` for `apps/dashboard-ng`,
  `apps/dashboard-reviews`, `packages/dashboard-kit`).

## 2. Plan, then wait

Show me a short plan: what changes in which files, the tests you will write first, how you will
verify it (commands, and manual checks such as running the app), and any open questions.
**Stop and wait for my OK before changing anything.**

## 3. Build (after my OK)

- Create a branch from the latest `origin/master`: `git fetch -q origin` then
  `git switch -c feat/<n>-<short-slug> origin/master` (`fix/...` for bugs). Never work on `master`.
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
  - **Summary** — what and why, linking `Closes #$ARGUMENTS`.
  - **Changes** — per file or area.
  - **Test plan** — a checklist of the tests added and the commands run, with results, plus
    manual checks done; and anything not verified, stated plainly.
  - **AI assistance** — what Claude Code drafted and what was checked by hand (see `AGENTS.md`).
- **Never merge the PR** and never push to `master`. Give me the PR link and stop.
