// txt2video.js — exact prompt-to-video-workflow compiler for the media lane (milestone 78).
//
// The capability this closes: the IDE edits video exactly (timeline lane) but could not CREATE
// video from intent. wan2.2 ti2v on the operator's own ComfyUI server closes that: a prompt
// becomes moving pixels. The compiled graph is a pure function of the parameters — byte-
// reproducible, hashable, inventory-verified against the server's own models.
//
// The canonical structure is derived from the official ComfyUI wan2.2 ti2v template
// (Comfy-Org/workflow_templates) and oracle-verified against the live server:
//   * umt5xxl text encoder loaded as type 'wan' — dual encoder both positive and negative
//     (video architectures USE negative conditioning, unlike ace-step).
//   * ModelSamplingSD3 shift 8 between unet and sampler — canonical, not a choice.
//   * Wan22ImageToVideoLatent creates the video latent; start_image is OPTIONAL — its absence
//     is the honest text-to-video path, its presence the image-to-video path (future work).
//   * uni_pc/simple/20-steps cfg 5 are the template canonicals; steps exposed honestly.
//   * frames decode through the temporal VAE into images; CreateVideo packs them at fps;
//     SaveVideo writes the container.
//
// Honesty frame:
//   COST: video diffusion is the most expensive generation class on this hardware —
//   minutes to tens of minutes even for small clips on the 6GB GPU. The compiler discloses
//   this everywhere; the caps exist because of hardware truth, not arbitrary limits.
//   GEOMETRY: width/height must be multiples of 32 (the node's own step), length multiple
//   of 4 plus 1 (temporal VAE structure) — validated exactly as the server validates.
//   DETERMINISM: fixed seed reproduces — video diffusion is deterministic given seed+graph
//   on the same server, same contract as images.
//   NOT INCLUDED (honest absences): image-to-video start frames, first-last-frame control,
//   controlnet/inpaint video variants, audio tracks on output — each deliberate future
//   graph work, never faked here.

export const TXT2VIDEO_LIMITS = Object.freeze({
  minDim: 32,
  maxDim: 1280,
  minFrames: 5,
  maxFrames: 121,
  minSteps: 1,
  maxSteps: 40,
  minCfg: 0,
  maxCfg: 30,
  minFps: 1,
  maxFps: 60,
  maxPromptChars: 4000,
});

function fail(problems) {
  const err = new Error(`txt2video parameters invalid: ${problems.join('; ')}`);
  err.problems = problems;
  return err;
}

/**
 * compile a canonical wan2.2 text-to-video workflow — pure function of the parameters.
 * Required: prompt. Everything else defaults honestly and visibly.
 * Returns { graph, summary } — the graph ready for validateComfyGraph + submitPrompt.
 */
