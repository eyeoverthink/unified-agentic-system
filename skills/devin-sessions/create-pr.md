---
name: create-pr
description: Verify tests and pre-push checks, push the feature branch, and open a ready-for-review pull request with evidence.
triggers:
  - "create pr"
  - "open pull request"
  - "submit pr"
steps:
  - "Run full test suite and prepush safety scanners."
  - "Verify diff against base branch contains only intended changes."
  - "Push branch and create pull request with summary, verification commands, and results."
---

# Create PR

Ship verified work into a review-ready pull request.
