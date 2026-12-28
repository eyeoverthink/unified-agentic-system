# Media Hub — verified operator guide

![Media Hub](screenshots/14-media-hub.png)

Media Hub is the foundation of the creation lane: a hashed media asset registry, versioned ComfyUI workflow graphs, and a generation lane that executes on **your own ComfyUI server** — never inside this IDE.

## What is real and verified

| Capability | Status | Proof |
|---|---|---|
| Asset registry (sha256, dedupe, 200 MB cap, integrity-verified reads) | Real | `test/media.test.js` RUB-MEDIA-01 |
| Dependency-free image metadata (PNG/JPEG/GIF/WebP/BMP dimensions) | Real | RUB-MEDIA-01 |
| MIME classification into image/audio/video/document/model/data | Real | RUB-MEDIA-01 |
| Workflow graph structural validation (node count, link integrity, output node, JSON depth/size bounds) | Real | RUB-MEDIA-02 |
| Graph version lineage (parent → child, sha256 dedupe) | Real | RUB-MEDIA-02 |
| ComfyUI bridge: ping, queue, node/model inventory, prompt submit, history poll, artifact fetch | Real | RUB-MEDIA-02 end-to-end |
| Intent-first generation: prompt compiled to canonical txt2img workflow — pure function of parameters, byte-reproducible | Real | RUB-MEDIA-04 + verify-media UI proof |
| img2img: registry asset + intent compiles to canonical img2img workflow — source content-addressed, upload real, dimensions follow source honestly | Real | RUB-MEDIA-05 + verify-media UI proof |
| Creative loop: generated outputs feed back as img2img inputs, provenance chained across generations | Real | `verify:media --live` crown |
| txt2video: prompt compiles to canonical wan2.2 ti2v workflow — sd3-shifted uni_pc sampling, temporal geometry exact, dimensions/duration oracle-verified, byte/bitstream-deterministic | Real | RUB-MEDIA-07 + `verify:media --live` crown |
| img2video: registry image becomes the video start frame — content-addressed upload, start_image honestly connected, the creative chain closed text→pixels→motion | Real | RUB-MEDIA-08 + `verify:media --live` crown |
| img2model: registry image becomes solid 3D geometry — canonical hunyuan3d graph, GLB oracle exact, STL conversion deterministic for fabrication | Real | RUB-MEDIA-09 + `verify:media --live` crown |
| Music generation: style tags + optional lyrics compile to canonical ACE-Step 1.5 workflow — dual-clip, aura-flow, sample-exact duration, byte-deterministic | Real | RUB-MEDIA-06 + `verify:media --live` crown |
| Inventory verification: checkpoint/sampler checked against the server's own inventory, refusal honest, never substituted | Real | RUB-MEDIA-04 + UI refusal proof |
| Live real generation: pixels dimension-exact, non-blank, byte-identical across same-seed generations | Real | `verify:media --live` crown |
| Generation job lifecycle: submit → collect → provenance-linked asset in the registry | Real | RUB-MEDIA-02 + browser smoke |
| Loopback-only default; remote ComfyUI hosts refused unless explicitly enabled | Real | RUB-MEDIA-03 |
| Client error surfacing (server errors reach the operator, not swallowed) | Real | RUB-MEDIA-03 |
| Media lifecycle events in the signed ledger (`media.graph.save`, `media.job.submit`, `media.job.collect`) | Real | `scripts/verify-media.mjs` |
| Browser-verified UI: validate, save, import, inventory, generate, collect | Real | `npm run verify:media` |

Verification command:

```powershell
npm run verify:media
```

The browser smoke uses a controlled fake ComfyUI server owned by the test for the wire-shape proofs. `--live` runs the milestone-75 crown against the real server at `127.0.0.1:8188`: real generation through the IDE's own compile-submit-collect path, with pixel-level verification — dimensions exact against the compiled parameters, non-blank output, and byte-identical pixels across two independent same-seed generations (the reproducibility contract: fixed seed, same pixels — measured at IDAT level; full-file bytes identical when the embedded workflow is identical).

## Create from prompt (milestone 75)

The intent-first surface: a prompt, a model from the server inventory, and honest parameters — the IDE compiles the canonical workflow as a pure function of the inputs. What you compile is exactly what executes: checkpoint loader, dual CLIP encoders, latent, sampler, decode, save — no hidden nodes, no silent quality fixes. Honestly absent here but present elsewhere in this lane: inpainting exists (milestone 84, below); controlnet, loras, upscaling remain deliberate future graph work, never faked. Timing honesty: a cold model load takes minutes on the local GPU; warm generation is seconds (measured ~2s for 512x512/8-step on the GTX 1660 Ti).

