# R1 Complete Subsystem Inventory & Clean-Room Specifications

This document establishes the authoritative **R1 Subsystem Inventory** and **1-to-1 Clean-Room Traceability Matrix** for `unified_agentic_system`, derived strictly from static archive extraction and `reverse-engineer-anything` (`rea-agents@7.0.0`) analysis of the three target installers/binaries. None of the analyzed binaries were ever executed.

---

## 1. Analyzed Source Artifacts & Cryptographic Evidence Ledger

### 1.1 Devin (`DevinUserSetup-x64-3.17.22 (1).exe`)
- **Primary Artifact:** `DevinUserSetup-x64-3.17.22 (1).exe` — `334,238,376` bytes, **SHA-256:** `0bc20462b57678f25fb074ebf1b28e849eb6c5d794a798e47a1ab0da51dfea15`
  - REA Evidence: `inspect_artifact` `ev_9c5ca2d58c32f7652119d7e40716d87693920709db80a9d6b38137f6be59eab2`, `inspect_pe_certificates` `ev_b686a26046f5fa0bb9caf68f23c17d854e1e53a3981f621d5558ae3c0c3f923d`, `inspect_pe_overlay` `ev_08cc90b89504e6766184c69600b52b9283e951bd1eedae0eeeca887b5909c54e`
- **Desktop Shell (`app/Devin.exe`):** `238,647,600` bytes, **SHA-256:** `58d4fd1cfc27f11d8313419f32b9d3f3487dfdfbe4dbaa4fae8f9442baee4ec1`, `inspect_electron_fuses` `ev_d06811333e126ce3759d3fe0ec6ad38c68c2520d5de2071b2a6dd984120c17b2`
- **`node_modules.asar`:** `287,662,868` bytes, **SHA-256:** `9b6ab5c62e0cf9f8b00c214e91e062223f7ec564d40d0837ec510477f0683137`, REA `ev_9ee9df82d1983fceed155f2f27a0c35f2a1b87869b2e7b62aea7e2d833b32c2d` & `ev_4ac34224c3b7e58787294c2fdb01c71dd91ec168fd2b08ada392ddcd3ba53abe`
- **Windsurf / Auth Extensions:**
  - `extensions/windsurf`: **SHA-256:** `0a48c3fc108ddb3d3863b2ebba4ec94044f68f0d214aa9af531dc5c2e9ccde52`, REA `ev_411946d3bd7d94767355cfdc76aeb757539948a38aa3ffffc4bbb2cc46238733` (`ev_43f9c158a57ff2276abfd49edfc94eb3e4c4e0d26ac21b22d5a10e8dcbd31cfe`)
  - `extensions/windsurf-auth`: **SHA-256:** `a17001933f8c31367da931e507cfce7f481f01e1d5987e54f6750534aa78920c`, REA `ev_870f96d0dd6a720b175cf73fa11d019af09ed6d16c9c855cf74ca98e8349bfc9` (`ev_b181d6fe1c78ecfeb1c75c834f760bcd1bd936cad5e7745314d7252b5222256c`)
- **Bundled Rust Chisel Agent (`devin.exe`):** `261,015,048` bytes, **SHA-256:** `712aa15560d309f06865186d11b3d54964bdafe4f8df128467d2806ab6755e4a`, REA `ev_9095a5da99ae1ad0398d24266034367c311b41d3f48c0d410ead9d6e8535cc10`, `ev_0741252e6e94d68836b87686e9e14dee397a94cedc33f305c58edc158479409`, `ev_91d12dea40ec503984238117b512cc79979a8dd53f3daeb648312b73030be86b` (644 `.rs` paths across 36 internal crates)
- **Go Telemetry (`devin-telemetry.exe`):** `11,283,976` bytes, **SHA-256:** `8e58f2e11c887ceee537a585c5e6d62c197b7f3991c72f9eef801528cfbe9367`, REA `ev_7dd160080c0c0dbefda446a0fb0f43863d4fdb757d49f739a3a4ff7a2ca1f879` & `ev_036294f2458e84120bc4ec66e9fc27b7ca13268c2a7d5cd7f3e77599a5db9e2e`
- **Bundled `fd.exe` & `inno_updater.exe` & Explorer COM DLL:**
  - `fd.exe`: **SHA-256:** `cc597a709a92e7ce5d7cc7828dec26b5f32d09b61a6b022c0c22d51425c748b6`, REA `ev_3a0a5304c88ebd2609dfba9f50c87472a64f5b2bd1c34d23b2a51e703bc5a989`
  - `inno_updater.exe`: **SHA-256:** `12fa16c14e6760780b00e81923e399d175c72205c80324909bfa7be35f48220b`, REA `ev_3673fd4a4d81e1843663b66c1c6f42ccfed47d2593bc1d14fd3038e6cf90bd1f`
  - `devin_x64.appx` / `devin_explorer_command_x64.dll`: **SHA-256:** `ecb84d8ae...` / `5122d362...`, REA `ev_9a4528be6c2365873655502ccfe0a54b98bee39a17e02d267ab6a9245778c1ed`, `ev_7a32315ba7883269e3ebe620126d71457e7212b6dcd0e00a9c85b98235b05133`, `ev_f604937b3bb80a4ece30c7e80fcb59f7f443fb284cacd35d2d044be6056fe3a4`

