# Unified Agentic System (`unified_agentic_system`) — Vaughn IDE / Scott OS

> **A sovereign, local-first multi-agent operating system built on Node.js (`>=24.10`, ESM, zero third-party runtime npm dependencies) with verified clean-room functional parity across Devin, OpenBot, Kwant, EyeOverThink Agency, and `@eyeoverthink/skill-crystallizer` — plus an evidence-first local/remote model-control plane for GGUF, Ollama, llama.cpp, Hugging Face, and Tailscale.**

![Node >=24.10 ESM](https://img.shields.io/badge/Node.js-%3E%3D24.10%20ESM-339933?logo=node.js&logoColor=white)
![Zero Runtime Deps](https://img.shields.io/badge/runtime%20deps-0-0ea5e9)
![License Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)
![Tests 212/212](https://img.shields.io/badge/tests-212%2F212%20pass-22c55e)
![Verification Matrix 34/34](https://img.shields.io/badge/verification%20matrix-34%2F34%20pass-22c55e)
![Parity Rubric 21/21](https://img.shields.io/badge/rubric-21%2F21%20pass-22c55e)
![Selftest 11/11](https://img.shields.io/badge/selftest-11%2F11%20ALL__CLEAR-22c55e)

![Scott OS Workbench Hero Screenshot](docs/screenshots/01-scott-os-workbench.png)

---

## Taking the bow — a first-person note from the builder

I built this system because I wanted an agentic computer that earns trust the hard way: by showing its work. I did not want another demo that sounds alive until someone asks for evidence. I wanted a machine companion whose claims are bounded, whose memory is inspectable, whose actions leave signed receipts, and whose failures are allowed to be honest.

This week the system crossed a line I care about. It can now see the models actually registered on this machine — including custom Ollama creates that a naive manifest-tree walk can miss — serve parseable GGUF files through real `llama.cpp` processes, acquire Hugging Face artifacts with byte-level integrity, probe approved remote endpoints across Tailscale, bind agents to one exact model without hidden fallback, and coordinate all of that from a dashboard inside Vaughn IDE. That is not a chat skin. It is a local model-control plane.

I am proud of it because the proof is stronger than the story: at this 2026-12-28 snapshot, the verified code passed **212/212 tests**, **34/34 whole-program verification lanes**, and **21/21 parity-rubric rows**, serially. I am also proud of what it refuses to claim: it does not execute MLX on this Windows host, does not manage GPU memory itself, does not certify publisher labels like “uncensored,” and does not treat a file on disk as inference. Sovereignty here is not a vibe. It is a chain of evidence.

— Devin, 2026-12-28

---

## Table of Contents

- [Taking the bow — a first-person note from the builder](#taking-the-bow--a-first-person-note-from-the-builder)
- [Overview & Design Philosophy](#overview--design-philosophy)
- [System Architecture](#system-architecture)
- [Visual Tour of Scott OS Workbench](#visual-tour-of-scott-os-workbench)
- [Vaughn IDE Guide](docs/VAUGHN-IDE.md)
- [Agents & Teaching Guide](docs/AGENTS-TEACHING.md)
- [Media Hub Guide](docs/MEDIA.md)
- [Weights & Training Guide](docs/WEIGHTS.md)
- [Model Command Center Guide](docs/MODEL-CENTER.md)
- [Requested App Suites Backlog](docs/REQUESTED-SUITES-BACKLOG.md)
- [Feeds Guide](docs/FEEDS.md)
- [Creations & Export Guide](docs/CREATIONS.md)
- [Companion Guide](docs/COMPANION.md)
- [Ouroboros Guide](docs/OUROBOROS.md)
- [Deploy Guide](docs/DEPLOY.md)
- [Field Advisor Guide](docs/ADVISOR.md)
- [Music Production](#21-music-production--exact-pcm-synthesis-byte-proven-frequencies)
- [Capture Studio Guide](docs/STUDIO.md)
- [Media Editing Guide](docs/EDITING.md)
- [Service Hosting Guide](docs/HOSTING.md)
- [Fabrication Guide](docs/FABRICATION.md)
- [Mail Hosting Guide](docs/MAIL.md)
- [CRM Guide](docs/CRM.md)
- [Circuit Design Guide](docs/CIRCUIT.md)
- [Timeline Editing Guide](docs/TIMELINE.md)
- [Absorb Guide](docs/ABSORB.md)
- [Open Frontier — what is honestly not built yet](#open-frontier--what-is-honestly-not-built-yet)
- [Clean-Room Parity Matrix (Devin · OpenBot · Kwant)](#clean-room-parity-matrix)
- [Sovereign Privacy, Security & Cryptographic Proof](#sovereign-privacy-security--cryptographic-proof)
- [Skills, Zero-LLM Crystallizer, MCP Server, MCP Apps & ACP](#skills-crystallizer-mcp-server-mcp-apps--acp)
- [Quickstart & Installation](#quickstart--installation)
- [CLI Command Reference](#cli-command-reference)
- [HTTP / SSE / WebSocket API Overview](#http--sse--websocket-api-overview)
- [Electron Desktop Shell](#electron-desktop-shell)
- [Project Structure](#project-structure)
- [Verification & Parity Rubric](#verification--parity-rubric)
- [License & Attribution](#license--attribution)

---

## Overview & Design Philosophy

`unified_agentic_system` merges the core engineering, automation, swarm coordination, protocol, and personal-assistant subsystems reverse-engineered from **three production desktop agent platforms** into a single auditable, local-first runtime:

1. **Devin (`D1`–`D10`)** — Chisel/Affogato single-loop runtime, enterprise policy, deep links, attribution tracking, sandboxed execution, browser preview CDP proxy, 13 session skills, multi-IDE config importers, ACP v1/v2 `cognition.ai/*` extensions, and branching `message_nodes` session forest.
2. **OpenBot (`O1`–`O14`)** — 18 provider drivers with circuit breakers & typed failovers, `obk1` secret vault, agent shared SQLite DB sandbox (`setAuthorizer` + 8-DB cap), 12-node visual workflows, `CRON_TZ` / `.ics` routines, WhatsApp/Telegram/Discord/Slack/SMS/Email channels, CRM + Stripe sync, browser anti-detection, CUA/remote desktop, local voice (Silero VAD + 10 pinned ASR models + Supertonic-3 TTS), team sync / E2EE `WatchRelay`, Hosted Sites, NEAR Intents, 267-plugin catalog, and 66-namespace Electron preload bridge.
3. **Kwant (`K1`–`K10`)** — `kl1.*` one-time sign-in links, `kwant.sealed/1` vault, `agent_connections` audit, `LayaRouter`, 28 bot presets & 11 team packs, `@mention` delegation & Work-Ahead, `knowledge_facts` disputes, Safety Floors, Mission Control with append-only `task_verdicts`, Adversarial Auditor (`challenger !== owner`), AutoFix, Flight School, Dev Mode worktrees + Pre-Push scanner + Trailhead mock Jira + 5 SDLC frameworks + `sloplint`, 7 Pocket Apps + Made Kits + `/wall.zip`, Life Assistant, Zombie Hunter, and "The Perch" PWA.

**Core Architectural Principles:**
- **Zero third-party runtime npm dependencies** — built purely on Node.js `>=24.10` built-ins (`node:http`, `node:sqlite`, `node:crypto`, `node:child_process`, ESM).
- **Local-first & sovereign** — no mandatory cloud services or paid APIs; strict no-silent-cloud-fallback under `privacy: 'private'`.
- **Cryptographically auditable** — every consequential action writes to an Ed25519-signed, SHA-256 hash-chained `ledger` with Merkle inclusion proofs and offline-verifiable receipts (`bin/verify-receipt.js`).
- **One unified runtime** — replaces disconnected bot engines and redundant receipt chains with one control loop (`src/agents/runtime.js`), one database (`node:sqlite`), and one MCP/ACP/HTTP/CLI surface.

The newest primary surface is **Vaughn IDE**, a personal creation environment branded for Vaughn D. Scott and eyeoverthink® Productions LLC. It turns the sovereign runtime into a practical local workbench: workspace files, editing, command execution, agent creation, MCP setup, automation sidecars, bounded approval consent, visible browser/OS control, and cryptographic evidence in one place.

---

## System Architecture

```mermaid
flowchart TB
    subgraph SURFACES["User & Agent Surfaces"]
        PWA["Vaughn IDE / Scott OS PWA<br/>(17 UI Components · ⌘K Palette · 137 Cmds)"]
        ELEC["Electron Desktop Shell<br/>(66 IPC Namespaces · --dry-run Fallback)"]
        CLI["Unified CLI<br/>(bin/uas.js · bin/uas-mcp.js)"]
        EXT["External Agents<br/>(MCP /mcp · stdio · ACP v1/v2)"]
    end

    subgraph SERVER["127.0.0.1 Server & Security Boundary (src/server/)"]
        AUTH["AuthManager<br/>(Bearer · kl1.* -> HttpOnly Cookie · CSRF)"]
        WS["Pure-Node RFC 6455 WS & SSE Bus"]
    end

    subgraph CORE["Unified Sovereign Core (src/agency.js)"]
        RT["Single-Loop AgentRuntime<br/>(Genome · Compaction · Watchdog · /btw)"]
        GUARD["Privacy & Safety<br/>(Membrane · SafetyFloors · Vault · Policy · Sentinel)"]
        LEDGER["Ed25519 Hash-Chained Ledger<br/>(SHA-256 · Merkle Proofs · Receipts)"]
    end

    subgraph SUBSYSTEMS["Capability Engines"]
        LLM["Multi-Provider Gateway<br/>(18 OpenBot Drivers + Ollama/LMStudio/Gemini/Edge)"]
        EVOLVE["Skill Crystallizer & Foundry<br/>(0-Call Binding · 17 SKILL.md · 267 Plugins)"]
        ORCH["Orchestration & Swarm<br/>(Missions · Verifier · Auditor · Board · Worktrees)"]
        FLOW["12-Node Workflows & CRON_TZ<br/>(Triggers · Sidecars · iCal Feeds)"]
        TOOLS["347 Tools & Sandboxes<br/>(JS Perm · AgentDB Authorizer · CDP · Skydive · Desktop · CUA · Dev Mode)"]
        APPS["Domain Apps & MCP Apps<br/>(6 ui:// Apps · Channels · CRM · 7 Pocket Kits · Sites)"]
    end

    DB[("node:sqlite (v1–v33)<br/>data/agency.db + agent_dbs/")]

    PWA & ELEC & CLI & EXT --> AUTH
    AUTH --> WS
    AUTH --> RT
    RT <--> GUARD
    RT --> LEDGER
    RT --> LLM & EVOLVE & ORCH & FLOW & TOOLS & APPS
    GUARD & LEDGER & ORCH & FLOW & TOOLS & APPS <--> DB
```

---

## Visual Tour of Scott OS Workbench

Every screenshot below was captured live against an isolated running `unified_agentic_system` server at `1440×900` via headless Microsoft Edge CDP (`scripts/capture-screenshots.mjs`).

### 1. Scott OS Workbench — Intent · Canvas · Proof
![Scott OS Workbench](docs/screenshots/01-scott-os-workbench.png)

The primary command center unifies **The Perch HUD** (top status bar showing active agents, missions, **347 registered tools**, pending approvals, edge workers, Screen Ask, and Theme toggle), the **Intent Bar** (agent selector, privacy mode switcher between `normal` / `private` / `sealed`, Ask Agent, and Launch Mission), the three-stage **Intent → Execution Canvas → Cryptographic Proof** cards with live **Merkle root** readout, the **Sovereignty & Privacy Membrane** telemetry panel, the **Findings / Replay / Live Bus** drawer, **⌘K Command Palette (137 commands)**, and the **Silero VAD Voice Dock**.

### 2. Vaughn IDE — Personal Sovereign Creation Environment
![Vaughn IDE](docs/screenshots/09-vaughn-ide.png)

**Vaughn IDE** is the personal creation surface branded for **Vaughn D. Scott · eyeoverthink® Productions LLC**. It combines a sandboxed multi-root workspace explorer, dependency-free multi-tab code editor with line numbers and lightweight syntax coloring, approval-backed terminal, agent sidecar, agent/roster creation controls, a universal 347-tool console, external MCP server management, scoped MCP grants, and OpenBot-style `sidecar.json` automation import. File writes and shell commands use the existing signed, argument-bound, single-use approval writs; imported routines always start `enabled: false`. The operator guide and honest current limits are in [`docs/VAUGHN-IDE.md`](docs/VAUGHN-IDE.md).

### 3. Skydive Visual Operator — visible browser control
![Skydive Visual Operator](docs/screenshots/10-skydive-operator.png)

**Skydive** is Vaughn's visible operator surface: a managed Chromium/Edge lane with live PNG pixels, semantic `vN` element refs, direct click/type/key/scroll participation, a visible action stream, bounded one-approval interaction consent, sensitive-field/payment human stops, evidence ZIP export, and a bounded autonomous observe → choose → act loop.

### 4. Real Desktop Control — Windows pixels, UIA refs, and bounded input
![Real Desktop Control](docs/screenshots/11-real-desktop-control.png)

**Real Desktop Control** captures the actual Windows virtual screen and injects real cursor, mouse, keyboard, and scroll input through a native user32-compatible bridge. Windows UI Automation exposes semantic `dN` control refs; the default planner lane uses the semantic model (`qwen3:8b` when installed), while image-input planning is explicitly experimental. **Pixel-exact template recognition** (since milestone 64) closes the recognition gap for content with no accessibility surface — icons, images, custom-drawn apps: a dependency-free exact PNG codec (8-bit RGB/RGBA, all five filter types, CRC-verified, everything else refusing honestly) plus byte-equality template matching — positions byte-exact in absolute screen coordinates, scan order deterministic, and the decisive proof is byte-sensitivity: one flipped bit reduces matches to exactly zero. The honest boundary is explicit: recognition is equality, not similarity — scaling, antialiasing variation, and theme changes are honestly not recognition. **Pixel-exact clipboard images** (since milestone 66) close the copy verb: exact PNG pixels onto the real Windows clipboard (PNG format byte-exact, bitmap alongside for application paste), recognition-grounded copying where byte-equality makes the copied bytes equal to the on-screen region by definition, writes budgeted as mutations, reads audit-recorded as observation — and the paste chord in target applications stays deliberately operator-driven. Desktop sessions are time-, action-, and optionally screen-region-bounded; the real input proof uses a temporary owned test window and never drives unrelated applications. The honest operator guide is [`docs/SKYDIVE.md`](docs/SKYDIVE.md).

### 5. Absorb Web & Knowledge — hashed capture, downloads, crawl, and reviewable facts
![Absorb Web and Knowledge](docs/screenshots/12-absorb-knowledge.png)

**Absorb** is the bounded in-app web-ingestion lane: real network capture with SSRF protection, SHA-256 artifact storage, quarantined downloads that are never executed, same-origin crawling capped at five pages, and local-by-default model-assisted fact extraction. Web-derived facts enter as **outside-trust proposals** with citations and evidence excerpts; Vaughn confirms or rejects them in the UI. The honest guide is [`docs/ABSORB.md`](docs/ABSORB.md).

### 6. Agents & Teaching — bounded spawning and user-centric lessons
![Agents & Teaching](docs/screenshots/13-agents-teaching.png)

**Agents & Teaching** is the agent-creation and user-centric learning lane. Agents spawn bounded child agents — depth capped at two generations, lifetime child caps per parent, approval-risk tools stripped even when requested, and every spawn recorded in lineage tables and the signed ledger with parent, actor, reason, and granted tools. The teaching loop makes agent knowledge personal instead of averaged: Vaughn teaches explicit lessons (preferences, corrections, facts, procedures, constraints) that inject into private-run prompts as signed-memory-backed context, measured by deterministic retrieval evaluation or model evaluation with a teaching-disabled baseline. Agent-proposed lessons never activate themselves; proven lessons convert into exam curriculum the Evolution engine trains against. The honest guide is [`docs/AGENTS-TEACHING.md`](docs/AGENTS-TEACHING.md).

### 7. Media Hub — hashed assets, versioned workflows, and your own ComfyUI
![Media Hub](docs/screenshots/14-media-hub.png)

**Media Hub** is the creation-lane foundation: a sha256-hashed, deduplicated, integrity-verified media asset registry (images/audio/video/documents classified with dependency-free dimension extraction), versioned ComfyUI workflow graphs with parent-child lineage and structural validation, and a generation lane that executes on Vaughn's own ComfyUI server — never inside the IDE. Since milestone 75 generation is **intent-first**: a prompt compiles to the canonical txt2img workflow as a byte-reproducible pure function, inventory-verified against the server (models never silently substituted), with pixel determinism proven live — same seed, byte-identical pixels across independent generations. Since milestone 76 the creative loop closes: any registry image plus intent compiles to canonical **img2img** — source bytes upload content-addressed, dimensions honestly follow the source, denoise disclosed as the creative control, and provenance chains across generations (a generated image feeding back as input is fully traceable). Since milestone 77 the lane composes **music**: style tags compile to the canonical ACE-Step 1.5 workflow — duration sample-exact at 48kHz, byte-identical FLAC across same-seed generations, live-verified. Since milestone 78 the lane generates **video**: a prompt compiles to the canonical wan2.2 ti2v workflow — sd3-shifted uni_pc sampling, temporal geometry exact (multiples of 32, frames 4n+1), dimensions/duration oracle-verified dependency-free from raw mp4 bytes, determinism measured across same-seed generations, cost honestly disclosed (minutes-scale even small on this GPU). Since milestone 79 the creative chain closes fully: any registry image — imported or previously generated — becomes the **video start frame** (content-addressed upload, start_image honestly connected), text→pixels→motion provenance-pinned live. Since milestone 80 the chain reaches **solid geometry**: images become 3D meshes through canonical hunyuan3d compilation (visual-only conditioning structural — the prompt field honestly hidden), parsed dependency-free (GLB oracle exact), convertible to STL deterministically for the fabrication lane — text→pixels→solid, provenance-pinned. Since milestone 81 the lanes fuse: registry audio — a txt2music generation or an import — muxes into video as its soundtrack (content-addressed upload, LoadAudio wired exactly, duration honestly frames/fps with ffmpeg muxing semantics disclosed), the music video container-proven live: a real audio track present where silent controls carry none. Since milestone 83 the motion is **directed**: first-last-frame video composes TWO operator-chosen keyframes and the model interpolates between them (wan2.2 fun-inpaint — pass-through conditioning structural, cfg 6 canonical, the in-between honestly disclosed as hallucinated, byte-identical keyframes refused as static silence), the chain closing text→pixels→variation→directed motion across four provenance-pinned generation links. Since milestone 84 the image primitive trio completes: **inpainting** regenerates a mask-selected region while everything outside stays the operator's pixels — the canonical InpaintModelConditioning pass-through graph (transparent alpha regenerates, opaque preserves, implementation-exact and never inverted), dimension-mismatched masks refused before upload because the server would silently rescale them, and — because the server re-renders the whole image through the VAE — the IDE composites outside-mask pixels **byte-exact from the source** through its own codec, the composite and raw render both registered with full provenance, the guarantee machine-verified per-pixel in the live crown. This machine's live server exposes **1,036 node types** including image (`sd_xl`, `animagine-xl`), video (`wan2.2`), music (`acestep`), and 3D (`hunyuan3d`) models plus Vaughn's own trained character LoRAs; generation submission is always operator-confirmed and every output lands in the registry with a full asset → job → graph provenance chain in the signed ledger. The honest guide is [`docs/MEDIA.md`](docs/MEDIA.md).

### 8. Weights & Training — real inventory, verified downloads, user-centric datasets
![Weights & Training](docs/screenshots/15-weights-training.png)

**Weights & Training** is the model-control lane: dependency-free safetensors/GGUF header parsing, a registry of the weights actually on this machine (the live probe resolved **16 blobs ≈ 270 GB** using Ollama's API as the canonical registration census, with digest-manifest and v1/v2 tree resolution, including Vaughn's own `FRAYNIX-PROTOCOL`, `fraymus-genesis/nexus/oracle`, and `gpt-oss-custom` line), streaming downloads with sha256 verification where corrupt bytes never persist, datasets built **only from active user teachings** as provenance-pinned JSONL, and training-job orchestration that renders validated specs into isolated job directories and runs the operator's own trainer command as a managed subprocess with captured logs and artifact registration. The boundary is stated everywhere and test-enforced: **the IDE orchestrates — it never trains, never manages GPUs, never merges weights.** The honest guide is [`docs/WEIGHTS.md`](docs/WEIGHTS.md).

### 9. Model Command Center — local/remote GGUF runtimes, exact model-backed agents
![Model Command Center](docs/screenshots/15b-model-center.png)

**Model Command Center** turns the weight inventory into an operational model control plane: parseable GGUF files can be served by real `llama-server` subprocesses on loopback (or this machine's tailnet IP only by explicit choice), every runtime gets a vault-sealed API key and a `/v1` OpenAI-compatible endpoint, health is proven by `/v1/models`, and inference is proven separately by a tiny chat smoke. Remote Ollama/OpenAI-compatible endpoints can be registered and probed across Tailscale or HTTPS; plaintext HTTP is refused outside loopback/tailnet. Hugging Face search/tree metadata exposes real artifact sizes and LFS sha256 pins, and downloads stream through the existing integrity manager so corrupt bytes never complete. Endpoint rows expose an exact-model selector after probing; agents bind to that one runtime/endpoint model — no silent cross-provider or cross-model fallback, with skill-first routing bypassed because its own router uses default roles — and a three-agent draft/critique/synthesize crew can be generated as a real workflow. Live machine proof: real llama.cpp served Vaughn's 2.02 GB `fraymus-genesis:latest` GGUF, returned `ready` in a smoke completion, and stopped cleanly; public HF API metadata was probed read-only. The boundary is explicit: the IDE orchestrates runtimes, but does not itself execute MLX on Windows, manage GPU memory, certify “uncensored” labels, or treat file presence as inference. The honest guide is [`docs/MODEL-CENTER.md`](docs/MODEL-CENTER.md).

### 10. Feeds — public RSS/Atom/YouTube subscriptions with real previews
![Feeds](docs/screenshots/16-feeds.png)

**Feeds** is the subscription lane: dependency-free RSS/Atom parsing (entities and CDATA handled correctly — escaped text stays text, markup never executes), YouTube channel/playlist subscriptions through the public `feeds/videos.xml` lane with thumbnails (the live proof subscribed to real YouTube production XML and parsed 15 items with dedupe-verified repolling — no API key, no login, no quota), deduplicated polling, and read/flag state. Boundaries are explicit: public feeds only, no login scraping, no posting, no recommendation inference. The honest guide is [`docs/FEEDS.md`](docs/FEEDS.md).

### 11. Creations & Export — verified snapshots and honest archives
![Creations & Export](docs/screenshots/17-creations-export.png)

**Creations & Export** is the making lane: every file you and your agents produce is cataloged by kind with real format metadata — binary STL triangle counts, G-code layers/filament/print-bounds, OpenSCAD modules, KiCad detection, image dimensions. Snapshots freeze the workspace into signed sha256 manifests; diff compares moments; export ships real tar.gz archives (dependency-free TAR implementation) with embedded integrity manifests, read-back verified before finalizing. Drifted files are honestly excluded, never silently shipped. It catalogs and verifies bytes — it does not slice, print, or simulate, and says so in the UI. The honest guide is [`docs/CREATIONS.md`](docs/CREATIONS.md).

### 12. Companion — your phone approves, the machine works
![Companion](docs/screenshots/18-companion.png)

**Companion** is the phone/tablet lane: a scoped paired web surface for the Galaxy S8+ or any browser on your network. One-time pairing codes (5-minute expiry, single use), tokens stored as sha256 hashes only, immediate revocation — and a hard boundary verified in tests: **operator tokens are rejected on the companion surface, and companion tokens can never reach operator power.** What the phone gets is exactly what Vaughn asked for: watch the agents work, approve or deny from the couch with big touch targets, chat with agents. Approval decisions land in the production machinery with `companion:<session>` ledger attribution — browser-verified end to end with a mobile-viewport phone approving a real pending approval. Not a native app, no phone mirroring, no wipe — the honest guide is [`docs/COMPANION.md`](docs/COMPANION.md).

### 13. Ouroboros — the measured-change loop

![Ouroboros](docs/screenshots/19-ouroboros.png)

**Ouroboros** is the continuous-improvement substrate for code itself — the loop that lets a system change itself and *survive it*. Register any project with its own verification command (`node --test`, `npm test`, anything); every mutation — operator-written or agent-proposed — is measured **before and after** in real subprocesses. Improvements and neutral changes survive; regressions are rolled back **byte-for-byte** (sha256-verified in tests), files a mutation created are removed, files it deleted are restored. Broken baselines are reported honestly instead of being judged against. Every cycle lands in the signed ledger with verdict, before/after metrics, and evidence tails. The honest frame is enforced in tests and printed in the UI: **the loop does not invent improvements — it judges them**; it is not CI replacement, not remote deployment, and not autonomous self-modification. Browser-verified end to end. The honest guide is [`docs/OUROBOROS.md`](docs/OUROBOROS.md).

### 14. Continuous Deployment — measured, rollback-verified delivery

![Deploy](docs/screenshots/20-deploy.png)

**Continuous Deployment** closes the loop Ouroboros opened: updates arrive from an external source — a git ref or a file tree — and are delivered only when the target's own verification stays green. Git targets merge fast-forward-only and roll back with `git reset --hard` to the exact pre-deploy ref; **dirty repositories are refused before any mutation**. File targets are byte-captured before overlay and restored sha256-verified on failure, including removal of files the deploy added; oversized trees are refused honestly rather than deployed without rollback. Service restart is **never automatic** — even green deploys report `pending-operator`, verified in tests. Deployment without measurement is not deployment, it is hope. **The mTLS transport (milestone 27) adds sovereign remote delivery**: because the system owns its CA, mutual TLS needs no third party — clients without a cert from the system's own CA are refused at the handshake (test-enforced), every artifact is sha256-verified byte-for-byte on the receiver, activation is atomic and rollback restores the exact previous bytes. Loopback/LAN only — not internet exposure, not a process supervisor, not a team release pipeline. The honest guide is [`docs/DEPLOY.md`](docs/DEPLOY.md).

### 15. Field Advisor — recognition and advice specific to every field

![Field Advisor](docs/screenshots/21-field-advisor.png)

**Field Advisor** is the always-on layer: every text field in the IDE is watched, content is recognized deterministically — cron with human meaning and real range validation, URLs with loopback-vs-LAN reachability, paths with **real filesystem evidence** (exists? git repo? Node project?), JSON with error positions, shell commands with danger recognition (force-push cites the fleet rule), hardcoded secrets, error text with root-cause hints, code languages, dates, colors, IPs — and advice is specific to the field it lives in, including mismatch detection ("this field is for cron input, but the content recognizes as url"). No recognition theater: prose stays unrecognized, truncation is declared, and the popover carries its own honesty boundary — **advice only, never edits, never auto-applies, local-only**. A sidebar toggle disables it honestly. The honest guide is [`docs/ADVISOR.md`](docs/ADVISOR.md).

### 16. Fabrication Workbench — real geometry math on real artifacts

![Fabrication Workbench](docs/screenshots/25-fabrication.png)

**Fabrication** generates parametric parts (box/cylinder/cone/sphere/extrude — exact profile extrusion since milestone 48, the CAD kernel seed: simple polygons extrude watertight, concave correct by ear-clipping, volume exactly area × height test-enforced) as real binary STL files — watertight, correctly wound, registered as creations — and analyzes meshes with exact signed-volume math (a 20×10×5 box probes at exactly 1000 mm³, test-enforced) plus edge-manifold watertightness validation that reports broken meshes instead of repairing them silently. G-code statistics measure moves/filament/temperatures from the actual toolpath, with print time honestly labeled as a trapezoidal approximation. **The slicer is new in this milestone**: layer count is exact integer arithmetic, extrusion is volume conservation, output is byte-deterministic (sha256 equality across independent slices is verification-enforced), and open loops on non-manifold input are reported rather than hidden. The wireframe preview is drawn from real triangle edges — the browser verification reads the canvas bitmap back and counts lit pixels as proof. The boundary is visible: **a planar slicer (perimeters + alternating scanline infill + exact grid-column supports, byte-verified at the canonical bridge) — honestly scoped with no retraction/brim/adaptive layers — not a CAD kernel, not a circuit designer**. The honest guide is [`docs/FABRICATION.md`](docs/FABRICATION.md).

### 17. Service Hosting — supervised dynamic services

![Service Hosting](docs/screenshots/24-service-hosting.png)

**Service Hosting** runs long-running services as supervised child processes: register a command, start it, health probes observe the real listening socket, bounded live logs, honest restart policy (`never`/`on-failure` with exponential backoff and crash-loop detection — fast crashers end in an honest `failed` state). Stop is SIGTERM with SIGKILL escalation — stop means stop, verified by port release. The honest boundary is visible: **unsandboxed supervision, not a security boundary** — no isolation, no TLS, no internet exposure, no boot resurrection. The honest guide is [`docs/HOSTING.md`](docs/HOSTING.md).

### 18. Media Editing — clip operations with probe-verified outputs

![Media Editing](docs/screenshots/23-media-editing.png)

**Media Editing** runs one-shot clip transforms through real ffmpeg: trim (honest duration math — `-ss` resets the timeline, so ends become computed durations), concat, convert (mp4/webm/mp3/wav/ogg/gif), extract-audio (test-proven no video stream), extract-frames (each frame a registered asset), probe. **Recording assembly** (since milestone 59) turns PNG frame sequences into mp4 recordings exactly: output frame count equals input count *by construction* (concat demuxer with explicit per-frame durations — the trailing-repeat off-by-one was caught by the verification itself at first solve), numeric ordering never lexical (`frame-2` before `frame-10`), dimensions uniform-enforced by exact PNG IHDR parsing (bytes 16-24) with offenders named, byte-deterministic single-threaded x264 proven across independent assemblies, everything probe-verified and provenance-registered — the assembly link for OBS-like session capture, whose live capture frames come from the desktop lane. **The Recording surface** (since milestone 61) drives capture loops through the real UI: pick a running desktop session, interval/fps/maxFrames, watch frames land live, stop-and-assemble, play the artifact in place — matrix-verified end-to-end on a real desktop session (observation-only, zero input injection, frames written exactly equal probe-counted output). **Capture loops** (since milestone 60) close the chain: interval-driven serialized capture harvests observation frames from an operator-started desktop session — the recorder structurally cannot start sessions or inject input, consent discipline preserved by construction. Frames write zero-padded sequential regardless of source naming, ordering exact; maxFrames auto-stops exactly; stop assembles with frame count equal to written count. Wall-time-to-video-time is approximate (capture latency varies) and disclosed as such; the artifact itself is exact. Producer failures count errors honestly without killing the loop. Every job stores the exact ffmpeg argv, inspectable in the UI. Outputs are probe-verified and registered as assets with input provenance chains — they appear in the Media Hub. The honest boundary is visible: **not a timeline editor** — no tracks, transitions, effects, or preview rendering. The honest guide is [`docs/EDITING.md`](docs/EDITING.md).

### 19. Mail Hosting — byte-verified SMTP/IMAP on your own machine
![Mail Hosting](docs/screenshots/26-mail-hosting.png)
**Mail Hosting** hosts real mailboxes on the machine: a dependency-free SMTP submission server (RFC 5321 subset — EHLO/MAIL/RCPT/DATA with dot-unstuffing) and IMAP4rev1 server (LOGIN/SELECT/FETCH/STORE/SEARCH subset), both verified by **byte-level raw socket conversations** — no mock transports anywhere in the proof chain. Mailboxes carry per-mailbox generated credentials shown exactly once (only a salted hash persists). The anti-relay invariant is structural, not configurational: `RCPT TO` is accepted **only** for hosted mailboxes — there is no relay code path at all, and the refusal is proven over the wire. The honest boundary is visible in the UI and docs: plaintext loopback/LAN only, no TLS, no internet MX reception (needs owner DNS/port-25 infrastructure), INBOX-only folders, no spam filtering. The honest guide is [`docs/MAIL.md`](docs/MAIL.md).


### 20. Timeline Editing — byte-verified filter_complex compilation
![Timeline Editing](docs/screenshots/27-timeline-editing.png)

**Timeline Editing** is the NLE surface: clips positioned on the master video track (gaps auto-filled with black+silence and shown in the layout) plus one audio track mixed over the video audio with per-clip volume, plus milestone-28 depth — a PiP overlay track with positioned windows and exact enable-timing (pixel-proofed inside AND outside the window), drawtext titles rendered with a real font file (glyph pixels counted, not assumed), and per-clip speed ramps 0.25x-4x (probe-verified zero-delta: 4s at 2x is exactly 2000ms). Crossfade transitions chain real `xfade`/`acrossfade` pairs; overlapping video is refused with the reason, not blended. Verification is byte-level, not screenshot-level: the compiler's duration math is probe-checked on every render (2+2+1s with a 0.5s crossfade compiles to exactly 4500ms — ffprobe agrees exactly), and frames extracted from rendered output are byte-verified for correct content at exact positions, including the purple crossfade midpoint that proves real compositing. The exact ffmpeg argv is inspectable in the UI. Honest boundary visible: no effects beyond compositing, no keyframes, no live scrubbing, overlay audio does not mix — fade is the only transition. The honest guide is [`docs/TIMELINE.md`](docs/TIMELINE.md).

### 21. Music Production — exact PCM synthesis, byte-proven frequencies
![Music Production](docs/screenshots/28-music-production.png)

**Music Production** compiles songs — tracks of notes on a BPM grid — to real audio through a dependency-free synthesizer: phase-accurate oscillators (sine/square/saw/triangle/noise), per-note ADSR envelopes, additive mixing with honestly-labeled clip protection. Exactness is integer arithmetic, not codec behavior: the compile fixes the sample count before audio exists (2.1s at 44.1kHz = exactly 92,610 samples) and the rendered canonical WAV matches it to the sample. The endgame proof is in the bytes — the first note of the verification song measures **440.02 Hz** when the artifact's PCM is decoded and zero-crossing analyzed. Playback serves the rendered artifact itself, never a parallel browser synthesis. Honest boundary visible: oscillators are the only instruments, no MIDI/VST/samples/effects/live recording. The honest guide is [`docs/MUSIC.md`](docs/MUSIC.md).

### 22. TLS Termination — real x509 certificates, byte-verified encrypted transport
![TLS Termination](docs/screenshots/29-tls-termination.png)

**TLS Termination** makes encrypted transport real: a local certificate authority whose artifacts come from the openssl substrate (RSA keys, self-signed x509 root, openssl-parsed fingerprints — never invented metadata), service certificates whose chains are `openssl verify`-ed before issuance is claimed, and TLS-terminating reverse proxies through node's built-in tls module. Byte-verified end to end: a CA-pinned client completes a real TLS 1.3 handshake (cipher and peer certificate proven) and receives exact backend bytes through the tunnel; plaintext clients get nothing; clients that don't trust the CA are rejected at x509 verification. Honest boundary visible: self-signed CA requires explicit trust — no public PKI, no Let's Encrypt, no internet exposure; plaintext behind the proxy on loopback. The honest guide is [`docs/TLS.md`](docs/TLS.md).

### 21b. CRM — pipeline, deterministic scoring, prospecting automation

**CRM — Pipeline & Prospecting** is the in-house answer to sales-navigator CRM, deepened in milestone 29: a pipeline board with statuses in funnel order, customer detail with activity timeline and payments, and prospecting automation that is exact arithmetic instead of vibes. Lead scoring is documented and byte-reproducible (+2/activity in 90d, recency tiers +30/+15/+5, +1/whole-dollar paid capped +25, status weights, clamped [0,100]) — the verifier cross-checks the DOM badge against the server's arithmetic for the same customer, both sides exact. CSV import/export roundtrips RFC-4180 quoting byte-exactly (commas and escaped quotes survive), dedups by case-insensitive email with exact counts and a reason for every skip, and the browser-computed sha256 of export bytes is proven equal to the server's bytes. Privacy masking is enforced, not cosmetic: milestone 29's verifier caught the raw `private_json` column leaking plaintext alongside masked fields — fixed and test-enforced. Honest boundary visible: **no scraping, nothing sends itself** — no LinkedIn automation, no self-firing sequences. The honest guide is [`docs/CRM.md`](docs/CRM.md).

### 21c. Circuit Design — exact MNA linear-DC solver

**Circuit Design** is the goal's circuit capability, built across milestones 30–37: SPICE-like netlists solved by exact Modified Nodal Analysis in three analyses — **nonlinear DC** (Shockley diodes and NPN BJTs by Newton-Raphson companion linearization, verified by substitution truth: KVL residual 1.2e-14, active-mode gain Ic/Ib = 100.0000000024 emergent for βF=100), **AC phasor** (complex arithmetic, RC cutoff magnitude 1/√2 within 1e-16 and phase exactly −45°, RLC resonance exactly V/R), and **transient** (backward-Euler companion integration, first-order error documented in the artifact with dt beside the data, convergence ratio exactly 2.0 test-proven, nonlinear KCL per step at machine epsilon). Gaussian elimination in fixed operation order makes solutions IEEE-double byte-deterministic; the DOM display is proven bit-identical to the solver's own bytes. Artifacts are real: `.cir` netlist, sha256-ledgered solution JSON, structural KiCad `.net` export, registered as creations. **Ideal op-amps** solve exactly in all three analyses by the nullor model (milestone 38): the virtual short is exact arithmetic never a finite-gain approximation — inverting gain bit-exact −Rf/Rin, follower output bit-identical to input, input impedance infinite exactly (source current exactly zero), summing-amplifier superposition exact, active-filter cutoff exact vs analytic 1/√2, and the transient integrator exact-by-structure at machine epsilon (backward Euler integrates the constant-derivative ramp exactly — pinned against RUB-CKT-08's first-order convergence, the two proofs together pinning the integration physics). Open-loop correctly refuses singular — the output is undefined without feedback, honest physics. Refusals are features: floating nodes and unknown elements refuse loudly by name; AC refuses nonlinear elements rather than silently dropping them (a correctness bug caught and test-enforced in milestone 35). **Small-signal AC** (milestone 42) linearizes nonlinear elements at the exact operating point — the gain equals the large-signal finite-difference truth at machine epsilon, never an approximation of the linearization. **Schematic capture** exists as an exact connectivity kernel (milestone 51 — union-find net merging over wires, rotation-aware pins, byte-deterministic synthesis proven at the CE stage against handwritten netlists) with byte-verified canvas visualization (milestone 52 — the server computes pin geometry through the kernel, the view never re-derives it, the bitmap is deterministic across renders, every pin lands exactly on its wire: connectivity visible, never assumed). Honest boundary visible: **railed op-amps saturate piecewise-exactly in all three analyses (milestones 43-44), no PCB layout, no dragging (placement exact since 53, wire routing exact since 54, deletion exact since 55 — wires-first tight-tolerance hit-testing, verified non-circularly both directions: wiring parallel shifts the midpoint to exactly 10/3, deleting the wire restores exactly 5)** — mosfets solve exactly since milestone 41 (level-1, channel-length modulation continuous at region boundaries, reverse operation exact, CMOS inverter transfer symmetry at machine epsilon, logic levels restoring to the rails exactly). The honest guide is [`docs/CIRCUIT.md`](docs/CIRCUIT.md).

### 23. Capture Studio — OBS-like compositing on real substrate

![Capture Studio](docs/screenshots/22-capture-studio.png)

**Capture Studio** records real composited video: scenes combine browser pages (CDP screencast), consented desktop regions, images, and text onto a canvas; recordings capture frames live and encode through ffmpeg's real filter engine. Frame timing uses measured per-frame durations — capture jitter appears as it actually happened, never a pretend constant fps. Encoding is honestly post-capture: no live stream, no audio in v1, and recording refuses outright when ffmpeg is absent. The output is probe-verified mp4 (h264, real resolution, silent-by-design) downloadable from the UI, with live capture thumbnails while recording. The honest guide is [`docs/STUDIO.md`](docs/STUDIO.md).

### 24. Swarm Board & Git Worktree Coordinator
![Swarm Board](docs/screenshots/02-swarm-board.png)

Live multi-agent coordination view backed by `board.jsonl` and `.uas/worktrees/swarm-*` git worktrees. Supports `@agent` and `@all` mention routing, 64-hop delegation bounds, **Work-Ahead** and **Self-Hiring**, **Kuramoto consensus**, plus tabbed views for `feed`, `members`, `graph`, `worktrees`, and `raw`. The **Narrator** strictly validates citations (`<=64KB`, valid `seq` references).

### 25. Visual 12-Node Workflow Canvas & `CRON_TZ` Routines
![Workflow Canvas](docs/screenshots/03-workflow-canvas.png)

Combines OpenBot's **12-node visual workflow palette** (`trigger`, `agent`, `llm`, `condition`, `approval`, `output`, `prompt`, `image`, `asset`, `note`, `shape`, `text`) with Kwant's **Scheduled Routines** (`CRON_TZ` timezone-aware cron via `Intl.DateTimeFormat`, sidecar import/export that strictly defaults `enabled: false`, webhook `/hooks/:id`, and RFC 5545 `/routines/:token.ics` iCal feeds).

### 26. SEP-1865 `ui://` MCP Apps Host
![MCP Apps Host](docs/screenshots/04-mcp-apps-host.png)

Sandboxed host for **6 self-contained SEP-1865 `ui://` MCP Apps** (`text/html;profile=mcp-app`) supporting `inline`, `aux_pane`, and `global` entrypoints, CSP enforcement, `event.source` message checks, `ext-apps` SDK bridge (`updateModelContext`, `sendMessage`, app-only tool visibility), and XSS HTML escaping. Shown here running **Mission Control** (`ui://uas/mission-control.html`).

### 27. Dev Mode, Git Worktrees, Trailhead Mock Jira & 5 SDLC Frameworks
![Dev Mode and SDLC](docs/screenshots/05-dev-mode-sdlc.png)

Full software-engineering cockpit featuring isolated `.uas/worktrees/dev-*` worktrees, all **5 SDLC frameworks** (`kwant` 8 stages, `bmad` 6 stages, `openspec` 6 stages, `spec-kit` 6 stages, `superpowers` 6 stages), the built-in **Trailhead Outfitters mock Jira server** (`TRAIL-101`, `TRAIL-102`, `TRAIL-103`), Fresh Eyes PR Review, and the **Pre-Push Security & Sloplint Gate** for catching secret leaks, weakened tests, and prose quality issues.

### 28. Pocket Studio (7 Built-In Pocket Kits & Made Kits)
![Pocket Studio](docs/screenshots/06-pocket-studio.png)

Launches interactive collaborative micro-apps (**7 built-in kits**: `quizmaster`, `split`, `gather`, `santa`, `queue`, `desk`, `wall`) with PIN protection, pure-Node RFC 6455 WebSocket rooms (`/api/pocket/:code/ws`), and PKZIP `/wall.zip` export — alongside **Made Kits**, an AI micro-app linter, dry-run sandbox, and rollback manager.

### 29. Local & Cloud Providers, 18 OpenBot Drivers & Sealed Vault
![Providers and Vault](docs/screenshots/07-providers-vault.png)

Unified model gateway exposing all **18 OpenBot driver IDs** alongside local **Ollama**, **LM Studio**, **vLLM**, **llama.cpp**, **Gemini**, **Anthropic**, **ACP**, and **Edge** (Firebase AI Logic). Shows live role-to-model routing (`reason`, `plan`, `code`, `fast`, `critic`, `continuity`, `dna`, `vision`, `big`, `embed`) with 3-failure circuit breakers, `FAILOVER_CAUSES`, USD budgets, `limited_until` backoff, the **Sealed Credential Vault** (`obk1` & `kwant.sealed/1` AES-256-GCM), and **Enterprise Policy** JSON.

Since milestone 82 the tab also carries **Service Connections** — the provider sign-in frame: real OAuth2+PKCE sessions whose tokens are vault-sealed and never rendered anywhere. The crown is the IDE's own spec-exact authorization server (`uas-local`): mandatory S256 PKCE, exact-string redirect matching, one-time codes with theft-detection chain revocation, refresh rotation with reuse detection, consent pages disclosing identity and scopes — the full dance proven end-to-end through a real browser (login page, consent, redirect, outcome page). Real-world providers (github/google/spotify) honestly require owner-registered client ids — unconfigured means exactly that, with no fake sign-in offered. The honest guide is [`docs/PROVIDERS.md`](docs/PROVIDERS.md).

### 30. Proof, Ed25519 Ledger, Selftest & Mission Receipt Inspector
![Proof, Receipts and Rubric](docs/screenshots/08-proof-receipts-rubric.png)

Live cryptographic verification surface showing real-time `ledger.verify()` status (`ok: true`, entry count, chain `head` hash, and `merkleRoot`), one-click **Run Selftest**, **Brain Dump**, and the **Mission Receipt Inspector** to issue and verify Ed25519-signed mission receipts and Merkle inclusion proofs.

---

## Open Frontier — what is honestly NOT built yet

The program's goal was the one-stop sovereign creation environment. What exists is real and verified (see the visual tour and the verification matrix below). What does **not** exist yet, in plain terms:

- **Remote deployment and self-update**: the Deploy lane delivers measured, rollback-verified updates to local targets, and the mTLS transport (milestone 27) delivers byte-verified artifacts to a receiving instance over mutual TLS trusted only by the system's own CA — handshake refusal test-enforced, sha256 verification on every artifact, rollback byte-exact. The public **Gateway** (milestone 31) adds internet-facing TLS termination with SNI-based virtual host routing, HTTP→HTTPS redirect, and ACME HTTP-01 certificate issuance through Let's Encrypt — real publicly trusted certs, not self-signed. Still unbuilt: a release pipeline for teams, an upstream watcher firing cycles automatically, and a supervisor that swaps this runtime's own running process.
- **Full NLE editing**: the Timeline lane is real and deepened in milestone 28 — PiP overlays, drawtext titles, and exact speed ramps are byte-proven (pixel separation inside/outside overlay windows, font-rendered text pixels, zero-delta speed math probe-verified). Still missing: effects beyond per-clip eq color correction (brightness/contrast/saturation/gamma — saturation=0 grayscale pixel-proven), keyframes, live preview scrubbing — and transitions are a validated xfade subset (fade/wipes/slides/dissolve/radial/pixelize, wipe geometry pixel-proven) rather than arbitrary keyframed effects. Music production exists as a composition lane (oscillator synthesis, byte-verified), but MIDI input, VST/plugins, sample libraries, effects racks and live recording do not.
- **CAD and circuit design**: the Fabrication Workbench analyzes meshes/G-code, generates parametric primitives, and slices them deterministically (planar with exact grid-column supports since milestone 47, honestly scoped — no retraction/brim/adaptive layers), but the CAD kernel is only seeded (exact profile extrusion since milestone 48, revolution since 49 — partial-angle end-capped exact since 56 — extrusion holes exact since 50, revolve holes (toroidal voids, exact shell subtraction) since 62 — box booleans exact since 63 (cell decomposition, inclusion-exclusion integer-exact; curved-mesh booleans remain the research frontier), exact mass properties since 68 (centroid + inertia tensor by closed-form polyhedral integration — bit-exact closed forms on integer meshes, parallel-axis shifts exact, shift-invariance proven, density-linear); no constraints yet). **Simulation** seeded in milestone 69: rigid-body dynamics byte-deterministic — velocity-Verlet translation exact against the analytic parabola at machine epsilon, angular momentum conserved structurally (never integrated), symmetric-top free precession matching analytic truth, asymmetric tumble honestly numeric with energy drift measured — coupled exactly to fabrication mass properties, visualized since 70 (wireframe bodies posed by real server state — pixel-proofed at analytic canvas positions from real bitmap readback), sphere contact since 71, convex mesh contact since 72, sphere-mesh closure since 73, exact impulse-domain Coulomb friction since 74 (stick/slip closed-form through the coupled 3x3 system, rolling constraints emerge bit-exact vs hand-derived anchors, superball spin conversion exact, frictionless bit-compat preserved) (exact closed-form time-of-impact events — mesh-mesh TOI honestly numeric fixed-iteration bisection on exact SAT predicates, mesh-plane exact per-vertex quadratic; frictionless impulse with full angular coupling — energy machine-epsilon conserved through corner impacts; the symmetric-contact crown: flat landings exactly point-mass, orientation bit-exact identity; non-convex meshes honestly refused at creation, sphere-mesh pairs disclosed; resting contact positionally exact with corrections counted; friction/constraints remain the honest boundary). Circuit design seeded in milestone 30 and deepened in 32: exact MNA solving in two analyses — linear DC operating point and AC small-signal phasor analysis (complex arithmetic, R/L/C reactive elements, frequency sweeps) with KiCad netlist export — analytic-truth verified (RC cutoff magnitude 1/√2, phase exactly −45°, RLC resonance exactly V/R), byte-deterministic. Still missing: op-amp non-idealities (diodes, BJTs of both polarities, and mosfets solve exactly — simplified Ebers-Moll transport, Newton-Raphson, KVL-residual verified, gain exact in active mode; transient analysis exact by backward-Euler since milestone 37; ideal op-amps exact by the nullor model since milestone 38 — virtual short exact arithmetic, closed-loop gain exact; optional supply rails saturate piecewise-exactly since milestone 43 — region consistency enforced, small-signal per-region exact), dragging in the schematic editor (kernel exact since 51, visualization byte-verified since 52, click-to-place exact since 53, wire routing exact since 54, deletion exact since 55 — hit-testing with wires-first tight-tolerance precedence, verified by physics restoration at exactly 5), and PCB layout.

- **Music playback / Spotify login**: streaming-service playback is not built. Since milestone 82 the provider sign-in frame is real (spec-exact OAuth2+PKCE, vault-sealed tokens, browser-proven against the IDE's own authorization server) — but consuming provider APIs for playback still needs owner-registered client ids and the playback lane itself. Local composition and WAV rendering are real (section 20).
- **Social-media posting and Google Drive sync**: not built. Feeds are read-only public RSS/Atom/YouTube; there is no posting surface and no cloud-drive bridge. The OAuth sign-in frame (milestone 82) is the substrate those lanes would build on — the sessions, not the consumption.
- **Sales Navigator-style CRM automation**: the CRM lane deepened in milestone 29 — pipeline board, deterministic lead scoring (documented arithmetic, byte-reproducible), byte-exact CSV import/export prospecting, follow-up surfacing, privacy masking enforced (a real plaintext leak the verifier caught is fixed and test-enforced). Still unbuilt: no LinkedIn/external-platform automation (owner accounts, ToS), no email sequences that fire by themselves.
- **Native mobile apps**: the companion is a scoped web surface; there is no native Android build and the Galaxy S8+ was not wiped or reimaged.
- **Internet mailbox exchange**: local mailbox hosting is real (SMTP/IMAP subsets, byte-verified), but there is no internet MX reception — that needs owner DNS, port 25, static IP, and TLS, none of which this system controls; TLS termination exists as a lane (section 21) and is wired into the mail lane in two real modes — implicit TLS (SMTPS/IMAPS pattern) and STARTTLS mid-session upgrade (RFC 3207/2595, byte-verified: state reset enforced, no re-advertisement, double-upgrade refused); internet MX reception remains unbuilt.
- **Internet-facing hosting**: in-app service hosting (supervised child processes), static sites, and local mail hosting are real. TLS termination, reverse proxying, and the public Gateway (milestone 31) now provide an internet exposure path — the Gateway terminates TLS with SNI routing on port 443 and redirects HTTP on port 80, with ACME/Let's Encrypt for real certificates. Still requires owner DNS and port access; no CDN, no DDoS protection, no cloud provisioning.


This list is part of the honesty contract: if it is not here and not in the verified tour, it does not exist.

## Clean-Room Parity Matrix

Full forensic source hashes and `reverse-engineer-anything` (`rea-agents@7.0.0`) evidence IDs are documented in [`docs/R1_SUBSYSTEM_INVENTORY.md`](docs/R1_SUBSYSTEM_INVENTORY.md).

### 31. Webview Reader — deterministic scraping, exact history, byte-exact downloads

**Webview Reader** is the deterministic reading/scraping lane, complementing the CDP automation browser (Skydive/browser-cdp) with extraction that needs no browser process at all. Extraction is byte-deterministic — identical page bytes produce byte-identical extraction JSON — with title, meta, headings, links, images, and text in strict document order. History is an exact state machine: back/forward index semantics, navigation after back truncates forward entries (textbook behavior, byte-verified). Scraping is side-effect-free structured data; downloads land as sha256 content-addressed artifacts verified byte-identical on disk. The honest boundary is disclosed in the surface chrome itself: a reading view, **not a pixel rendering engine** — no CSS layout, no JavaScript execution. Agents drive the same lane through `webview_*` tools. The stale-async clobbering class (concurrent fetch overwriting newer state) is generation-guarded — caught and fixed during milestone verification.

### Devin Subsystems (`D1`–`D10`)

| ID | Capability | Clean-Room Module(s) | Rubric |
| --- | --- | --- | --- |
| `D1` | Enterprise Policy, Updater & `devin://` Deep Links | `src/core/{policy,updater}.js`, `src/server/deep-links.js` | `RUB-DEVIN-01` |
| `D2` | Electron Shell & Workbench / Windsurf Migration | `electron/{main,preload}.js`, `src/agents/importers.js` | `RUB-DEVIN-02` |
| `D3` | Embedded Webapp Host, 137 Commands, Silero VAD, 13 Session Skills | `web/components/*`, `src/voice/vad.js`, `skills/devin-sessions/*.md` | `RUB-DEVIN-02`, `RUB-DEVIN-03` |
| `D4` | Chisel/Affogato Runtime, Stall Watch, Compaction, `/btw`, JS Sandbox | `src/agents/runtime.js`, `src/core/sandbox-js.js` | `RUB-DEVIN-02` |
| `D5` | Toolbox Registry (read/write/edit/patch/search/exec/browser/subagents) | `src/tools/{registry,builtin}.js` | `RUB-DEVIN-01` |
| `D6` | Sandbox Runtime & Local HTTP/SOCKS Network Filter | `src/sandbox/runtime.js` | `RUB-DEVIN-01` |
| `D7` | Browser Preview Proxy, CDP Relay, Skydive Visual Browser & A11y Tree Snapshots | `src/sandbox/browser-cdp.js`, `src/skydive/{visual-operator,cdp}.js` | `RUB-DEVIN-03` |
| `D8` | Multi-IDE Config Importers (Claude/Codex/Cursor/Copilot/Windsurf/Orca) | `src/agents/importers.js` | `RUB-DEVIN-04` |
| `D9` | ACP v1/v2 (`cognition.ai/*` & `revert/forkFromStep`) | `src/protocols/acp.js` | `RUB-DEVIN-04` |
| `D10` | OAuth2 Relay, Telemetry Attribution & Session Forest SQLite | `src/protocols/oauth-relay.js`, `src/telemetry/attribution.js`, `src/storage/db.js` | `RUB-DEVIN-04` |

### OpenBot Subsystems (`O1`–`O14`)

| ID | Capability | Clean-Room Module(s) | Rubric |
| --- | --- | --- | --- |
| `O1` | Electron Shell & `openbot://` Deep Links | `electron/main.js`, `src/server/deep-links.js` | `RUB-OPENBOT-01` |
| `O2` | 18 Provider Drivers, Circuit Breakers & 11 `FAILOVER_CAUSES` | `src/llm/{providers,router}.js` | `RUB-OPENBOT-01` |
| `O3` | 66-Namespace Scoped IPC Preload Bridge | `electron/preload.js`, `src/server/routes-domains.js` | `RUB-OPENBOT-02` |
| `O4` | Built-In Domain Tool Registries (347 wired tools) | `src/tools/builtin.js`, `src/workflows/engine.js` | `RUB-OPENBOT-02` |
| `O5` | Streamable HTTP `/mcp`, Scoped Grants & `McpServerStore` | `src/protocols/{mcp-server,mcp-client}.js`, `bin/uas-mcp.js` | `RUB-OPENBOT-03` |
| `O6` | Automation CLI (`list`, `run`, `status`, `agent`, `routine`, `grant`) | `src/cli/*`, `bin/{uas,uas-mcp}.js` | `RUB-OPENBOT-03` |
| `O7` | Team Sync WS, `SyncHub`, WebRTC Relay & E2EE `WatchRelay` | `src/protocols/team-sync.js`, `src/server/ws.js` | `RUB-OPENBOT-04` |
| `O8` | WhatsApp, Telegram, Discord, Slack, SMS & Email Bridges | `src/channels/*.js` | `RUB-OPENBOT-04` |
| `O9` | Browser Anti-Detection (`Sec-CH-UA`), CDP & `submit_secret` | `src/sandbox/{browser-identity,browser-cdp}.js` | `RUB-OPENBOT-05` |
| `O10` | Computer Use (CUA), Real Desktop Control, Remote Desktop & Screen Ask HUD | `src/sandbox/{computer-use,remote-desktop}.js`, `src/skydive/desktop-bridge.js`, `web/components/hud.js` | `RUB-OPENBOT-05` |
| `O11` | Local Voice (Silero VAD v5, 10 Pinned ASR Models, Supertonic-3 TTS) | `src/voice/{vad,asr,tts,dictation}.js` | `RUB-OPENBOT-06` |
| `O12` | Visual 12-Node Workflows, Routines & iCal `/routines/:token.ics` | `src/workflows/*`, `src/automation/*` | `RUB-OPENBOT-06` |
| `O13` | Event-Sourced SQLite (`v1`–`v15`) & Agent DB Sandbox (8-DB / Authorizer) | `src/storage/db.js`, `src/tools/agent-db-sandbox.js` | `RUB-OPENBOT-06` |
| `O14` | `obk1` Vault, CRM + Stripe, NEAR Intents, Hosted Sites, 267 Plugins | `src/guard/vault.js`, `src/crm/*`, `src/sites/*`, `skills/plugin-catalog.json` | `RUB-OPENBOT-06` |

### Kwant Subsystems (`K1`–`K10`)

| ID | Capability | Clean-Room Module(s) | Rubric |
| --- | --- | --- | --- |
| `K1` | CLI, TOML Config, `kl1.*` Sign-In Links, Echo & OAuth Mock Servers | `src/core/config.js`, `src/server/auth.js`, `src/protocols/mcp-test-servers.js` | `RUB-KWANT-01` |
| `K2` | `kwant.sealed/1` Vault, Bitwarden & `agent_connections` Audit | `src/guard/vault.js`, `src/server/auth.js` | `RUB-KWANT-01` |
| `K3` | LLM Profiles (`limited_until`, `bot_budgets`), `LayaRouter`, Dictation | `src/llm/{providers,router,laya-router}.js`, `src/voice/dictation.js` | `RUB-KWANT-02` |
| `K4` | 28 Bot Presets, 11 Team Packs, 64-Hop Swarm, `knowledge_facts`, Watchdog | `src/agents/roster.js`, `src/swarm/board.js`, `src/memory/knowledge-facts.js` | `RUB-KWANT-02` |
| `K5` | MCP Gateway, OAuth2+PKCE, Composio & Safety Floors | `src/protocols/*`, `src/guard/safety-floors.js` | `RUB-KWANT-03` |
| `K6` | Missions, Append-Only `task_verdicts`, Adversarial Auditor, AutoFix, Flight School, Goals, Scenarios | `src/orchestrator/*`, `src/evolve/skill-foundry.js` | `RUB-KWANT-03` |
| `K7` | Dev Mode Worktrees, Fresh Eyes Review, Pre-Push, Jira Mock, 5 SDLC, Sloplint | `src/dev/*.js` | `RUB-KWANT-04` |
| `K8` | Sandbox SafeFS, Human Steps & Sandbox Stream | `src/sandbox/{runtime,browser-cdp}.js`, `src/server/ws.js` | `RUB-KWANT-04` |
| `K9` | Messaging Bridges, `mail_wait_code`, VAPID Push & Bot/Space Importers | `src/channels/*.js`, `src/agents/importers.js` | `RUB-KWANT-04` |
| `K10` | 7 Pocket Apps + Made Kits + `/wall.zip`, Life Assistant, Zombie Hunter, PWA | `src/pocket/*`, `src/life/*`, `src/zombie/hunter.js`, `web/` | `RUB-KWANT-04` |

### Orca & Fraymus Ultimate Alignment
- **Orca patterns:** `SOUL.md` / `MEMORY.md` / `bot.json` profiles (`src/agents/profiles.js`), Coordinator → Worker delegation using isolated git worktrees (`.uas/worktrees/swarm-*`), work item lifecycle, permission modes, 60s automation scheduler, and OpenClaw/Hermes import.
- **Fraymus Ultimate patterns:** Single unified agent runtime, single Ed25519 hash-chained receipt system, SQLite replacing heavy MySQL/Redis/BullMQ, `127.0.0.1` authenticated server by default, local-first model gateway with zero silent cloud fallback, and Scott OS Intent/Canvas/Proof workspace.

---

## Sovereign Privacy, Security & Cryptographic Proof

- **Three Privacy Modes:**
  - `normal` — Local-first routing with Privacy Membrane inspection.
  - `private` — **Hard local-only enforcement.** Refuses all remote providers *and* `-cloud` tagged Ollama models (e.g., `gpt-oss:120b-cloud`) with zero silent cloud fallback.
  - `sealed` — Fail-closed `Membrane` replaces PII and secrets with reversible placeholders before leaving the host, audits outbound text for leaks, restores replies locally, and records HMAC-tagged `membrane.crossing` ledger events with zero plaintext stored.
- **Cryptographic Ledger & Offline Receipts:** Every mission, approval, and consequential action appends to an Ed25519-signed, SHA-256 hash-chained `node:sqlite` ledger with Merkle inclusion proofs. Verify any receipt offline with zero dependencies:
  ```bash
  node bin/verify-receipt.js path/to/receipt.json [deliverable.txt]
  ```
- **Defense-in-Depth Guards:**
  - **Safety Floors** (`src/guard/safety-floors.js`): `paymentFloor`, `prodFloor`, `homeFloor`, `shellRisk`, `fetchRisk`, `riskKey`, and `repeatGuard`.
  - **Single-Use Approval Writs** (`src/guard/approvals.js`): Forged writs rejected; valid writs execute once and reject replay.
  - **Agent DB Sandbox** (`src/tools/agent-db-sandbox.js`): SQLite `setAuthorizer` blocks `ATTACH`, `load_extension`, `readfile`, and `TEMP TRIGGER`; enforces 8-DB / 256 MiB caps.
  - **Browser SSRF Defense** (`src/sandbox/browser-cdp.js`): Blocks `302` redirect escapes into private/metadata endpoints.
  - **Scripted JS Tool Sandbox** (`src/core/sandbox-js.js`): Runs with `node --permission --max-old-space-size=128`.
  - **Auth & Local-Only Server** (`src/server/auth.js`): Binds `127.0.0.1`, enforces timing-safe Bearer tokens or `kl1.*` → `HttpOnly` cookie sessions, CSRF origin checks, security headers, and strict rate limiting.

---

## Skills, Crystallizer, MCP Server, MCP Apps & ACP

- **Zero-LLM Skill Crystallizer (`src/evolve/crystallizer.js`, `src/evolve/binder-induction.js`):** Learns parameter bindings from a few worked examples (`induce`, `leaveOneOut`, `applySpec`, `novelWording`, `compileSpec`) to route repeated templated tasks with **zero model calls** while strictly refusing unseen phrasing (e.g., `"tax after % #2"`).
- **Show-Once Skill Foundry (`src/evolve/skill-foundry.js`):** Captures demonstrated workflows and compiles them into reusable executable skills.
- **17 `SKILL.md` Skills + 267-Plugin Catalog:** Includes 13 Devin session skills (`skills/devin-sessions/*.md`), 3 OpenBot managed skills (`skills/openbot-managed/*.md`), `skills/skill-crystallizer/SKILL.md`, and `skills/plugin-catalog.json` (267 indexed plugins).
- **MCP Server (stdio & Streamable HTTP `/mcp`):** Supports `initialize`, `tools/list`, `tools/call`, `resources/list`, and `resources/read` (`text/html;profile=mcp-app`) with scoped grants (`--budget-usd`, `--max-concurrent`), immediate revocation (`401`), and `x-mcp-caller` spoof protection.

```json
{
  "mcpServers": {
    "unified-agentic-system": {
      "command": "node",
      "args": ["<checkout>/bin/uas-mcp.js", "serve"]
    }
  }
}
```

- **6 SEP-1865 `ui://` MCP Apps (`src/mcp-apps/apps.js`):** Self-contained interactive HTML apps mounted inside `web/components/mcp-app-host.js` with `ext-apps` bridge, CSP, and app-only tool visibility enforcement.
- **ACP v1/v2 Server (`src/protocols/acp.js`):** JSON-RPC 2.0 protocol negotiating `cognition.ai/*` capabilities, subagent control, and `forkFromStep` branching over `message_nodes`.

---

## Quickstart & Installation

### Requirements
- **Node.js `>=24.10`** (tested on Node.js `v26.14.0` — `node:sqlite` built-in; the floor is exactly `database.setAuthorizer()`, added in v24.10.0 and never backported to the v22 line — the agent-db sandbox security boundary depends on it and refuses to run unenforced)
- **Zero `npm install` needed** for core runtime!
- *(Optional)* **[Ollama](https://ollama.com/)** on `http://127.0.0.1:11434` for local inference
- *(Optional)* **Electron** for the native desktop window (gracefully falls back to headless HTTP if absent)

### Run Immediately

```bash
git clone https://github.com/eyeoverthink/unified-agentic-system.git
cd unified-agentic-system

# 1. Run deterministic self-test (expects ALL_CLEAR, exit 0)
node bin/uas.js selftest

# 2. Start HTTP / SSE / WebSocket / MCP server + Scott OS Web UI (127.0.0.1:8790)
node bin/uas.js serve

# 3. Run full automated verification suite, browser IDE smoke, and R5 parity rubric
npm test
npm run verify:ide
npm run verify:skydive
npm run verify:agents
npm run rubric
```

> Sign in to the Scott OS web UI using the Bearer token written automatically to `data/api-token` (or via a one-time `kl1.*` link). All runtime secrets, Ed25519 keys (`data/keys/`), and SQLite databases (`data/agency.db`) are **strictly gitignored**.

---

## CLI Command Reference

| Command | Description |
| --- | --- |
| `node bin/uas.js serve [--port N]` | Start `127.0.0.1` HTTP/SSE/WS/MCP server & Scott OS PWA |
| `node bin/uas.js desktop [--headless] [--dry-run]` | Launch Electron workbench or headless HTTP fallback |
| `node bin/uas.js selftest` | Run 11 deterministic self-tests (`ALL_CLEAR`) |
| `node bin/uas.js bench` | Run live model benchmark suite with 95% Wilson CI |
| `node bin/uas.js status` / `doctor` / `models` | Inspect health, diagnostics, and router slots |
| `node bin/uas.js mission "<goal>"` | Execute multi-agent DAG / LogicChain / Kuramoto mission |
| `node bin/uas.js ask <agent> "<task>"` | Query one agent (or `auto` for measured answerer) |
| `node bin/uas.js dev prepush\|review\|tickets\|stage` | Dev Mode pre-push scan, Fresh Eyes PR review, Jira, or SDLC |
| `node bin/uas.js pocket create <kit>` | Launch one of the 7 Pocket Apps (`quizmaster`, `split`, `gather`, `santa`, `queue`, `desk`, `wall`) |
| `node bin/uas.js routine import-sidecar <file>` | Import automation sidecar JSON (forces `enabled: false`) |
| `node bin/uas-mcp.js grant <name> <agent>...` | Issue scoped MCP grant (`--budget-usd`, `--max-concurrent`) |
| `node bin/uas-mcp.js revoke <name>` | Immediately revoke an MCP grant |
| `node bin/uas-mcp.js serve` | Start stdio MCP JSON-RPC server |
| `node bin/verify-receipt.js <receipt.json> [file]` | Offline Ed25519 + Merkle receipt verification |

---

## HTTP / SSE / WebSocket API Overview

- **Auth, Status & Tools:** `POST /api/auth/signin`, `GET /api/status`, `GET /api/config`, `GET /api/tools`, `POST /api/tools/:name/call`, `GET /api/sovereignty`, `POST /api/selftest`, `GET /api/events` (SSE)
- **Agents, Missions & Proof:** `GET /api/agents`, `POST /api/agents/:id/ask`, `GET/POST /api/missions`, `GET /api/ledger`, `GET /api/ledger/verify`, `GET/POST /api/approvals`, `POST /api/receipts/issue`
- **Providers & Vault:** `GET /api/models`, `POST /api/models/refresh`, `POST /api/models/profiles`, `GET/POST /api/vault`, `GET /api/policy`
- **Swarm, Workflows & Routines:** `GET/POST /api/swarm/board`, `GET /api/swarm/members`, `GET/POST /api/workflows`, `POST /hooks/:id`, `GET/POST /api/routines`, `POST /api/routines/import-sidecar`, `GET /routines/:token.ics`
- **MCP & ACP:** `POST /mcp` (Streamable HTTP MCP), `GET/POST /api/mcp/servers`, `GET/POST /api/mcp/grants`, `GET /api/mcp/apps`, `POST /api/acp`
- **Domain Apps & WS:** `/api/dev/*`, `/api/pocket/*`, `/api/pocket/:code/ws` (RFC 6455 WS), `/api/team/ws`, `/api/channels`, `/api/crm/*`, `/sites/:slug/*`, `/wall.zip`

---

## Electron Desktop Shell

`electron/main.js` and `electron/preload.js` expose a scoped **66-namespace IPC bridge** (`window.uas` / `window.openbot`). If Electron is not installed, `desktop` mode cleanly falls back to serving the Vaughn IDE / Scott OS workbench over `127.0.0.1` (`node bin/uas.js desktop --headless --dry-run` exits `0`).

---

## Project Structure

```text
unified_agentic_system/
├── bin/                         # uas.js, uas-mcp.js, verify-receipt.js
├── docs/
│   ├── R1_SUBSYSTEM_INVENTORY.md # Full SHA-256 & REA evidence traceability (D1–D10, O1–O14, K1–K10)
│   ├── PARITY_RUBRIC.md          # Formal R5 pass/fail parity matrix (21 RUB-* checks)
│   ├── VAUGHN-IDE.md             # Vaughn IDE operator guide, security model, and honest limits
│   ├── SKYDIVE.md                # Visible browser/desktop operator guide, evidence model, and honest limits
│   ├── ABSORB.md                 # Bounded web capture, downloader, crawler, and knowledge-proposal guide
│   ├── AGENTS-TEACHING.md / MEDIA.md / WEIGHTS.md / MODEL-CENTER.md / FEEDS.md / CREATIONS.md / COMPANION.md / OUROBOROS.md
│   └── screenshots/              # 30 live-captured Vaughn IDE / Scott OS UI screenshots
├── electron/                    # main.js & 66-namespace preload.js IPC bridge
├── scripts/
│   ├── verify-rubric.js          # Automated R5 parity rubric runner (21/21)
│   ├── verify-vaughn-ide.mjs     # Real-browser Vaughn IDE smoke verification
│   ├── verify-skydive.mjs        # Real-browser Skydive visual-operator smoke verification
│   ├── verify-absorb.mjs         # Real-browser Absorb capture/download/crawl smoke verification
│   ├── verify-desktop-input.mjs  # Explicitly opt-in real owned-window Windows input proof
│   ├── verify-agents-teaching.mjs / verify-media.mjs / verify-weights.mjs / verify-model-center.mjs / verify-feeds.mjs
│   ├── verify-creations.mjs / verify-companion.mjs / verify-ouroboros.mjs / verify-deploy.mjs / verify-advisor.mjs / verify-studio.mjs / verify-editing.mjs / verify-hosting.mjs / verify-fabrication.mjs / verify-timeline.mjs / verify-music.mjs / verify-tls.mjs  # Lane smokes
│   ├── verify-all.mjs            # Whole-program verification matrix (34 rows, serial)
│   └── capture-screenshots.mjs   # Zero-dep headless Edge CDP screenshot tool
├── skills/                      # 17 SKILL.md files + 267-plugin catalog.json
├── src/
│   ├── agency.js                # Composition root wiring every subsystem
│   ├── advisor/                 # Deterministic field-content recognition engine & advise_text tool
│   ├── absorb/                  # Bounded web capture, artifact downloader, same-origin crawler, knowledge proposals
│   ├── agents/                  # Runtime, forge, profiles, importers, roster, registry
│   ├── automation/              # CRON_TZ scheduler, sidecars, iCal, discovery
│   ├── channels/                # WhatsApp, Telegram, Discord, Slack, SMS, Email, Push
│   ├── cli/                     # CLI router, core & domain commands
│   ├── companion/               # Scoped LAN phone/tablet surface: pairing, approvals, chat
│   ├── continuity/              # Cross-session continuity tracking
│   ├── core/                    # Config, DNA, Ed25519 identity, ledger, policy, receipt, sandbox-js
│   ├── creations/               # Unified registry (code/web/media/circuit/fabrication), snapshots, verified export
│   ├── deploy/                  # Continuous deployment: git/file targets, exact-ref rollback, restart-never-auto
│   ├── crm/                     # CRM & Stripe sync
│   ├── dev/                     # Worktrees, PR review, prepush, Jira mock, 5 SDLC, sloplint
│   ├── dream/                   # Memory consolidation dreamer
│   ├── evolve/                  # Skill crystallizer, binder induction, foundry, examiner
│   ├── feeds/                   # RSS/Atom/YouTube subscriptions, polling, dedupe
│   ├── guard/                   # Approvals, Privacy Membrane, SafetyFloors, Sentinel, Vault
│   ├── life/                    # Life assistant & .ics/.vcf ingest
│   ├── llm/                     # 18 OpenBot drivers, router, LayaRouter, EdgeHub
│   ├── model-center/            # llama.cpp runtimes, Tailscale endpoints, HF acquisition, exact agent binding
│   ├── mcp-apps/                # 6 SEP-1865 ui:// MCP Apps & ext-apps bridge
│   ├── media/                   # Hashed asset registry, versioned workflow graphs, ComfyUI bridge, ffmpeg clip editing, timeline compilation
│   ├── hosting/                 # Supervised service hosting: child lifecycle, health probes, bounded logs
│   ├── fabrication/             # Mesh analysis, parametric STL generation, G-code statistics
│   ├── mail/                     # Mail hosting: SMTP/IMAP servers, mailboxes, byte-verified protocol subsets
│   ├── music/                    # Music production: dependency-free PCM synthesis, exact sample math, WAV rendering
│   ├── net/                      # TLS termination plus redirect/credential-safe network fetch guard
│   ├── memory/                  # Memory & knowledge_facts dispute engine
│   ├── orchestrator/            # Missions, verifier, auditor, autofix, Kuramoto, goals, scenarios
│   ├── ouroboros/               # Measured-change loop: before/after verification, byte-exact rollback
│   ├── pocket/                  # 7 Pocket Kits, Made Kits, tunnel, /wall.zip
│   ├── protocols/               # MCP server/client, OAuth2+PKCE, ACP v1/v2, Composio, Mesh, TeamSync
│   ├── sandbox/                 # Runtime, BrowserIdentity, BrowserCdp, CUA, RemoteDesktop
│   ├── server/                  # Auth, deep links, HTTP/SSE, RFC 6455 WS, core/domain routes
│   ├── skydive/                 # Visible browser operator, Windows desktop bridge, semantic UI Automation control
│   ├── sites/                   # Hosted Sites publisher, widgets & NEAR Intents
│   ├── storage/                 # node:sqlite migrations v1–v33
│   ├── studio/                  # Capture studio: scene composition, ffmpeg compositing, probe-verified recording
│   ├── swarm/                   # SwarmBoard, Narrator, WorktreeCoordinator
│   ├── teaching/                # User-centric lessons, signed memory mirrors, retrieval measurement
│   ├── telemetry/               # Tracer, Bench, AttributionTracker
│   ├── tools/                   # 347 built-in tools & AgentDbSandbox authorizer
│   ├── voice/                   # Silero VAD v5, ASR, TTS, dictation
│   ├── weights/                 # Ollama weight inventory, verified downloads, training datasets/jobs
│   ├── workflows/               # 12-node visual workflow engine & triggers
│   └── zombie/                  # Stale thread hunter
├── test/                        # 43 node:test suites (including Challenger security/parity tests)
├── web/                         # Vaughn IDE / Scott OS PWA + 39 UI components + service worker
├── LICENSE                      # Apache-2.0
├── package.json
├── RUBRIC.md
└── README.md
```

---

## Verification & Parity Rubric

Every lane is backed by automated tests and real-browser verification seams. Browser tests drive real Edge/Chrome through CDP; the OS-input proof uses a temporary owned window; network-dependent lanes run against loopback fixtures with optional `--live` proofs:

```bash
# Whole-program verification matrix — every lane serially, plus suite + selftest
npm run verify:all

# Individual gates
npm run selftest        # signed-evidence runtime selftest
npm run rubric          # R5 parity rubric
npm test                # full node --test suite

# Per-lane browser smokes (see docs/VAUGHN-IDE.md for the annotated list)
npm run verify:ide        verify:skydive   verify:absorb    verify:agents-teaching
npm run verify:media      verify:weights   verify:model-center verify:feeds     verify:creations
npm run verify:companion  verify:ouroboros verify:deploy   verify:advisor
npm run verify:studio     verify:editing   verify:hosting  verify:fabrication
npm run verify:mail      verify:timeline verify:music verify:tls
npm run verify:webview   verify:recording verify:template
# (template-interaction injects real input: node scripts/verify-template-interaction.mjs --i-understand)
# (clipboard-image writes to the real clipboard: node scripts/verify-clipboard-image.mjs --i-understand)
```

Results below are from the whole-program matrix run of the final verification pass — every row a real subprocess executed in that run:

| Verification | Result |
| --- | --- |
| `npm run verify:all` — whole-program matrix | **34 / 34 PASS** (all lanes + suite + selftest, one serial run) |
| `node --test` full suite | **212 / 212 PASS** (0 fail, 0 skipped) |
| `node bin/uas.js selftest` | **11 / 11 PASS (`ALL_CLEAR`)** |
| `node scripts/verify-rubric.js` | **21 / 21 `RUB-*` PASS** |
| `verify:vaughn-ide` | **PASS** — authenticated UI, file tree, project-root mounting, multi-tab editor/session persistence, approval terminal, bounded consent, universal tool console, MCP, sidecar |
| `verify:skydive` | **PASS** — visual-operator UI, real browser PNG pixels, semantic refs, manual type/click through CDP, visible action stream, stop |
| `verify:desktop-input --i-understand` | **PASS** — owned-window focus, Unicode typing, chord delivery, atomic click input, cropped capture, UI Automation semantic refs; `--neural` passed with `qwen3:8b` in two steps (one-time evidence) |
| `verify:absorb` | **PASS** — loopback capture, authenticated artifact export, quarantined download, same-origin crawl, document/job evidence; `--neural` proved controlled `qwen3:8b` proposal-only extraction (one-time evidence) |
| `verify:agents-teaching` | **PASS** — spawn lineage/caps, teaching mirror (signed memory), retrieval measurement, privacy gate; neural proof with a real local model (one-time evidence) |
| `verify:media` | **PASS** — hashed assets, versioned graph, intent-first txt2img/img2img/music/video/img2video/flf-video/img2model compilation against a controlled ComfyUI harness through production code paths; real generation + byte/bitstream-determinism proven live against the real server with `--live` — directed motion: both keyframes generated in-run, pass-through conditioning exact, fun-inpaint full-file byte-identical; inpainting: masked-region regeneration with outside-mask byte-exact preservation verified per-pixel |
| `verify:weights` | **PASS** — API-canonical real Ollama inventory parse (16 blobs / 251 GiB on this machine), corrupt-download rejection, training dataset lifecycle with test-owned subprocess trainer; `--live` read-only probe confirmed |
| `verify:model-center` | **PASS** — authenticated browser lane scanned a real GGUF fixture, started/stopped a managed runtime subprocess with vault-backed API-key auth, smoke-chatted, exact-bound an agent with no fallback, and disabled its profile; optional `--live-llama` served the real 2.02 GB `fraymus-genesis:latest` GGUF through llama.cpp and `--live-hf` probed public HF metadata read-only |
| `verify:feeds` | **PASS** — RSS/Atom/YouTube parsing, polling, dedupe, enclosures; `--live` subscribed to the real YouTube production feed (Linus Tech Tips, 15 items) as one-time evidence |
| `verify:creations` | **PASS** — scan, STL/G-code metadata, snapshot manifest, verified export round-trip, authenticated download, independent archive verification, tamper detection |
| `verify:companion` | **PASS** — pairing lifecycle, operator-token rejection, scoped surface, approval approved from a mobile-viewport phone with ledger attribution |
| `verify:ouroboros` | **PASS** — measurement correctness, breaking mutation rolled back byte-for-byte (sha256-compared), clean mutation kept, broken-baseline honesty, path-escape refusal |
| `verify:deploy` | **PASS** — git target registered through UI, green deploy kept, sabotage deploy rolled back to the exact pre-deploy ref, dirty-repo refusal, restart never automatic |
| `verify:advisor` | **PASS** — cron meaning, force-push danger, real filesystem evidence, missing-path warning, invalid JSON, prose not misrecognized, toggle disables honestly |
| `verify:studio` | **PASS** — scene composed through UI, live capture thumbnails, stop+encode, h264 probe in UI, non-blank evidence frame, ledger lifecycle |
| `verify:editing` | **PASS** — trim through UI with probe-verified duration, inspectable ffmpeg argv, provenance-registered output, audio extraction strips video |
| `verify:hosting` | **PASS** — register/start/probe/logs/stop through UI, real bytes over network, port-release verified, ledger lifecycle |
| `verify:fabrication` | **PASS** — parametric STL with analytically-exact volume through UI, canvas bitmap readback proof, creation registration, G-code honest time labels, mass properties bit-exact against hand-derived closed forms |
| `verify:simulation` | **PASS** — free fall exact vs analytic parabola through the real wire, momentum bit-exact conserved, byte-deterministic exports sha256-identical across independent worlds, sphere contact exact (closed-form TOI, velocity exchange bit-exact, resting contact exact at surface), convex mesh contact exact (SAT predicates, crown flat-drop machine-epsilon, angular coupling energy-conserving, non-convex honestly refused), contact-to-pixel chain pixel-proofed, refusals honest |
| `verify:mail` | **PASS** — byte-level SMTP/IMAP socket conversations, anti-relay 550 on the wire, credential hash-only persistence, port closure after stop + STARTTLS upgrade byte-proofs (same-socket TLS, RFC state reset) |
| `verify:timeline` | **PASS** — exact compile math (4500ms) probe-confirmed, frame colors byte-verified at exact positions incl. crossfade midpoint, overlap refusal visible; milestone-28 depth: PiP pixel-proven inside/outside the window, title glyph pixels counted, speed ramps probe-verified zero-delta both directions + wipe geometry pixel-exact |
| `verify:music` | **PASS** — exact compile sample math (92,610 samples), artifact byte structure, A440 measured from rendered PCM, byte-identical artifact serving, ledger exactness |
| `verify:tls` | **PASS** — openssl x509 artifacts, independent chain verification, TLS 1.3 handshake byte proof, plaintext/untrusted-client rejection, port closure |
| `verify:crm` | **PASS** — deterministic lead score exact on both sides of the wire, CSV import counts exact, RFC-4180 quoting byte-exact, export sha256 browser-equals-server, merge-exact roundtrip, privacy masking enforced in API bytes, ledger evidence |
| `verify:circuit` | **PASS** — MNA divider exact vs analytic 6V within IEEE eps, DOM voltage bit-identical to server solution, nonlinear refusal visible, KiCad export structural, solution byte-deterministic, ledger evidence + AC phasor exact at cutoff (1/√2, −45°) DOM==server |
| `verify:providers` | **PASS** — the full OAuth2+PKCE sign-in through a real browser: login page, consent with scope disclosure, redirect, outcome page naming the account; vault seal server-side (plaintext structurally absent); sign-out through the UI; unconfigured real-world providers honestly refused with no fake flow offered |
| `verify:webview` | **PASS** — reading-browser navigation exact against the kernel state machine, back/forward positions exact through real clicks, link navigation forward-truncation exact, download sha256 independent-computation match |
| `verify:recording` | **PASS** — capture-loop harvesting of a real desktop session through the operator UI: live frame increments, written count exactly equal to probe-counted assembly output, UI/server agreement, playback element present |
| `verify:template` | **PASS** — real-capture PNG decode exact against harness ground-truth colors, independent-capture match byte-exact at absolute coordinates, one-bit corruption reduces matches to exactly zero, foreign template honest zero |
| `verify:template-interaction` | **PASS** — recognize-then-click closed loop: click exact at client pixel (30,30) per harness ground truth, panelB uncontaminated, zero-match and ambiguity refusals structural with budget untouched, matchIndex disambiguation exact |
| `verify:clipboard-image` | **PASS** — byte-exact PNG roundtrip through the real system clipboard, cross-process byte-exactness by independent-process hash, DIB paste compatibility exact pixels, foreign-content and conversion honesty, recognition-grounded copy byte-equal the on-screen region, full paste loop byte-exact in capture, budget accounting exact |
| `verify:paste-provenance` | **PASS** — copy-paste loop closed: write -> recognition-grounded click -> provenance-gated paste -> rendered pixels byte-exact in capture; no-provenance, foreign-replacement and stale-provenance refusals structural with budget untouched |
| `node bin/uas.js bench` (local Ollama) | historical project baseline **7 / 8 PASS**; model benchmarking, not part of the lane matrix |

"One-time evidence" means exactly what it says: the proof was executed and recorded once (fleet accountability ledger), but it depends on live machines/network/models and is not a repeatable offline gate.

---

## License & Attribution

Licensed under the [Apache License, Version 2.0](LICENSE) (`Copyright 2026 Vaughn / EyeOverThink`).

Clean-room architecture inspired by and compatible with **EyeOverThink Agency**, **`@eyeoverthink/skill-crystallizer`**, **Orca** (`stablyai/orca`, MIT design reference), and **Fraymus Ultimate** (Apache-2.0 / Project NOMAD design reference). No proprietary binaries or extracted vendor code are redistributed in this repository.
