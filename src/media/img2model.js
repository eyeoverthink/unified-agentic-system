// img2model.js — exact image-to-3D-model compiler for the media lane (milestone 80).
//
// The capability this closes: the chain prompt → pixels → motion exists; now pixels become
// SOLID GEOMETRY. A registry image compiles into the canonical hunyuan3d v2 image-to-model
// workflow — a generated or imported picture becomes a printable, measurable mesh. This is
// the deepest link toward "a moment can be a business": intent becomes a physical artifact
// design without leaving the IDE.
//
// The canonical structure is extracted from the official ComfyUI hunyuan3d template
// (Comfy-Org/workflow_templates, 3d_hunyuan3d_image_to_model) and oracle-verified against
// the live server:
//   * ImageOnlyCheckpointLoader — the hunyuan3d-dit-v2 checkpoint is a BUNDLE: output 0 is
//     the diffusion model, output 1 the clip vision encoder, output 2 the 3D VAE. No
//     separate support weights exist or are needed — verified against the live inventory.
//   * The source image encodes through CLIPVisionEncode (crop center — canonical, not a
//     choice) into Hunyuan3Dv2Conditioning, whose dual outputs feed positive AND negative
//     sampler conditioning exactly.
//   * ModelSamplingAuraFlow shift 1 flow — the same aura-flow family as ace-step music,
//     canonical for this architecture.
//   * EmptyLatentHunyuan3Dv2 resolution default 3072 — reducible honestly; the resolution
//     is the latent grid density and drives cost directly.
//   * VAEDecodeHunyuan3D decodes voxels at octree_resolution — 256 canonical, reducible;
//     num_chunks is memory chunking, not quality.
//   * VoxelToMesh surface net threshold 0.6 → SaveGLB. The output is GLB geometry.
//
// Honesty frame:
//   COST: 3D diffusion + voxel decode is the heaviest generation class on this machine —
//   the probe measures honestly; caps reflect hardware truth.
//   INPUT: image-conditioned only — text-to-3D is a DIFFERENT upstream model (hunyuan3d
//   2.1+ / text conditioning chains), honestly absent here. The IDE path is: txt2img first,
//   then this — composition over hidden capability.
//   NO TEXTURE: upstream ComfyUI does not yet support hunyuan3d texture/material generation
//   — the output is geometry, honestly disclosed.
//   NOT INCLUDED: multi-view conditioning (Hunyuan3Dv2ConditioningMultiView exists live —
//   future work), mesh post-processing chains (DecimateMesh/RemeshMesh exist live),
//   texture baking.

export const IMG2MODEL_LIMITS = Object.freeze({
  minResolution: 256,
  maxResolution: 4096,
  minOctree: 64,
  maxOctree: 384,
  minSteps: 1,
  maxSteps: 50,
  minCfg: 0,
  maxCfg: 30,
  maxPromptlessNote: 'image-conditioned generation — no text prompt input exists in this architecture; conditioning is visual only',
});

function fail(problems) {
  const err = new Error(`img2model parameters invalid: ${problems.join('; ')}`);
  err.problems = problems;
  return err;
}

/**
 * compile a canonical hunyuan3d image-to-model workflow — pure function of the parameters.
 * Required: sourceImage (the content-addressed upload filename). NO text prompt exists —
 * conditioning is visual only, and that honesty is structural: there is no prompt parameter
 * to fake.
 * Returns { graph, summary } — the graph ready for validateComfyGraph + submitPrompt.
 */