### 1.2 OpenBot (`OpenBot-0.92.0-x64.exe`)
- **NSIS Installer:** `258,744,232` bytes, **SHA-256:** `999beb1e13d952c837b4c3001f65e525b6f7891dd4853fbad178148ab8f6ff96`, REA `ev_cc0de8767df9434038a3c29831f41515ab88f186bf2b4bc570e28cfd136486ea` & `ev_250436a83c962314340cea30cf09e88d1e8e8a1e3d12f3bfd5401d9f03dff07d`
- **Desktop Binary (`app/OpenBot.exe`):** `250,793,080` bytes, **SHA-256:** `5e176c4c45488c739e7d171ebe9ee5b23ecdd0054e461ac547e18096c2d9ba822`, REA `ev_c2b41c16f41d27c4d17215285a2b9009366cc5e64d06dc6891dbdee8060dfc75`
- **ASAR Archive (`app/resources/app.asar`):** `196,864,683` bytes, **SHA-256:** `4d7363f48fda85a736d67beb9afa2da16b98b9e9da9a0e026dd3b1083b87804c`, REA `ev_fe7f9e403512435f2dd17bd890d532c182da7fd258f8074962328bae57877fc1` (`ev_61cb8cffa296b2e362df3407538aad83cd9ce8d133b47f70469914c71853629c`)
- **Unpacked App Sources:** **SHA-256:** `979573aa71c1437ae4b4c9d15e384de6df6499d38e85d3861fd13643426d9526`, REA `ev_fb02ea1a1176ac49e59f6bb360fa72160c0b049d1435916cfcba1056fa0c3f9c` (main/preload), `ev_04753ee4b054e7d79cf4c7825c22dfb7ea9372240e50c1128728802969337698` (renderer)
- **Native Runtime Binaries:**
  - `cua-driver.exe`: `33,990,264` bytes, **SHA-256:** `780ebfa24aec06d7c619188b264ce242dbd9aa1032f091ff8c9e6c4efdbb3655`, REA `ev_b38144e376bdbe93f1eb2c7bbd1ce69183540a0cb8120e49f32fdc8f39ccf8ba`
  - `sunshine.exe`: `62,894,072` bytes, **SHA-256:** `738a45601046f642d2a64ea42b5f830b260f53304258571de48f36f3e5fd04f5`, REA `ev_9f65e14ccb0c80fbdc85153786a7fd427e9a33dcde81ed2f5875fb01833cfce4`
  - `streamer.exe`: `18,306,688` bytes, **SHA-256:** `00f918a6b1fd5732ab3c78b8f4dc0290130ce197d5b0843c1be0aa0580c0dfa2`, REA `ev_c95cada7c5c2ac937c2b6e677228c42750bb6a4b5579fdea10fbecabccae1705`
  - `web-server.exe`: `15,798,904` bytes, **SHA-256:** `4b5e1b637f73b169c54ca6455040c01999809a39be7df44e9589326d1dace925`, REA `ev_96f67fe416344d8f564f2f3de032b07063556c66396b210e33a41e08f1dad85e`
  - `sherpa-onnx.node`: `764,544` bytes, **SHA-256:** `c3308896a8ffa9528e81df6d2f8d8bb84a2b7c200e1c5cccc594a18139e1cf9e`, REA `ev_0172f03e251b2c000a303d0e40a920de44bed32389965e6e943106b3895f8840`
  - `elevate.exe`: `123,512` bytes, **SHA-256:** `5970286c487104d951ee3959c8af53202a14b7173e75dad20c7f14c9b116718e`, REA `ev_5beebabf16f35f1838d5d40a8802d12f39d7cbac8c360466bbe0147f23eeacc0`
  - Release Exposure Audit: REA `ev_6c0be821e1352c27b17fb398d4b43beed03ca9ee4b4df572d1c10285ae7fffe2`

