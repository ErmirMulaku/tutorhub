---
description: Security review of the current diff (vs origin/master, plus uncommitted changes) with the security-reviewer subagent.
argument-hint: '[base-ref]'
disable-model-invocation: true
---

Run a security review of my current changes.

1. Base ref: `$ARGUMENTS` if given, otherwise `origin/master`. Run `git fetch -q origin` first so
   the base is current.
2. Collect the diff: committed changes `git diff <base>...HEAD` and uncommitted ones `git diff HEAD`,
   plus the list of untracked files (`git status --short`) — read new untracked source files too,
   since they aren't in `git diff`. If everything is empty, say there is nothing to review and stop.
3. Delegate to the **security-reviewer** subagent. Give it the base ref, the list of changed files,
   and the full diff text, so it doesn't have to guess what changed.
4. Show me its report as it is (findings by severity, with `file:line`). Don't fix anything
   unless I ask. If it found Critical or High issues, say so in the first line.
