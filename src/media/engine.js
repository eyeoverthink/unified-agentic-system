// Media engine: versioned media graphs + generation job lifecycle over the ComfyUI bridge.
// Jobs are durable rows — submit, poll, collect outputs as hashed registry assets with
// provenance linking asset -> job -> graph version.
import { newId, nowIso, sha256, truncate } from '../core/util.js';
import { validateComfyGraph } from './comfyui.js';
import { compileTxt2Img, verifyAgainstInventory } from './txt2img.js';
import { compileImg2Img } from './img2img.js';
import { compileTxt2Music, verifyMusicAgainstInventory } from './txt2music.js';
import { compileTxt2Video, compileImg2Video, compileFlfVideo, verifyVideoAgainstInventory } from './txt2video.js';
import { compileImg2Model, verifyModel3DAgainstInventory } from './img2model.js';
import { compileInpaint, verifyInpaintAgainstInventory } from './inpaint.js';
import { compositeInpaint } from './inpaint-composite.js';
import { decodePng } from '../skydive/png.js';

export class MediaEngine {
  constructor({ store, assets, comfyui, ledger = null, bus = null }) {
    Object.assign(this, { store, assets, comfyui, ledger, bus });
  }

  // ---------- media graphs ----------

  #graphRow(r) {
    if (!r) return null;
    return {
      id: r.id, name: r.name, format: r.format, sha256: r.sha256, version: r.version,
      parentId: r.parent_id, status: r.status, validation: JSON.parse(r.validation_json || '{}'),
      notes: r.notes, created: r.created, updated: r.updated,
      graphBytes: Buffer.byteLength(r.graph_json || '', 'utf8'),
    };
  }

  graph(id) { return this.#graphRow(this.store.get('SELECT * FROM media_graphs WHERE id = ?', id)); }

  graphWithSource(id) {
    const row = this.store.get('SELECT * FROM media_graphs WHERE id = ?', id);
    if (!row) return null;
    return { ...this.#graphRow(row), graph: JSON.parse(row.graph_json) };
  }

  /**
   * Save a media graph (ComfyUI API format). Validated structurally before storage;
   * saving a child version of an existing graph keeps the lineage chain.
   */
  saveGraph({ name, graph, format = 'comfyui-api', parentId = null, notes = '', actor = 'operator' }) {
    const text = typeof graph === 'string' ? graph : JSON.stringify(graph);
    let parsed;
    try { parsed = JSON.parse(text); } catch (e) { throw new Error(`graph is not valid JSON: ${e.message}`); }
    if (format !== 'comfyui-api') throw new Error(`unsupported graph format "${format}" — only comfyui-api is understood so far`);
    const validation = validateComfyGraph(parsed);
    const hash = sha256(text);
    const dupe = this.store.get('SELECT * FROM media_graphs WHERE sha256 = ? AND COALESCE(parent_id, \'\') = ?', hash, parentId || '');
    if (dupe) return { graph: this.graph(dupe.id), deduplicated: true, validation };

    let version = 1;
    if (parentId) {
      const parent = this.graph(parentId);
      if (!parent) throw new Error(`parent graph ${parentId} not found`);
      version = parent.version + 1;
    }
    const id = newId('mgr');
    const now = nowIso();
    this.store.run(
      `INSERT INTO media_graphs (id, name, format, graph_json, sha256, version, parent_id, status, validation_json, notes, created, updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, truncate(String(name || 'untitled graph'), 120), format, text, hash, version, parentId,
      validation.ok ? 'validated' : 'draft', JSON.stringify(validation), truncate(String(notes || ''), 500), now, now,
    );
    this.ledger?.append('media.graph.save', { id, version, parentId, ok: validation.ok, nodes: validation.stats?.nodes }, actor);
    this.bus?.publish('media.graph', { id, version });
    return { graph: this.graph(id), deduplicated: false, validation };
  }

  validateGraphSource(graph) {
    let parsed = graph;
    if (typeof graph === 'string') {
      try { parsed = JSON.parse(graph); } catch (e) { return { ok: false, problems: [`not valid JSON: ${e.message}`] }; }
    }
    return validateComfyGraph(parsed);
  }

  listGraphs({ limit = 50 } = {}) {
    return this.store.all('SELECT * FROM media_graphs ORDER BY updated DESC LIMIT ?', Math.min(200, limit | 0)).map((r) => this.#graphRow(r));
  }

  // ---------- generation jobs ----------

  #jobRow(r) {
    if (!r) return null;
    return {
      id: r.id, type: r.type, status: r.status, server: r.server, graphId: r.graph_id,
      promptId: r.prompt_id, clientId: r.client_id, inputs: JSON.parse(r.inputs_json || '{}'),
      outputs: JSON.parse(r.outputs_json || '[]'), error: r.error, actor: r.actor,
      created: r.created, updated: r.updated, completed: r.completed,
    };
  }

  job(id) { return this.#jobRow(this.store.get('SELECT * FROM media_jobs WHERE id = ?', id)); }

  listJobs({ limit = 40 } = {}) {
    return this.store.all('SELECT * FROM media_jobs ORDER BY created DESC LIMIT ?', Math.min(200, limit | 0)).map((r) => this.#jobRow(r));
  }

  /**
   * intent-first generation (milestone 75): compile a prompt into the canonical txt2img
   * workflow exactly, verify capabilities against the server's own inventory when reachable
   * (never invent — the server is the final authority), save the compiled graph as a
   * versioned row (sha256-deduped — repeat intents reuse the lineage), and submit.
   * The compiled graph is a pure function of the parameters: reproducible byte-for-byte.
   */
  async generateImage({ prompt, negative, checkpoint, width, height, steps, cfg, seed, sampler, scheduler, actor = 'operator' } = {}) {
    const compiled = compileTxt2Img({ prompt, negative, checkpoint, width, height, steps, cfg, seed, sampler, scheduler });
    // inventory verification when the server is reachable — honest early refusal over guaranteed-wrong submission
    let inventory = null;
    try {
      const info = await this.comfyui.objectInfo();
      inventory = verifyAgainstInventory({ sampler: compiled.summary.sampler, scheduler: compiled.summary.scheduler, checkpoint: compiled.summary.checkpoint }, info);
      if (!inventory.ok) {
        throw new Error(`server inventory refusal: ${inventory.problems.join('; ')}`);
      }
    } catch (e) {
      if (e.message.startsWith('server inventory refusal')) throw e;
      // unreachable server — the submit path surfaces its own exact error; never invent inventory
      inventory = { ok: null, problems: [], note: 'server unreachable — inventory unverified; submission error will surface exactly' };
    }
    const saved = this.saveGraph({
      name: `txt2img ${compiled.summary.width}x${compiled.summary.height} ${compiled.summary.checkpoint}`,
      graph: compiled.graph,
      notes: `compiled from intent — seed ${compiled.summary.seed}, ${compiled.summary.steps} steps, cfg ${compiled.summary.cfg}`,
      actor,
    });
    const submission = await this.generate({ graphId: saved.graph.id, actor });
    return { ...submission, compiled: compiled.summary, inventory, graphId: saved.graph.id };
  }

  /**
   * img2img intent-first generation (milestone 76): a registry asset plus intent becomes
   * a variation. The artifact bytes are integrity-verified on read, uploaded to the server
   * under a content-addressed name (same bytes, same name — idempotent, dedupe-friendly),
   * compiled into the canonical img2img graph, inventory-verified, versioned, submitted.
   * Provenance is explicit end-to-end: the graph notes carry the source asset id, and the
   * source identity is inside the compiled graph itself via the content-addressed filename.
   */
  async generateImg2Img({ assetId, prompt, negative, checkpoint, denoise, steps, cfg, seed, sampler, scheduler, actor = 'operator' } = {}) {
    if (!assetId) throw new Error('assetId is required — img2img creates from an existing asset, never from nothing');
    const { asset, buf } = this.assets.readArtifact(assetId); // throws on missing/integrity failure — honest refusal
    if (asset.kind !== 'image') throw new Error(`asset ${assetId} is ${asset.kind || 'untyped'}, not an image — img2img source must be image bytes`);
    const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[asset.mime];
    if (!ext) throw new Error(`asset mime ${asset.mime} unsupported — img2img sources are png/jpeg/webp, verified formats only; svg/gif/bmp honestly refused`);
    const sourceName = `uas-src-${sha256(buf).slice(0, 24)}.${ext}`;
    const compiled = compileImg2Img({ prompt, negative, checkpoint, sourceImage: sourceName, denoise, steps, cfg, seed, sampler, scheduler });
    // inventory verification when the server is reachable — honest early refusal over guaranteed-wrong submission
    let inventory = null;
    let info = null;
    try {
      info = await this.comfyui.objectInfo();
      inventory = verifyAgainstInventory({ sampler: compiled.summary.sampler, scheduler: compiled.summary.scheduler, checkpoint: compiled.summary.checkpoint }, info);
      if (!inventory.ok) {
        throw new Error(`server inventory refusal: ${inventory.problems.join('; ')}`);
      }
    } catch (e) {
      if (e.message.startsWith('server inventory refusal')) throw e;
      inventory = { ok: null, problems: [], note: 'server unreachable — inventory unverified; submission error will surface exactly' };
    }
    // upload the source — content-addressed, so re-uploads of identical bytes are idempotent
    const upload = await this.comfyui.uploadImage({ name: sourceName, bytes: buf });
    if (!upload?.name) throw new Error('upload response malformed — server did not confirm the source image name');
    const saved = this.saveGraph({
      name: `img2img d${compiled.summary.denoise} ${compiled.summary.checkpoint}`,
      graph: compiled.graph,
      notes: `compiled from intent+asset — source asset ${assetId} (${asset.sha256.slice(0, 12)}…), denoise ${compiled.summary.denoise}, seed ${compiled.summary.seed}, ${compiled.summary.steps} steps`,
      actor,
    });
    const submission = await this.generate({ graphId: saved.graph.id, actor });
    return { ...submission, compiled: compiled.summary, inventory, graphId: saved.graph.id, sourceAssetId: assetId, uploadedAs: upload.name };
  }

  /**
   * Inpaint generation (milestone 84): regenerate a selected region of a registry image.
   * The mask is a second registry image whose alpha channel is implementation-exact —
   * transparent pixels are the regenerated region. Dimensions must match exactly; the
   * server would silently bilinear-rescale a mismatched mask, and silent geometric drift
   * is refused here exactly as everywhere else in the lane. The inpaint context rides in
   * the job's inputs_json so collect() composites byte-exact outside-mask preservation.
   */
  async generateInpaint({ assetId, maskAssetId, prompt, negative, checkpoint, noiseMask, denoise, steps, cfg, seed, sampler, scheduler, actor = 'operator' } = {}) {
    if (!assetId) throw new Error('assetId is required — inpainting repairs an existing asset, never creates from nothing');
    if (!maskAssetId) throw new Error('maskAssetId is required — inpainting without a mask is img2img, honestly a different lane');
    const prepare = (id, role) => {
      const { asset, buf } = this.assets.readArtifact(id); // throws on missing/integrity failure — honest refusal
      if (asset.kind !== 'image') throw new Error(`${role} asset ${id} is ${asset.kind || 'untyped'}, not an image — inpainting operands must be image bytes`);
      const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[asset.mime];
      if (!ext) throw new Error(`${role} asset mime ${asset.mime} unsupported — inpainting operands are png/jpeg/webp, verified formats only`);
      return { asset, buf, name: `uas-${role === 'mask' ? 'mask' : 'src'}-${sha256(buf).slice(0, 24)}.${ext}` };
    };
    const source = prepare(assetId, 'source');
    const mask = prepare(maskAssetId, 'mask');
    if (source.asset.sha256 === mask.asset.sha256) {
      throw new Error('source and mask are byte-identical — a mask is a separate composition, never the image itself; inpainting refuses rather than wasting GPU on a meaningless operation');
    }
    if (source.asset.width && mask.asset.width && (source.asset.width !== mask.asset.width || source.asset.height !== mask.asset.height)) {
      throw new Error(`mask dimensions ${mask.asset.width}x${mask.asset.height} != source ${source.asset.width}x${source.asset.height} — masks are never rescaled silently; compose the mask at source geometry exactly`);
    }
    // alpha-channel honesty, verified through the IDE's own codec before any upload:
    // LoadImage emits a ZERO mask for images without an alpha band (implementation truth,
    // nodes.py) — a mask png/jpeg without alpha would silently regenerate NOTHING while
    // burning full GPU. refuse exactly: masks are rgba pngs, decodable by the same codec
    // that composites at collect.
    if (mask.asset.mime !== 'image/png') {
      throw new Error(`mask asset mime ${mask.asset.mime} — masks are png exactly: jpeg has no alpha channel at all, webp alpha support is unverified by the IDE codec; the mask semantics ARE the alpha channel`);
    }
    {
      let maskDecoded = null;
      try { maskDecoded = decodePng(mask.buf); } catch (e) { throw new Error(`mask undecodable by the IDE codec (${e.message}) — the same codec composites at collect, so undecodable masks are refused before upload, never after GPU`); }
      if (maskDecoded.bpp !== 4) {
        throw new Error(`mask png has no alpha channel (color type bpp ${maskDecoded.bpp}) — the server regenerates NOTHING without alpha (implementation truth: no alpha band means a zero mask). compose the mask rgba: transparent pixels are the regenerated region`);
      }
    }
    const compiled = compileInpaint({
      prompt, negative, checkpoint,
      sourceImage: source.name, maskImage: mask.name,
      noiseMask, denoise, steps, cfg, seed, sampler, scheduler,
    });
    let inventory = null;
    try {
      const info = await this.comfyui.objectInfo();
      inventory = verifyInpaintAgainstInventory({ checkpoint: compiled.summary.checkpoint }, info);
      if (!inventory.ok) {
        throw new Error(`server inventory refusal: ${inventory.problems.join('; ')}`);
      }
    } catch (e) {
      if (e.message.startsWith('server inventory refusal')) throw e;
      inventory = { ok: null, problems: [], note: 'server unreachable — inventory unverified; submission error will surface exactly' };
    }
    // content-addressed uploads — both operands before save, fail-closed ordering exact
    for (const operand of [source, mask]) {
      const upload = await this.comfyui.uploadImage({ name: operand.name, bytes: operand.buf });
      if (!upload?.name) throw new Error(`upload response malformed — server did not confirm the ${operand === source ? 'source' : 'mask'} operand`);
      operand.uploadedAs = upload.name;
    }
    const saved = this.saveGraph({
      name: `inpaint ${compiled.summary.checkpoint} seed${compiled.summary.seed}`,
      graph: compiled.graph,
      notes: `compiled from intent+asset+mask — source asset ${assetId} (${source.asset.sha256.slice(0, 12)}…), mask asset ${maskAssetId} (${mask.asset.sha256.slice(0, 12)}…), seed ${compiled.summary.seed}, noise_mask ${compiled.summary.noiseMask} — transparent mask pixels regenerate, opaque preserve; outside-mask byte-preservation composited at collect`,
      actor,
    });
    const submission = await this.generate({
      graphId: saved.graph.id,
      inputs: { inpaint: { sourceAssetId: assetId, maskAssetId, sourceName: source.name, maskName: mask.name } },
      actor,
    });
    return { ...submission, compiled: compiled.summary, inventory, graphId: saved.graph.id, sourceAssetId: assetId, maskAssetId, sourceUploadedAs: source.uploadedAs, maskUploadedAs: mask.uploadedAs };
  }

  /**
   * Music intent-first generation (milestone 77): style tags plus optional lyrics compile
   * into the canonical ACE-Step 1.5 workflow exactly — dual qwen encoder, aura-flow sampling,
   * zeroed negative — inventory-verified against the server's own models, versioned, submitted.
   * Output is lossless FLAC: sample-exact duration, byte-verified in collection.
   */
  async generateMusic({ tags, lyrics, unet, clip1, clip2, vae, seconds, bpm, keyscale, timesignature, language, seed, steps, actor = 'operator' } = {}) {
    const compiled = compileTxt2Music({ tags, lyrics, unet, clip1, clip2, vae, seconds, bpm, keyscale, timesignature, language, seed, steps });
    let inventory = null;
    try {
      const info = await this.comfyui.objectInfo();
      inventory = verifyMusicAgainstInventory({ unet: compiled.summary.unet, clip1: compiled.summary.clip1, clip2: compiled.summary.clip2, vae: compiled.summary.vae }, info);
      if (!inventory.ok) {
        throw new Error(`server inventory refusal: ${inventory.problems.join('; ')}`);
      }
    } catch (e) {
      if (e.message.startsWith('server inventory refusal')) throw e;
      inventory = { ok: null, problems: [], note: 'server unreachable — inventory unverified; submission error will surface exactly' };
    }
    const saved = this.saveGraph({
      name: `txt2music ${compiled.summary.seconds}s ${compiled.summary.unet}`,
      graph: compiled.graph,
      notes: `compiled from intent — seed ${compiled.summary.seed}, ${compiled.summary.seconds}s at ${compiled.summary.bpm}bpm ${compiled.summary.keyscale}, ${compiled.summary.steps} steps`,
      actor,
    });
    const submission = await this.generate({ graphId: saved.graph.id, actor });
    return { ...submission, compiled: compiled.summary, inventory, graphId: saved.graph.id };
  }

  /**
   * Video intent-first generation (milestone 78): a prompt compiles into the canonical
   * wan2.2 ti2v workflow exactly — umt5/wan encoder, SD3-shifted sampling, temporal VAE,
   * fps-packed container output. The cost is honest: minutes-scale even warm on this
   * hardware, disclosed everywhere rather than hidden.
   */
  /**
   * Shared audio-mux preparation (milestone 81): an optional registry audio asset is
   * integrity-verified, uploaded content-addressed exactly like image sources, and muxed
   * into the video container by CreateVideo. Duration honesty is disclosed in the compile
   * summary — video duration stays frames/fps exactly, ffmpeg muxing semantics apply.
   */
  async #prepareAudioMux(audioAssetId) {
    const { asset, buf } = this.assets.readArtifact(audioAssetId); // throws on missing/integrity failure — honest refusal
    if (asset.kind !== 'audio') throw new Error(`asset ${audioAssetId} is ${asset.kind || 'untyped'}, not audio — the video audio track must be audio bytes`);
    const ext = { 'audio/flac': 'flac', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a' }[asset.mime];
    if (!ext) throw new Error(`asset mime ${asset.mime} unsupported — video audio tracks are flac/mp3/wav/ogg/m4a, ffmpeg-decodable formats only; honestly refused`);
    const audioName = `uas-audio-${sha256(buf).slice(0, 24)}.${ext}`;
    const upload = await this.comfyui.uploadImage({ name: audioName, bytes: buf }); // same endpoint accepts audio — oracle-verified live
    if (!upload?.name) throw new Error('upload response malformed — server did not confirm the audio file name');
    return { audioName, audioAsset: asset, uploadedAs: upload.name };
  }

  async generateVideo({ prompt, negative, unet, clip, vae, width, height, frames, fps, steps, cfg, seed, audioAssetId = null, actor = 'operator' } = {}) {
    const mux = audioAssetId ? await this.#prepareAudioMux(audioAssetId) : null;
    const compiled = compileTxt2Video({ prompt, negative, unet, clip, vae, width, height, frames, fps, steps, cfg, seed, audioFile: mux?.audioName || null });
    let inventory = null;
    try {
      const info = await this.comfyui.objectInfo();
      inventory = verifyVideoAgainstInventory({ unet: compiled.summary.unet, clip: compiled.summary.clip, vae: compiled.summary.vae, audioFile: compiled.summary.audioFile }, info);
      if (!inventory.ok) {
        throw new Error(`server inventory refusal: ${inventory.problems.join('; ')}`);
      }
    } catch (e) {
      if (e.message.startsWith('server inventory refusal')) throw e;
      inventory = { ok: null, problems: [], note: 'server unreachable — inventory unverified; submission error will surface exactly' };
    }
    const saved = this.saveGraph({
      name: `txt2video ${compiled.summary.width}x${compiled.summary.height}x${compiled.summary.frames}`,
      graph: compiled.graph,
      notes: `compiled from intent — seed ${compiled.summary.seed}, ${compiled.summary.frames} frames at ${compiled.summary.fps}fps (${compiled.summary.durationSeconds.toFixed(2)}s), ${compiled.summary.steps} steps${mux ? `, audio muxed from asset ${audioAssetId} (${mux.audioAsset.sha256.slice(0, 12)}…)` : ''}`,
      actor,
    });
    const submission = await this.generate({ graphId: saved.graph.id, actor });
    return { ...submission, compiled: compiled.summary, inventory, graphId: saved.graph.id, ...(mux ? { audioAssetId, audioUploadedAs: mux.uploadedAs } : {}) };
  }

  /**
   * Image-to-video intent generation (milestone 79): a registry image becomes the first
   * frame of motion — the creative chain closes across all modalities. Source bytes are
   * integrity-verified, uploaded content-addressed exactly as img2img, then compiled into
   * the canonical wan2.2 graph with the optional start_image input honestly CONNECTED.
   * Dimension honesty: the server scales the start image into the latent geometry —
   * output dimensions are the compiled width/height, disclosed everywhere.
   */
  async generateImg2Video({ assetId, prompt, negative, unet, clip, vae, width, height, frames, fps, steps, cfg, seed, audioAssetId = null, actor = 'operator' } = {}) {
    if (!assetId) throw new Error('assetId is required — image-to-video creates from an existing asset, never from nothing');
    const { asset, buf } = this.assets.readArtifact(assetId); // throws on missing/integrity failure — honest refusal
    if (asset.kind !== 'image') throw new Error(`asset ${assetId} is ${asset.kind || 'untyped'}, not an image — image-to-video source must be image bytes`);
    const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[asset.mime];
    if (!ext) throw new Error(`asset mime ${asset.mime} unsupported — image-to-video sources are png/jpeg/webp, verified formats only; svg/gif/bmp honestly refused`);
    const sourceName = `uas-src-${sha256(buf).slice(0, 24)}.${ext}`;
    const mux = audioAssetId ? await this.#prepareAudioMux(audioAssetId) : null;
    const compiled = compileImg2Video({ prompt, negative, sourceImage: sourceName, unet, clip, vae, width, height, frames, fps, steps, cfg, seed, audioFile: mux?.audioName || null });
    let inventory = null;
    try {
      const info = await this.comfyui.objectInfo();
      inventory = verifyVideoAgainstInventory({ unet: compiled.summary.unet, clip: compiled.summary.clip, vae: compiled.summary.vae, audioFile: compiled.summary.audioFile }, info);
      if (!inventory.ok) {
        throw new Error(`server inventory refusal: ${inventory.problems.join('; ')}`);
      }
    } catch (e) {
      if (e.message.startsWith('server inventory refusal')) throw e;
      inventory = { ok: null, problems: [], note: 'server unreachable — inventory unverified; submission error will surface exactly' };
    }
    // upload the source — content-addressed, so re-uploads of identical bytes are idempotent
    const upload = await this.comfyui.uploadImage({ name: sourceName, bytes: buf });
    if (!upload?.name) throw new Error('upload response malformed — server did not confirm the source image name');
    const saved = this.saveGraph({
      name: `img2video ${compiled.summary.width}x${compiled.summary.height}x${compiled.summary.frames}`,
      graph: compiled.graph,
      notes: `compiled from intent+asset — source asset ${assetId} (${asset.sha256.slice(0, 12)}…), seed ${compiled.summary.seed}, ${compiled.summary.frames} frames at ${compiled.summary.fps}fps, ${compiled.summary.steps} steps${mux ? `, audio muxed from asset ${audioAssetId} (${mux.audioAsset.sha256.slice(0, 12)}…)` : ''}`,
      actor,
    });
    const submission = await this.generate({ graphId: saved.graph.id, actor });
    return { ...submission, compiled: compiled.summary, inventory, graphId: saved.graph.id, sourceAssetId: assetId, uploadedAs: upload.name, ...(mux ? { audioAssetId, audioUploadedAs: mux.uploadedAs } : {}) };
  }

  /**
   * First-last-frame video generation (milestone 83): two registry images become the
   * keyframes of DIRECTED motion — the operator composes both ends, the model interpolates.
   * The honesty is structural: byte-identical frames are refused at compile time (static
   * video is silence, not motion), the in-between path is disclosed as hallucinated, and
   * provenance chains across every generation link.
   */
  async generateFlfVideo({ startAssetId, endAssetId, prompt, negative, unet, clip, vae, width, height, frames, fps, steps, cfg, seed, audioAssetId = null, actor = 'operator' } = {}) {
    if (!startAssetId || !endAssetId) throw new Error('startAssetId and endAssetId are both required — first-last-frame video composes two keyframes, never one, never none');
    const prepare = (assetId, role) => {
      const { asset, buf } = this.assets.readArtifact(assetId); // throws on missing/integrity failure — honest refusal
      if (asset.kind !== 'image') throw new Error(`${role} asset ${assetId} is ${asset.kind || 'untyped'}, not an image — keyframes must be image bytes`);
      const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[asset.mime];
      if (!ext) throw new Error(`${role} asset mime ${asset.mime} unsupported — keyframes are png/jpeg/webp, verified formats only; svg/gif/bmp honestly refused`);
      return { asset, buf, name: `uas-src-${sha256(buf).slice(0, 24)}.${ext}` };
    };
    const start = prepare(startAssetId, 'start');
    const end = prepare(endAssetId, 'end');
    const mux = audioAssetId ? await this.#prepareAudioMux(audioAssetId) : null;
    const compiled = compileFlfVideo({ prompt, negative, startImage: start.name, endImage: end.name, unet, clip, vae, width, height, frames, fps, steps, cfg, seed, audioFile: mux?.audioName || null });
    let inventory = null;
    try {
      const info = await this.comfyui.objectInfo();
      inventory = verifyVideoAgainstInventory({ unet: compiled.summary.unet, clip: compiled.summary.clip, vae: compiled.summary.vae, audioFile: compiled.summary.audioFile, mode: 'flf' }, info);
      if (!inventory.ok) {
        throw new Error(`server inventory refusal: ${inventory.problems.join('; ')}`);
      }
    } catch (e) {
      if (e.message.startsWith('server inventory refusal')) throw e;
      inventory = { ok: null, problems: [], note: 'server unreachable — inventory unverified; submission error will surface exactly' };
    }
    // content-addressed uploads — same bytes same name, idempotent. both keyframes before save.
    for (const frame of [start, end]) {
      const upload = await this.comfyui.uploadImage({ name: frame.name, bytes: frame.buf });
      if (!upload?.name) throw new Error(`upload response malformed — server did not confirm the ${frame === start ? 'start' : 'end'} keyframe`);
      frame.uploadedAs = upload.name;
    }
    const saved = this.saveGraph({
      name: `flf-video ${compiled.summary.width}x${compiled.summary.height}x${compiled.summary.frames}`,
      graph: compiled.graph,
      notes: `compiled from intent+two keyframes — start asset ${startAssetId} (${start.asset.sha256.slice(0, 12)}…), end asset ${endAssetId} (${end.asset.sha256.slice(0, 12)}…), seed ${compiled.summary.seed}, ${compiled.summary.frames} frames at ${compiled.summary.fps}fps, ${compiled.summary.steps} steps — the in-between path is model-hallucinated, disclosed${mux ? `, audio muxed from asset ${audioAssetId} (${mux.audioAsset.sha256.slice(0, 12)}…)` : ''}`,
      actor,
    });
    const submission = await this.generate({ graphId: saved.graph.id, actor });
    return { ...submission, compiled: compiled.summary, inventory, graphId: saved.graph.id, startAssetId, endAssetId, startUploadedAs: start.uploadedAs, endUploadedAs: end.uploadedAs, ...(mux ? { audioAssetId, audioUploadedAs: mux.uploadedAs } : {}) };
  }

  /**
   * Image-to-3D-model generation (milestone 80): a registry image becomes solid geometry.
   * The deepest creative chain link — intent becomes a printable, measurable artifact design.
   * Conditioning is visual only: there is no text prompt in this architecture, and that
   * honesty is structural — compose txt2img first for text-to-3D. Geometry only, no texture
   * (upstream limitation, disclosed everywhere).
   */
  async generateModel3D({ assetId, checkpoint, resolution, octreeResolution, numChunks, steps, cfg, seed, threshold, actor = 'operator' } = {}) {
    if (!assetId) throw new Error('assetId is required — image-to-3D creates from an existing asset, never from nothing');
    const { asset, buf } = this.assets.readArtifact(assetId); // throws on missing/integrity failure — honest refusal
    if (asset.kind !== 'image') throw new Error(`asset ${assetId} is ${asset.kind || 'untyped'}, not an image — image-to-3D source must be image bytes`);
    const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[asset.mime];
    if (!ext) throw new Error(`asset mime ${asset.mime} unsupported — image-to-3D sources are png/jpeg/webp, verified formats only`);
    const sourceName = `uas-src-${sha256(buf).slice(0, 24)}.${ext}`;
    const compiled = compileImg2Model({ sourceImage: sourceName, checkpoint, resolution, octreeResolution, numChunks, steps, cfg, seed, threshold });
    let inventory = null;
    try {
      const info = await this.comfyui.objectInfo();
      inventory = verifyModel3DAgainstInventory({ checkpoint: compiled.summary.checkpoint }, info);
      if (!inventory.ok) {
        throw new Error(`server inventory refusal: ${inventory.problems.join('; ')}`);
      }
    } catch (e) {
      if (e.message.startsWith('server inventory refusal')) throw e;
      inventory = { ok: null, problems: [], note: 'server unreachable — inventory unverified; submission error will surface exactly' };
    }
    const upload = await this.comfyui.uploadImage({ name: sourceName, bytes: buf });
    if (!upload?.name) throw new Error('upload response malformed — server did not confirm the source image name');
    const saved = this.saveGraph({
      name: `img2model r${compiled.summary.resolution} o${compiled.summary.octreeResolution}`,
      graph: compiled.graph,
      notes: `compiled from asset — source asset ${assetId} (${asset.sha256.slice(0, 12)}…), seed ${compiled.summary.seed}, resolution ${compiled.summary.resolution}, octree ${compiled.summary.octreeResolution}, ${compiled.summary.steps} steps — geometry only, no texture (upstream)`,
      actor,
    });
    const submission = await this.generate({ graphId: saved.graph.id, actor });
    return { ...submission, compiled: compiled.summary, inventory, graphId: saved.graph.id, sourceAssetId: assetId, uploadedAs: upload.name };
  }

  /**
   * Submit a generation job to the configured ComfyUI server.
   * The graph is validated before submission; the job row is durable so outputs can be
   * collected later even if the IDE restarts.
   */
  async generate({ graphId = null, graph = null, inputs = null, actor = 'operator' } = {}) {
    let parsed = graph;
    let gid = graphId;
    if (graphId) {
      const row = this.graphWithSource(graphId);
      if (!row) throw new Error(`media graph ${graphId} not found`);
      parsed = row.graph;
    }
    if (typeof parsed === 'string') {
      try { parsed = JSON.parse(parsed); } catch (e) { throw new Error(`graph JSON invalid: ${e.message}`); }
    }
    const validation = validateComfyGraph(parsed);
    if (!validation.ok) throw new Error(`cannot submit invalid workflow: ${validation.problems.join('; ')}`);

    const id = newId('mjob');
    const clientId = newId('vaughn');
    const now = nowIso();
    this.store.run(
      `INSERT INTO media_jobs (id, type, status, server, graph_id, client_id, inputs_json, actor, created, updated)
       VALUES (?, 'comfyui-generate', 'submitting', ?, ?, ?, ?, ?, ?, ?)`,
      id, this.comfyui.baseUrl, gid, clientId, inputs ? JSON.stringify(inputs) : '{}', actor, now, now,
    );

    try {
      const res = await this.comfyui.submitPrompt(parsed, { clientId });
      const promptId = res.prompt_id || res.promptId || null;
      if (!promptId) throw new Error('ComfyUI did not return a prompt_id');
      this.store.run(
        "UPDATE media_jobs SET status = 'running', prompt_id = ?, updated = ? WHERE id = ?",
        promptId, nowIso(), id,
      );
      this.ledger?.append('media.job.submit', { id, promptId, graphId: gid, nodes: validation.stats.nodes }, actor);
      this.bus?.publish('media.job', { id, status: 'running' });
      return { job: this.job(id), validation };
    } catch (e) {
      this.store.run(
        "UPDATE media_jobs SET status = 'failed', error = ?, updated = ?, completed = ? WHERE id = ?",
        truncate(e.message, 400), nowIso(), nowIso(), id,
      );
      this.ledger?.append('media.job.error', { id, error: truncate(e.message, 300) }, actor);
      throw e;
    }
  }

  /**
   * Refresh a running job from ComfyUI history and collect finished outputs into the
   * asset registry. Outputs are hashed media assets with provenance asset -> job -> graph.
   */
  async collect(jobId, { actor = 'operator' } = {}) {
    const job = this.job(jobId);
    if (!job) throw new Error(`media job ${jobId} not found`);
    if (!job.promptId) throw new Error(`job ${jobId} has no prompt id — it never reached the server`);
    if (job.status === 'collected') return { job, assets: job.outputs };

    const hist = await this.comfyui.history(job.promptId);
    const entry = hist?.[job.promptId];
    if (!entry) {
      return { job: this.job(jobId), pending: true, assets: [] };
    }
    const statusStr = entry.status?.status_str || (entry.status?.completed ? 'success' : null);
    if (statusStr === 'error') {
      const errDetail = JSON.stringify(entry.status?.messages || []).slice(0, 400);
      this.store.run("UPDATE media_jobs SET status = 'failed', error = ?, updated = ?, completed = ? WHERE id = ?", truncate(errDetail, 400), nowIso(), nowIso(), jobId);
      return { job: this.job(jobId), failed: true, assets: [] };
    }

    const outputs = entry.outputs || {};
    const collected = [];
    for (const [nodeId, out] of Object.entries(outputs)) {
      const files = [];
      // SaveVideo emits into the images array with video extensions and metadata.kind 'video' —
      // the extension is the truth either way, never the array it arrived in.
      if (Array.isArray(out.images)) files.push(...out.images.map((f) => ({ ...f, kindHint: /\.(mp4|webm|mov|mkv)$/i.test(f.filename) || f.metadata?.kind === 'video' ? 'video' : 'image' })));
      if (Array.isArray(out.gifs)) files.push(...out.gifs.map((f) => ({ ...f, kindHint: 'video' })));
      if (Array.isArray(out.audio)) files.push(...out.audio.map((f) => ({ ...f, kindHint: 'audio' })));
      if (Array.isArray(out['3d'])) files.push(...out['3d'].map((f) => ({ ...f, kindHint: 'model3d' })));
      for (const f of files) {
        const buf = await this.comfyui.viewFile({ filename: f.filename, subfolder: f.subfolder, type: f.type });
        const mime = f.kindHint === 'image'
          ? (/\.png$/i.test(f.filename) ? 'image/png' : /\.jpe?g$/i.test(f.filename) ? 'image/jpeg' : /\.webp$/i.test(f.filename) ? 'image/webp' : /\.gif$/i.test(f.filename) ? 'image/gif' : 'image/png')
          : f.kindHint === 'video'
            ? (/\.webm$/i.test(f.filename) ? 'video/webm' : 'video/mp4')
            : f.kindHint === 'model3d'
              ? (/\.glb$/i.test(f.filename) ? 'model/gltf-binary' : 'model/gltf-binary')
              : (/\.flac$/i.test(f.filename) ? 'audio/flac' : /\.wav$/i.test(f.filename) ? 'audio/wav' : /\.ogg|\.opus$/i.test(f.filename) ? 'audio/ogg' : 'audio/mpeg');
        const { asset } = this.assets.register(buf, {
          mime,
          title: f.filename,
          source: 'generated',
          provenance: { jobId, promptId: job.promptId, graphId: job.graphId, nodeId, server: this.comfyui.baseUrl, comfyFilename: f.filename },
          actor,
        });
        collected.push({ assetId: asset.id, nodeId, filename: f.filename, bytes: asset.bytes, sha256: asset.sha256 });
      }
    }

    // milestone-84 inpaint compositing: the server re-renders the whole image through the
    // VAE, so unmasked regions return lossy-recompressed. The operator's stated intent is
    // "only this region changes" — composite byte-exact outside-mask preservation through
    // the IDE's own codec, register the composite as the creative artifact, and link the
    // raw server render in provenance. Refusals (undecodable bytes, dimension drift)
    // degrade to the raw render with the reason disclosed in the job row — never silent.
    const inpaintCtx = job.inputs?.inpaint;
    if (inpaintCtx && collected.length) {
      const imageEntry = collected.find((c) => {
        const a = this.assets.get(c.assetId);
        return a?.kind === 'image';
      });
      if (imageEntry) {
        try {
          const { buf: sourceBuf } = this.assets.readArtifact(inpaintCtx.sourceAssetId);
          const { buf: maskBuf } = this.assets.readArtifact(inpaintCtx.maskAssetId);
          const { buf: renderBuf } = this.assets.readArtifact(imageEntry.assetId);
          const { bytes: composited, stats } = compositeInpaint(sourceBuf, renderBuf, maskBuf);
          const { asset: compAsset } = this.assets.register(composited, {
            mime: 'image/png',
            title: `inpaint-composite-${imageEntry.filename}`,
            source: 'generated',
            provenance: {
              jobId, promptId: job.promptId, graphId: job.graphId, server: this.comfyui.baseUrl,
              composited: true, rawAssetId: imageEntry.assetId,
              sourceAssetId: inpaintCtx.sourceAssetId, maskAssetId: inpaintCtx.maskAssetId,
              compositeStats: { preserved: stats.preserved, regenerated: stats.regenerated, blended: stats.blended },
            },
            actor,
          });
          collected.push({ assetId: compAsset.id, nodeId: imageEntry.nodeId, filename: `composite-${imageEntry.filename}`, bytes: compAsset.bytes, sha256: compAsset.sha256, composited: true, stats: { preserved: stats.preserved, regenerated: stats.regenerated, blended: stats.blended } });
        } catch (e) {
          // fail-open with exact disclosure — the generation itself succeeded; the composite
          // is a post-process guarantee. the raw render remains the artifact and the reason
          // is in the job row, never silent.
          this.store.run('UPDATE media_jobs SET error = ?, updated = ? WHERE id = ?', `inpaint composite skipped: ${e.message}`, nowIso(), jobId);
        }
      }
    }

    const finished = statusStr === 'success' || Object.keys(outputs).length > 0;
    this.store.run(
      "UPDATE media_jobs SET status = ?, outputs_json = ?, updated = ?, completed = COALESCE(completed, ?) WHERE id = ?",
      finished ? 'collected' : 'running', JSON.stringify(collected), nowIso(), finished ? nowIso() : null, jobId,
    );
    if (finished) {
      this.ledger?.append('media.job.collect', { id: jobId, outputs: collected.length }, actor);
      this.bus?.publish('media.job', { id: jobId, status: 'collected', outputs: collected.length });
    }
    return { job: this.job(jobId), assets: collected, pending: !finished };
  }

  async status() {
    const ping = await this.comfyui.ping();
    let queueInfo = null;
    if (ping.ok) {
      try {
        const q = await this.comfyui.queue();
        queueInfo = { running: q?.queue_running?.length || 0, pending: q?.queue_pending?.length || 0 };
      } catch { queueInfo = null; }
    }
    return { ping, queue: queueInfo, jobs: this.listJobs({ limit: 10 }) };
  }

  /** Node inventory summary — which model types/loaders the server actually has. */
  async nodeInventory() {
    const info = await this.comfyui.objectInfo();
    const types = Object.keys(info || {});
    const checkpoints = info?.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0] || [];
    const loras = info?.LoraLoader?.input?.required?.lora_name?.[0] || [];
    const vae = info?.VAELoader?.input?.required?.vae_name?.[0] || [];
    const unet = info?.UNETLoader?.input?.required?.unet_name?.[0] || [];
    return {
      nodeTypes: types.length,
      checkpoints, loras, vae, unet,
      sampleTypes: types.slice(0, 40),
    };
  }

  capabilities() {
    return {
      assets: 'hashed media registry: image/audio/video/model3d/document kinds, dependency-free image dimensions, dedupe by sha256, 200 MB cap',
      graphs: 'versioned ComfyUI API-format workflow storage with structural validation and lineage (parent versions)',
      generation: 'submit validated workflows to a user-owned ComfyUI server; durable jobs; collect outputs as provenance-linked assets; intent-first txt2img + img2img + music compilation exact (byte-reproducible canonical graphs, inventory-verified, content-addressed source upload, provenance chained across generations, ace-step music sample-exact and byte-deterministic)',
      server: this.comfyui?.baseUrl || 'not configured',
      boundary: 'media files are data — never executed or rendered server-side; generation execution belongs to the owner-configured ComfyUI server',
      notYet: 'no editing timeline, no ffmpeg processing, no audio synthesis of our own, no websocket live progress, no model downloading',
    };
  }
}
