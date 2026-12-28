# Vaughn IDE — Personal Sovereign Creation Environment

**Owner brand:** Vaughn D. Scott · eyeoverthink® Productions LLC  
**Runtime:** Scott OS / Unified Agentic System  
**Boundary:** local-first, loopback-authenticated, approval-gated

Vaughn IDE is the personal IDE surface inside Scott OS. It is not a separate cloud service and it does not send workspace files to a remote server. It uses the same authenticated local Agency runtime, signed ledger, MCP server, agent registry, sandbox, and approval system as the rest of the Unified Agentic System.

## Start it

```bash
npm start
```

Open `http://127.0.0.1:8790/`, authenticate with the local bearer token or a one-time sign-in link, then choose **Vaughn IDE** in the left navigation.

The token is written to `data/api-token`. Do not paste that value into chat, source code, tickets, screenshots, or documentation.

## What the IDE includes

### 1. Workspace file explorer

- Lists files and directories inside the sandbox workspace, shown as the `sandbox` root pill.
- Expands directories in place.
- Opens text files in the editor.
- Searches workspace text through the existing `rg` tool.
- Can mount an additional directory only after operator approval through `add_workspace_directory`.
- **Mount repo** is a one-click mount of the `unified-agentic-system` project root. It still requires approval; nothing is silently exposed.
- Root pills switch the file tree, quick-open base path, new-file target, and workspace search between the sandbox and approved mounted roots.

The default workspace is the Agency sandbox workspace reported by `GET /api/config`; it is not automatically the repository root.

### 2. Editor

- Lightweight dependency-free code editor.
- Multiple file tabs in one editing pane, with dirty-file markers and close controls. Open tabs and unsaved buffers survive switches to other Scott OS workbench tabs in the same browser session.
- Line numbers.
- Basic syntax coloring for JavaScript, TypeScript, JSON, CSS, Python, shell, YAML, and Markdown.
- Tab inserts two spaces.
- `Ctrl+S` / `Cmd+S` saves the open file.
- Dirty state, line count, character count, and detected language appear in the status bar.

This is intentionally not Monaco yet: there is no LSP, IntelliSense, debugger, minimap, or multi-cursor engine in this version.

### 3. Terminal

- Runs shell commands inside the sandbox through the existing `exec` tool.
- Supports foreground and background execution.
- `exec` is approval-class. The IDE asks the operator to approve the exact command, receives a signed single-use writ, and retries the call with that writ.
- Background output is polled through `exec_output`.

The terminal is not yet a full interactive PTY. Use it for bounded commands, tests, builds, and inspections.

### 4. Agent sidecar panel

- Choose any enabled Scott OS agent or `auto`.
- Ask the agent about the current file.
- Optionally include the current file content in the prompt.
- Launch a full mission from the same prompt.

Agent answers require a working configured model route. The UI surface and mission dispatch are verified; model inference quality depends on the local/provider models available on the machine.

### 5. Creation panel

- Forge one agent from a natural-language description.
- Preview or commit a small agent roster.
- Inspect the current agent registry.

Forged agents are normal registry entries and are recorded in the signed ledger.

### 6. MCP control panel

- Save external MCP server configurations for `http`, `sse`, or `stdio` transports.
- Test saved MCP server connectivity through the existing `test_mcp_server` tool.
- Create scoped MCP grants for clients.

A newly created grant bearer token is shown only once in the UI response. Store it in the sealed vault or the target client configuration. Never commit it.

Scott OS itself exposes streamable HTTP MCP at `/mcp` and stdio MCP through:

```bash
node bin/uas-mcp.js serve
```

### 7. Approval tiers and bounded consent

The IDE consent panel can create signed, revocable consent grants for bounded low-risk repetition:

- one exact tool (deliberately broad for that tool; prefer constrained write/command grants when possible);
- workspace writes beneath approved path prefixes;
- shell commands beneath approved executable/command prefixes.

Grants have a maximum use count, a time limit, and transactional consumption. They never waive SafetyFloors blocks for payment-like actions, destructive or production operations, sensitive paths, shell composition, or repeat-loop protection. Broad workspace consent still does not permit `.env` or other sensitive writes. Shell-prefix consent deliberately rejects shell composition/substitution instead of pretending composed commands are covered.

The point is practical: Vaughn can approve a narrow repeated action once without approving every harmless step, while dangerous actions remain explicitly gated.

### 8. Universal tool console

- Lists the complete Scott OS tool catalog reported by `GET /api/tools` (176 tools in the current runtime).
- Generates a small JSON argument template from each tool schema.
- Executes tools through the same `POST /api/tools/:name/call` boundary used by agents.
- Approval-class tools still pause for operator approval and a signed single-use writ.

This is the direct power-user surface for the runtime's full ability set. It is deliberately explicit: the operator sees the exact tool name and JSON arguments before execution.

