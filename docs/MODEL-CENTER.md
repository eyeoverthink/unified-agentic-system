# Model Command Center — verified operator guide

![Model Command Center](screenshots/15b-model-center.png)

Model Command Center is the local/remote model-control lane inside the sovereign IDE. It scans parseable GGUF files, starts them as real `llama.cpp` server processes, discovers Tailscale machines, registers remote OpenAI/Ollama-compatible endpoints, acquires Hugging Face artifacts with integrity pins, and binds agents to one exact model backend with no silent fallback.

## The honest boundary, stated first

> **The IDE orchestrates model runtimes — it is not a model runtime itself.** Inference is performed by `llama.cpp`, Ollama, or a remote OpenAI-compatible server. The IDE validates GGUF headers, starts/stops processes, probes HTTP health, proves a tiny chat completion when asked, stores endpoint keys in the encrypted vault, and records lifecycle evidence. It does not manage CUDA/Vulkan memory, does not execute MLX on this Windows host, does not train or merge weights, and does not treat file presence as inference capability.

**Vault threat boundary:** the default vault mode is encrypted-at-rest using a local keyfile. It protects database/profile copies from casual inspection; it is **not** a defense against malware or an attacker already able to read both the data directory and `vault.key` as this operating-system user.

## What is real and verified

| Capability | Status | Proof |
|---|---|---|
| GGUF v2/v3 header validation before serving, including real models with large tokenizer arrays and long chat-template strings | Real | `test/model-center.test.js` RUB-MODELCENTER-03 plus live llama proof |
| `llama-server` auto-discovery/override, version probe, backend device listing | Real | `scripts/verify-model-center.mjs --live-llama` |
| Managed runtime start with random free port, loopback default, optional self-tailnet bind, bounded context/device/thread/GPU-layer arguments | Real | RUB-MODELCENTER-03 and browser verifier |
| Per-runtime API key sealed in the vault and exposed to llama.cpp only through a transient startup key file removed after authentication is loaded; plaintext absent from profiles, rows, API responses, logs, and ledger payloads | Real | RUB-MODELCENTER-02/03 and browser verifier |
| Health is an HTTP `/v1/models` probe; inference is separately proven by a tiny `/v1/chat/completions` smoke call | Real | RUB-MODELCENTER-03 and browser verifier |
| Stop terminates the process tree and disables the exact router profile; post-restart orphans are marked rather than blindly killed; runtime log files are byte-capped with newest bytes retained | Real | RUB-MODELCENTER-03 |
| Persisted runtime/endpoint profiles rehydrate on restart with vault-backed keys | Real | RUB-MODELCENTER-02 |
| Exact model-to-agent binding: dead/disabled backends fail honestly; empty model evidence cannot invent a default; unrelated providers/models are not fallback candidates | Real | RUB-MODELCENTER-02/03 |
| Three-agent draft → critique → synthesize crews backed by one exact profile | Real | RUB-MODELCENTER-04 end-to-end |
| Tailscale CLI status parsing: self, peers, OS, online state, DNS names, IPs; read-only | Real | RUB-MODELCENTER-01 |
| Operator-confirmed tailnet-only model-service probes on bounded ports, including auth-required leads labeled unproven, with no automatic registration | Real | RUB-MODELCENTER-01 |
| Remote endpoint registration/probing for `llamacpp`, generic OpenAI-compatible, and Ollama-shaped endpoints | Real | RUB-MODELCENTER-02 |
| Plain HTTP restricted to loopback/tailnet; HTTPS required for internet/LAN endpoints; registration/probe-time hostname resolution fails closed on metadata/link-local/plaintext-LAN indirection (not a DNS-rebinding-proof connection pin); URL-embedded credentials/token query strings refused | Real | RUB-MODELCENTER-01 |
| Hugging Face repo search and tree metadata, including LFS sha256 pins when published | Real | RUB-MODELCENTER-01 and `--live-hf` |
| Hugging Face artifact download through the shared streaming manager with every byte sha256-verified before completion; `.part` staging, 50 GiB/file cap, two-at-a-time queue, queued/active cancellation, and restart-interruption honesty | Real | RUB-MODELCENTER-05 + RUB-WEIGHTS-02 |
| Browser-verified operator dashboard across scan → serve → smoke → bind → chat → stop | Real | `node scripts/verify-model-center.mjs` |

Verification commands:

```powershell
npm test                                # authoritative serial unit/integration suite
node scripts/verify-model-center.mjs    # real browser lane proof, offline fixture subprocess
node scripts/verify-model-center.mjs --live-hf     # adds read-only public HF API proof
node scripts/verify-model-center.mjs --live-llama  # adds real local llama-server GGUF inference proof
```

