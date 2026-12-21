---
name: skill-crystallizer
description: Zero-LLM argument binder and differential skill crystallization engine that turns solved tasks into verified, deterministic local JavaScript skills and zero-call binders.
triggers:
  - "crystallize skill"
  - "induce binder"
  - "zero-llm routing"
  - "skill-first"
steps:
  - "Extract pure function main(input) with JSON schema from solved examples."
  - "Run differential verification with blind reference implementations in sandbox."
  - "Collect grounded positive and negative examples."
  - "Induce zero-call parameter binder via induce() and validate with leaveOneOut()."
  - "Gate incoming tasks with novelWording() before routing without a model call."
---

# skill-crystallizer

Zero-LLM argument binder and differential crystallization workflow (`src/evolve/binder-induction.js` and `src/evolve/crystallizer.js`).

## Capabilities

- `induce(pos, neg, skill)` -> `{ spec }` or `{ error }`
- `leaveOneOut(pos, neg, skill)` -> cross-validation report
- `applySpec(spec, task)` -> bound parameter object or `null`
- `novelWording(pos, task)` -> unseen role/question wording list
- `compileSpec(spec)` -> standalone `function bind(task)` source
- Differential 2-of-3 verification and signed skill plasmid export/import.