### 9. Automation sidecar panel

The IDE can render, write, and import an OpenBot-style `sidecar.json` automation definition.

Important safety invariant: import always creates the routine with `enabled: false`. Vaughn must review and explicitly enable it later.

Minimal shape:

```json
{
  "builtin": "schedule",
  "restart_policy": "never",
  "display_name": "vaughn-daily-review",
  "args": [
    "CRON_TZ=America/Los_Angeles 0 9 * * *",
    "agentapi",
    "new-conversation",
    "--",
    "Review the current workspace and report the safest next action."
  ],
  "agent_permissions": {
    "access_grants": ["read_file(README.md)"]
  },
  "enabled": false
}
```

Wildcard grants such as `command(*)`, `read_file(*)`, `write_file(*)`, `mcp(*)`, and `allow(*)` are rejected by the runtime.

## Skydive visible operator

The separate **Skydive Operator** tab is part of the same authenticated runtime. It adds visible browser control and Windows desktop control:

- real Edge/Chrome pixels and semantic browser refs;
- visible click/type/key/scroll participation;
- bounded one-approval browser interaction sessions;
- real Windows virtual-screen capture;
- real cursor, click, Unicode typing, keyboard, and scroll injection;
- Windows UI Automation semantic desktop refs;
- optional input rectangles;
- action streams and ZIP evidence export.

Read the strict capability and model-quality boundary in [`docs/SKYDIVE.md`](SKYDIVE.md). The desktop driver is Windows-only. macOS and Linux desktop input are not implemented.

## Absorb web and knowledge lane

The **Absorb Web & Knowledge** tab adds the first bounded knowledge-ingestion foundation:

- one-page capture with SSRF/egress protection;
- SHA-256 artifact storage and provenance rows;
- quarantined downloads up to 25 MB, never executed by the subsystem;
- same-origin crawls capped at five pages;
- optional model-assisted extraction of atomic facts, local-only by default with explicit cloud opt-in;
- every web-derived fact starts as an outside-trust proposal with citation/evidence and must be confirmed or rejected by Vaughn.

This is not a logged-in browser session, broad crawler, or autonomous research system yet. Read [`docs/ABSORB.md`](ABSORB.md) for exact boundaries and verification evidence.

## Agents & Teaching lane

The **Agents & Teaching** tab adds the agent-spawning and user-centric learning foundation:

- bounded child-agent spawning — depth ≤ 2 generations, lifetime child caps per parent, 30 active spawned system-wide;
- approval-risk tools stripped from children even when explicitly requested; spawning powers are opt-in and stay approval-gated;
- full lineage — every spawn records parent, actor, reason, and granted tools in `agent_spawn_events` plus the signed ledger;
- lifecycle management — pause/resume/retire with recorded reasons; retired agents keep their lineage forever;
- user-centric teachings — operator lessons activate immediately and inject into private-run prompts; agent-proposed lessons never activate themselves;
- privacy-gated injection — lessons never enter cloud-capable contexts unless explicitly marked `allowRemote`;
- measurement, not assumption — deterministic retrieval evaluation, model evaluation with teaching-disabled baselines, and conversion of proven lessons into Evolution exam curriculum.

This is context-and-curriculum teaching, **not weight training**. Read [`docs/AGENTS-TEACHING.md`](AGENTS-TEACHING.md) for exact boundaries and verification evidence.

## Media Hub lane

The **Media Hub** tab adds the creation-lane foundation:

- sha256-hashed, deduplicated, integrity-verified media asset registry — imports capped at 200 MB, never executed;
- dependency-free image dimension extraction (PNG/JPEG/GIF/WebP/BMP) and MIME kind classification;
- versioned ComfyUI workflow graphs — structural validation (node count, link integrity, output node, depth/size bounds) and parent-child lineage;
- generation through Vaughn's own ComfyUI server only — loopback by default, remote hosts refused unless explicitly enabled, submission always operator-confirmed;
- every generated output lands back in the registry with a full asset → job → graph provenance chain in the signed ledger;
- live server inventory reads real checkpoints/LoRAs so graphs use exact model names.

This is not an editing timeline, audio mixer, or training surface yet. Read [`docs/MEDIA.md`](MEDIA.md) for exact boundaries and verification evidence.

## Weights & Training lane

The **Weights & Training** tab adds the model-control foundation:

- dependency-free safetensors/GGUF header parsing — architecture, tensor counts, dtypes, params read from real bytes;
- Ollama inventory across v1 and v2 manifest layouts with content-addressed blob hashes — no re-hashing gigabytes;
- streaming downloads with progress, sha256 verification, atomic rename, and corrupt bytes never persisting;
- datasets built only from active teachings you wrote or confirmed — user-centric training data as provenance-pinned JSONL;
- training-job orchestration: validated specs rendered into isolated job directories, your own trainer command executed as a managed subprocess, logs captured, output artifacts registered with full provenance.

