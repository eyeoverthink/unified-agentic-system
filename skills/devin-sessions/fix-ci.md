---
name: fix-ci
description: Diagnose failing CI checks from logs, reproduce the failure locally, apply a minimal fix, and confirm green checks.
triggers:
  - "fix ci"
  - "ci failing"
  - "fix build"
steps:
  - "Inspect failing CI job logs and identify exact error and failing test/check."
  - "Reproduce the failure locally using the exact CI command."
  - "Implement the root-cause fix without weakening or skipping tests."
  - "Re-run the local check and push the verified fix."
---

# Fix CI

Root-cause CI repair workflow with local reproduction.
