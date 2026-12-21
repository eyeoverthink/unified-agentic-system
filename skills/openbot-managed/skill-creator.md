---
name: skill-creator
description: Author, validate, revise, install, and toggle local SKILL.md workflows and Show-Once recordings using LOCAL_SKILL_* tools.
triggers:
  - "create skill"
  - "revise skill"
  - "install skill"
  - "record skill"
steps:
  - "Check existing skills via list_local_skills and read_local_skill."
  - "Write clear YAML frontmatter with name, description, triggers, and steps."
  - "Create or update the skill using create_skill or revise_skill."
  - "Enable or uninstall skills cleanly with set_skill_enabled or uninstall_skill."
---

# Managed Skill Creator

Guides agents through authoring valid `SKILL.md` workflows and compiling Show-Once recordings via `src/evolve/skill-foundry.js`.
