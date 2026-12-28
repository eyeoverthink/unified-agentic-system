# Weights & Training — verified operator guide

![Weights & Training](screenshots/15-weights-training.png)

Weights & Training is the model-control lane: a real inventory of the weights already on this machine, integrity-verified downloads, datasets built from **your own teachings** — and a training-job lane that orchestrates *your* trainer, honestly labeled as orchestration-only.

## The honest boundary, stated first

> **The IDE orchestrates — it never trains.** There is no training math, no GPU management, no weight merging, and no vendored copy of Unsloth/PyTorch/llama.cpp inside this IDE. A training job renders a validated spec into an isolated job directory and executes the trainer command *you* configure (`weights.trainerCommand`) as a managed subprocess with captured logs. Whether learning happens is entirely a property of your trainer.

## What is real and verified

| Capability | Status | Proof |
|---|---|---|
| Dependency-free safetensors header parsing (tensors, dtypes, params, architecture) | Real | `test/weights.test.js` RUB-WEIGHTS-01 |
| Dependency-free GGUF v2/v3 metadata parsing (architecture, name, tensor count) | Real | RUB-WEIGHTS-01 |
| Directory scanning with depth/file bounds, missing-file detection, idempotent re-scans | Real | RUB-WEIGHTS-01 |
| Explicit streaming sha256 on demand — never during scans | Real | RUB-WEIGHTS-01 |
| Ollama inventory: `/api/tags` as the canonical served-registration census, content-addressed API digest-manifest resolution for custom creates, v1 **and** v2 manifest-tree fallback/supplement, namespaced tags, unresolved served tags surfaced as `missingTags` | Real | RUB-WEIGHTS-02 |
| Ollama blob hashes free from content addressing (`sha256-<hex>` digests) | Real | RUB-WEIGHTS-02 |
| Real streaming HTTP downloads: progress, hop-by-hop redirects with credentials stripped cross-origin, token/credential-scrubbed persistent evidence, atomic rename, sha256 verification, corrupt bytes never persist | Real | RUB-WEIGHTS-02 |
| Download cancellation with partial-byte cleanup; HTTP errors surfaced | Real | RUB-WEIGHTS-02 |
| Dataset building from active teachings as JSONL chat rows | Real | RUB-WEIGHTS-03 |
| Bounded spec validation (method/rank/lr/epochs/batch/steps) | Real | RUB-WEIGHTS-03 |
| Training lifecycle: manifest render → dataset handoff → subprocess → log capture → artifact registration with provenance | Real | RUB-WEIGHTS-03 end-to-end |
| Cancellation kills the trainer process tree; restart reconcile marks orphans failed | Real | RUB-WEIGHTS-03 |
| Active-job cap (3) and honest refusals | Real | RUB-WEIGHTS-04 |
| Browser-verified UI across the whole lane | Real | `npm run verify:weights` |

Verification command:

```powershell
npm run verify:weights          # browser smoke, test-owned stub trainer
npm run verify:weights -- --live  # additionally probes the real Ollama server read-only
```

## This machine's real weight inventory (observed 2026-12-28)

`npm run verify:weights -- --live` probed the actual Ollama server read-only:

- **21 served tags**, **16 unique weight blobs** resolved on disk at `V:\ollama-models` — about **270 GB** of local weights.
- Vaughn's own line is present and inventoried: `eyeoverthink/FRAYNIX-PROTOCOL:3b`, `fraymus-genesis`, `fraymus-nexus`, `fraymus-oracle`, `gpt-oss-custom:latest`, `clef:27b`.
- Plus `gpt-oss:20b`/`120b`, `nemotron-3-nano:30b`, `nemotron-3-super` (86.8 GB), `qwen3:8b`, `gemma2/3/4`, `llama3/3.2`, `mistral`, `llava`, `deepseek-r1`.
- Architectures are parsed live from real GGUF headers (`nemotron_h_moe`, `gpt-oss`, `clef`, …) — not inferred from filenames.
- Since 2026-12-28 the resolver is API-first: `/api/tags` supplies the canonical registration census, digest-addressed manifest blobs resolve custom-created registrations even if a tree entry is absent, the v1/v2 trees remain fallback/supplement rather than the census of record, and served tags that still cannot be resolved are surfaced explicitly as `missingTags`.