## Vary an asset — img2img (milestone 76)

The creative loop closes: any png/jpeg/webp image in the registry (imported OR previously generated) plus intent becomes a variation. The artifact bytes are integrity-verified on read, uploaded to the server under a **content-addressed name** (`uas-src-<sha256>` — same bytes, same name, idempotent), and compiled into the canonical img2img graph: the source image becomes the latent through VAEEncode. Honest constraints:

- **Dimensions follow the source exactly** — img2img has no width/height parameters, and the UI hides them in this mode rather than pretending they apply.
- **denoise is the creative control**: low values preserve source structure, high values reimagine, exactly 1 is honestly full regeneration — disclosed, never hidden.
- **Provenance chains across generations**: the compiled graph carries the source identity inside itself (the content-addressed filename), the graph notes chain the source asset id, and the output asset links job and graph — a generated image feeding back as input is fully traceable in the signed ledger.
- Inventory refusal happens **before upload** — a bad checkpoint never leaves orphaned files on the server.

## Repair a region — inpainting (milestone 84)

The image primitive trio completes: generation (txt2img), variation (img2img), and now **selective regeneration** — the operator marks a region with a mask, the model reimagines exactly that region, and the rest of the image stays theirs.

- **Mask semantics implementation-exact**: the mask image's alpha channel is the semantics — transparent pixels regenerate, opaque pixels preserve. Read at source in the server's own nodes.py: `mask = 1. - mask` inverts so alpha-zero means "noise goes here". Never inverted, test-enforced.
- **The canonical pass-through graph**: `InpaintModelConditioning` consumes raw text conditioning plus source image plus mask and emits the conditioned positive/negative/latent triple the sampler consumes directly — the same three-output shape the video lane's fun-inpaint uses, one abstraction level down. `noise_mask` defaults true: sampling is confined to the masked region.
- **Re-render truth, honestly disclosed**: the server re-renders the ENTIRE image through the VAE — outside-mask pixels return lossy-recompressed (measured at oracle time: mean diff 0.6 outside vs 361.5 inside, 603x selectivity). The IDE composites: outside-mask pixels restored **byte-exact from the operator's source** through the IDE's own PNG codec, the composite registered as the creative artifact, the raw server render registered separately, provenance chaining all three operands. The boundary is a hard seam — disclosed, never hidden.
- **The guarantee no other lane can make**: outside-mask preservation is machine-verified **per-pixel** in the live crown — zero mismatches tolerated. Video can't do this. Music can't. The image lane's static structure makes exactness possible.
- **Refusals as features**: byte-identical source+mask refused (self-masking is meaningless); dimension-mismatched mask refused before upload (the server would silently rescale the mask — dishonest); **alpha-less masks refused** — implementation truth: LoadImage emits a zero mask for images without an alpha band, so an rgb png or jpeg mask would silently regenerate NOTHING while burning full GPU; masks are rgba pngs exactly, verified through the IDE codec before upload; the mask upload is content-addressed with a distinct `uas-mask-` prefix so roles are provenance-visible.
- **Any checkpoint works** — inpainting is architecture-level, not a special model: the animagine/sdxl checkpoints already downloaded inpaint directly. Zero new weights.
- Honestly absent: masked-region blur/feathering (the seam is hard, disclosed), inpaint-model-specific checkpoints (none downloaded — an owner bandwidth decision), the UI mask painter (masks are composed externally or programmatically for now — the picker's honesty note says so).

## Compose music — ACE-Step 1.5 (milestone 77)

The music lane gains generative creation: style tags (genre, instruments, mood) plus optional structured lyrics compile into the canonical ACE-Step 1.5 workflow as a pure byte-reproducible function. The structure is the upstream-canonical one, verified live — dual qwen encoder (0.6b text + 1.7b LM planner, **both required** — single-clip conditioning is broken by architecture), ModelSamplingAuraFlow shift 3, negative conditioning zeroed (cfg 1 means it is structurally required, numerically unused), 8-step turbo sampling. Honest constraints:

- **Duration is sample-exact**: 10s compiles to exactly 480000 samples at 48kHz stereo — verified by dependency-free FLAC STREAMINFO parsing, no external tools.
- **Byte-deterministic**: same seed produces byte-identical FLAC across independent generations — including the LLM chain-of-thought planner chain. Measured live, proven in `--live`.
- **Time honesty**: generation time scales with duration — tens of seconds warm for short clips, minutes cold (model loading + LLM planning). The UI says so.
- **Negative prompting is not part of the ace-step architecture** — honestly absent in music mode, not hidden.
- Honestly absent: cover/repaint (upstream ComfyUI futures), reference-audio conditioning, lora loading.

## Generate video — wan2.2 ti2v (milestone 78)

The video lane gains generative creation: a prompt compiles into the canonical wan2.2 text/image-to-video workflow as a pure byte-reproducible function. The structure is the upstream template exactly, oracle-verified live — umt5xxl encoder loaded as type `wan`, ModelSamplingSD3 shift 8 between unet and sampler, `Wan22ImageToVideoLatent` with the optional `start_image` honestly absent for text-to-video, uni_pc/simple sampling at cfg 5, temporal-VAE decode, fps-packed mp4 output. Honest constraints:

- **Cost is the headline honesty**: video diffusion is the most expensive generation class — minutes-scale even at minimal size (320x320x17 frames) on this GPU, tens of minutes at template scale. The UI says so; the caps reflect hardware truth.
- **Geometry exactness**: width/height must be multiples of 32, frames must be 4n+1 — the temporal VAE structure constraints, validated exactly as the server validates. Duration is honestly `frames / fps`.
- **Oracle verification dependency-free**: mp4 mvhd duration + tkhd dimensions parsed from raw bytes — no ffprobe dependency. Duration exactness holds to the millisecond-timescale quantization step, nothing looser.
- **Determinism measured**: same seed reproduces across independent generations; if container metadata differs, the encoded bitstream (mdat payload) is the content truth — the documented image-metadata lesson applied, never silently weakened.
- **Negative prompting applies** — video architectures use negative conditioning, unlike ace-step music.
- Honestly absent: controlnet/inpaint video variants, frame interpolation. Image-to-video exists (milestone 79), first-last-frame control exists (milestone 83) — both below.

## Animate an asset — image-to-video (milestone 79)

The creative chain closes across all modalities: any png/jpeg/webp image in the registry — imported OR previously generated — becomes the first frame of motion. The artifact bytes are integrity-verified on read, uploaded content-addressed exactly as img2img (`uas-src-<sha256>`), and compiled into the canonical wan2.2 graph with the optional `start_image` input honestly **connected** — exactly one additional node (`LoadImage`) and one additional link beyond text-to-video. The live crown proves the full chain: a txt2img output fed back as the video start frame — text became pixels became movement, provenance pinned at every link in the signed ledger. Honest constraints:

- **Dimension honesty is the headline**: the server scales the start image into the latent geometry internally — output dimensions are the compiled width/height, NOT the source dimensions. Disclosed in the UI, the tool description, the compile summary, and here — never hidden.
- Same cost honesty as text-to-video: minutes-scale even warm on this GPU.
- Same temporal geometry: dimensions multiples of 32, frames 4n+1.
- Honestly absent: controlnet/inpaint video variants. First-last-frame control pairs exist (milestone 83) — the next section.

## Solidify an asset — image-to-3D-model (milestone 80)

The deepest creative chain link: any png/jpeg/webp registry image becomes **solid geometry** — a printable, measurable mesh. The canonical hunyuan3d v2 structure is oracle-verified live: the checkpoint is a **bundle** (output 0 diffusion model, output 1 clip vision encoder, output 2 the 3D VAE — no separate support weights exist or are needed), the image encodes through CLIPVisionEncode into dual-output conditioning, aura-flow sampling shift 1, voxel decode at octree resolution, surface net mesh extraction, GLB output. Honest constraints:

- **Structural prompt honesty**: conditioning is visual ONLY — there is no text input in this architecture, so the UI *hides the prompt field* in this mode rather than let it lie. Text-to-3D composes honestly: txt2img first, then this.
- **Geometry only**: upstream ComfyUI does not yet support hunyuan3d texture/material generation. Disclosed, never faked.
- **Cost**: the heaviest generation class — the probe measured honestly (reduced resolution/octree for verification scale).
- **The oracle is dependency-free**: GLB container integrity, vertex/triangle counts, position bounds — parsed from raw bytes, verified against real server output.
- **The fabrication bridge**: geometry converts to binary STL deterministically — byte-count exact by construction, normals exact by right-hand-rule winding. The fabrication lane's own parser consumes the output with exact triangle counts and real volume (proven cross-lane). Honest geometry truth: surface-net extraction does not guarantee watertight meshes — the fabrication lane reports watertightness exactly rather than pretending closure.
- Honestly absent: multi-view conditioning (node exists live — future work), mesh post-processing chains (Decimate/Remesh exist live), texture baking.

## Fuse music into video — audio muxing (milestone 81)

The music and video lanes merge: any registry audio asset — a txt2music generation or an imported flac/mp3/wav/ogg/m4a — muxes into the video container as its soundtrack. One artifact carrying generated sound and generated motion: a music video, compiled end-to-end. The structure is minimal and exact: one additional node (`LoadAudio`, the stable id `13` across every video variant) and one link into `CreateVideo`'s optional audio input — everything else in the compiled graph byte-identical to the silent version. The bytes upload content-addressed (`uas-audio-<sha256>.<ext>`) exactly like image sources; provenance chains the audio asset into the graph notes structurally. Honest constraints:

- **Duration honesty is the headline**: the video track duration stays `frames / fps` exactly — muxing never stretches video. Longer audio is cut at the container boundary; shorter leaves silence. That is ffmpeg muxing semantics, disclosed in the compile summary, the tool description, the UI note, and here.
- **The structural proof is the container itself**: the dependency-free mp4 oracle counts track handler types (`vide`/`soun` in each trak's hdlr box). The live crown requires a real audio track in the muxed output — and verifies the honest contrast that the silent controls carry none. Presence is the muxing itself, never a container artifact.
- **Format honesty**: flac/mp3/wav/ogg/m4a only — ffmpeg-decodable formats, verified by mime exactly as image sources are. Other types refuse before upload: no orphaned server state, fail-closed ordering.
- Honestly absent: audio-to-video synchronization analysis (beat-matching is future work), multiple audio tracks, audio mixing/ducking, video-on-audio generation paths.

## Generate first-last-frame video — wan2.2 fun-inpaint (milestone 83)

Directed motion: the operator composes BOTH keyframes — start and end — and the model interpolates the in-between. Where img2video extrapolates motion from one frame, first-last-frame video constrains both endpoints: the deepest creative control the video lane has. Any two byte-distinct registry images become the endpoints — imported files or prior generations — so the chain closes across four links: text became pixels became variation became directed motion, every link provenance-pinned.

The structure is the canonical wan2.2 fun-inpaint workflow, oracle-verified against the live server: the `wan2.2_fun_inpaint_5B_bf16` unet (never the ti2v substitution), umt5xxl encoder as type `wan`, ModelSamplingSD3 shift 8, and the structural signature — `WanFunInpaintToVideo` consumes the raw text conditioning plus both keyframes and emits CONDITIONED positive/negative/latent triple that the sampler consumes directly (outputs 0/1/2 → the sampler's three conditioning inputs). This pass-through shape is what distinguishes flf from ti2v structurally: in ti2v the sampler consumes raw text conditioning; in flf the keyframe information is fused into the conditioning itself. uni_pc/simple at cfg 6 — the fun-inpaint canonical, honestly different from ti2v's 5. Honest constraints:

- **The in-between is hallucinated, disclosed everywhere**: start and end frames are exact — they are the operator's own composed pixels. The interpolated motion between them is the model's invention. It can be beautiful and it can be wrong; nothing about the middle is verified. The compile summary, the graph notes, the tool description, and the UI all say so.
- **Geometry honesty as img2video**: the server scales both keyframes into the latent geometry — output dimensions are the compiled width/height, never the source frames'. Width/height must be multiples of 16 here (the fun node's own step), frames 4n+1 exactly as the rest of the wan family.
- **Byte-identical keyframes refuse**: two identical frames produce a static video — honest silence, not directed motion. The compiler refuses before upload, before GPU, with the reason named. Path-traversal filenames refuse at compile time exactly as the other lanes.
- **clip_vision absent, honestly disclosed**: the fun-inpaint architecture supports optional clip-vision enhancement of the keyframe conditioning. This machine's clip_vision inventory is empty — the enhancement is absent, the graph omits it, and the disclosure says what that means: conditioning is VAE-only, slightly coarser keyframe adherence. When an operator downloads a clip-vision weight the lane can grow; until then nothing pretends.
- **Cost as the rest of the video lane**: minutes-scale at minimal geometry on this GPU, disclosed in the UI exactly like txt2video/img2video. Audio muxing composes — the LoadAudio node 13 pattern is identical across every video variant.

The crown: in one live run, the txt2img output AND its img2img variation (both generated minutes earlier in the same run) became the keyframes — start asset exact, end asset exact, pass-through conditioning verified on the compiled graph as versioned, output dimensions as compiled, duration frames/fps-exact, and same-seed byte-determinism measured across two independent fun-inpaint generations.

## This machine's real ComfyUI server (observed 2025-12-25)

A live server was detected at `http://127.0.0.1:8188` (ComfyUI `0.44.0`, Windows, 68 GB RAM host):

- **1,036 node types** installed.
- **Checkpoints**: `animagine-xl-4.0-opt`, `hunyuan3d-dit-v2_fp16` (3D generation), `sd_xl_base_1.0`.
- **UNET/diffusion models**: `wan2.2_ti2v_5B` (text/image-to-video), `wan2.2_fun_control_5B`, `wan2.2_fun_inpaint_5B`, `acestep_v1.5_turbo` (music), `z_image_turbo`.
- **LoRAs**: `chandra-cast-mara`, `chandra-cast-saoirsedoher` (Vaughn's own trained characters).

This means image, video, music, and 3D generation lanes are all physically present on this machine. The inventory endpoint (`Inventory server models` button) reads the live server so graph checkpoints can use exact names.

## Honest boundaries — what Media Hub does NOT do yet

- **No editing timeline.** There is no multi-track video/audio editor, no cutting, no transitions, no keyframed effects. Asset registry + generation only. (Generation exists; editing is the absence.)
- **No controlnet video variants yet.** Image-to-video exists (milestone 79), audio muxing exists (milestone 81), first-last-frame directed motion exists (milestone 83); the remaining video variants are future graph work — never faked.
- **No audio waveform/vector tooling.** Audio files register and classify, but there is no spectrogram, trimming, or mixing surface.
- **No model/weight training.** LoRA training (Unsloth-style) is a separate planned milestone, not part of this one.
- **No automatic generation.** Submitting a prompt to ComfyUI is always operator-confirmed in the UI (`confirm()` dialog) or explicit through the API. Nothing generates in the background.
- **ComfyUI itself is not vendored.** The IDE talks to a running server over its HTTP API. Install/run ComfyUI separately.
- **Execution belongs to the server.** Workflow graphs are data here; node Python code never runs inside this IDE.

## Security posture

- Default server is `http://127.0.0.1:8188` (loopback). Remote hosts are **refused** unless `media.allowRemoteComfy: true` is set in config, and even then only `http`/`https` URLs are accepted.
- Imported media is hashed, deduplicated, capped at 200 MB per file, and stored as inert bytes under the media home. Nothing is ever executed.
- Artifact reads verify the sha256 before serving bytes; a corrupt file errors instead of serving wrong bytes.
- Workflow JSON is validated before saving: max 512 nodes, max 12 reference depth, links must resolve, at least one output node (`SaveImage`, `PreviewImage`, `SaveAudio`, `SaveVideo`, `VHS_VideoCombine`, or anything with `SAVE`/`OUTPUT` in its class name).
- API mutation routes require the authenticated session like every other mutation in this IDE.

## API surface

| Route | Method | Purpose |
|---|---|---|
| `/api/media/capabilities` | GET | registry stats + boundary statement |
| `/api/media/assets` | GET | list assets (`?kind=`, `?source=`, `?limit=`) |
| `/api/media/assets/:id` | GET | asset record |
| `/api/media/assets/:id/artifact` | GET | raw bytes (integrity-verified, correct MIME) |
| `/api/media/import` | POST | import file by path `{ path, title? }` |
| `/api/media/graphs` | GET/POST | list / save validated graph versions |
| `/api/media/graphs/validate` | POST | validate graph JSON without saving |
| `/api/media/graphs/:id` | GET | graph record with full JSON |
| `/api/media/generate` | POST | submit validated graph to ComfyUI `{ graphId }` |
| `/api/media/jobs` | GET | generation job list |
| `/api/media/jobs/:id` | GET | job detail |
| `/api/media/jobs/:id/collect` | POST | poll server, import finished outputs as provenance-linked assets |
| `/api/media/comfyui/status` | GET | server ping + queue depth |
| `/api/media/comfyui/nodes` | GET | node-type/checkpoint/LoRA inventory |

## Agent tools

Registered under the media engine (visible in the universal tool console):

- `media.import` — import a file into the registry.
- `media.list_assets` — query assets.
- `media.graph_validate` — validate workflow JSON.
- `media.graph_save` — save a validated version.
- `media.generate` — submit a validated graph (writes to the external server; approval-gated by the guard tier for external side effects).
- `media.job_status` / `media.collect` — job lifecycle.
- `media.comfyui_status` / `media.comfyui_inventory` — server introspection.

## Where things live

- `src/media/assets.js` — registry + metadata extraction.
- `src/media/comfyui.js` — loopback-first ComfyUI HTTP client.
- `src/media/engine.js` — graph validation/versioning + generation orchestration.
- `src/media/tools.js` — agent tool registrations.
- `web/components/media-hub.js` — the operator surface.
- `test/media.test.js`, `scripts/verify-media.mjs` — the proofs.
