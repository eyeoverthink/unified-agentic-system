---
name: code-review
description: Perform a Fresh Eyes zero-chat-history review of diffs and PRs, surfacing concrete line-level defects, security issues, and missing tests.
triggers:
  - "code review"
  - "review pr"
  - "fresh eyes review"
steps:
  - "Inspect git diff against the target base branch without assuming prior context."
  - "Check for logic bugs, race conditions, boundary violations, and leaked secrets."
  - "Verify test coverage for modified code paths."
  - "Record structured line notes (file, line, severity, fix suggestion)."
---

# Code Review

Independent zero-history review focused on correctness, security, and test rigor.