### 1.3 Kwant (`Kwant-30742319-x64.exe`)
- **Standalone Rust PE32+ Binary (`kwnt` `0.12.14`):** `159,159,296` bytes, **SHA-256:** `03079c72e17d9d12e9cc52f1d841069ffbaf6f549553330daf6a897aaf9c01b7`
  - REA `inspect_artifact`: `ev_afa3fd459c2386d03c1d52acb6273c64be2c18f835c5f542ef1cd6ffd955ea54` (view `ev_1bcdc0148625261fe619c8e48d5cfa678afbb81894e2be925cc213655da0e02e`)
  - REA `inspect_rust_binary`: `ev_6205ebdbac3f309d4e2b4204cbfe799c9bf4ac44aa4d6a8fa3d40d1326ba7c62` (`414` `src/*.rs` paths, `230` `kwnt::*` modules, `225` crates)
  - REA `inspect_pe_imports`: `ev_ba73d3183a1557572beb79eeee68fae6d5bd3d09fc021a5066789f497c694350` (`imphash=9eee8648ea4e5f2563d3bc5a34253796`)
  - REA `inspect_binary_hardening`: `ev_3abc02f8e3b052be502b7a0aa132c240f52c3fe9701801ba8b0f14751042bd7b`
  - REA `audit_release_exposure`: `ev_0e18e69291054c14123b6db36af237df177afef76cd55fe253264fdda251d580`
  - Embedded `rust-embed` Frontend (`207` SHA-256 verified assets): REA `ev_5c66bcecd1049a0a1aa8b2401ef2406ca69379d5bdb4337373a0be369c1ce030` & `ev_23e6352d243fa71a6bbef5d5b463e9294b6bd4fd345cf39d0351c55437d1eb85`

---

## 2. 1-to-1 Clean-Room Subsystem Mapping

### 2.1 Devin Subsystems (`D1`–`D10`)
| ID | Extracted Subsystem & Evidence | Clean-Room Implementation |
|---|---|---|
| `D1` | Enterprise Policy (`policies/Devin.admx`), Updater (`tools/inno_updater.exe`, `ev_3673fd4a...`), Shell Deep Links (`devin://`) | `src/core/policy.js`, `src/core/updater.js`, `src/server/deep-links.js` |
| `D2` | Electron Shell & Workbench (`Devin.exe`, `ev_d0681133...`, `out/mainImpl.js`, `windsurfMigration`) | `electron/main.js`, `electron/preload.js`, `src/agents/importers.js` |
| `D3` | Embedded Webapp Host (`mountDevinSessionPane`, `mountPlanView`, `mountQuickInputPalette`, `137` `COMMANDS`), Silero VAD v5, 13 Session Skills | `web/components/{session-pane,plan-view,command-palette,replay-player,findings-panel}.js`, `src/voice/vad.js`, `skills/devin-sessions/*.md` |
| `D4` | Chisel / Affogato Engine (`devin.exe`, `ev_91d12dea...`): control loop, stall watch, compaction, hooks, rules, `btw`, QuickJS scripted tools | `src/agents/runtime.js`, `src/core/sandbox-js.js`, `src/cli/cli.js` |
| `D5` | Toolbox Registry (`read`, `write`, `edit`, `apply_patch`, `notebook_*`, `rg`, `glob`, `ls`, `filetree`, `exec*`, `write_plan`, `todo_write`, `ask_user_question`, `persistent_subagent`, `tool_search`, `fast_context`, `webfetch`, `web_search`, `view_image`, `browser_*`, `page_content`) | `src/tools/registry.js`, `src/tools/builtin.js`, `src/agents/runtime.js` |
| `D6` | Sandbox Runtime & Local HTTP/SOCKS Proxy (`sandbox-runtime/`) | `src/sandbox/runtime.js` |
| `D7` | Browser Preview Proxy, CDP Relay & Accessibility Tree Ref Snapshots | `src/sandbox/browser-cdp.js` |
| `D8` | Config Importers (`claude`, `codex`, `cursor`, `copilot`, `kiro`, `opencode`, `zed`, `windsurf`, `AGENTS.md`) & `/cloud-setup` | `src/agents/importers.js` |
| `D9` | ACP v1/v2 (`cognition.ai/*` capabilities, subagent control, step revert/fork, `ssh-remote+`, `wsl+`, `devin-cloud+`) | `src/protocols/acp.js` |
| `D10` | OAuth Relay, Telemetry Attribution (`devin-telemetry.exe`, `ev_036294f2...`), Session Forest SQLite (`message_nodes`, `session_messages_fts`) | `src/protocols/oauth-relay.js`, `src/telemetry/attribution.js`, `src/storage/db.js` |