export function compileTxt2Video({
  prompt,
  negative = '',
  unet = 'wan2.2_ti2v_5B_fp16.safetensors',
  clip = 'umt5_xxl_fp8_e4m3fn_scaled.safetensors',
  vae = 'wan2.2_vae.safetensors',
  width = 640,
  height = 352,
  frames = 33,
  fps = 16,
  steps = 20,
  cfg = 5,
  seed = 0,
  filenamePrefix = 'uas-video',
  audioFile = null,
} = {}) {
  const problems = [];
  if (typeof prompt !== 'string' || !prompt.trim()) problems.push('prompt is required — generation without intent is meaningless');
  if (typeof prompt === 'string' && prompt.length > TXT2VIDEO_LIMITS.maxPromptChars) problems.push(`prompt is ${prompt.length} chars; cap is ${TXT2VIDEO_LIMITS.maxPromptChars}`);
  if (typeof negative === 'string' && negative.length > TXT2VIDEO_LIMITS.maxPromptChars) problems.push(`negative prompt is ${negative.length} chars; cap is ${TXT2VIDEO_LIMITS.maxPromptChars}`);
  for (const [name, v] of [['unet', unet], ['clip', clip], ['vae', vae]]) {
    if (typeof v !== 'string' || !/^[\w.-]{1,128}$/.test(v)) problems.push(`${name} must be a simple path-safe model filename — inventory names come from the server, never invented`);
  }
  for (const [name, v] of [['width', width], ['height', height]]) {
    if (!Number.isInteger(v) || v < TXT2VIDEO_LIMITS.minDim || v > TXT2VIDEO_LIMITS.maxDim) problems.push(`${name} must be an integer in [${TXT2VIDEO_LIMITS.minDim}, ${TXT2VIDEO_LIMITS.maxDim}]`);
    else if (v % 32 !== 0) problems.push(`${name} must be a multiple of 32 — the video VAE geometry constraint, exactly as the server validates`);
  }
  if (!Number.isInteger(frames) || frames < TXT2VIDEO_LIMITS.minFrames || frames > TXT2VIDEO_LIMITS.maxFrames) problems.push(`frames must be an integer in [${TXT2VIDEO_LIMITS.minFrames}, ${TXT2VIDEO_LIMITS.maxFrames}] — longer clips are honest hardware cost, the cap is the template maximum`);
  else if ((frames - 1) % 4 !== 0) problems.push('frames must be 4n+1 — the temporal VAE structure constraint exactly (5, 9, …, 33, …, 121)');
  if (!Number.isFinite(fps) || fps < TXT2VIDEO_LIMITS.minFps || fps > TXT2VIDEO_LIMITS.maxFps) problems.push(`fps must be finite in [${TXT2VIDEO_LIMITS.minFps}, ${TXT2VIDEO_LIMITS.maxFps}]`);
  if (!Number.isInteger(steps) || steps < TXT2VIDEO_LIMITS.minSteps || steps > TXT2VIDEO_LIMITS.maxSteps) problems.push(`steps must be an integer in [${TXT2VIDEO_LIMITS.minSteps}, ${TXT2VIDEO_LIMITS.maxSteps}]`);
  if (!Number.isFinite(cfg) || cfg < TXT2VIDEO_LIMITS.minCfg || cfg > TXT2VIDEO_LIMITS.maxCfg) problems.push(`cfg must be finite in [${TXT2VIDEO_LIMITS.minCfg}, ${TXT2VIDEO_LIMITS.maxCfg}]`);
  if (!Number.isInteger(seed) || seed < 0 || seed > Number.MAX_SAFE_INTEGER) problems.push('seed must be a non-negative safe integer — fixed seeds are the reproducibility contract');
  if (typeof filenamePrefix !== 'string' || !/^[\w.-]{1,64}$/.test(filenamePrefix)) problems.push('filenamePrefix must be a simple path-safe token');
  if (audioFile != null && (typeof audioFile !== 'string' || !/^[\w.-]{1,160}$/.test(audioFile))) problems.push('audioFile must be the content-addressed upload filename when present — the engine produces it, never the operator directly');
  if (problems.length) throw fail(problems);

  // canonical node ids — stable by construction, so compiled graphs diff meaningfully.
  // id '13' is always the audio input across every video variant — never reused.
  const graph = {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: unet, weight_dtype: 'default' } },
    '2': { class_type: 'CLIPLoader', inputs: { clip_name: clip, type: 'wan', device: 'default' } },
    '3': { class_type: 'VAELoader', inputs: { vae_name: vae } },
    '4': { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['2', 0] } },
    '5': { class_type: 'CLIPTextEncode', inputs: { text: negative, clip: ['2', 0] } },
    '6': { class_type: 'Wan22ImageToVideoLatent', inputs: { vae: ['3', 0], width, height, length: frames, batch_size: 1 } },
    '7': { class_type: 'ModelSamplingSD3', inputs: { model: ['1', 0], shift: 8 } },
    '8': {
      class_type: 'KSampler',
      inputs: {
        seed, steps, cfg,
        sampler_name: 'uni_pc', scheduler: 'simple', denoise: 1,
        model: ['7', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['6', 0],
      },
    },
    '9': { class_type: 'VAEDecode', inputs: { samples: ['8', 0], vae: ['3', 0] } },
    '10': { class_type: 'CreateVideo', inputs: { images: ['9', 0], fps } },
    '11': { class_type: 'SaveVideo', inputs: { video: ['10', 0], filename_prefix: filenamePrefix, format: 'auto', codec: 'auto' } },
  };
  if (audioFile) {
    graph['10'] = { ...graph['10'], inputs: { ...graph['10'].inputs, audio: ['13', 0] } };
    graph['13'] = { class_type: 'LoadAudio', inputs: { audio: audioFile } };
  }
  return {
    graph,
    summary: {
      unet, clip, vae, width, height, frames, fps, steps, cfg, seed,
      durationSeconds: frames / fps,
      promptChars: prompt.length, negativeChars: negative.length,
      audioFile: audioFile || null,
      audioHonesty: audioFile ? 'audio muxed into the container — video duration stays frames/fps exactly; longer audio is cut at the container boundary, shorter leaves silence, ffmpeg muxing semantics disclosed' : null,
      sampler: 'uni_pc/simple — wan2.2 canonical, not a choice',
      costHonesty: 'video diffusion is minutes-scale even warm on this hardware — the most expensive generation class',
      structure: 'canonical wan2.2 ti2v — unet/umt5-clip/vae/dual-encode/video-latent/sd3-sampling/sample/decode/pack/save, no hidden processing',
    },
  };
}

