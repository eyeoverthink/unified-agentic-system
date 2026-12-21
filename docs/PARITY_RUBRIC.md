# R5 Clean-Room Parity Rubric & Verification Protocol

This rubric defines explicit, machine-verifiable pass/fail acceptance criteria across every subsystem from **EyeOverThink Agency**, **@eyeoverthink/skill-crystallizer**, **Devin**, **OpenBot**, and **Kwant**.

---

## 1. Canonical Verification Commands

```bash
# Primary Integration Test Suite
node --test --test-concurrency=1 "test/*.test.js"

# In-App Subsystem Self-Test (expects ALL_CLEAR, exit 0)
node bin/uas.js selftest

# Deterministic Benchmark Suite
node bin/uas.js bench

# Explicit R5 Parity Rubric Verifier
node scripts/verify-rubric.js

# Electron Headless/Dry-Run Verification (expects exit 0)
node electron/main.js --dry-run

# Offline Receipt Verification
node bin/verify-receipt.js <receipt.json> [deliverable.txt]
```

---

## 2. Measurable Pass/Fail Parity Matrix

| Rubric ID | Subsystem / Source | Measurable Pass Condition |
|---|---|---|
| `RUB-CORE-01` | Agency Core, Ledger & Receipt | `ledger.verify().ok === true`; tampered entry detected with `brokenAt`; `issueReceipt()` + `verifyReceipt()` passes offline and detects a 1-byte deliverable alteration. |
| `RUB-CORE-02` | Privacy Membrane & Sentinel | `privacy: 'private'` refuses all remote candidates; `privacy: 'sealed'` masks PII/secrets, blocks leaks on audit, restores reply, records `membrane.crossing` with zero plaintext; Sentinel detects prompt injection & hidden Unicode; Watchdog flags 5x spend & >=10 msgs/10m. |
| `RUB-CORE-03` | DNA Genomes & Plasmids | 12-gene `ATG..TAA` round-trip (`traitsToGenome`/`genomeToTraits`), `encodeCodon`/`decodeCodon` checksum validation, signed plasmid export/import rejects tampered hash/signature. |
| `RUB-DEVIN-01` | Policy, Deep Links & Attribution | Enterprise policy blocks denied MCP server & network domain; `devin://`/`uas://`/`openbot://` deep links parse safely; `AttributionTracker` splits multi-file patches and tracks exact agent vs human lines. |
| `RUB-DEVIN-02` | Chisel/Affogato Runtime, Toolbox & Sandbox | Single-loop `AgentRuntime` executes tool call, compacts context deterministically, handles `btw` side-chat, enforces workspace path containment & network allow/deny proxy filter. |
| `RUB-DEVIN-03` | ACP v1/v2 & Config Importers | ACP `initialize` negotiates `cognition.ai/*` capabilities; `cognition.ai/revert/forkFromStep` forks `message_nodes` branching tree; importers load Claude/Cursor/Windsurf/Orca `SOUL.md` configs. |
| `RUB-DEVIN-04` | Devin 13 Session Skills & Browser Preview | All 13 `skills/devin-sessions/*.md` files validate YAML frontmatter (`name`, `description`, `triggers`/`steps`) and are discoverable; `browser_preview` injects capture shim on loopback server and returns accessibility snapshot refs. |
| `RUB-OPENBOT-01` | 18 Provider Drivers & Failover | Router maps all 18 OpenBot driver IDs plus local/cloud drivers (`ollama`, `lmstudio`, `vllm`, `llamacpp`, `gemini`, `edge`), trips circuit breaker after 3 failures, rotates on `FAILOVER_CAUSES`, and enforces `budget_usd` and `limited_until` backoff. |
| `RUB-OPENBOT-02` | Vault, Password Managers & Safety Floors | `obk1` & `kwant.sealed/1` AES-256-GCM round-trip; `submit_secret` injects only on matching origin without leaking to model; `paymentFloor` & `riskKey` block `.ssh`/`.env`/checkout without writ. |
| `RUB-OPENBOT-03` | Agent Shared DB Sandbox | `agent-db-sandbox` permits `CREATE TABLE`/`FTS5`/`INSERT`/`SELECT`, blocks `ATTACH`, `load_extension`, `readfile`, `TEMP` triggers, and enforces 8-DB cap. |
| `RUB-OPENBOT-04` | Visual 12-Node Workflows & Routines | All 12 card types validate; DAG executes conditional branch & `approval` gate; `/hooks/:id` rejects invalid `x-agency-key` (`401`) and runs valid key; `/routines/:token.ics` emits valid `VCALENDAR`. |
| `RUB-OPENBOT-05` | Channels, CRM, Browser Identity & CUA/Voice | Loopback WhatsApp/Telegram/Discord/Slack/SMS/Email + `mail_wait_code` OTP extraction pass; `crm_propose` requires human approval; `browser-identity` strips `Electron/` & computes `Sec-CH-UA`; CUA + Silero VAD PCM frame detection execute end-to-end. |
| `RUB-OPENBOT-06` | Team Sync, Remote Desktop, Push, Sites, Plugins & Electron | `team-sync` `SyncHub` delta sync + E2EE `WatchRelay` pass; `remote-desktop` session state/stream & `VAPID` push payload formatting pass; `skills/plugin-catalog.json` indexes all 267 plugins; `hosted_sites` enforces 10-site/20-file/2MB caps; `near_intents` approval card validates; `electron/main.js` headless fallback exits 0 (`--dry-run`) and `electron/preload.js` `createPreloadBridge` passes pure-Node IPC tests. |
| `RUB-KWANT-01` | Mission Control, Verifier & Adversarial Auditor | `task_verdicts` `DELETE` throws SQLite trigger error; `Verifier` runs `command`/`file_sha256`; `Auditor` assigns `challenger !== owner` and logs `audit_risks`; `AutoFix` & `FlightSchool` (`observe->sandbox->act`) advance on verified runs. |
| `RUB-KWANT-02` | Dev Mode, Pre-Push, Jira Mock & 5 SDLC Frameworks | `prepush` catches secret leak & weakened test; Trailhead mock serves Jira ticket & generates brief; all 5 SDLC frameworks (`kwant`, `bmad`, `openspec`, `spec-kit`, `superpowers`) progress stages; `sloplint` scores document quality. |
| `RUB-KWANT-03` | Knowledge Facts, Pocket Apps (7+Made), Life & Zombie | `knowledge_facts` flags `numbers_differ` dispute; all 7 Pocket kits (`quizmaster`, `split`, `gather`, `santa`, `queue`, `desk`, `wall`) + `MadeKit` linter/rollback execute; `life` parses `.ics`/`.vcf` with undoable receipt; `zombie` detects stale thread & drafts reply. |
| `RUB-KWANT-04` | Bot Presets, Team Packs, Goals, Parallel, Composio & Connections | `roster` seeds 28 bot presets & 11 team packs; `goals` opens mission after `confirm_failures`; `parallel-scenarios` + `discovery` execute end-to-end; `composio` loopback adapter & `agent_connections` (`token_sha256`, `calls_ok`/`calls_refused`) enforce access. |
| `RUB-CRYSTAL-01` | Skill-Crystallizer & Show-Once Foundry | `induce`, `leaveOneOut`, `applySpec`, `novelWording`, `compileSpec` pass with 0 model calls on matched tasks and refuse unseen wording (`tax after % #2`); differential crystallization & Show-Once recording emit verified executable skill. |
| `RUB-MCP-01` | MCP Server, Grants, OAuth2+PKCE & SEP-1865 MCP Apps | Streamable HTTP `/mcp` & stdio handle `initialize`, `tools/list`, `tools/call`, `resources/list`, `resources/read` (`text/html;profile=mcp-app`); `bin/uas-mcp.js` `grant`/`revoke`/`serve` enforces `--budget-usd` and `--max-concurrent`; 6 `ui://` apps include `ext-apps` bridge, CSP, `aux_pane`/`global` entrypoints, and app-only tool visibility enforcement; `mcp-echo-server` & `mcp-oauth-mock-server` pass PKCE token exchange. |
| `RUB-SWARM-01` | Swarm Board, Narrator & Automation Sidecars | `board.jsonl` + `@mention`/`@all` routing + Kuramoto consensus + `.uas/worktrees/swarm-*` coordinator pass; `Narrator` rejects >64KB/invalid `seq` citations; `sidecar.json` import/export forces `enabled: false` on creation, routes `agentapi new-conversation` into `Agency`, and cron `CRON_TZ` computes accurate next-run via `Intl.DateTimeFormat`. |
| `RUB-UI-CLI-01` | Unified Web UI, RFC 6455 WS, Auth, Docs & CLI | HTTP server binds `127.0.0.1`, rejects unauthenticated `/api/*` (`401`), exchanges `kl1.*` signin link for `HttpOnly` cookie, completes pure-Node RFC 6455 WS handshake/echo on `/api/pocket/:code/ws` & `/api/team/ws`, serves PWA `index.html`/`manifest.webmanifest`/`sw.js` with Scott OS Intent/Canvas/Proof, Devin 5 views & MCP App Host (`targetOrigin='*'`, `event.source` check) verified via HTTP + DOM/AST checks, `docs/R1_SUBSYSTEM_INVENTORY.md` & `docs/PARITY_RUBRIC.md` exist, and `bin/uas.js` executes core/domain commands cleanly with exit code 0. |
