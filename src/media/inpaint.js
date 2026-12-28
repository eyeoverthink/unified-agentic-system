// inpaint.js — exact masked-regeneration workflow compiler for the media lane (milestone 84).
//
// The capability this closes: txt2img creates from intent, img2img varies an asset —
// inpainting regenerates a SELECTED REGION of an asset while the rest stays the operator's
// own pixels. The classical image primitive trio completes: create, vary, repair/replace.
// Zero new weights — InpaintModelConditioning works with any checkpoint already on the
// server (implementation-verified: it conditions with the mask-encoded latent, never a
// specialist inpaint checkpoint).
//
// Honesty frame:
//   STRUCTURE: the canonical any-checkpoint inpaint graph — checkpoint loader, dual CLIP
//   encoders, LoadImage source, LoadImage mask, InpaintModelConditioning (pass-through
//   conditioned positive/negative/latent, exactly the flf-video shape at image scale),
//   KSampler at denoise 1, decode, save. Oracle-verified against the node implementation
//   in ComfyUI's own nodes.py, not against foreign-model templates.
//   MASK SEMANTICS implementation-exact: LoadImage's MASK output is 1 - alpha — TRANSPARENT
//   pixels in the mask image are the regenerated region, opaque pixels are preserved.
//   The mask must match the source dimensions exactly — refused otherwise, never rescaled
//   silently (the server would bilinear-interpolate a mismatch, and silent geometric drift
//   is exactly what this lane refuses everywhere else).
//   RE-RENDER TRUTH: the server decodes the WHOLE image through the VAE — even with
//   noise_mask, unmasked regions are lossy-recompressed, never byte-preserved server-side.
//   The IDE therefore composites by default: inside-mask pixels come from the generation,
//   outside-mask pixels are byte-exact from the source — the operator's stated intent
//   ("only this region") enforced exactly. The raw server render is registered as a
//   separate provenance-linked artifact; nothing is hidden.
//   SEAM HONESTY: the composited boundary is a hard seam at mask resolution. Feathered
//   masks (alpha gradients) blend proportionally; hard masks seam hard. Disclosed.
//   NOT INCLUDED (honest absences): brush-stroke mask painting UI (masks are registry
//   assets or composed programmatically — painting is future surface work), controlnet
//   inpaint variants, specialist inpaint checkpoints (they exist upstream; none are
//   downloaded and none are needed).

export const INPAINT_LIMITS = Object.freeze({
  minSteps: 1,
  maxSteps: 150,
  minCfg: 0,
  maxCfg: 30,
  maxPromptChars: 4000,
  minGrowMask: 0,
  maxGrowMask: 64,
});

function fail(problems) {
  const err = new Error(`inpaint parameters invalid: ${problems.join('; ')}`);
  err.problems = problems;
  return err;
}

/**
 * compile a canonical inpaint workflow — pure function of the parameters.
 * Required: prompt, checkpoint, sourceImage, maskImage (content-addressed names in the
 * server's input directory). noise_mask defaults true — sampling confined to the masked
 * region, the implementation's own default and the honest intent-preserving behavior.
 * Returns { graph, summary } — the graph ready for validateComfyGraph + submitPrompt.
 */
