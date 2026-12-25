# Ouroboros — the measured-change loop

The Ouroboros lane is the continuous-improvement substrate for code itself. Its name is the
snake that eats its own tail — a system that applies change to itself and survives it. The
honest frame is enforced in tests and printed in the UI:

> **The loop does not invent improvements. It judges them.** A mutation — written by the
> operator, by an agent, or pasted from anywhere — is applied to a managed project, the
> project's own verification command runs **before and after**, and only change that does not
> regress survives. Regressions are rolled back byte-for-byte. Every cycle is signed into the
> ledger with its before/after metrics.

## What it is

- **Managed projects**: a directory plus its verification command (e.g. `node --test`,
  `npm test`, `pytest -q`). The command is the judge. Ouroboros parses pass/fail counts from
  its output (node `--test`-style `pass N`/`fail N` by default; custom patterns are accepted
  through the API) and uses exit code as a floor: exit 0 with zero failures is green.
- **Cycles**: the unit of work. A measurement-only cycle verifies the current state. A mutation
  cycle applies file changes, then:
  1. captures byte-exact pre-images of every touched file,
  2. runs the verification (baseline) — if the baseline is already broken, the cycle is
     recorded `broken-baseline` and the mutation is still rolled back, because there is no
     honest reference to judge against,
  3. applies the mutation and re-runs verification (after),
  4. judges: `improved` (failures decreased), `kept` (no regression), `regressed`
     (new failures or exit-code flip to nonzero),
  5. on regression, restores the pre-images byte-for-byte — including deleting files the
     mutation created and restoring files it deleted.
- **10-minute cap** per verification run. Output tails are captured for evidence. Child
  processes inherit a scrubbed environment (no test-runner recursion suppression).
- **Ledger evidence**: registration, every cycle with verdict and metrics, and every rollback
  are signed events (`ouroboros.project_registered`, `ouroboros.cycle`).

## What it is not (honesty boundary)

- It does **not write improvements itself**. Mutations arrive from operators or agents through
  the mutation API/tools. The loop measures and judges; creativity stays with the author.
- It is **not CI replacement for teams** — there is no scheduling, no remote runners, no
  integration with GitHub checks (deliberately: the owner pays for GitHub CI minutes).
- It is **not deployment** to remote servers.
- It is **not autonomous self-modification**: mutation cycles require operator approval through
  the standard approvals machinery when driven by an agent, and never run unattended in this
  version.

## Using it

UI: the **Ouroboros** tab. Register a project with its path and verification command, measure
on demand, inspect cycle history with verdicts and before/after metrics.

Agent tools (5):

| Tool | Purpose |
|---|---|
| `ouroboros_projects` | list managed projects and stats |
| `ouroboros_register` | register a directory + verification command |
| `ouroboros_measure` | run a measurement-only cycle |
| `ouroboros_mutate` | apply file mutations inside a measured cycle (approval-backed) |
| `ouroboros_cycles` | inspect cycle history |

HTTP routes mirror the tools under `/api/ouroboros*`.

## Verification

- `node --test test/ouroboros.test.js` — real fixture project: measurement correctness,
  breaking mutation rolled back byte-for-byte (sha256 compared), clean mutation kept,
  measurement-only cycle inert, path-escape refusal, ledger evidence.
- `npm run verify:ouroboros` — real-browser smoke: registration through the UI, measurement
  through the UI running real `node --test` subprocesses, breaking mutation judged `regressed`
  and rolled back, clean mutation persisted, cycle history rendering verdicts honestly.
- The environment-scrub behavior (test-runner recursion suppression) is itself exercised by
  the suite: the outer test process is a `node --test` runner and the fixture verification
  spawns nested `node --test` subprocesses.