The boundary is test-enforced language: **the IDE orchestrates — it never trains, never manages GPUs, never merges weights.** Read [`docs/WEIGHTS.md`](WEIGHTS.md) for exact boundaries, the live machine inventory, and verification evidence.

## Model Command Center lane

The **Model Command Center** tab turns inventoried weights into operational backends:

- parseable GGUF files start as real `llama-server` subprocesses with loopback-default binding, explicit tailnet-only remote binding, bounded runtime flags, and API-key-file authentication;
- runtime API keys are sealed in the vault, exposed to llama.cpp only through a transient startup key file, retired when the process leaves managed life, and never persisted in router profiles, endpoint rows, logs, or ledger payloads;
- `/v1/models` health and tiny `/v1/chat/completions` smoke calls are separate proofs — file presence is never treated as inference;
- Tailscale peers can be discovered and probed on bounded common model ports without automatic registration; remote llama.cpp/OpenAI-compatible/Ollama endpoints can be registered across Tailscale or HTTPS, with plaintext HTTP refused outside loopback/tailnet;
- Hugging Face search/tree metadata exposes artifact sizes and LFS sha256 pins, and downloads verify every byte before completion;
- agents bind to exactly one configured model on one runtime/endpoint with no silent provider/model fallback — automatic skill-first routing is bypassed because its own router would use default model roles — and draft/critique/synthesize workflow crews can be generated against that exact backend.

The boundary is test-enforced language: **the IDE orchestrates model runtimes — it does not execute MLX on Windows, manage GPU memory, certify model behavior labels, or infer capability from file presence.** Read [`docs/MODEL-CENTER.md`](MODEL-CENTER.md).

## Feeds lane

The **Feeds** tab adds the subscription foundation:

- dependency-free RSS 2.0 and Atom parsing — entities, CDATA, and markup-strip ordering handled correctly (escaped text stays text; feed XML is data, never executable HTML);
- YouTube channel/playlist subscriptions through the public `feeds/videos.xml` lane with thumbnails — **no API key, no login, no quota**; verified live against real YouTube production XML;
- deduplicated polling by guid/link/title-hash, database-unique, with read/flag state that is yours;
- public feeds only — no login scraping, no posting, no recommendation inference, all stated in the UI and test-enforced.

Read [`docs/FEEDS.md`](FEEDS.md) for exact boundaries, the live verification evidence, and how to find a channel's `UC…` id.

## Creations & Export lane

The **Creations & Export** tab adds the making-and-shipping foundation:

- unified registry of everything you and your agents make — kind detection across code/web/media/circuit/fabrication/document/data/archive;
- real format metadata extracted dependency-free: binary STL triangle counts (truncation honestly detected), G-code layers/filament/print-bounds, OpenSCAD modules, KiCad s-expressions, image dimensions;
- workspace snapshots as signed sha256 manifests — a moment can be a business, and now it is provable;
- snapshot diff (added/removed/changed by hash) and verify-against-disk with honest tamper detection;
- export as real tar.gz archives through the dependency-free TAR implementation, embedded `MANIFEST.json`, read-back verified before finalizing — and files that drifted since capture are honestly excluded rather than silently shipped.

The boundary is stated in the UI and test-enforced: **this catalogs and verifies bytes — it does not slice, print, simulate, render, or continuously sync.** Read [`docs/CREATIONS.md`](CREATIONS.md).

## Companion lane

The **Companion** tab adds the phone/tablet foundation:

- start/stop a scoped LAN surface; the main workbench never leaves loopback;
- one-time 6-character pairing codes, five-minute expiry, tokens stored as sha256 hashes only;
- the phone gets live status, big-touch approvals, and agent chat — nothing else;
- test-enforced hard boundary: **operator tokens are rejected on the companion surface**, unknown endpoints are 404, revocation is immediate;
- approval decisions from the phone land in the production machinery with `companion:<session>` ledger attribution — browser-verified with a real mobile-viewport approval.

Read [`docs/COMPANION.md`](COMPANION.md). Not a native app; no mirroring, no wipe — by design.

## Ouroboros lane

The **Ouroboros** tab is the measured-change loop for code itself:

- register any project directory with its own verification command — that command is the judge;
- every mutation is measured before and after in real subprocesses; pass/fail counts are parsed honestly;
- regressions roll back byte-for-byte; broken baselines are reported instead of judged;
- cycle history with verdicts lands in the signed ledger;
- test-enforced honesty frame: **the loop does not invent improvements — it judges them**; it is not CI replacement, not deployment, not autonomous self-modification.

Read [`docs/OUROBOROS.md`](OUROBOROS.md).

## Continuous Deployment lane

The **Deploy** tab delivers measured, rollback-verified updates:

- git targets merge fast-forward-only and roll back to the exact pre-deploy ref; dirty repos are refused before any mutation;
- file targets are byte-captured before overlay and restored sha256-verified on failure;
- the target's own verification command is the judge — green keeps, red rolls back;
- service restart is never automatic — explicit, approval-backed, operator-triggered only;
- honest boundary: not a remote-server deployer, not a team release pipeline, no upstream watcher yet.

Read [`docs/DEPLOY.md`](DEPLOY.md).

## Verification commands

```bash
# Isolated API integration test for files, approvals, mounted roots, terminal, MCP, and sidecar import
node --test test/personal-ide.test.js

# Real headless-browser smoke test: authenticated UI, tree/root mounting, multi-tab editor, terminal, consent, tool console, MCP, sidecar
npm run verify:ide

# Skydive browser operator smoke
npm run verify:skydive

# Absorb capture/download/crawl smoke
npm run verify:absorb

# Agents & Teaching smoke — spawn lineage, teaching mirror, retrieval measurement
npm run verify:agents-teaching

# Media Hub graph/import/generation smoke (controlled fake ComfyUI; real production code paths)
npm run verify:media

# Weights & Training lifecycle smoke (test-owned real subprocess trainer; --live probes real Ollama read-only)
npm run verify:weights

# Model Command Center browser lifecycle smoke (offline fixture subprocess; --live-llama uses real llama.cpp, --live-hf probes HF read-only)
npm run verify:model-center

# Feeds lifecycle smoke against loopback fixtures; --live subscribes to real YouTube production XML
npm run verify:feeds

# Creations scan/snapshot/export smoke — archive downloaded through the real route and independently verified
npm run verify:creations

# Companion two-surface smoke — a mobile-viewport phone pairs and approves a real pending approval
npm run verify:companion

# Ouroboros measured-change loop — breaking mutation rolled back byte-for-byte
npm run verify:ouroboros

# Continuous deployment — green kept, sabotage rolled back to the exact pre-deploy ref
npm run verify:deploy
npm run verify:advisor      # field advisor: recognition, field specificity, honest toggle
npm run verify:studio       # capture studio: real ffmpeg composite, honest timing, probe-verified mp4
npm run verify:editing      # media editing: clip operations, duration honesty, provenance assets
npm run verify:hosting      # service hosting: supervised lifecycle, health probes, real bytes
npm run verify:fabrication  # fabrication: exact mesh analysis, parametric STL, wireframe bitmap proof
npm run verify:mail         # mail hosting: byte-level SMTP/IMAP socket conversations, anti-relay invariant
npm run verify:timeline     # timeline: byte-verified filter_complex compilation, frame color proof, exact duration math
npm run verify:music        # music: exact PCM synthesis, A440 frequency byte proof, artifact playback
npm run verify:tls          # tls: openssl x509 artifacts, TLS 1.3 handshake byte proof, rejection negatives

# Optional controlled qwen3 knowledge-extraction proof
npm run verify:absorb -- --neural

# Real owned-window Windows input proof; moves the real cursor inside the temporary harness
npm run verify:desktop-input -- --i-understand

# Optional real-model desktop planner proof
npm run verify:desktop-input -- --i-understand --neural

# Full verification
npm test
npm run selftest
npm run rubric

# Whole-program verification matrix — every lane verifier serially plus the full suite and
# selftest, with an honest pass/fail matrix. Invoking it is the operator acknowledgment for
# the desktop-input lane (real OS input inside owned test windows, ~15s — hands off).
npm run verify:all
```

`npm run verify:ide` requires a local Microsoft Edge or Google Chrome executable because it drives a real browser through CDP. It uses an isolated temporary Agency home and does not modify the normal `data/` directory.

## Current honest limits

- No Monaco editor, LSP, debugger, or extension marketplace yet.
- No split-screen editor or detached editor windows yet. Editor buffers do not survive a full browser reload unless saved.
- Syntax coloring is lightweight regex-based highlighting, not a parser-backed language service.
- The terminal is approval-backed command execution, not a persistent interactive PTY.
- The explorer starts in the sandbox workspace, not arbitrary host disks. Additional roots require explicit approval.
- Agent inference is not guaranteed by the UI test. It depends on configured local/provider models.
- Electron launches the same authenticated web workbench; native Electron packaging has not been re-verified for this IDE change.
- Skydive desktop autonomy is experimental; semantic UI Automation is real, but unrestricted visual planning by small local models is not trustworthy yet.

## Security notes

- File writes, shell commands, MCP server removal, and other risk-class actions use the existing approval system.
- Approval writs are signed, argument-bound, single-use, and time-limited.
- Runtime data stays under the local Agency home unless Vaughn explicitly mounts another directory.
- Do not put bearer tokens, MCP grant tokens, API keys, or `.env` values into workspace files or chat.
