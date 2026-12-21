---
name: create-draft-pr
description: Push the current working branch and open a draft pull request with a structured summary, test plan, and checklist.
triggers:
  - "create draft pr"
  - "open draft pull request"
steps:
  - "Verify branch is clean or commit pending intended changes."
  - "Run prepush scanners (secrets, dependencies, weakened tests)."
  - "Push branch to origin with upstream tracking."
  - "Open a draft PR marked ready for early feedback with test status noted."
---

# Create Draft PR

Publish work-in-progress safely as a draft pull request.
