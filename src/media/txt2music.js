// txt2music.js — exact prompt-to-music-workflow compiler for the media lane (milestone 77).
//
// The capability this closes: the IDE's music lane could synthesize exact PCM compositions
// from notation, but could not CREATE music from intent. ACE-Step 1.5 on the operator's own
// ComfyUI server closes that: style tags plus optional lyrics become a complete song.
// The compiled graph is a pure function of the parameters — byte-reproducible, hashable,
// inventory-verified against the server's own models.
//
// The canonical structure below is derived from the official ComfyUI ACE-Step 1.5 split-files
// template (Comfy-Org/workflow_templates) and verified live against the operator's server —
// including the non-obvious truths that cost probe iterations:
//   * the text encoder is a DUAL clip — qwen_0.6b (encoder) + qwen_1.7b (LM planner) loaded
//     together as type 'ace'; a single-clip path produces broken conditioning, never valid audio.
//   * the diffusion model runs through ModelSamplingAuraFlow (shift 3) before sampling.
//   * negative conditioning is the positive zeroed out — cfg=1 means the negative is structurally
//     required but numerically unused.
//   * generate_audio_codes enables the LM chain-of-thought planner — quality-bearing, on by default.
//
// Honesty frame:
//   STRUCTURE: the canonical minimal ace-step graph — unet, dual clip, vae, ace text encoder,
//   zeroed negative, empty latent audio, aura-flow sampling, KSampler, audio decode, save.
//   No hidden nodes, no silent quality fixes. What you compile is exactly what executes.
//   DURATION: bounded [1, 600] seconds — GPU time scales with duration; the cap is honesty
//   about the operator's hardware, not an arbitrary limit.
//   DETERMINISM: fixed seed reproduces — the LLM planner seed and the diffusion seed are the
//   same parameter, disclosed as one.
//   NOT INCLUDED (honest absences): cover/repaint (upstream-comfy futures), reference-audio
//   conditioning, lora loading — each deliberate future graph work, never faked here.

export const TXT2MUSIC_LIMITS = Object.freeze({
  minSeconds: 1,
  maxSeconds: 600,
  minSteps: 1,
  maxSteps: 64,
  minBpm: 10,
  maxBpm: 300,
  maxTagsChars: 2000,
  maxLyricsChars: 8000,
});

export const ACE_KEYSCALES = Object.freeze(
  ['major', 'minor'].flatMap((q) => ['C', 'C#', 'Db', 'D', 'D#', 'Eb', 'E', 'F', 'F#', 'Gb', 'G', 'G#', 'Ab', 'A', 'A#', 'Bb', 'B'].map((r) => `${r} ${q}`)),
);

export const ACE_TIMESIGNATURES = Object.freeze(['2', '3', '4', '6']);

function fail(problems) {
  const err = new Error(`txt2music parameters invalid: ${problems.join('; ')}`);
  err.problems = problems;
  return err;
}

/**
 * compile a canonical ace-step 1.5 music workflow — pure function of the parameters.
 * Required: tags. Everything else defaults honestly and visibly.
 * Returns { graph, summary } — the graph ready for validateComfyGraph + submitPrompt.
 */
