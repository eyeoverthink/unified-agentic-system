---
name: generate-run-commands
description: Inspect repository manifests, scripts, and CI configs to derive accurate build, lint, test, and dev-server run commands.
triggers:
  - "generate run commands"
  - "find test command"
  - "how to run project"
steps:
  - "Read package.json, Cargo.toml, pyproject.toml, Makefile, or CI workflows."
  - "Extract exact install, build, lint, unit test, and start commands."
  - "Verify each command is non-destructive and matches project tooling."
---

# Generate Run Commands

Deterministic discovery of repository build and test commands.