/**
 * compile a canonical wan2.2 image-to-video workflow (milestone 79) — the same graph family
 * as text-to-video with the optional start_image input honestly CONNECTED. The creative
 * chain closes across all modalities: a generated or imported image becomes the first frame
 * of motion — text became pixels became movement, provenance pinned at every link.
 *
 * Honesty frame beyond the shared one:
 *   DIMENSIONS: width/height remain the latent geometry parameters — the server scales the
 *   start image into that geometry internally. This is the node's own contract, disclosed
 *   everywhere rather than pretending output follows source dimensions exactly.
 *   PROVENANCE: the source filename is content-addressed (uas-src-<sha256>) exactly as
 *   img2img — the compiled graph carries the input identity; two different sources can
 *   never produce identical graphs.
 *   NODE IDS: identical scheme to text-to-video plus '12' LoadImage — compiled graphs diff
 *   meaningfully across the two modes.
 */
export function compileImg2Video({
  prompt,
  negative = '',
  sourceImage,
  unet = 'wan2.2_ti2v_5B_fp16.safetensors',
  clip = 'umt5_xxl_fp8_e4m3fn_scaled.safetensors',
  vae = 'wan2.2_vae.safetensors',
  width = 640,
  height = 352,
  frames = 33,
  fps = 16,
  steps = 20,
  cfg = 5,
  seed = 0,
  filenamePrefix = 'uas-i2v',
  audioFile = null,
} = {}) {
  const base = compileTxt2Video({
    prompt, negative, unet, clip, vae, width, height, frames, fps, steps, cfg, seed, filenamePrefix, audioFile,
  });
  const problems = [];
  if (typeof sourceImage !== 'string' || !/^[\w.-]{1,160}$/.test(sourceImage)) problems.push('sourceImage must be the content-addressed upload filename — the engine produces it, never the operator directly');
  if (problems.length) throw fail(problems);
  const graph = { ...base.graph };
  graph['6'] = { ...graph['6'], inputs: { ...graph['6'].inputs, start_image: ['12', 0] } };
  graph['12'] = { class_type: 'LoadImage', inputs: { image: sourceImage } };
  return {
    graph,
    summary: {
      ...base.summary,
      sourceImage,
      mode: 'image-to-video',
      dimensionHonesty: 'the server scales the start image into the latent geometry internally — output dimensions are the compiled width/height, not the source dimensions; disclosed, never hidden',
    },
  };
}

