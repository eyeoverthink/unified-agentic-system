// txt2img.js — exact prompt-to-workflow compiler for the media lane (milestone 75).
//
// The capability this closes: operators and agents had to hand-craft comfyui-api JSON —
// raw node graphs with manual link wiring — to generate anything. The compiler makes
// generation INTENT-first: a prompt plus honest parameters becomes a validated workflow
// deterministically. The graph is a pure function of the parameters: same inputs produce
// byte-identical JSON, so the compiled workflow itself is reproducible and hashable.
//
// Honesty frame:
//   STRUCTURE: the canonical minimal txt2img graph — checkpoint loader, dual CLIP encoders,
//   empty latent, KSampler, VAE decode, save. No hidden nodes, no implicit upscaling,
//   no silent quality fixes. What you compile is exactly what executes.
//   PARAMETERS: validated honestly — dimensions bounded to multiple-of-8 latent geometry
//   (ComfyUI's own constraint), steps/cfg/seed range-checked, sampler/scheduler validated
//   against the server's own inventory when available (never invented).
//   CHECKPOINT: the caller names the model — the compiler never silently substitutes.
//   Unknown checkpoints fail at submission with the server's own error, surfaced exactly.
//   NOT INCLUDED (honest absences): inpainting, controlnet, loras, upscaling —
//   each is a deliberate graph extension, future work, never faked here.
//   img2img lives in its own exact compiler (img2img.js, milestone 76) — the source-image
//   latent changes the canonical structure enough to deserve its own pure function.

export const TXT2IMG_LIMITS = Object.freeze({
  minDim: 64,
  maxDim: 2048,
  minSteps: 1,
  maxSteps: 150,
  minCfg: 0,
  maxCfg: 30,
  maxPromptChars: 4000,
});

function fail(problems) {
  const err = new Error(`txt2img parameters invalid: ${problems.join('; ')}`);
  err.problems = problems;
  return err;
}

/**
 * compile a canonical txt2img workflow — pure function of the parameters.
 * Required: prompt, checkpoint. Everything else defaults honestly and visibly.
 * Returns { graph, summary } — the graph ready for validateComfyGraph + submitPrompt.
 */
export function compileTxt2Img({
  prompt,
  negative = '',
  checkpoint,
  width = 512,
  height = 512,
  steps = 20,
  cfg = 7,
  seed = 0,
  sampler = 'euler',
  scheduler = 'normal',
  filenamePrefix = 'uas',
} = {}) {
  const problems = [];
  if (typeof prompt !== 'string' || !prompt.trim()) problems.push('prompt is required — generation without intent is meaningless');
  if (typeof prompt === 'string' && prompt.length > TXT2IMG_LIMITS.maxPromptChars) problems.push(`prompt is ${prompt.length} chars; cap is ${TXT2IMG_LIMITS.maxPromptChars}`);
  if (typeof negative === 'string' && negative.length > TXT2IMG_LIMITS.maxPromptChars) problems.push(`negative prompt is ${negative.length} chars; cap is ${TXT2IMG_LIMITS.maxPromptChars}`);
  if (typeof checkpoint !== 'string' || !checkpoint.trim()) problems.push('checkpoint is required — the compiler never silently substitutes a model');
  for (const [name, v] of [['width', width], ['height', height]]) {
    if (!Number.isInteger(v) || v < TXT2IMG_LIMITS.minDim || v > TXT2IMG_LIMITS.maxDim) problems.push(`${name} must be an integer in [${TXT2IMG_LIMITS.minDim}, ${TXT2IMG_LIMITS.maxDim}]`);
    else if (v % 8 !== 0) problems.push(`${name} must be a multiple of 8 — latent geometry constraint, not arbitrary`);
  }
  if (!Number.isInteger(steps) || steps < TXT2IMG_LIMITS.minSteps || steps > TXT2IMG_LIMITS.maxSteps) problems.push(`steps must be an integer in [${TXT2IMG_LIMITS.minSteps}, ${TXT2IMG_LIMITS.maxSteps}]`);
  if (!Number.isFinite(cfg) || cfg < TXT2IMG_LIMITS.minCfg || cfg > TXT2IMG_LIMITS.maxCfg) problems.push(`cfg must be finite in [${TXT2IMG_LIMITS.minCfg}, ${TXT2IMG_LIMITS.maxCfg}]`);
  if (!Number.isInteger(seed) || seed < 0 || seed > Number.MAX_SAFE_INTEGER) problems.push('seed must be a non-negative safe integer — fixed seeds are the reproducibility contract');
  if (typeof sampler !== 'string' || !/^[a-z0-9_]+$/i.test(sampler)) problems.push('sampler must be a simple identifier');
  if (typeof scheduler !== 'string' || !/^[a-z0-9_]+$/i.test(scheduler)) problems.push('scheduler must be a simple identifier');
  if (typeof filenamePrefix !== 'string' || !/^[\w.-]{1,64}$/.test(filenamePrefix)) problems.push('filenamePrefix must be a simple path-safe token');
  if (problems.length) throw fail(problems);

  // canonical node ids — stable by construction, so compiled graphs diff meaningfully
  const graph = {
    '3': {
      class_type: 'KSampler',
      inputs: {
        seed, steps, cfg,
        sampler_name: sampler,
        scheduler,
        denoise: 1,
        model: ['4', 0],
        positive: ['6', 0],
        negative: ['7', 0],
        latent_image: ['5', 0],
      },
    },
    '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: checkpoint } },
    '5': { class_type: 'EmptyLatentImage', inputs: { width, height, batch_size: 1 } },
    '6': { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['4', 1] } },
    '7': { class_type: 'CLIPTextEncode', inputs: { text: negative, clip: ['4', 1] } },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
    '9': { class_type: 'SaveImage', inputs: { filename_prefix: filenamePrefix, images: ['8', 0] } },
  };
  return {
    graph,
    summary: {
      checkpoint, width, height, steps, cfg, seed, sampler, scheduler,
      promptChars: prompt.length, negativeChars: negative.length,
      structure: 'canonical minimal txt2img — checkpoint/encode/latent/sample/decode/save, no hidden processing',
    },
  };
}

/**
 * verify compile parameters against a live server's own inventory — never invent capabilities.
 * objectInfo is the server's /object_info response; returns { ok, problems } — advisory,
 * because the server is the final authority and its error surfaces honestly at submit time.
 */
export function verifyAgainstInventory({ sampler, scheduler, checkpoint }, objectInfo) {
  const problems = [];
  const ks = objectInfo?.KSampler?.input?.required;
  if (ks) {
    const samplers = ks.sampler_name?.[0];
    const schedulers = ks.scheduler?.[0];
    if (Array.isArray(samplers) && !samplers.includes(sampler)) problems.push(`sampler '${sampler}' not in server inventory (${samplers.length} available)`);
    if (Array.isArray(schedulers) && !schedulers.includes(scheduler)) problems.push(`scheduler '${scheduler}' not in server inventory`);
  }
  const ckpts = objectInfo?.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0];
  if (Array.isArray(ckpts) && ckpts.length && !ckpts.includes(checkpoint)) {
    problems.push(`checkpoint '${checkpoint}' not in server inventory (${ckpts.length} available) — no substitution made, honestly refused`);
  }
  return { ok: problems.length === 0, problems };
}