### 2.2 OpenBot Subsystems (`O1`–`O14`)
| ID | Extracted Subsystem & Evidence | Clean-Room Implementation |
|---|---|---|
| `O1` | Electron Shell, Fuses (`ev_c2b41c16...`), 10 schemes & `openbot://` deep links | `electron/main.js`, `src/server/deep-links.js` |
| `O2` | 18 Provider Drivers (`pi`, `inception`, `deepseek`, `openrouter`, `muse`, `codex`, `claude`, `grok`, `opencode`, `antigravity`, `cursor`, `cline`, `kimi`, `devin`, `copilot`, `mistral`, `hermes`, `acp`), 11 `FAILOVER_CAUSES`, `QUIET_END_MS` | `src/llm/providers.js`, `src/llm/router.js` |
| `O3` | Scoped IPC Preload Bridge (`window.openbot` / `window.uas`) | `electron/preload.js`, `src/server/routes-domains.js` |
| `O4` | Built-in Tool Registries (`CHANNEL_*`, `MESSAGING_*`, `DATA_*`, `EMAIL_*`, `CRM_*`, `WORKFLOW_*`, `ROUTINE_FLOW_*`, `LOCAL_SKILL_*`, `HOSTED_SITE_*`, `CREDIT_MEDIA_*`, `MCP_SERVER_*`, `BROWSER_*`) | `src/tools/builtin.js`, `src/agents/runtime.js`, `src/workflows/engine.js`, `src/automation/scheduler.js`, `src/channels/manager.js` |
| `O5` | Streamable HTTP `/mcp`, scoped `mcpAccess` grants, `McpServerStore` | `src/protocols/mcp-server.js`, `src/protocols/mcp-client.js`, `bin/uas-mcp.js` |
| `O6` | Automation CLI (`list`, `run`, `status`, `agent ...`, `routine ...`, `grant/revoke/serve`) | `src/cli/cli.js`, `bin/uas.js`, `bin/uas-mcp.js` |
| `O7` | Team API WS (`openbot-team-v1`), `SyncHub`, WebRTC signaling relay, `InstanceTransfer`, E2EE `WatchRelay` | `src/protocols/team-sync.js`, `src/server/ws.js` |
| `O8` | WhatsApp, Telegram, Discord, Slack, Email (`imapflow`/`nodemailer` + 10s auto-send), internal channel routing | `src/channels/{manager,whatsapp,telegram,discord,slack,email}.js` |
| `O9` | Browser Anti-Detection (`browser-identity.ts`), CDP DOM/request quiet & `submit_secret` | `src/sandbox/browser-identity.js`, `src/sandbox/browser-cdp.js` |
| `O10` | CUA (`cua-driver.exe`, `ev_b38144e3...`), Remote Desktop (`sunshine.exe` `ev_9f65e14c...`, `streamer.exe` `ev_c95cada7...`), Screen Ask / Dynamic Island | `src/sandbox/computer-use.js`, `src/sandbox/remote-desktop.js`, `web/components/hud.js` |
| `O11` | Local Voice (`sherpa-onnx.node` `ev_0172f03e...`, 10 pinned ASR models, Supertonic-3 TTS, Silero VAD v5) | `src/voice/{vad,asr,tts,dictation}.js` |
| `O12` | Visual 12-Node Workflows (`trigger`, `agent`, `llm`, `condition`, `approval`, `output`, `prompt`, `image`, `asset`, `note`, `shape`, `text`), Routines, iCal `/routines/:token.ics` | `src/workflows/{engine,triggers}.js`, `src/automation/{scheduler,ical}.js`, `web/components/workflow-canvas.js` |
| `O13` | Event-Sourced SQLite (`node:sqlite` migrations `v1..v12`) & Agent Shared DB Sandbox (8 DBs, 256 MiB, SQLite authorizer) | `src/storage/db.js`, `src/tools/agent-db-sandbox.js` |
| `O14` | `obk1` Vault, 1Password/Bitwarden/Proton Pass, CRM+Stripe, NEAR Intents, Hosted Sites (10/20/2MB), 3 Managed Skills & 267-Plugin Catalog | `src/guard/vault.js`, `src/crm/{crm,stripe-sync}.js`, `src/sites/{publisher,widgets}.js`, `skills/openbot-managed/*.md`, `skills/plugin-catalog.json` |