/**
 * compile a canonical wan2.2 fun-inpaint FIRST-LAST-FRAME video workflow (milestone 83) —
 * directed motion: the operator composes both keyframes, the model interpolates the path
 * between them. The creative chain deepens again: a generated image and its img2img variation
 * become start and end — text became pixels became DIRECTED movement.
 *
 * The canonical structure is the official ComfyUI wan2.2 5B fun inpaint workflow, oracle-
 * verified against implementation AND inventory before building:
 *   * unet is wan2.2_fun_inpaint — the fun family, NOT the ti2v model: the inpaint variant
 *     is trained for masked-frame conditioning. Using ti2v here would be a silent substitution.
 *   * WanFunInpaintToVideo is the conditioning node — implementation-verified to delegate
 *     exactly to WanFirstLastFrameToVideo: start/end frames upscale into the latent geometry,
 *     VAE-encode, concatenate as concat_latent_image + concat_mask. Conditioning passes
 *     THROUGH the node (positive in, conditioned positive out) — the structural difference
 *     from ti2v, where the latent node never touches conditioning.
 *   * cfg 6 is the template canonical for fun inpaint — ti2v's 5 is a different model's truth.
 *   * width/height validate at multiples of 16 — the node's own step, NOT ti2v's 32.
 *   * clip vision enhancement honestly ABSENT: no clip_vision weights exist on the server.
 *     The core mechanism is VAE-based concatenation — clip vision is optional semantic
 *     guidance, disclosed as absent rather than faked.
 *   MOTION HONESTY: the in-between path is hallucinated by the model — there is no physics,
 *   no guarantee of plausibility. Close keyframes interpolate well; distant ones morph.
 *   The compiler composes frames; it does not and cannot promise the path between them.
 */
