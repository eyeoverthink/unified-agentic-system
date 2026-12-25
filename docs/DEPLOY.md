# Continuous Deployment — measured, rollback-verified delivery

The deploy lane closes the loop the Ouroboros lane opened: where Ouroboros judges *mutations*,
deployment judges *updates from an external source* — a git ref or a file tree — and delivers
them only when the target's own verification stays green.

> **Deployment without measurement is not deployment, it is hope.** Every cycle: capture
> rollback capability first, apply the update, run the verification, keep on green or roll
> back with evidence. Service restart is **never automatic** — it is a separate, explicit,
> approval-backed action.

## What it is

- **Targets**: a directory + verification command + update source.
  - **git targets**: the source is a ref (`origin/main`, a branch, any mergeable ref). The
    update is `git fetch` (when a remote exists) + `git merge --ff-only`. Rollback is
    `git reset --hard` to the exact pre-deploy ref. **Dirty repositories are refused before
    any mutation** — deployment never tramples uncommitted work.
  - **files targets**: the source is a directory tree overlaid onto the target. Before the
    overlay, the entire target tree is byte-captured; on verification failure the tree is
    restored byte-for-byte — including removing files the deploy added — and the restore is
    **sha256-verified against the pre-image manifest**. Trees over 256 MiB or 20 000 files
    are refused honestly rather than deployed without rollback capability.
- **Cycles**: apply → measure (same parser as Ouroboros: `pass N`/`fail N` + exit-code floor,
  10-minute cap, scrubbed child environment) → verdict `deployed` / `rolled-back` / `noop` /
  `failed` / `rollback-failed`. `noop` is honest: already-up-to-date is not a deployment.
- **Restart**: a target may register a restart command, but it only ever runs through the
  explicit approval-backed `deploy_restart` tool — even a green deploy reports restart as
  `pending-operator`, verified in tests.
- **Ledger evidence**: registration and every cycle (verdict, metrics, rollback) are signed
  events: `deploy.target_registered`, `deploy.cycle`, `deploy.restart`.

## What it is not (honesty boundary)

- **Remote transport exists, honestly scoped** — the mTLS deployment transport (below)
  delivers byte-verified artifacts to a receiving instance over mutual TLS. It is loopback/LAN
  only, not internet exposure, and not a process supervisor.
- **Not a team release pipeline** — no artifact versioning, no environments/promotion, no
  rollback database beyond cycle history.
- **Not unattended self-modification** — this runtime can be a target like any other project,
  but restarting it is operator-triggered; there is no supervisor that swaps the running
  process yet.
- **Not continuous** in the polling sense yet — cycles are on-demand (operator or agent);
  no watcher fires them on upstream change. The scheduler lane can time-trigger them.

## Using it

UI: the **Deploy** tab. Register a target, deploy on demand, read the verdict history with
before/after refs and metrics.

Agent tools (5): `deploy_targets`, `deploy_register`, `deploy_now`, `deploy_cycles`,
`deploy_restart` — mutations and restarts are approval-backed. HTTP routes mirror them under
`/api/deploy*`.

## Verification

- `node --test test/deploy.test.js` — real git fixtures: green update kept, sabotage update
  rolled back to the exact pre-deploy ref (sha compared), dirty-repo refusal with uncommitted
  work untouched, files-target byte-exact sha256-verified rollback (including removal of
  deployed extras), honest noop, registration validation, restart-never-automatic.
- `npm run verify:deploy` — real-browser smoke: registration through the UI, green deploy
  through the UI with the feature file actually present, sabotage deploy rolled back to the
  exact ref, history rendering both verdicts honestly, ledger evidence.

## mTLS deployment transport (`src/deploy/transport.js`)

Sovereign remote delivery: because the system owns its certificate authority, mutual TLS needs
no third party — the receiver trusts exactly one CA, its own.

- **Handshake refusal is the perimeter**: clients without a certificate from the system's own CA
  are refused before a single byte is processed; foreign-CA clients are refused at the trust root.
  Both invariants are test-enforced (RUB-DEPLOY-T02).
- **Byte-for-byte verification**: the sender streams each artifact after a sha256 manifest; the
  receiver re-hashes every byte and rejects the whole deployment on any mismatch — corruption in
  transit is an honest rejection, never silent. A 2 MiB random binary byte-identical through
  transit is the test proof.
- **Atomic activation with real rollback**: verified deployments stage, then swap into `current/`;
  the previous deployment moves aside and rollback restores it exactly — verified bytes, not hope.
- **What it is not** (visible in the UI): internet exposure, a process supervisor, a self-update
  mechanism for this runtime, or a team release pipeline.