export function compileTxt2Music({
  tags,
  lyrics = '',
  unet = 'acestep_v1.5_turbo.safetensors',
  clip1 = 'qwen_0.6b_ace15.safetensors',
  clip2 = 'qwen_1.7b_ace15.safetensors',
  vae = 'ace_1.5_vae.safetensors',
  seconds = 30,
  bpm = 120,
  keyscale = 'C major',
  timesignature = '4',
  language = 'en',
  seed = 0,
  steps = 8,
  generateAudioCodes = true,
  filenamePrefix = 'uas-music',
} = {}) {
  const problems = [];
  if (typeof tags !== 'string' || !tags.trim()) problems.push('tags are required — music without intent is meaningless');
  if (typeof tags === 'string' && tags.length > TXT2MUSIC_LIMITS.maxTagsChars) problems.push(`tags are ${tags.length} chars; cap is ${TXT2MUSIC_LIMITS.maxTagsChars}`);
  if (typeof lyrics === 'string' && lyrics.length > TXT2MUSIC_LIMITS.maxLyricsChars) problems.push(`lyrics are ${lyrics.length} chars; cap is ${TXT2MUSIC_LIMITS.maxLyricsChars}`);
  for (const [name, v] of [['unet', unet], ['clip1', clip1], ['clip2', clip2], ['vae', vae]]) {
    if (typeof v !== 'string' || !/^[\w.-]{1,128}$/.test(v)) problems.push(`${name} must be a simple path-safe model filename — inventory names come from the server, never invented`);
  }
  if (!Number.isFinite(seconds) || seconds < TXT2MUSIC_LIMITS.minSeconds || seconds > TXT2MUSIC_LIMITS.maxSeconds) problems.push(`seconds must be finite in [${TXT2MUSIC_LIMITS.minSeconds}, ${TXT2MUSIC_LIMITS.maxSeconds}] — GPU time scales with duration, the cap is hardware honesty`);
  if (!Number.isInteger(bpm) || bpm < TXT2MUSIC_LIMITS.minBpm || bpm > TXT2MUSIC_LIMITS.maxBpm) problems.push(`bpm must be an integer in [${TXT2MUSIC_LIMITS.minBpm}, ${TXT2MUSIC_LIMITS.maxBpm}]`);
  if (!ACE_KEYSCALES.includes(keyscale)) problems.push(`keyscale '${keyscale}' not a valid key — use forms like 'C major', 'E minor'`);
  if (!ACE_TIMESIGNATURES.includes(String(timesignature))) problems.push(`timesignature must be one of ${ACE_TIMESIGNATURES.join('/')}`);
  if (typeof language !== 'string' || !/^[a-z]{2,7}$/.test(language)) problems.push('language must be an iso-style code — en, zh, ja, ko, es, de, fr, pt, it, ru, …');
  if (!Number.isInteger(seed) || seed < 0 || seed > Number.MAX_SAFE_INTEGER) problems.push('seed must be a non-negative safe integer — fixed seeds are the reproducibility contract');
  if (!Number.isInteger(steps) || steps < TXT2MUSIC_LIMITS.minSteps || steps > TXT2MUSIC_LIMITS.maxSteps) problems.push(`steps must be an integer in [${TXT2MUSIC_LIMITS.minSteps}, ${TXT2MUSIC_LIMITS.maxSteps}] — turbo models are distilled for few steps`);
  if (typeof filenamePrefix !== 'string' || !/^[\w.-]{1,64}$/.test(filenamePrefix)) problems.push('filenamePrefix must be a simple path-safe token');
  if (problems.length) throw fail(problems);

  // canonical node ids — stable by construction, so compiled graphs diff meaningfully.
  // Structure verified against the official template: dual clip, aura-flow, zeroed negative, cfg 1.
  const graph = {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: unet, weight_dtype: 'default' } },
    '2': { class_type: 'DualCLIPLoader', inputs: { clip_name1: clip1, clip_name2: clip2, type: 'ace', device: 'default' } },
    '3': { class_type: 'VAELoader', inputs: { vae_name: vae } },
    '4': {
      class_type: 'TextEncodeAceStepAudio1.5',
      inputs: {
        clip: ['2', 0],
        tags, lyrics,
        seed, bpm,
        duration: seconds,
        timesignature: String(timesignature),
        language, keyscale,
        generate_audio_codes: generateAudioCodes,
        cfg_scale: 2.0, temperature: 0.85, top_p: 0.9, top_k: 0, min_p: 0.0,
      },
    },
    '5': { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['4', 0] } },
    '6': { class_type: 'EmptyAceStep1.5LatentAudio', inputs: { seconds, batch_size: 1 } },
    '7': { class_type: 'ModelSamplingAuraFlow', inputs: { model: ['1', 0], shift: 3, sampling: 'flow' } },
    '8': {
      class_type: 'KSampler',
      inputs: {
        seed, steps, cfg: 1,
        sampler_name: 'euler', scheduler: 'simple', denoise: 1,
        model: ['7', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['6', 0],
      },
    },
    '9': { class_type: 'VAEDecodeAudio', inputs: { samples: ['8', 0], vae: ['3', 0] } },
    '10': { class_type: 'SaveAudio', inputs: { filename_prefix: filenamePrefix, audio: ['9', 0] } },
  };
  return {
    graph,
    summary: {
      unet, clip1, clip2, vae, seconds, bpm, keyscale, timesignature, language, seed, steps, generateAudioCodes,
      tagsChars: tags.length, lyricsChars: lyrics.length,
      sampler: 'euler/simple cfg 1 — ace-step turbo canonical, not a choice',
      structure: 'canonical ace-step 1.5 — unet/dual-clip/vae/ace-encode/zero-negative/latent/aura-flow/sample/decode/save, no hidden processing',
    },
  };
}

/**
 * verify compile parameters against a live server's own inventory — never invent capabilities.
 * objectInfo is the server's /object_info response; returns { ok, problems } — advisory,
 * because the server is the final authority and its error surfaces honestly at submit time.
 */
export function verifyMusicAgainstInventory({ unet, clip1, clip2, vae }, objectInfo) {
  const problems = [];
  const unets = objectInfo?.UNETLoader?.input?.required?.unet_name?.[0];
  if (Array.isArray(unets) && unets.length && !unets.includes(unet)) {
    problems.push(`unet '${unet}' not in server inventory (${unets.length} available) — no substitution made, honestly refused`);
  }
  const clips = objectInfo?.DualCLIPLoader?.input?.required?.clip_name1?.[0];
  if (Array.isArray(clips) && clips.length) {
    if (!clips.includes(clip1)) problems.push(`clip1 '${clip1}' not in server inventory — the dual encoder needs both qwen files`);
    if (!clips.includes(clip2)) problems.push(`clip2 '${clip2}' not in server inventory — the dual encoder needs both qwen files`);
  }
  const vaes = objectInfo?.VAELoader?.input?.required?.vae_name?.[0];
  if (Array.isArray(vaes) && vaes.length && !vaes.includes(vae)) {
    problems.push(`vae '${vae}' not in server inventory — no substitution made, honestly refused`);
  }
  const nodes = objectInfo || {};
  for (const need of ['TextEncodeAceStepAudio1.5', 'EmptyAceStep1.5LatentAudio', 'ModelSamplingAuraFlow', 'ConditioningZeroOut', 'VAEDecodeAudio', 'SaveAudio']) {
    if (!(need in nodes)) problems.push(`server lacks node class ${need} — the canonical ace-step graph cannot execute without it, honestly refused`);
  }
  return { ok: problems.length === 0, problems };
}