export function compileFlfVideo({
  prompt,
  negative = '',
  startImage,
  endImage,
  unet = 'wan2.2_fun_inpaint_5B_bf16.safetensors',
  clip = 'umt5_xxl_fp8_e4m3fn_scaled.safetensors',
  vae = 'wan2.2_vae.safetensors',
  width = 640,
  height = 640,
  frames = 33,
  fps = 16,
  steps = 20,
  cfg = 6,
  seed = 0,
  filenamePrefix = 'uas-flf',
  audioFile = null,
} = {}) {
  const problems = [];
  if (typeof prompt !== 'string' || !prompt.trim()) problems.push('prompt is required — generation without intent is meaningless');
  if (typeof prompt === 'string' && prompt.length > TXT2VIDEO_LIMITS.maxPromptChars) problems.push(`prompt is ${prompt.length} chars; cap is ${TXT2VIDEO_LIMITS.maxPromptChars}`);
  for (const [name, v] of [['unet', unet], ['clip', clip], ['vae', vae]]) {
    if (typeof v !== 'string' || !/^[\w.-]{1,128}$/.test(v)) problems.push(`${name} must be a simple path-safe model filename — inventory names come from the server, never invented`);
  }
  for (const [name, v] of [['width', width], ['height', height]]) {
    if (!Number.isInteger(v) || v < TXT2VIDEO_LIMITS.minDim || v > TXT2VIDEO_LIMITS.maxDim) problems.push(`${name} must be an integer in [${TXT2VIDEO_LIMITS.minDim}, ${TXT2VIDEO_LIMITS.maxDim}]`);
    else if (v % 16 !== 0) problems.push(`${name} must be a multiple of 16 — the fun-inpaint node's own step, validated exactly as the server validates`);
  }
  if (!Number.isInteger(frames) || frames < TXT2VIDEO_LIMITS.minFrames || frames > TXT2VIDEO_LIMITS.maxFrames) problems.push(`frames must be an integer in [${TXT2VIDEO_LIMITS.minFrames}, ${TXT2VIDEO_LIMITS.maxFrames}]`);
  else if ((frames - 1) % 4 !== 0) problems.push('frames must be 4n+1 — the temporal VAE structure constraint exactly (5, 9, …, 33, …, 121)');
  if (!Number.isFinite(fps) || fps < TXT2VIDEO_LIMITS.minFps || fps > TXT2VIDEO_LIMITS.maxFps) problems.push(`fps must be finite in [${TXT2VIDEO_LIMITS.minFps}, ${TXT2VIDEO_LIMITS.maxFps}]`);
  if (!Number.isInteger(steps) || steps < TXT2VIDEO_LIMITS.minSteps || steps > TXT2VIDEO_LIMITS.maxSteps) problems.push(`steps must be an integer in [${TXT2VIDEO_LIMITS.minSteps}, ${TXT2VIDEO_LIMITS.maxSteps}]`);
  if (!Number.isFinite(cfg) || cfg < TXT2VIDEO_LIMITS.minCfg || cfg > TXT2VIDEO_LIMITS.maxCfg) problems.push(`cfg must be finite in [${TXT2VIDEO_LIMITS.minCfg}, ${TXT2VIDEO_LIMITS.maxCfg}]`);
  if (!Number.isInteger(seed) || seed < 0 || seed > Number.MAX_SAFE_INTEGER) problems.push('seed must be a non-negative safe integer — fixed seeds are the reproducibility contract');
  if (typeof filenamePrefix !== 'string' || !/^[\w.-]{1,64}$/.test(filenamePrefix)) problems.push('filenamePrefix must be a simple path-safe token');
  for (const [name, v] of [['startImage', startImage], ['endImage', endImage]]) {
    if (typeof v !== 'string' || !/^[\w.-]{1,160}$/.test(v)) problems.push(`${name} must be the content-addressed upload filename — the engine produces it, never the operator directly`);
  }
  if (startImage && endImage && startImage === endImage) problems.push('start and end frames are byte-identical — a static video is honest silence, not directed motion; refused rather than wasted GPU');
  if (audioFile != null && (typeof audioFile !== 'string' || !/^[\w.-]{1,160}$/.test(audioFile))) problems.push('audioFile must be the content-addressed upload filename when present');
  if (problems.length) throw fail(problems);

  // canonical node ids — the shared spine stays identical to txt2video/img2video so compiled
  // graphs diff meaningfully across modes. '12' is the start frame (same semantic role as
  // img2video's single frame), '14' the end frame, '13' remains the audio input across
  // every video variant — never reused.
  const graph = {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: unet, weight_dtype: 'default' } },
    '2': { class_type: 'CLIPLoader', inputs: { clip_name: clip, type: 'wan', device: 'default' } },
    '3': { class_type: 'VAELoader', inputs: { vae_name: vae } },
    '4': { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['2', 0] } },
    '5': { class_type: 'CLIPTextEncode', inputs: { text: negative, clip: ['2', 0] } },
    '6': {
      class_type: 'WanFunInpaintToVideo',
      inputs: {
        positive: ['4', 0], negative: ['5', 0], vae: ['3', 0],
        width, height, length: frames, batch_size: 1,
        start_image: ['12', 0], end_image: ['14', 0],
      },
    },
    '7': { class_type: 'ModelSamplingSD3', inputs: { model: ['1', 0], shift: 8 } },
    '8': {
      class_type: 'KSampler',
      inputs: {
        seed, steps, cfg,
        sampler_name: 'uni_pc', scheduler: 'simple', denoise: 1,
        model: ['7', 0], positive: ['6', 0], negative: ['6', 1], latent_image: ['6', 2],
      },
    },
    '9': { class_type: 'VAEDecode', inputs: { samples: ['8', 0], vae: ['3', 0] } },
    '10': { class_type: 'CreateVideo', inputs: { images: ['9', 0], fps } },
    '11': { class_type: 'SaveVideo', inputs: { video: ['10', 0], filename_prefix: filenamePrefix, format: 'auto', codec: 'auto' } },
    '12': { class_type: 'LoadImage', inputs: { image: startImage } },
    '14': { class_type: 'LoadImage', inputs: { image: endImage } },
  };
  if (audioFile) {
    graph['10'] = { ...graph['10'], inputs: { ...graph['10'].inputs, audio: ['13', 0] } };
    graph['13'] = { class_type: 'LoadAudio', inputs: { audio: audioFile } };
  }
  return {
    graph,
    summary: {
      unet, clip, vae, width, height, frames, fps, steps, cfg, seed,
      durationSeconds: frames / fps,
      promptChars: prompt.length, negativeChars: negative.length,
      startImage, endImage,
      mode: 'first-last-frame-video',
      audioFile: audioFile || null,
      audioHonesty: audioFile ? 'audio muxed into the container — video duration stays frames/fps exactly; longer audio is cut at the container boundary' : null,
      sampler: 'uni_pc/simple cfg 6 — wan2.2 fun-inpaint canonical, not a choice',
      motionHonesty: 'the in-between path is hallucinated by the model — no physics, no plausibility guarantee; close keyframes interpolate, distant ones morph. The compiler composes frames, never the truth between them.',
      clipVisionHonesty: 'clip-vision semantic guidance absent — no clip_vision weights on the server; the mechanism is VAE-frame concatenation, disclosed rather than faked',
      dimensionHonesty: 'the server scales both keyframes into the latent geometry internally — output dimensions are the compiled width/height, not the source dimensions',
      costHonesty: 'video diffusion is minutes-scale even warm on this hardware — the most expensive generation class',
      structure: 'canonical wan2.2 fun-inpaint flf — unet/umt5-clip/vae/dual-encode/pass-through-conditioning-latent/sd3-sampling/sample/decode/pack/save, no hidden processing',
    },
  };
}