export function compileInpaint({
  prompt,
  negative = '',
  checkpoint,
  sourceImage,
  maskImage,
  noiseMask = true,
  denoise = 1,
  steps = 20,
  cfg = 7,
  seed = 0,
  sampler = 'euler',
  scheduler = 'normal',
  filenamePrefix = 'uas-inpaint',
} = {}) {
  const problems = [];
  if (typeof prompt !== 'string' || !prompt.trim()) problems.push('prompt is required — generation without intent is meaningless');
  if (typeof prompt === 'string' && prompt.length > INPAINT_LIMITS.maxPromptChars) problems.push(`prompt is ${prompt.length} chars; cap is ${INPAINT_LIMITS.maxPromptChars}`);
  if (typeof negative === 'string' && negative.length > INPAINT_LIMITS.maxPromptChars) problems.push(`negative prompt is ${negative.length} chars; cap is ${INPAINT_LIMITS.maxPromptChars}`);
  if (typeof checkpoint !== 'string' || !checkpoint.trim()) problems.push('checkpoint is required — the compiler never silently substitutes models');
  if (typeof checkpoint === 'string' && !/^[\w.-]{1,128}$/.test(checkpoint)) problems.push('checkpoint must be a simple path-safe model filename');
  if (typeof sourceImage !== 'string' || !/^[\w.-]{1,160}$/.test(sourceImage)) problems.push('sourceImage must be the content-addressed upload filename — the engine produces it, never the operator directly');
  if (typeof maskImage !== 'string' || !/^[\w.-]{1,160}$/.test(maskImage)) problems.push('maskImage must be the content-addressed upload filename — the engine produces it, never the operator directly');
  if (sourceImage && maskImage && sourceImage === maskImage) problems.push('source and mask are byte-identical — a mask is a separate composition, never the image itself');
  if (noiseMask != null && typeof noiseMask !== 'boolean') problems.push('noiseMask must be boolean — sampling confined to the mask or not, exactly');
  if (!Number.isFinite(denoise) || denoise <= 0 || denoise > 1) problems.push('denoise must be in (0, 1] — inpainting at less than full denoise preserves masked-region noise, usually unintended');
  if (!Number.isInteger(steps) || steps < INPAINT_LIMITS.minSteps || steps > INPAINT_LIMITS.maxSteps) problems.push(`steps must be an integer in [${INPAINT_LIMITS.minSteps}, ${INPAINT_LIMITS.maxSteps}]`);
  if (!Number.isFinite(cfg) || cfg < INPAINT_LIMITS.minCfg || cfg > INPAINT_LIMITS.maxCfg) problems.push(`cfg must be finite in [${INPAINT_LIMITS.minCfg}, ${INPAINT_LIMITS.maxCfg}]`);
  if (!Number.isInteger(seed) || seed < 0 || seed > Number.MAX_SAFE_INTEGER) problems.push('seed must be a non-negative safe integer — fixed seeds are the reproducibility contract');
  if (typeof sampler !== 'string' || !/^[a-z0-9_]+$/i.test(sampler)) problems.push('sampler must be a simple identifier');
  if (typeof scheduler !== 'string' || !/^[a-z0-9_]+$/i.test(scheduler)) problems.push('scheduler must be a simple identifier');
  if (typeof filenamePrefix !== 'string' || !/^[\w.-]{1,64}$/.test(filenamePrefix)) problems.push('filenamePrefix must be a simple path-safe token');
  if (problems.length) throw fail(problems);

  // canonical node ids — stable by construction. 4 is the source LoadImage, 5 the mask
  // LoadImage, 6 the conditioning pass-through — mirroring the flf-video family shape:
  // conditioning enters the masking node raw and leaves fused with the region constraint.
  const graph = {
    '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: checkpoint } },
    '2': { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['1', 1] } },
    '3': { class_type: 'CLIPTextEncode', inputs: { text: negative, clip: ['1', 1] } },
    '4': { class_type: 'LoadImage', inputs: { image: sourceImage } },
    '5': { class_type: 'LoadImage', inputs: { image: maskImage } },
    '6': {
      class_type: 'InpaintModelConditioning',
      inputs: {
        positive: ['2', 0], negative: ['3', 0], vae: ['1', 2],
        pixels: ['4', 0], mask: ['5', 1], noise_mask: noiseMask !== false,
      },
    },
    '7': {
      class_type: 'KSampler',
      inputs: {
        seed, steps, cfg,
        sampler_name: sampler, scheduler, denoise,
        model: ['1', 0], positive: ['6', 0], negative: ['6', 1], latent_image: ['6', 2],
      },
    },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['1', 2] } },
    '9': { class_type: 'SaveImage', inputs: { images: ['8', 0], filename_prefix: filenamePrefix } },
  };

  return {
    graph,
    summary: {
      checkpoint, steps, cfg, seed, sampler, scheduler, denoise,
      noiseMask: noiseMask !== false,
      sourceImage, maskImage,
      promptChars: prompt.length, negativeChars: negative.length,
      mode: 'inpaint',
      maskHonesty: 'transparent pixels in the mask are the regenerated region (mask = 1 - alpha, implementation-exact); opaque pixels are preserved — never inverted',
      rerenderHonesty: 'the server re-renders the whole image through the VAE — unmasked regions are lossy-recompressed server-side; the IDE composites outside-mask pixels byte-exact from the source by default and registers the raw render as a separate artifact',
      seamHonesty: 'the composite boundary is a hard seam at mask resolution — feathered masks blend, hard masks seam',
      dimensionHonesty: 'output dimensions follow the source image exactly — there are no width/height parameters, and the mask must match the source or the engine refuses',
      structure: 'canonical any-checkpoint inpaint — checkpoint/dual-encode/source/mask/pass-through-conditioning/sample/decode/save, oracle-verified against implementation',
    },
  };
}

/**
 * verify compile parameters against a live server's own inventory — never invent capabilities.
 * inpainting needs no specialist checkpoint — the refusal surface is checkpoint existence
 * and the InpaintModelConditioning node class.
 */
export function verifyInpaintAgainstInventory({ checkpoint }, objectInfo) {
  const problems = [];
  const ckpts = objectInfo?.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0];
  if (Array.isArray(ckpts) && ckpts.length && !ckpts.includes(checkpoint)) {
    problems.push(`checkpoint '${checkpoint}' not in server inventory (${ckpts.length} available) — no substitution made, honestly refused`);
  }
  if (!('InpaintModelConditioning' in (objectInfo || {}))) {
    problems.push('server lacks node class InpaintModelConditioning — masked regeneration cannot execute without it, honestly refused');
  }
  return { ok: problems.length === 0, problems };
}
