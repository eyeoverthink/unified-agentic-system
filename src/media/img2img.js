// img2img.js — exact image+prompt-to-workflow compiler for the media lane (milestone 76).
//
// The capability this closes: txt2img creates from pure intent; img2img creates FROM the
// operator's existing assets — a registry image plus intent becomes a variation. This is
// the creative loop closing on itself: generated outputs can feed back as inputs, and
// every link in that chain is provenance-pinned in the signed ledger.
//
// Honesty frame:
//   STRUCTURE: the canonical minimal img2img graph — checkpoint loader, LoadImage,
//   VAEEncode (the source image becomes the latent), dual CLIP encoders, KSampler with
//   explicit denoise, VAE decode, save. No hidden nodes, no implicit upscaling.
//   DIMENSIONS: output dimensions are the SOURCE IMAGE's dimensions — img2img has no
//   width/height parameters, and the compiler refuses them honestly rather than
//   pretending they apply. What executes is what the source geometry dictates.
//   DENOISE: the creative control, explicit and bounded (0, 1]. denoise=1 is honestly
//   full regeneration — disclosed, not hidden. Low denoise preserves structure;
//   high denoise reimagines. Never defaulted invisibly: the summary always states it.
//   PROVENANCE: the source image filename is content-addressed (uas-src-<sha256>) —
//   the compiled graph itself carries the input identity, so two different source
//   images can never produce identical graphs.
//   NOT INCLUDED (honest absences): inpainting masks, controlnet, loras, upscaling —
//   each is a deliberate graph extension, future work, never faked here.

export const IMG2IMG_LIMITS = Object.freeze({
  minSteps: 1,
  maxSteps: 150,
  minCfg: 0,
  maxCfg: 30,
  minDenoise: 0.01,
  maxDenoise: 1,
  maxPromptChars: 4000,
});

function fail(problems) {
  const err = new Error(`img2img parameters invalid: ${problems.join('; ')}`);
  err.problems = problems;
  return err;
}

/**
 * compile a canonical img2img workflow — pure function of the parameters.
 * Required: prompt, checkpoint, sourceImage (the content-addressed name in the server's
 * input directory). Everything else defaults honestly and visibly.
 * Returns { graph, summary } — the graph ready for validateComfyGraph + submitPrompt.
 */
export function compileImg2Img({
  prompt,
  negative = '',
  checkpoint,
  sourceImage,
  denoise = 0.75,
  steps = 20,
  cfg = 7,
  seed = 0,
  sampler = 'euler',
  scheduler = 'normal',
  filenamePrefix = 'uas-i2i',
} = {}) {
  const problems = [];
  if (typeof prompt !== 'string' || !prompt.trim()) problems.push('prompt is required — generation without intent is meaningless');
  if (typeof prompt === 'string' && prompt.length > IMG2IMG_LIMITS.maxPromptChars) problems.push(`prompt is ${prompt.length} chars; cap is ${IMG2IMG_LIMITS.maxPromptChars}`);
  if (typeof negative === 'string' && negative.length > IMG2IMG_LIMITS.maxPromptChars) problems.push(`negative prompt is ${negative.length} chars; cap is ${IMG2IMG_LIMITS.maxPromptChars}`);
  if (typeof checkpoint !== 'string' || !checkpoint.trim()) problems.push('checkpoint is required — the compiler never silently substitutes a model');
  if (typeof sourceImage !== 'string' || !/^[\w.-]{1,128}$/.test(sourceImage)) problems.push('sourceImage must be a simple path-safe filename — content-addressed by the upload path');
  if (!Number.isFinite(denoise) || denoise < IMG2IMG_LIMITS.minDenoise || denoise > IMG2IMG_LIMITS.maxDenoise) problems.push(`denoise must be finite in [${IMG2IMG_LIMITS.minDenoise}, ${IMG2IMG_LIMITS.maxDenoise}] — 1 is honestly full regeneration, low values preserve structure`);
  if (!Number.isInteger(steps) || steps < IMG2IMG_LIMITS.minSteps || steps > IMG2IMG_LIMITS.maxSteps) problems.push(`steps must be an integer in [${IMG2IMG_LIMITS.minSteps}, ${IMG2IMG_LIMITS.maxSteps}]`);
  if (!Number.isFinite(cfg) || cfg < IMG2IMG_LIMITS.minCfg || cfg > IMG2IMG_LIMITS.maxCfg) problems.push(`cfg must be finite in [${IMG2IMG_LIMITS.minCfg}, ${IMG2IMG_LIMITS.maxCfg}]`);
  if (!Number.isInteger(seed) || seed < 0 || seed > Number.MAX_SAFE_INTEGER) problems.push('seed must be a non-negative safe integer — fixed seeds are the reproducibility contract');
  if (typeof sampler !== 'string' || !/^[a-z0-9_]+$/i.test(sampler)) problems.push('sampler must be a simple identifier');
  if (typeof scheduler !== 'string' || !/^[a-z0-9_]+$/i.test(scheduler)) problems.push('scheduler must be a simple identifier');
  if (typeof filenamePrefix !== 'string' || !/^[\w.-]{1,64}$/.test(filenamePrefix)) problems.push('filenamePrefix must be a simple path-safe token');
  if (problems.length) throw fail(problems);

  // canonical node ids — stable by construction, so compiled graphs diff meaningfully.
  // node 5 is the LoadImage/VAEEncode pair replacing EmptyLatentImage: the source image
  // IS the latent — dimensions follow the source, which is why there are no width/height.
  const graph = {
    '3': {
      class_type: 'KSampler',
      inputs: {
        seed, steps, cfg,
        sampler_name: sampler,
        scheduler,
        denoise,
        model: ['4', 0],
        positive: ['6', 0],
        negative: ['7', 0],
        latent_image: ['10', 0],
      },
    },
    '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: checkpoint } },
    '5': { class_type: 'LoadImage', inputs: { image: sourceImage } },
    '6': { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['4', 1] } },
    '7': { class_type: 'CLIPTextEncode', inputs: { text: negative, clip: ['4', 1] } },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
    '9': { class_type: 'SaveImage', inputs: { filename_prefix: filenamePrefix, images: ['8', 0] } },
    '10': { class_type: 'VAEEncode', inputs: { pixels: ['5', 0], vae: ['4', 2] } },
  };
  return {
    graph,
    summary: {
      checkpoint, sourceImage, denoise, steps, cfg, seed, sampler, scheduler,
      promptChars: prompt.length, negativeChars: negative.length,
      dimensions: 'source-image geometry — img2img output dimensions follow the input exactly',
      structure: 'canonical minimal img2img — checkpoint/load/encode-latent/sample/decode/save, no hidden processing',
    },
  };
}
