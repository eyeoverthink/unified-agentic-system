---
name: update-pr
description: Push new commits, refresh the pull request title and description to reflect the current diff, and update test verification results.
triggers:
  - "update pr"
  - "refresh pull request"
steps:
  - "Inspect commits and diff added since PR creation."
  - "Run tests and prepush scanners on the updated branch."
  - "Push updates and edit PR description so reviewers see accurate scope and test status."
---

# Update PR

Keep PR metadata and pushed commits synchronized with the latest verified code.
