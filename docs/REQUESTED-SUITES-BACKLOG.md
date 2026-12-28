# Requested app suites — explicit backlog

This file exists so the large product requests from the owner are not silently dropped or falsely implied to be complete. Only the item marked **delivered in this lane** is part of the current verified milestone. Everything else is backlog: no UI, integration, or verification is claimed unless linked evidence later says otherwise.

## Delivered in this lane

### Local/private AI model command center — core operational milestone

Status: **implemented and verified in this repository** by `test/model-center.test.js`, `scripts/verify-model-center.mjs`, and the opt-in `--live-llama` / `--live-hf` proofs. See [`MODEL-CENTER.md`](MODEL-CENTER.md).

Delivered core:

- scan/parse local GGUF inventory;
- start/stop real `llama-server` subprocesses with loopback-default or explicit self-tailnet binding;
- vault-backed API-key authentication with transient startup key files;
- health and smoke-inference probes as separate proof boundaries;
- Tailscale peer visibility and bounded operator-confirmed model-service discovery without auto-registration;
- remote Ollama/OpenAI-compatible/llama.cpp endpoint registration, probing, exact-model selection, enable/disable control, and deletion with endpoint-owned vault-key retirement;
- Hugging Face GGUF/MLX/safetensors search, artifact metadata, LFS sha256 pins, operator-confirmed streaming downloads;
- exact model-backed agent creation with no hidden provider/model fallback and no hidden skill-first routing model;
- three-agent draft/critique/synthesize workflow crews;
- clean operator dashboard with stated privacy/trust boundaries.

Still backlog within this product line:

- full conversational chat workspace with persistent sessions, streaming tokens, model switching, attachments, and searchable history;
- Ollama pull/delete lifecycle as managed jobs with progress, cancellation, and audit evidence;
- automatic registration of completed Hugging Face downloads into the weight inventory (today the operator scans the shown download folder);
- batch/shard-aware Hugging Face repo download sets (for split GGUFs and required companion files) with queueing;
- first-party remote MLX helper service/package for macOS nodes;
- opencode and additional free/inference-provider connectors beyond generic OpenAI-compatible endpoints;
- OS-keychain/DPAPI-backed vault key protection beyond the current local-keyfile encrypted vault boundary;
- benchmark/eval harness for comparing local/remote models on operator tasks;
- richer multi-agent topology builder beyond the fixed three-agent crew template.

## Backlog app suites

### 1. Three.js custom sneaker configurator

Requested shape: studio PBR lighting, smooth orbit camera presets, per-panel material/colorway swatches, live turntable showcase mode.

Status: **not started**. Required first decisions/assets: licensed or self-authored shoe geometry, panel UV/material split, export/share format, whether this belongs in Media Hub or a standalone web app. No sneaker mesh, configurator, or rendering verification exists yet.

### 2. Gmail morning inbox triage dashboard

Requested shape: connect Gmail, group recent threads into Action Needed / Waiting on Reply / FYI newsletters, clear follow-ups quickly.

Status: **not started**. Requires owner Google OAuth client configuration and explicit Gmail scopes. Classification must be evidence-labeled rather than pretending certainty. No Gmail OAuth flow, sync jobs, thread classifier, or triage UI exists yet.

### 3. Plain-English document and spreadsheet analyzer

Requested shape: drop in PDF, Word contract, PowerPoint deck, or Excel workbook; receive executive summary, extracted key tables, and Q&A.

Status: **not started**. Requires real format parsers/extractors, table reconstruction, citation/page/sheet provenance, and an exact-bound model interface. No PDF/DOCX/PPTX/XLSX extraction lane or analyzer UI exists yet.

### 4. Google Chat standup/project-channel digest

Requested shape: connect Google Chat, summarize active threads, decisions, and open questions across spaces.

Status: **not started**. Requires owner Google Cloud project configuration, OAuth/permissions, space enumeration, and sync state. Summaries must link back to source messages. No Google Chat integration or digest UI exists yet.

### 5. Visual inspiration board and notes library

Requested shape: upload photos and quick notes; search by mood, concept, or visual similarity instead of exact keywords.

Status: **not started**. Requires media embedding/indexing, local vision embeddings or an honestly remote fallback, album/board organization, and a search UI. The existing media registry can store assets but does not provide this product surface.

### 6. Sales/customer-discovery call analyzer

Requested shape: upload audio, receive speaker-labeled transcript, engagement timeline, and 3-wins / 3-opportunities coaching card for sales teams.

Status: **not started**. Requires diarization and transcription (potentially local faster-whisper plus a diarization boundary), audio ingestion, engagement metrics, and a coaching template. No call-analysis product lane exists yet.

### 7. Native Android app

Requested shape: Jetpack Compose, Material Design, offline Room storage, coroutines, responsive UI, dark mode, push notifications, settings screen.

Status: **not started**. This is a separate Android codebase/toolchain, not a web tab in this repository. Requires an Android product definition, signing/store decision, push-notification backend choice, and a real emulator/device verification lane. The existing companion surface is explicitly not a native app.

## Backlog discipline

- Do not mark any suite complete without executable proof in its own lane.
- Do not use owner Gmail/Google Chat data, push services, or external accounts before owner authorization and explicit scope disclosure.
- Prefer small verified milestones over eight mock dashboards. Mock screens are not progress in this ecosystem.