## Live machine evidence (2026-12-27/28)

The optional live probes were executed on this machine in this lane's verification runs:

- `--live-llama`: real `llama-server` started `fraymus-genesis:latest` — a parseable **2,019,377,376-byte** local GGUF blob — returned the smoke completion text `ready`, and stopped cleanly.
- The server binary reported backend devices `Vulkan0` (`Intel(R) UHD Graphics 630`) and `Vulkan1` (`NVIDIA GeForce GTX 1660 Ti`, about 5.4 GiB free at probe time). This is evidence that llama.cpp sees backend devices; it is **not** proof that any particular generation used the NVIDIA device. Device choice remains delegated to llama.cpp.
- `--live-hf`: public Hugging Face search/tree API returned results read-only; the first inspected repo exposed **15 model artifact files**, with sha256-pinned LFS metadata present.
- The browser lane itself uses a test-owned OpenAI-compatible subprocess, so it proves orchestration exactly without depending on model quality or network availability.

## How to use it

1. Open **Model Command Center** in the workbench.
2. Scan Ollama or enter directories containing `.gguf` files. Ollama scanning treats `/api/tags` as the canonical registration census, resolves digest-addressed manifest blobs for custom creates, and uses the v1/v2 manifest trees as fallback/supplement. Only parseable GGUF rows get a **Serve** button. MLX/safetensors/PyTorch rows may be inventoried but are not executably claimed here.
3. Set context, GPU layers, optional llama.cpp device, threads, and whether to bind to this machine's Tailscale IP. The default is loopback-only.
4. Click **Serve** and confirm. The runtime is real only after `/v1/models` responds. Use **Smoke chat** to prove inference separately.
5. For Tailscale peers, **Probe services** performs an operator-confirmed bounded probe of common model ports (`11434`, `8080`, `1234`) and never registers anything by itself. **Use endpoint** only pre-fills the registration form; review driver/model/key before registering. Register remote endpoints manually. Plain HTTP is accepted only for loopback/tailnet. Endpoint hostnames are resolved before registration/probing; DNS failure, metadata/link-local targets, or a tailnet-looking name that actually resolves to a plaintext LAN address fail closed at that validation point. This is honest validation, not a DNS-rebinding-proof connection pin. API keys go into the vault, never into endpoint URLs or database profile rows. If a probe returns multiple models, use the endpoint row's exact-model selector; the first probed model is only the initial default, never a hidden fallback. Selection changes apply to agents created or re-created afterward — existing bindings remain pinned to the model recorded in their binding row rather than silently changing identity underneath them.
6. Bind an agent to a running runtime or probed endpoint. That agent uses exactly the configured model on that backend. If the backend dies, is disabled, or the model fails, the agent errors instead of silently using another model. If the endpoint's chosen model disappears from the server, nothing is chosen for you: agents bound to a model the server still lists keep working, and everything else waits until you pick one. Automatic skill-first routing is deliberately bypassed for exact-bound agents because that router itself uses ordinary model roles; this is the price of a real no-hidden-model guarantee.
7. Optionally create a three-agent crew. The generated workflow is real and visible in Workflow Canvas; it is useful orchestration, not a truth guarantee.
8. Search Hugging Face only when online. Inspect files first; downloads require explicit confirmation. If HF publishes an LFS sha256, corrupt bytes never persist as a completed artifact. Searches such as `abliterated gguf`, `uncensored gguf`, or `MLX` use the public metadata directly; those labels are publisher claims, never behavioral certification by this IDE. Completed downloads do **not** auto-register into the weight inventory yet; scan the shown download folder before serving them. Automatic inventory registration is explicit backlog rather than hidden behavior.

## Configuration

`llama-server` is auto-discovered from the `LLAMA_SERVER`/`LLAMA_CPP_SERVER` environment variables, `llama-server` on PATH, or common Windows install locations. To pin it explicitly:

```json
{
  "modelCenter": {
    "llamaServerPath": "C:\\path\\to\\llama-server.exe",
    "startupTimeoutMs": 180000
  }
}
```

`llamaServerArgPrefix` exists for controlled test harnesses and is not needed in normal operation.

Hugging Face token resolution is explicit vault id first, then the conventional `HF_TOKEN` / `HUGGING_FACE_HUB_TOKEN` environment variables. Tokens are used as bearer headers only and are never written into download rows, endpoint rows, logs, or ledger payloads. Gated repos still require the owner to accept the repo terms on Hugging Face.

Runtime API keys are random per process. The transient `--api-key-file` is deleted after healthy startup, and the vault entry is retired when the runtime stops, crashes, fails startup, or becomes orphaned; a future start receives a fresh key. Disabled/dead profiles also drop their in-memory provider adapter instead of keeping a decrypted key resident unnecessarily. If the startup key file cannot be deleted after llama.cpp has loaded it, startup fails closed rather than leaving plaintext behind.