export function compileImg2Model({
  sourceImage,
  checkpoint = 'hunyuan3d-dit-v2_fp16.safetensors',
  resolution = 3072,
  octreeResolution = 256,
  numChunks = 8000,
  steps = 20,
  cfg = 8,
  seed = 0,
  threshold = 0.6,
  filenamePrefix = 'uas-3d',
} = {}) {
  const problems = [];
  if (typeof sourceImage !== 'string' || !/^[\w.-]{1,160}$/.test(sourceImage)) problems.push('sourceImage must be the content-addressed upload filename — the engine produces it, never the operator directly');
  if (typeof checkpoint !== 'string' || !/^[\w.-]{1,128}$/.test(checkpoint)) problems.push('checkpoint must be a simple path-safe model filename — inventory names come from the server, never invented');
  if (!Number.isInteger(resolution) || resolution < IMG2MODEL_LIMITS.minResolution || resolution > IMG2MODEL_LIMITS.maxResolution) problems.push(`resolution must be an integer in [${IMG2MODEL_LIMITS.minResolution}, ${IMG2MODEL_LIMITS.maxResolution}] — the latent grid density, template default 3072`);
  if (!Number.isInteger(octreeResolution) || octreeResolution < IMG2MODEL_LIMITS.minOctree || octreeResolution > IMG2MODEL_LIMITS.maxOctree) problems.push(`octreeResolution must be an integer in [${IMG2MODEL_LIMITS.minOctree}, ${IMG2MODEL_LIMITS.maxOctree}] — template canonical 256, reducible honestly`);
  if (!Number.isInteger(numChunks) || numChunks < 1 || numChunks > 65536) problems.push('numChunks must be a positive integer — memory chunking, not quality');
  if (!Number.isInteger(steps) || steps < IMG2MODEL_LIMITS.minSteps || steps > IMG2MODEL_LIMITS.maxSteps) problems.push(`steps must be an integer in [${IMG2MODEL_LIMITS.minSteps}, ${IMG2MODEL_LIMITS.maxSteps}]`);
  if (!Number.isFinite(cfg) || cfg < IMG2MODEL_LIMITS.minCfg || cfg > IMG2MODEL_LIMITS.maxCfg) problems.push(`cfg must be finite in [${IMG2MODEL_LIMITS.minCfg}, ${IMG2MODEL_LIMITS.maxCfg}]`);
  if (!Number.isInteger(seed) || seed < 0 || seed > Number.MAX_SAFE_INTEGER) problems.push('seed must be a non-negative safe integer — fixed seeds are the reproducibility contract');
  if (!Number.isFinite(threshold) || threshold < -1 || threshold > 1) problems.push('threshold must be finite in [-1, 1] — the surface net isolevel, canonical 0.6');
  if (typeof filenamePrefix !== 'string' || !/^[\w.-]{1,64}$/.test(filenamePrefix)) problems.push('filenamePrefix must be a simple path-safe token');
  if (problems.length) throw fail(problems);

  // canonical node ids — stable by construction, so compiled graphs diff meaningfully.
  const graph = {
    '1': { class_type: 'ImageOnlyCheckpointLoader', inputs: { ckpt_name: checkpoint } },
    '2': { class_type: 'LoadImage', inputs: { image: sourceImage } },
    '3': { class_type: 'CLIPVisionEncode', inputs: { clip_vision: ['1', 1], image: ['2', 0], crop: 'center' } },
    '4': { class_type: 'Hunyuan3Dv2Conditioning', inputs: { clip_vision_output: ['3', 0] } },
    '5': { class_type: 'ModelSamplingAuraFlow', inputs: { model: ['1', 0], shift: 1, sampling: 'flow' } },
    '6': { class_type: 'EmptyLatentHunyuan3Dv2', inputs: { resolution, batch_size: 1 } },
    '7': {
      class_type: 'KSampler',
      inputs: {
        seed, steps, cfg,
        sampler_name: 'euler', scheduler: 'normal', denoise: 1,
        model: ['5', 0], positive: ['4', 0], negative: ['4', 1], latent_image: ['6', 0],
      },
    },
    '8': { class_type: 'VAEDecodeHunyuan3D', inputs: { samples: ['7', 0], vae: ['1', 2], num_chunks: numChunks, octree_resolution: octreeResolution } },
    '9': { class_type: 'VoxelToMesh', inputs: { voxel: ['8', 0], algorithm: 'surface net', threshold } },
    '10': { class_type: 'SaveGLB', inputs: { mesh: ['9', 0], filename_prefix: filenamePrefix } },
  };
  return {
    graph,
    summary: {
      checkpoint, sourceImage, resolution, octreeResolution, numChunks, steps, cfg, seed, threshold,
      mode: 'image-to-3d-model',
      inputHonesty: 'image-conditioned only — there is no text prompt input in this architecture; compose txt2img first for text-to-3D',
      textureHonesty: 'geometry only — upstream does not yet support hunyuan3d texture/material generation',
      costHonesty: '3D diffusion plus voxel decode is the heaviest generation class on this machine — measured honestly, never hidden',
      structure: 'canonical hunyuan3d v2 — bundled checkpoint(model/clipvision/vae)/vision-encode/conditioning/aura-flow/latent/sample/voxel-decode/surface-net/save-glb, no hidden processing',
    },
  };
}

/**
 * verify compile parameters against a live server's own inventory — never invent capabilities.
 */
export function verifyModel3DAgainstInventory({ checkpoint }, objectInfo) {
  const problems = [];
  const ckpts = objectInfo?.ImageOnlyCheckpointLoader?.input?.required?.ckpt_name?.[0];
  if (Array.isArray(ckpts) && ckpts.length && !ckpts.includes(checkpoint)) {
    problems.push(`checkpoint '${checkpoint}' not in server inventory (${ckpts.length} available) — no substitution made, honestly refused`);
  }
  const nodes = objectInfo || {};
  for (const need of ['CLIPVisionEncode', 'Hunyuan3Dv2Conditioning', 'EmptyLatentHunyuan3Dv2', 'VAEDecodeHunyuan3D', 'VoxelToMesh', 'SaveGLB', 'LoadImage', 'ModelSamplingAuraFlow']) {
    if (!(need in nodes)) problems.push(`server lacks node class ${need} — the canonical hunyuan3d graph cannot execute without it, honestly refused`);
  }
  return { ok: problems.length === 0, problems };
}
