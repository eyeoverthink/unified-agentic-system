---
name: merge
description: Verify all required checks and approvals pass, resolve any merge conflicts safely, and merge the target pull request or branch.
triggers:
  - "merge pr"
  - "merge branch"
steps:
  - "Confirm CI checks, code review approvals, and safety floors pass."
  - "Check for merge conflicts with target branch."
  - "Perform clean merge or squash-merge according to repository policy."
  - "Clean up temporary worktrees or stale branches if requested."
---

# Merge

Safe merge workflow gated by verification and approvals.