### 2.3 Kwant Subsystems (`K1`–`K10`)
| ID | Extracted Subsystem & Evidence | Clean-Room Implementation |
|---|---|---|
| `K1` | CLI, `config.toml` parser, `KWNT_DATA_DIR`, `kl1.*` signin links, `pack` linter, `mcp-echo-server`, `mcp-oauth-mock-server` | `src/core/config.js`, `src/cli/cli.js`, `src/server/auth.js`, `src/protocols/mcp-test-servers.js` |
| `K2` | Sealed Vault (`kwant.sealed/1` scrypt/PBKDF2+AES-GCM), Bitwarden, `agent_connections` & `agent_connection_calls` | `src/guard/vault.js`, `src/server/auth.js` |
| `K3` | LLM Profiles (`llm_profiles`, `limited_until`, `bot_budgets`), `LayaRouter`, Whisper dictation | `src/llm/{providers,router,laya-router}.js`, `src/voice/dictation.js` |
| `K4` | 28 Bot Presets, 11 Team Packs, 64-hop `@mention` delegation, Work-Ahead, Self-Hiring, `knowledge_facts` + `fact_disputes`, Watchdog | `src/agents/roster.js`, `src/swarm/board.js`, `src/memory/knowledge-facts.js`, `src/guard/sentinel.js` |
| `K5` | MCP Gateway, OAuth2+PKCE, Composio, Safety Floors (`paymentFloor`, `prodFloor`, `homeFloor`, `shellRisk`, `fetchRisk`, `riskKey`, `repeatGuard`) | `src/protocols/{mcp-server,mcp-client,oauth-relay,composio}.js`, `src/guard/safety-floors.js` |
| `K6` | Mission Control, Append-Only `task_verdicts` (`BEFORE DELETE` trigger), Adversarial Auditor (`challenger !== owner`), AutoFix, Flight School, Show-Once Skill Foundry, Continuous Goals, Parallel Scenarios | `src/orchestrator/{missions,verifier,auditor,autofix,flight-school,goals,parallel-scenarios}.js`, `src/evolve/skill-foundry.js`, `src/automation/discovery.js` |
| `K7` | Dev Mode (Git worktrees `.uas/worktrees/dev-*`, Fresh Eyes PR Review, Pre-Push Scanner, Trailhead Jira Mock, Project Map, 5 SDLC Frameworks `kwant`/`bmad`/`openspec`/`spec-kit`/`superpowers`, `sloplint`) | `src/dev/{worktrees,pr-review,prepush,project-map,tickets,stage-engine,sloplint}.js` |
| `K8` | Sandbox SafeFS, Human Steps (`sign_in`, `captcha`, `two_factor`), `/api/sandbox/:team_id/stream` | `src/sandbox/{runtime,browser-cdp}.js`, `src/server/ws.js` |
| `K9` | Telegram/Discord/Twilio SMS/Email (`mail_wait_code`), VAPID Push, Bot/Space Importers (`OpenClaw`, `Hermes`, `Codex`, `Paperclip`, `ai-employees`, Space Move) | `src/channels/{telegram,discord,sms,email,push}.js`, `src/agents/importers.js` |
| `K10` | Pocket Apps (7 Kits + Made Kits + `/wall.zip`), Life Assistant (`.ics`/`.vcf` + undoable receipts), Zombie Hunter, "The Perch" PWA (`sw.js`, `manifest.webmanifest`) | `src/pocket/{engine,kits,made-kits,tunnel}.js`, `src/life/{assistant,ingest}.js`, `src/zombie/hunter.js`, `web/` |
