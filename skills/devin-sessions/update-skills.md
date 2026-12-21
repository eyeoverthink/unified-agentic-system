---
name: update-skills
description: Audit, refresh, or add SKILL.md workflow definitions when project conventions, tooling, or commands evolve.
triggers:
  - "update skills"
  - "refresh skill docs"
steps:
  - "List local skills via list_local_skills and inspect frontmatter validity."
  - "Identify outdated commands, triggers, or workflow steps."
  - "Update affected SKILL.md files via revise_skill and verify YAML frontmatter."
---

# Update Skills

Maintain accurate, frontmatter-validated local skill workflows.