## Training: how to actually use it

1. **Teach first.** Datasets are built only from active teachings you wrote or confirmed (Agents & Teaching tab). If there are no lessons, dataset building refuses — user-centric data is the entire point.
2. **Build a dataset** in the Weights & Training tab. You get a sha256-pinned JSONL of chat rows (`system`/`user`/`assistant`) with teaching provenance.
3. **Configure your trainer** in `data/config.json` (or agency config):

```json
{
  "weights": {
    "trainerCommand": "python C:\\path\\to\\your\\train_unsloth.py --job {manifest}"
  }
}
```

   The template can use `{jobDir}` `{manifest}` `{dataset}` `{output}` `{baseModel}`. Your trainer reads the manifest (spec + dataset sha256), does whatever it does, and writes weight artifacts into the `{output}` directory.
4. **Validate, then submit.** Submission is operator-confirmed and approval-gated for agents. The job runs as a managed subprocess with stdout/stderr captured to `trainer.log`; finished artifacts (`.safetensors`/`.gguf`/…) inside `output/` are registered in the inventory with full provenance (job id, base model, method).
5. **Cancel anytime** — the trainer process tree is killed. A runtime restart honestly marks interrupted jobs failed rather than pretending they finished.

Sensible trainers: an Unsloth script, torchtune, `llama.cpp` finetune, Axolotl — anything that accepts a job directory. Writing that trainer is *your* lane (or a future milestone); this milestone proves the orchestration contract end-to-end with a test-owned subprocess.

## What this lane does NOT do

- No training math, LoRA merging, quantization, or GGUF conversion inside the IDE.
- No GPU inventory or scheduling — your trainer owns the GPU.
- No cloud training — jobs are local subprocesses, period.
- No autonomous downloads — every download is operator-confirmed or approval-gated, capped at 50 GB, and integrity-verified when a hash is given.
- Dataset rows are only as good as the teachings behind them; the builder never fabricates examples.

## API surface

| Route | Method | Purpose |
|---|---|---|
| `/api/weights/capabilities` | GET | inventory stats + boundary + trainer-configured flag |
| `/api/weights` | GET | list weights (`?format=`, `?source=`, `?present=`, `?limit=`) |
| `/api/weights/scan` | POST | scan directories `{ dirs: [...] }` |
| `/api/weights/scan-ollama` | POST | inventory the Ollama server + blob resolution |
| `/api/weights/:id/hash` | POST | full streaming sha256 of one file |
| `/api/weights/downloads` | GET/POST | list / start download `{ url, destPath?, sha256? }` |
| `/api/weights/downloads/:id/cancel` | POST | cancel + cleanup |
| `/api/training/datasets` | GET/POST | list / build dataset `{ name, kinds?, minConfidence? }` |
| `/api/training/validate` | POST | validate a spec without submitting |
| `/api/training/jobs` | GET/POST | list / submit `{ name, spec, datasetId }` |
| `/api/training/jobs/:id` | GET | job detail |
| `/api/training/jobs/:id/log` | GET | bounded log tail |
| `/api/training/jobs/:id/cancel` | POST | kill trainer tree |

## Agent tools (13)

`weights_scan_dirs`, `weights_scan_ollama`, `weights_list`, `weights_hash`, `weights_download`, `weights_downloads`, `weights_download_cancel`, `training_build_dataset`, `training_validate`, `training_submit`, `training_status`, `training_log`, `training_cancel` — downloads, hashing, dataset builds, submissions, and cancellations are all `approval`-risk tools.

## Where things live

- `src/weights/inventory.js` — scanning, parsers, registry, hashing.
- `src/weights/downloads.js` — streaming download manager.
- `src/weights/training.js` — datasets, spec validation, job orchestration.
- `src/weights/tools.js` — agent tool registrations.
- `web/components/weights-training.js` — the operator surface.
- `test/weights.test.js`, `scripts/verify-weights.mjs` — the proofs.
