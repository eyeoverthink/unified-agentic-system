# Agents & Teaching

**Vaughn IDE · eyeoverthink® Productions LLC** now has two connected lanes: bounded agent spawning with recorded lineage, and a user-centric teaching loop that makes agent knowledge *personal and measurable* instead of averaged from test groups.

![Agents & Teaching](screenshots/13-agents-teaching.png)

## Why this exists

Generic model knowledge comes from test groups and averages. Vaughn's correction: the IDE must learn from *its user*, continuously and on purpose — and agents must be able to create and manage other agents without becoming an unaccountable swarm. This lane is the honest foundation for both.

## Agent spawning — bounded, lineage-recorded, never self-expanding

Agents can create child agents, inside hard limits enforced by the manager, not by politeness:

| Bound | Value | Enforced where |
|---|---|---|
| Spawn depth | ≤ 2 generations | `AgentManager.spawn` refuses depth 3 |
| Lifetime children per parent | 3 default, max 8 | counted across the parent's whole life, not just active children |
| Active/paused spawned agents | ≤ 30 system-wide | spawn cap check before creation |
| Tool grants | safe tools only | approval-risk tools are stripped even when explicitly requested |
| Spawning powers | opt-in per agent | `canSpawn` at creation; `agent_spawn`/`agent_assign` stay approval-gated |

Every spawn writes:

- an `agent_spawn_events` row — parent, child, actor, reason, granted tools, design model;
- an `agent_lifecycle` row — generation, status, purpose, counters;
- a signed ledger entry — `agent.spawn`, `agent.assign`, `agent.pause`, `agent.resume`, `agent.retire`;
- a **spawn boundary** inside the child's system prompt: *you are a spawned agent, do not claim authority beyond your tools, do not claim verification you did not execute.*

Lifecycle states are `active`, `paused` (reversible), and `retired` (permanent, requires a recorded reason). Paused and retired agents refuse assignments with the real reason, not a generic error.

Assignments run synchronously through the agent runtime with manager context. Retirement never deletes the lineage — the record of who created whom and why persists.

## The teaching loop — user-centric, measured, not assumed

```
teach → inject → measure → feedback → curriculum
```

1. **Teach** — the operator writes a lesson: `preference`, `correction`, `fact`, `procedure`, `style`, or `constraint`. Operator lessons activate immediately. Lessons taught by agents (`teaching_propose`) stay `proposed` until a human confirms them — agents never activate their own teachings.
2. **Inject** — active lessons are assembled into the prompt as *Vaughn's active teachings*, explicitly labeled as user-specific instructions: not universal facts, never safety or approval overrides. Injection happens only for `private`/`sealed` runs unless the lesson is explicitly marked **allow remote** — personal knowledge does not leak into cloud-capable contexts by default.
3. **Mirror** — every active teaching is mirrored as a signed memory (`teaching:<id>` provenance), so recall, audit, and tamper-evidence apply. Retiring or rejecting a teaching archives its mirror.
4. **Measure** — two honest evaluation modes:
   - **retrieval**: deterministic — does the lesson actually surface for a probe task? No model, no noise.
   - **model**: run the agent against a probe with an expected answer; optional baseline comparison runs the same probe with teaching injection disabled, so improvement is *measured* (`detail.improved`) rather than asserted.
5. **Feedback** — `+ good` / `− wrong` adjust confidence and importance. Negative feedback marks a lesson for review; it never silently auto-retires.
6. **Curriculum** — a proven active teaching can become an `exam_items` row (`origin: teaching:<id>`). The existing Evolution engine then trains and measures agents against *Vaughn's own curriculum* — with the Red Queen examiner, holdout splits, and significance testing already built.

Corrections have a dedicated path: `captureCorrection` takes the task, what went wrong, and the right behavior, and assembles a `correction` teaching with the mistake as a counterexample.

## Where it lives

- UI: left navigation → **Agents & Teaching**
- Manager: `src/agents/manager.js` · tools: `src/agents/manager-tools.js`
- Teaching engine: `src/teaching/engine.js`
- Runtime injection: `src/agents/runtime.js` (`teaching` context prepended before memory context)
- Tables: migration v15 — `agent_lifecycle`, `agent_spawn_events`, `teachings`, `teaching_events`, `teaching_evals`
- Tests: `test/agents-teaching.test.js` (4 suites, deterministic)
- Browser proof: `npm run verify:agents` (`--neural` adds a real local-model assignment)

## Tools added

| Tool | Risk | Purpose |
|---|---:|---|
| `agent_list` / `agent_lineage` | safe | Inspect managed agents and spawn trees |
| `agent_spawn` | approval | Create a bounded child agent |
| `agent_assign` | approval | Give a managed agent a task (synchronous) |
| `agent_pause` / `agent_resume` / `agent_retire` | approval | Lifecycle control |
| `teaching_list` | safe | Inspect lessons and stats |
| `teaching_teach` | approval | Activate a lesson immediately |
| `teaching_propose` | safe | Agents propose; humans confirm |
| `teaching_feedback` | approval | Reinforce or mark wrong |
| `teaching_evaluate` | approval | Retrieval or model measurement |
| `teaching_exam` | approval | Convert lesson into Evolution curriculum |

## Verification executed

- `node --test test/agents-teaching.test.js` — 4/4 deterministic suites (spawn lineage, depth/cap enforcement, teach→inject→measure→exam, proposal gating).
- `npm run verify:agents` — real-browser smoke: authenticated UI, spawn through the form, lineage retrieval, teaching creation, retrieval measurement PASS, signed-memory verification, privacy-gate check, ledger checks.
- `npm run verify:agents -- --neural` — additionally ran a real assignment on the spawned agent through the local model runtime: `gemma4:latest` completed it, and the agent's answer reflected its spawn boundary.

## Honest limits

- **This is context-and-curriculum teaching, not weight training.** Lessons ride in prompts and exams; model weights do not change. Fine-tuning/Unsloth-style training is a separate milestone.
- Teachings are measured, not guaranteed. A model can ignore prompt context; evaluation exists precisely because obedience is empirical.
- Retrieval scoring is lexical (token overlap), not semantic embedding — good enough for exact topics, weak for paraphrase. Embedding-ranked retrieval is a future improvement.
- Assignments are synchronous; there is no assignment queue, cancellation, or per-agent resource accounting yet.
- Spawned agents cannot yet be exported as portable organism plasmids with their lineage attached.
- No autonomous reproduction: agents cannot spawn without an approval-gated tool call, and nothing in the system spawns agents on a timer.