/**
 * verify compile parameters against a live server's own inventory — never invent capabilities.
 */
export function verifyVideoAgainstInventory({ unet, clip, vae, audioFile = null, mode = null }, objectInfo) {
  const problems = [];
  const unets = objectInfo?.UNETLoader?.input?.required?.unet_name?.[0];
  if (Array.isArray(unets) && unets.length && !unets.includes(unet)) {
    problems.push(`unet '${unet}' not in server inventory (${unets.length} available) — no substitution made, honestly refused`);
  }
  const clips = objectInfo?.CLIPLoader?.input?.required?.clip_name?.[0];
  if (Array.isArray(clips) && clips.length && !clips.includes(clip)) {
    problems.push(`clip '${clip}' not in server inventory — no substitution made, honestly refused`);
  }
  const vaes = objectInfo?.VAELoader?.input?.required?.vae_name?.[0];
  if (Array.isArray(vaes) && vaes.length && !vaes.includes(vae)) {
    problems.push(`vae '${vae}' not in server inventory — no substitution made, honestly refused`);
  }
  const nodes = objectInfo || {};
  // the latent-construction node differs by mode: ti2v/i2v use Wan22ImageToVideoLatent while
  // flf replaces it with WanFunInpaintToVideo — verify exactly what the compiled graph needs.
  const latentNode = mode === 'flf' ? 'WanFunInpaintToVideo' : 'Wan22ImageToVideoLatent';
  for (const need of [latentNode, 'ModelSamplingSD3', 'CreateVideo', 'SaveVideo']) {
    if (!(need in nodes)) problems.push(`server lacks node class ${need} — the canonical wan2.2 graph cannot execute without it, honestly refused`);
  }
  if (mode === 'flf' && !('WanFunInpaintToVideo' in nodes)) problems.push('server lacks node class WanFunInpaintToVideo — first-last-frame conditioning cannot execute without it, honestly refused');
  if (audioFile && !('LoadAudio' in nodes)) problems.push('server lacks node class LoadAudio — audio muxing cannot execute without it, honestly refused');
  return { ok: problems.length === 0, problems };
}