Credential-bearing endpoint probes do not follow redirects. Managed exact-bound runtime/endpoint profiles also refuse inference-time redirects, so a changed server cannot silently carry a vault credential into an uninspected redirect target. Hugging Face downloads are different: CDN redirects are required, so they are followed hop by hop with protocol validation and authorization/cookie headers stripped whenever the origin changes. Tailnet service discovery validates `.ts.net` names through DNS before plaintext HTTP probing; a tailnet-looking name that resolves outside the tailnet is refused.

## What this lane does NOT do

- No MLX execution on this Windows host. MLX artifacts can be cataloged/downloaded, and a macOS/MLX server can be registered if it exposes an OpenAI-compatible endpoint.
- No Ollama daemon takeover. Ollama blobs are inventoried; Ollama itself remains owned by the Ollama application. You can register/probe its endpoint explicitly.
- No claim that a repository label such as “uncensored” is accurate. The lane treats artifacts as bytes and runtimes as endpoints; it does not certify model behavior, legality, or safety properties.
- No automatic internet downloads, no autonomous endpoint registration, and no silent cross-provider or cross-model fallback for exact-bound agents.
- No plaintext HTTP to arbitrary LAN/internet hosts. Use HTTPS or the tailnet.
- Remote endpoints remain network egress under the sovereignty membrane: `private` runs refuse them even across Tailscale; use local runtimes for strict-private inference or explicit normal/sealed operation for remote endpoints.
- No GPU memory management. llama.cpp owns device/backend behavior.

## API surface

| Route | Method | Purpose |
|---|---|---|
| `/api/model-center/capabilities` | GET | llama/Tailscale/inventory counts + honesty boundaries |
| `/api/model-center/status` | GET | runtimes, endpoints, redacted profiles, bindings |
| `/api/model-center/tailscale` | GET | read-only tailnet status |
| `/api/model-center/tailscale/probe` | POST | bounded tailnet-only service discovery, no auto-registration |
| `/api/model-center/runtimes` | GET/POST | list / start managed llama.cpp runtime |
| `/api/model-center/runtimes/:id/stop` | POST | stop process tree + disable profile |
| `/api/model-center/runtimes/:id/smoke` | POST | tiny real chat proof |
| `/api/model-center/runtimes/:id/log` | GET | bounded runtime log tail |
| `/api/model-center/endpoints` | GET/POST | list / register + probe remote endpoint |
| `/api/model-center/endpoints/:id/probe` | POST | refresh model list/status |
| `/api/model-center/endpoints/:id/enabled` | POST | enable/disable exact backend |
| `/api/model-center/endpoints/:id/model` | POST | choose the one exact probed model bound agents will use |
| `/api/model-center/endpoints/:id` | DELETE | delete registration, disable profile, retire endpoint-owned vault key |
| `/api/model-center/hf/search` | GET | Hugging Face repo search |
| `/api/model-center/hf/files` | GET | artifact tree with sizes/LFS sha256 pins |
| `/api/model-center/hf/download` | POST | confirmed streaming artifact download |
| `/api/model-center/agents` | GET/POST | list / create exact-bound agents |
| `/api/model-center/crew` | POST | create exact-bound three-agent workflow crew |

## Agent tools (15)

`model_center_status`, `model_center_tailscale_status`, `model_center_tailscale_probe`, `model_center_hf_search`, `model_center_hf_files`, `model_center_hf_download`, `model_center_runtime_start`, `model_center_runtime_stop`, `model_center_runtime_smoke`, `model_center_runtimes`, `model_center_endpoint_register`, `model_center_endpoint_probe`, `model_center_endpoint_delete`, `model_center_agent_create`, `model_center_crew_create`.

Downloads, runtime start/stop, endpoint registration, agent creation, and crew creation are approval-risk tools. Tool descriptions state the honest execution boundary so agents cannot truthfully claim MLX execution, GPU management, or inference before a probe.

## Where things live

- `src/model-center/llama.js` — llama.cpp discovery, process lifecycle, auth, probing, runtime profiles.
- `src/model-center/service.js` — endpoint registry, HF acquisition orchestration, exact bindings, crews, capabilities.
- `src/model-center/hf.js` — strict HF API/path/metadata client.
- `src/model-center/tailscale.js` — read-only Tailscale CLI adapter.
- `src/model-center/tools.js` — agent tool registrations.
- `web/components/model-center.js` — operator dashboard.
- `test/model-center.test.js`, `scripts/verify-model-center.mjs` — the proofs.
