---
name: sync-upstream
description: Fetch changes from the upstream repository remote, integrate them into the base/working branch, and resolve conflicts without dropping local work.
triggers:
  - "sync upstream"
  - "merge upstream"
  - "rebase upstream"
steps:
  - "Verify upstream remote URL is configured."
  - "Fetch upstream branches and tags."
  - "Merge or rebase upstream target branch into current branch."
  - "Resolve conflicts carefully and run verification suite."
---

# Sync Upstream

Integrate upstream changes cleanly into forked or multi-remote repositories.
