// Tool registrations for the media creation hub.
export function registerMediaTools(registry, { assets, media, comfyui }) {
  if (!registry) return;

  if (assets) {
    registry.register({
      name: 'media_assets',
      category: 'media',
      description: 'List hashed media assets (image/audio/video/model3d/document) with provenance and dimensions.',
      params: { type: 'object', properties: { kind: { type: 'string' }, limit: { type: 'integer' } } },
      run: ({ kind = null, limit = 40 } = {}) => ({ assets: assets.list({ kind, limit }), stats: assets.stats() }),
    });

    registry.register({
      name: 'media_import',
      category: 'media',
      risk: 'approval',
      description: 'Import a file from disk into the hashed media registry. Assets are data — never executed.',
      params: {
        type: 'object',
        required: ['path'],
        properties: { path: { type: 'string', minLength: 2 }, title: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } },
      },
      run: ({ path: p, title, tags = [] }, ctx) => assets.importFile(p, { title, tags, actor: ctx.agentId || 'operator' }),
    });
  }

  if (media) {
    registry.register({
      name: 'media_graphs',
      category: 'media',
      description: 'List versioned media workflow graphs with validation status.',
      params: { type: 'object', properties: { limit: { type: 'integer' } } },
      run: ({ limit = 40 } = {}) => media.listGraphs({ limit }),
    });

    registry.register({
      name: 'media_graph_save',
      category: 'media',
      description: 'Save a ComfyUI API-format workflow graph with structural validation. Versioned; parent linkage keeps lineage.',
      params: {
        type: 'object',
        required: ['name', 'graph'],
        properties: {
          name: { type: 'string', minLength: 2 },
          graph: { type: 'object', description: 'ComfyUI API-format workflow object (node ids -> class_type/inputs).' },
          parentId: { type: 'string' },
          notes: { type: 'string' },
        },
      },
      run: ({ name, graph, parentId = null, notes = '' }, ctx) => media.saveGraph({ name, graph, parentId, notes, actor: ctx.agentId || 'operator' }),
    });

    registry.register({
      name: 'media_graph_validate',
      category: 'media',
      description: 'Structurally validate a ComfyUI workflow graph without saving or executing it.',
      params: { type: 'object', required: ['graph'], properties: { graph: { type: 'object' } } },
      run: ({ graph }) => media.validateGraphSource(graph),
    });

    registry.register({
      name: 'media_generate',
      category: 'media',
      risk: 'approval',
      timeoutMs: 60000,
      description: 'Submit a validated workflow to the configured ComfyUI server. Execution belongs to that owner-configured server.',
      params: {
        type: 'object',
        properties: {
          graphId: { type: 'string', description: 'Saved graph id; alternatively pass graph.' },
          graph: { type: 'object' },
        },
      },
      run: async ({ graphId = null, graph = null }, ctx) => {
        if (!graphId && !graph) throw new Error('graphId or graph required');
        const out = await media.generate({ graphId, graph, actor: ctx.agentId || 'operator' });
        return { job: out.job, validation: out.validation };
      },
    });

    registry.register({
      name: 'media_generate_image',
      category: 'media',
      risk: 'approval',
      timeoutMs: 60000,
      description: 'Generate an image from a text prompt — compiles the canonical txt2img workflow exactly (pure function of the parameters, byte-reproducible), verifies checkpoint/sampler against the server inventory honestly (never substitutes), saves the graph version, submits. Pixels are deterministic given a fixed seed — measured byte-identical. inpainting/lora/upscaling honestly absent; variations of existing images belong to media_generate_img2img.',
      params: {
        type: 'object',
        required: ['prompt', 'checkpoint'],
        properties: {
          prompt: { type: 'string', minLength: 1, description: 'what to create — generation intent' },
          negative: { type: 'string', description: 'negative prompt — what to avoid' },
          checkpoint: { type: 'string', description: 'model file — inventory names come from comfyui_nodes; never substituted silently' },
          width: { type: 'integer', description: 'multiple of 8, 64-2048 — latent geometry constraint' },
          height: { type: 'integer', description: 'multiple of 8, 64-2048' },
          steps: { type: 'integer', description: '1-150' },
          cfg: { type: 'number', description: '0-30' },
          seed: { type: 'integer', description: 'fixed seeds are the reproducibility contract — same seed same pixels' },
          sampler: { type: 'string' },
          scheduler: { type: 'string' },
        },
      },
      run: async (params, ctx) => {
        const out = await media.generateImage({ ...params, actor: ctx.agentId || 'operator' });
        return { job: out.job, compiled: out.compiled, inventory: out.inventory, graphId: out.graphId };
      },
    });

    registry.register({
      name: 'media_generate_inpaint',
      category: 'media',
      risk: 'approval',
      timeoutMs: 60000,
      description: 'Regenerate a SELECTED REGION of a registry image — masked inpainting: transparent pixels in the mask regenerate, opaque pixels preserve (implementation-exact alpha semantics). Completes the image primitive trio: txt2img creates, img2img varies, inpaint repairs/replaces. Zero specialist weights — works with any checkpoint in the server inventory. MASK HONESTY: the mask must be a rgba png matching source dimensions exactly (silent rescaling refused; alpha-less masks regenerate NOTHING server-side — implementation truth — and are refused before upload); outputs re-render through the VAE so unmasked regions are lossy server-side — the IDE composites outside-mask pixels byte-exact from the source by default and registers the raw render as a separate artifact; the boundary is a hard seam, disclosed. Byte-identical source/mask refused. Provenance chains source+mask+job+graph.',
      params: {
        type: 'object',
        required: ['assetId', 'maskAssetId', 'prompt', 'checkpoint'],
        properties: {
          assetId: { type: 'string', minLength: 1, description: 'registry image asset id — the image to repair/replace a region of' },
          maskAssetId: { type: 'string', minLength: 1, description: 'registry image asset id — the mask: transparent alpha = regenerate, opaque = preserve, dimensions must match source exactly' },
          prompt: { type: 'string', minLength: 1, description: 'what the masked region should become' },
          negative: { type: 'string', description: 'negative prompt — what to avoid' },
          checkpoint: { type: 'string', description: 'model file — inventory names come from comfyui_nodes; never substituted silently' },
          noiseMask: { type: 'boolean', description: 'confine sampling noise to the masked region (default true — the implementation default, intent-preserving)' },
          denoise: { type: 'number', description: '(0, 1], default 1 — inpainting at less than full denoise is usually unintended' },
          steps: { type: 'integer', description: '1-150' },
          cfg: { type: 'number', description: '0-30' },
          seed: { type: 'integer', description: 'fixed seeds are the reproducibility contract' },
          sampler: { type: 'string' },
          scheduler: { type: 'string' },
        },
      },
      run: async (params, ctx) => {
        const out = await media.generateInpaint({ ...params, actor: ctx.agentId || 'operator' });
        return { job: out.job, compiled: out.compiled, inventory: out.inventory, graphId: out.graphId, sourceUploadedAs: out.sourceUploadedAs, maskUploadedAs: out.maskUploadedAs };
      },
    });

    registry.register({
      name: 'media_generate_img2img',
      category: 'media',
      risk: 'approval',
      timeoutMs: 60000,
      description: 'Generate a variation of an existing registry image — the asset bytes upload content-addressed, compile into the canonical img2img workflow exactly (pure function, byte-reproducible), inventory-verified honestly. Output dimensions follow the source image exactly — there are no width/height parameters, honestly. denoise is the creative control: low preserves structure, high reimagines, 1 is full regeneration. Provenance chains input asset -> graph -> job -> output asset. inpainting/lora/upscaling honestly absent.',
      params: {
        type: 'object',
        required: ['assetId', 'prompt', 'checkpoint'],
        properties: {
          assetId: { type: 'string', description: 'registry asset id — png/jpeg/webp images only, integrity-verified on read' },
          prompt: { type: 'string', minLength: 1, description: 'what the variation should become — generation intent' },
          negative: { type: 'string', description: 'negative prompt — what to avoid' },
          checkpoint: { type: 'string', description: 'model file — inventory names come from comfyui_nodes; never substituted silently' },
          denoise: { type: 'number', description: '0.01-1.0 — low preserves source structure, high reimagines; default 0.75' },
          steps: { type: 'integer', description: '1-150' },
          cfg: { type: 'number', description: '0-30' },
          seed: { type: 'integer', description: 'fixed seeds are the reproducibility contract — same seed same pixels' },
          sampler: { type: 'string' },
          scheduler: { type: 'string' },
        },
      },
      run: async (params, ctx) => {
        const out = await media.generateImg2Img({ ...params, actor: ctx.agentId || 'operator' });
        return { job: out.job, compiled: out.compiled, inventory: out.inventory, graphId: out.graphId, sourceAssetId: out.sourceAssetId, uploadedAs: out.uploadedAs };
      },
    });

    registry.register({
      name: 'media_generate_music',
      category: 'media',
      risk: 'approval',
      timeoutMs: 60000,
      description: 'Generate music from style tags plus optional lyrics — compiles the canonical ACE-Step 1.5 workflow exactly (dual qwen encoder, aura-flow sampling, zeroed negative; pure function, byte-reproducible), inventory-verified against the server honestly. Output is lossless FLAC with sample-exact duration; fixed seed reproduces byte-identical audio — measured live. Generation time scales with duration honestly (10s of audio ≈ tens of seconds warm, minutes cold). cover/repaint/reference-audio honestly absent.',
      params: {
        type: 'object',
        required: ['tags'],
        properties: {
          tags: { type: 'string', minLength: 1, description: 'style description — genre, instruments, mood; the music intent' },
          lyrics: { type: 'string', description: 'optional lyrics with [Verse]/[Chorus] structure markers; empty means instrumental-leaning' },
          unet: { type: 'string', description: 'diffusion model — default acestep_v1.5_turbo.safetensors, inventory-verified' },
          clip1: { type: 'string', description: 'dual encoder first clip — default qwen_0.6b_ace15.safetensors' },
          clip2: { type: 'string', description: 'dual encoder second clip (LM planner) — default qwen_1.7b_ace15.safetensors' },
          vae: { type: 'string', description: 'default ace_1.5_vae.safetensors' },
          seconds: { type: 'number', description: 'duration 1-600 — generation time scales with this, honestly' },
          bpm: { type: 'integer', description: '10-300' },
          keyscale: { type: 'string', description: "musical key — 'C major', 'E minor', …" },
          timesignature: { type: 'string', description: '2, 3, 4, or 6' },
          language: { type: 'string', description: 'lyrics language code — en, zh, ja, …' },
          seed: { type: 'integer', description: 'fixed seeds are the reproducibility contract — same seed byte-identical audio' },
          steps: { type: 'integer', description: '1-64 — turbo is distilled for few steps, default 8' },
        },
      },
      run: async (params, ctx) => {
        const out = await media.generateMusic({ ...params, actor: ctx.agentId || 'operator' });
        return { job: out.job, compiled: out.compiled, inventory: out.inventory, graphId: out.graphId };
      },
    });

    registry.register({
      name: 'media_generate_video',
      category: 'media',
      risk: 'approval',
      timeoutMs: 60000,
      description: 'Generate video from a text prompt — compiles the canonical wan2.2 ti2v workflow exactly (umt5/wan encoder, SD3-shifted sampling, temporal VAE; pure function, byte-reproducible), inventory-verified against the server honestly. COST IS HONEST: minutes-scale even warm on this hardware — the most expensive generation class. Dimensions must be multiples of 32, frames 4n+1 — the temporal VAE constraints exactly. OPTIONAL AUDIO MUXING: pass audioAssetId (registry audio asset — flac/mp3/wav/ogg/m4a, e.g. txt2music output) to fuse the music and video lanes into a music video; duration honesty — the video track stays frames/fps exactly, longer audio is cut at the container boundary, ffmpeg muxing semantics disclosed. controlnet variants honestly absent.',
      params: {
        type: 'object',
        required: ['prompt'],
        properties: {
          prompt: { type: 'string', minLength: 1, description: 'what should move — the video intent' },
          negative: { type: 'string', description: 'negative prompt — video architectures use negative conditioning, unlike music' },
          unet: { type: 'string', description: 'diffusion model — default wan2.2_ti2v_5B_fp16.safetensors, inventory-verified' },
          clip: { type: 'string', description: 'default umt5_xxl_fp8_e4m3fn_scaled.safetensors' },
          vae: { type: 'string', description: 'default wan2.2_vae.safetensors' },
          width: { type: 'integer', description: 'multiple of 32, 32-1280 — temporal VAE geometry' },
          height: { type: 'integer', description: 'multiple of 32' },
          frames: { type: 'integer', description: '4n+1, 5-121 — duration is frames/fps honestly' },
          fps: { type: 'number', description: '1-60' },
          steps: { type: 'integer', description: '1-40, template canonical 20' },
          cfg: { type: 'number', description: 'template canonical 5' },
          seed: { type: 'integer', description: 'fixed seeds are the reproducibility contract' },
          audioAssetId: { type: 'string', description: 'optional registry audio asset id — muxed into the video container; music-video fusion' },
        },
      },
      run: async (params, ctx) => {
        const out = await media.generateVideo({ ...params, actor: ctx.agentId || 'operator' });
        return { job: out.job, compiled: out.compiled, inventory: out.inventory, graphId: out.graphId, ...(out.audioUploadedAs ? { audioUploadedAs: out.audioUploadedAs } : {}) };
      },
    });

    registry.register({
      name: 'media_generate_img2video',
      category: 'media',
      risk: 'approval',
      timeoutMs: 60000,
      description: 'Animate a registry image into video — the creative chain closing: text became pixels became movement. Source bytes are integrity-verified, uploaded content-addressed exactly as img2img, compiled into the canonical wan2.2 graph with start_image honestly connected. DIMENSION HONESTY: the server scales the start image into the latent geometry — output dimensions are the compiled width/height, NOT the source dimensions; disclosed, never hidden. Same honest cost as txt2video: minutes-scale even warm. Dimensions multiples of 32, frames 4n+1. OPTIONAL AUDIO MUXING: pass audioAssetId to fuse a soundtrack into the container.',
      params: {
        type: 'object',
        required: ['assetId', 'prompt'],
        properties: {
          assetId: { type: 'string', minLength: 1, description: 'registry image asset id — png/jpeg/webp only, integrity-verified before upload' },
          prompt: { type: 'string', minLength: 1, description: 'the motion intent — what should move and how' },
          negative: { type: 'string', description: 'negative prompt — video architectures use negative conditioning' },
          width: { type: 'integer', description: 'multiple of 32 — the output latent geometry, not the source dimensions' },
          height: { type: 'integer', description: 'multiple of 32' },
          frames: { type: 'integer', description: '4n+1, 5-121' },
          fps: { type: 'number', description: '1-60' },
          steps: { type: 'integer' },
          cfg: { type: 'number' },
          seed: { type: 'integer', description: 'fixed seeds are the reproducibility contract' },
          audioAssetId: { type: 'string', description: 'optional registry audio asset id — muxed into the video container' },
        },
      },
      run: async (params, ctx) => {
        const out = await media.generateImg2Video({ ...params, actor: ctx.agentId || 'operator' });
        return { job: out.job, compiled: out.compiled, inventory: out.inventory, graphId: out.graphId, uploadedAs: out.uploadedAs, ...(out.audioUploadedAs ? { audioUploadedAs: out.audioUploadedAs } : {}) };
      },
    });

    registry.register({
      name: 'media_generate_flf_video',
      category: 'media',
      risk: 'approval',
      timeoutMs: 60000,
      description: 'Compose DIRECTED motion between two registry images — first-last-frame video: the operator composes both keyframes, the model interpolates the path. Compiled into the canonical wan2.2 fun-inpaint workflow (WanFunInpaintToVideo pass-through conditioning, shift 8, cfg 6 — oracle-verified against implementation and inventory). MOTION HONESTY: the in-between path is hallucinated — no physics, no plausibility guarantee; close keyframes interpolate, distant ones morph. Byte-identical keyframes are REFUSED (static video is silence, not motion). Dimensions multiples of 16 (the fun node own step, not ti2v 32), frames 4n+1. Server scales keyframes into latent geometry — output is the compiled width/height. Clip-vision enhancement honestly absent (no weights on server). Same honest cost: minutes-scale. OPTIONAL AUDIO MUXING via audioAssetId.',
      params: {
        type: 'object',
        required: ['startAssetId', 'endAssetId', 'prompt'],
        properties: {
          startAssetId: { type: 'string', minLength: 1, description: 'registry image asset id for the FIRST frame — png/jpeg/webp only' },
          endAssetId: { type: 'string', minLength: 1, description: 'registry image asset id for the LAST frame — byte-distinct from start or refused' },
          prompt: { type: 'string', minLength: 1, description: 'the motion intent — how the interpolation should move' },
          negative: { type: 'string', description: 'negative prompt — video architectures use negative conditioning' },
          width: { type: 'integer', description: 'multiple of 16 — the output latent geometry, not the source dimensions' },
          height: { type: 'integer', description: 'multiple of 16' },
          frames: { type: 'integer', description: '4n+1, 5-121' },
          fps: { type: 'number', description: '1-60' },
          steps: { type: 'integer' },
          cfg: { type: 'number' },
          seed: { type: 'integer', description: 'fixed seeds are the reproducibility contract' },
          audioAssetId: { type: 'string', description: 'optional registry audio asset id — muxed into the video container' },
        },
      },
      run: async (params, ctx) => {
        const out = await media.generateFlfVideo({ ...params, actor: ctx.agentId || 'operator' });
        return { job: out.job, compiled: out.compiled, inventory: out.inventory, graphId: out.graphId, startUploadedAs: out.startUploadedAs, endUploadedAs: out.endUploadedAs, ...(out.audioUploadedAs ? { audioUploadedAs: out.audioUploadedAs } : {}) };
      },
    });

    registry.register({
      name: 'media_generate_model3d',
      category: 'media',
      risk: 'approval',
      timeoutMs: 60000,
      description: 'Generate a 3D model (GLB mesh) from a registry image — the deepest creative chain link: intent becomes printable, measurable geometry. Compiles the canonical hunyuan3d v2 workflow exactly (bundled checkpoint model+clipvision+vae, vision-encode conditioning, aura-flow sampling, voxel decode, surface net). STRUCTURAL HONESTY: conditioning is visual only — there is NO text prompt input in this architecture; compose txt2img first for text-to-3D. GEOMETRY ONLY — upstream does not yet support texture/material generation. COST: the heaviest generation class on this machine. Output parses dependency-free (vertex/triangle counts, bounds) and converts to STL deterministically for the fabrication lane.',
      params: {
        type: 'object',
        required: ['assetId'],
        properties: {
          assetId: { type: 'string', minLength: 1, description: 'registry image asset id — png/jpeg/webp only, integrity-verified before upload' },
          checkpoint: { type: 'string', description: 'default hunyuan3d-dit-v2_fp16.safetensors — bundled model+clipvision+vae, inventory-verified' },
          resolution: { type: 'integer', description: 'latent grid density 256-4096, template default 3072 — drives cost directly' },
          octreeResolution: { type: 'integer', description: 'voxel decode density 64-384, canonical 256' },
          steps: { type: 'integer', description: '1-50, template canonical 20' },
          cfg: { type: 'number', description: 'canonical 8' },
          seed: { type: 'integer', description: 'fixed seeds are the reproducibility contract' },
          threshold: { type: 'number', description: 'surface net isolevel [-1,1], canonical 0.6' },
        },
      },
      run: async (params, ctx) => {
        const out = await media.generateModel3D({ ...params, actor: ctx.agentId || 'operator' });
        return { job: out.job, compiled: out.compiled, inventory: out.inventory, graphId: out.graphId, uploadedAs: out.uploadedAs };
      },
    });

    registry.register({
      name: 'media_job',
      category: 'media',
      timeoutMs: 120000,
      description: 'Refresh a generation job and collect finished outputs as provenance-linked assets.',
      params: { type: 'object', required: ['jobId'], properties: { jobId: { type: 'string' } } },
      run: async ({ jobId }, ctx) => media.collect(jobId, { actor: ctx.agentId || 'operator' }),
    });

    registry.register({
      name: 'comfyui_status',
      category: 'media',
      timeoutMs: 20000,
      description: 'Check connectivity to the configured ComfyUI server, queue depth, and recent jobs.',
      params: { type: 'object', properties: {} },
      run: () => media.status(),
    });

    registry.register({
      name: 'comfyui_nodes',
      category: 'media',
      timeoutMs: 45000,
      description: 'Inventory the ComfyUI server node types and installed checkpoints/loras/VAEs.',
      params: { type: 'object', properties: {} },
      run: () => media.nodeInventory(),
    });
  }
}
