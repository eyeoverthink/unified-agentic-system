---
name: sync
description: Synchronize the current working branch with its remote tracking branch by fetching, rebasing or merging, and resolving conflicts cleanly.
triggers:
  - "sync branch"
  - "git sync"
  - "pull latest"
steps:
  - "Fetch latest refs from origin."
  - "Inspect divergence between local HEAD and upstream tracking branch."
  - "Rebase or merge cleanly and re-run affected tests."
---

# Sync

Keep the active feature branch aligned with origin.
