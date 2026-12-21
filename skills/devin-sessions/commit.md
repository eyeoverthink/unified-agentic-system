---
name: commit
description: Stage verified changes, run pre-commit/pre-push secret and quality checks, and create a concise, conventional git commit.
triggers:
  - "commit changes"
  - "git commit"
  - "stage and commit"
steps:
  - "Run git status and git diff to inspect all modified and untracked files."
  - "Run prepush secret and weakened-test scanners before committing."
  - "Stage intended files only (never secrets, .env, or temporary artifacts)."
  - "Create a clear commit message summarizing what changed and why."
---

# Commit

Safe git commit workflow with secret scanning and diff verification.
