---
name: act-on-feedback
description: Address pull request review comments, requested changes, and inline line notes systematically and verify fixes before updating the PR.
triggers:
  - "act on feedback"
  - "address review comments"
  - "fix pr feedback"
steps:
  - "Fetch all unresolved PR review comments and line notes."
  - "Group feedback by file and severity."
  - "Apply minimal, targeted code fixes addressing each comment."
  - "Run affected tests and linters to verify no regressions."
  - "Commit changes and reply clearly summarizing each resolution."
---

# Act on Feedback

Resolve code review feedback cleanly without introducing unrelated changes.
