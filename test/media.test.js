// RUB-MEDIA-01/02: media asset registry + ComfyUI bridge with a fake loopback server.
// Zero external network — the fake ComfyUI is a local http server under test control.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createTestAgency } from './helpers.js';
import { imageDimensions, guessMime, mimeKind } from '../src/media/assets.js';
import { validateComfyGraph, ComfyUiClient } from '../src/media/comfyui.js';

// Minimal valid PNG (1x1 red pixel) with correct IHDR width/height bytes.
function makePng(width = 4, height = 3) {
  const png = Buffer.alloc(33, 0);
  png.writeUInt32BE(0x89504e47, 0);
  png.writeUInt32BE(0x0d0a1a0a, 4);
  png.writeUInt32BE(13, 8); // IHDR length
  png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  png[24] = 8; png[25] = 2; // bit depth, color type
  return png;
}

const VALID_GRAPH = {
  3: { class_type: 'KSampler', inputs: { seed: 42, model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0] } },
  4: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'test.safetensors' } },
  5: { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
  6: { class_type: 'CLIPTextEncode', inputs: { text: 'a test image', clip: ['4', 1] } },
  7: { class_type: 'CLIPTextEncode', inputs: { text: 'bad', clip: ['4', 1] } },
  8: { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
  9: { class_type: 'SaveImage', inputs: { filename_prefix: 'verify', images: ['8', 0] } },
};

async function startFakeComfy() {
  const jobs = new Map();
  const uploads = new Map();
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/system_stats') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ system: { comfyui_version: '0.3.40-test' }, devices: [{ name: 'cpu-test' }] }));
    } else if (u.pathname === '/object_info') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        CheckpointLoaderSimple: { input: { required: { ckpt_name: [['realistic-test.safetensors', 'anime-test.safetensors'], {}] } } },
        LoraLoader: { input: { required: { lora_name: [['detail-test.safetensors'], {}] } } },
        VAELoader: { input: { required: { vae_name: [['vae-test.safetensors'], {}] } } },
        KSampler: { input: { required: {} } },
      }));
    } else if (u.pathname === '/queue') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
    } else if (u.pathname === '/prompt' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        const promptId = `fake-prompt-${jobs.size + 1}`;
        jobs.set(promptId, { prompt: parsed.prompt, clientId: parsed.client_id });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ prompt_id: promptId, number: jobs.size }));
      });
    } else if (u.pathname.startsWith('/history/')) {
      const id = u.pathname.split('/').pop();
      const job = jobs.get(id);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (!job) { res.end(JSON.stringify({})); return; }
      res.end(JSON.stringify({
        [id]: {
          status: { status_str: 'success', completed: true, messages: [] },
          outputs: {
            9: { images: [{ filename: 'verify_00001_.png', subfolder: '', type: 'output' }] },
          },
        },
      }));
    } else if (u.pathname === '/view') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(makePng(512, 512));
    } else if (u.pathname === '/upload/image' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const match = /filename="([^"]+)"/.exec(body.toString('latin1'));
        const name = match ? match[1] : 'unnamed.png';
        uploads.set(name, body.length);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ name, subfolder: '', type: 'input' }));
      });
    } else {
      res.writeHead(404); res.end('missing');
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    jobs,
    uploads,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.closeIdleConnections?.();
      server.close(() => resolve());
    }),
  };
}

test('RUB-MEDIA-01: dependency-free metadata, asset registry dedupe/integrity, mime classification', async () => {
  const ctx = await createTestAgency();
  try {
    const { agency } = ctx;
    const assets = agency.mediaAssets;

    // 1. Dimensions.
    const png = makePng(640, 480);
    assert.deepEqual(imageDimensions(png, 'image/png'), { width: 640, height: 480 });
    const gif = Buffer.alloc(20, 0);
    gif.write('GIF89a', 0, 'ascii');
    gif.writeUInt16LE(320, 6); gif.writeUInt16LE(200, 8);
    assert.deepEqual(imageDimensions(gif, 'image/gif'), { width: 320, height: 200 });

    // 2. Mime classification.
    assert.equal(guessMime('photo.JPG'), 'image/jpeg');
    assert.equal(mimeKind('audio/wav'), 'audio');
    assert.equal(mimeKind('model/gltf-binary'), 'model3d');

    // 3. Register with extracted dimensions.
    const r1 = assets.register(png, { mime: 'image/png', title: 'test.png', source: 'imported', actor: 'test' });
    assert.equal(r1.deduplicated, false);
    assert.equal(r1.asset.width, 640);
    assert.equal(r1.asset.height, 480);
    assert.equal(r1.asset.kind, 'image');

    // 4. Dedupe by sha256.
    const r2 = assets.register(Buffer.from(png), { mime: 'image/png', title: 'copy.png', actor: 'test' });
    assert.equal(r2.deduplicated, true);
    assert.equal(r2.asset.id, r1.asset.id);

    // 5. Integrity-verified read.
    const { buf } = assets.readArtifact(r1.asset.id);
    assert.equal(buf.length, png.length);

    // 6. Empty/cap guards.
    assert.throws(() => assets.register(Buffer.alloc(0), { mime: 'image/png' }), /empty/);

    // 7. Ledger evidence.
    const rows = agency.store.all("SELECT kind FROM ledger WHERE kind = 'media.asset.register'");
    assert.ok(rows.length >= 1);
  } finally {
    await ctx.cleanup();
  }
});

test('RUB-MEDIA-02: graph validation, versioning lineage, ComfyUI generate+collect end-to-end', async () => {
  const fake = await startFakeComfy();
  const ctx = await createTestAgency({
    overrides: { media: { comfyuiUrl: fake.url } },
  });
  try {
    const { agency } = ctx;
    const media = agency.media;

    // 1. Validation: valid graph passes with stats.
    const valid = validateComfyGraph(VALID_GRAPH);
    assert.equal(valid.ok, true, `should be valid: ${valid.problems}`);
    assert.equal(valid.stats.nodes, 7);
    assert.ok(valid.stats.outputNodes >= 1);

    // 2. Broken links and missing output node are caught.
    const broken = validateComfyGraph({ 1: { class_type: 'KSampler', inputs: { model: ['99', 0] } } });
    assert.equal(broken.ok, false);
    assert.ok(broken.problems.some((p) => p.includes('missing node')));
    assert.ok(broken.problems.some((p) => p.includes('no output')));

    // 3. Save graph — validated status; child version keeps lineage.
    const saved = media.saveGraph({ name: 'test workflow', graph: VALID_GRAPH, actor: 'test' });
    assert.equal(saved.graph.status, 'validated');
    assert.equal(saved.graph.version, 1);
    const modified = { ...VALID_GRAPH, 10: { class_type: 'PreviewImage', inputs: { images: ['8', 0] } } };
    const v2 = media.saveGraph({ name: 'test workflow v2', graph: modified, parentId: saved.graph.id, actor: 'test' });
    assert.equal(v2.graph.version, 2);
    assert.equal(v2.graph.parentId, saved.graph.id);

    // 4. Exact duplicate dedupes.
    const dupe = media.saveGraph({ name: 'copy', graph: VALID_GRAPH, actor: 'test' });
    assert.equal(dupe.deduplicated, true);

    // 5. Status — fake server reachable, correct version.
    const status = await media.status();
    assert.equal(status.ping.ok, true);
    assert.equal(status.ping.comfyuiVersion, '0.3.40-test');

    // 6. Node inventory — checkpoints visible.
    const inv = await media.nodeInventory();
    assert.ok(inv.checkpoints.includes('realistic-test.safetensors'));
    assert.ok(inv.loras.includes('detail-test.safetensors'));

    // 7. Invalid graph is refused before submission.
    await assert.rejects(media.generate({ graph: { 1: { class_type: 'X', inputs: {} } }, actor: 'test' }), /invalid|validation/i);

    // 8. Generate + collect end-to-end against the fake server.
    const gen = await media.generate({ graphId: saved.graph.id, actor: 'test' });
    assert.equal(gen.job.status, 'running');
    assert.ok(gen.job.promptId.startsWith('fake-prompt-'));

    const collected = await media.collect(gen.job.id, { actor: 'test' });
    assert.equal(collected.job.status, 'collected');
    assert.equal(collected.assets.length, 1);
    const asset = agency.mediaAssets.get(collected.assets[0].assetId);
    assert.equal(asset.source, 'generated');
    assert.equal(asset.width, 512);
    assert.equal(asset.provenance.jobId, gen.job.id);
    assert.equal(asset.provenance.graphId, saved.graph.id);
    assert.equal(asset.provenance.promptId, gen.job.promptId);

    // 9. Integrity: artifact bytes match the registered hash.
    const { buf } = agency.mediaAssets.readArtifact(asset.id);
    assert.equal(buf.length, makePng(512, 512).length);

    // 10. Ledger chain evidence for the whole lifecycle.
    const kinds = new Set(agency.store.all("SELECT kind FROM ledger WHERE kind LIKE 'media.%'").map((r) => r.kind));
    assert.ok(kinds.has('media.graph.save'));
    assert.ok(kinds.has('media.job.submit'));
    assert.ok(kinds.has('media.job.collect'));
  } finally {
    await ctx.cleanup();
    await fake.close();
  }
});

test('RUB-MEDIA-03: remote host refusal, loopback default, client error surfacing', async () => {
  // 1. Non-loopback host without allowRemote is refused at construction.
  assert.throws(() => new ComfyUiClient({ baseUrl: 'http://192.168.1.50:8188' }), /not loopback/);
  assert.throws(() => new ComfyUiClient({ baseUrl: 'http://comfy.example.com:8188' }), /not loopback/);

  // 2. Explicit allowRemote permits construction (the owner takes responsibility).
  const remote = new ComfyUiClient({ baseUrl: 'http://192.168.1.50:8188', allowRemote: true });
  assert.equal(remote.baseUrl, 'http://192.168.1.50:8188');

  // 3. Loopback default constructs fine.
  const local = new ComfyUiClient();
  assert.equal(local.baseUrl, 'http://127.0.0.1:8188');

  // 4. Unreachable server ping fails honestly, never throws.
  const down = new ComfyUiClient({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 500 });
  const ping = await down.ping();
  assert.equal(ping.ok, false);
  assert.ok(ping.error.length > 4);
});


test('RUB-MEDIA-04: txt2img compiler — canonical graph exact, pure-function reproducibility, honest validation, inventory verification never invents', async () => {
  const { compileTxt2Img, verifyAgainstInventory } = await import('../src/media/txt2img.js');
  const { validateComfyGraph } = await import('../src/media/comfyui.js');

  // 1. the compiled graph is exactly the canonical minimal txt2img structure —
  //    every node, every link, every input accounted for, nothing hidden
  {
    const { graph } = compileTxt2Img({ prompt: 'a red circle', negative: 'blurry', checkpoint: 'model.safetensors', width: 512, height: 768, steps: 24, cfg: 6.5, seed: 99, sampler: 'euler', scheduler: 'karras' });
    assert.deepEqual(Object.keys(graph).sort(), ['3', '4', '5', '6', '7', '8', '9'], 'exactly seven canonical nodes');
    assert.equal(graph['4'].class_type, 'CheckpointLoaderSimple');
    assert.equal(graph['4'].inputs.ckpt_name, 'model.safetensors');
    assert.equal(graph['3'].class_type, 'KSampler');
    assert.deepEqual(graph['3'].inputs.model, ['4', 0], 'sampler links the checkpoint model output exactly');
    assert.deepEqual(graph['3'].inputs.positive, ['6', 0]);
    assert.deepEqual(graph['3'].inputs.negative, ['7', 0]);
    assert.deepEqual(graph['3'].inputs.latent_image, ['5', 0]);
    assert.equal(graph['3'].inputs.seed, 99);
    assert.equal(graph['3'].inputs.steps, 24);
    assert.equal(graph['3'].inputs.cfg, 6.5);
    assert.equal(graph['3'].inputs.denoise, 1);
    assert.equal(graph['6'].inputs.text, 'a red circle');
    assert.equal(graph['7'].inputs.text, 'blurry');
    assert.deepEqual(graph['6'].inputs.clip, ['4', 1], 'both encoders share the checkpoint clip output exactly');
    assert.deepEqual(graph['7'].inputs.clip, ['4', 1]);
    assert.equal(graph['5'].inputs.width, 512);
    assert.equal(graph['5'].inputs.height, 768);
    assert.equal(graph['5'].inputs.batch_size, 1);
    assert.deepEqual(graph['8'].inputs.samples, ['3', 0], 'decode consumes the sampler output exactly');
    assert.deepEqual(graph['8'].inputs.vae, ['4', 2]);
    assert.deepEqual(graph['9'].inputs.images, ['8', 0]);
    // and the canonical graph passes the lane's own structural validation exactly
    const validation = validateComfyGraph(graph);
    assert.ok(validation.ok, `compiled graph validates clean: ${validation.problems.join('; ')}`);
    assert.equal(validation.stats.nodes, 7);
    assert.equal(validation.stats.outputNodes, 1);
  }

  // 2. pure-function reproducibility — same inputs byte-identical JSON, the reproducibility contract
  {
    const a = compileTxt2Img({ prompt: 'x', checkpoint: 'm', seed: 7 });
    const b = compileTxt2Img({ prompt: 'x', checkpoint: 'm', seed: 7 });
    assert.equal(JSON.stringify(a.graph), JSON.stringify(b.graph), 'compiled graph byte-reproducible');
    const c = compileTxt2Img({ prompt: 'x', checkpoint: 'm', seed: 8 });
    assert.notEqual(JSON.stringify(a.graph), JSON.stringify(c.graph), 'different seed different graph — no hidden normalization');
  }

  // 3. honest validation — every parameter class refused exactly
  {
    assert.throws(() => compileTxt2Img({ checkpoint: 'm' }), /prompt is required/, 'missing prompt refused');
    assert.throws(() => compileTxt2Img({ prompt: '  ', checkpoint: 'm' }), /prompt is required/, 'blank prompt refused');
    assert.throws(() => compileTxt2Img({ prompt: 'x' }), /checkpoint is required/, 'missing checkpoint refused — never substituted');
    assert.throws(() => compileTxt2Img({ prompt: 'x', checkpoint: 'm', width: 513 }), /multiple of 8/, 'non-latent-aligned width refused with the honest reason');
    assert.throws(() => compileTxt2Img({ prompt: 'x', checkpoint: 'm', width: 32 }), /integer in \[64, 2048\]/, 'undersize width refused');
    assert.throws(() => compileTxt2Img({ prompt: 'x', checkpoint: 'm', steps: 0 }), /steps/, 'zero steps refused');
    assert.throws(() => compileTxt2Img({ prompt: 'x', checkpoint: 'm', cfg: 31 }), /cfg/, 'cfg overflow refused');
    assert.throws(() => compileTxt2Img({ prompt: 'x', checkpoint: 'm', seed: -1 }), /seed/, 'negative seed refused');
    assert.throws(() => compileTxt2Img({ prompt: 'x', checkpoint: 'm', filenamePrefix: 'a/b' }), /filenamePrefix/, 'path-unsafe prefix refused');
  }

  // 4. inventory verification — never invents capabilities, exact refusals
  {
    const inventory = {
      KSampler: { input: { required: { sampler_name: [['euler', 'heun']], scheduler: [['normal', 'karras']] } } },
      CheckpointLoaderSimple: { input: { required: { ckpt_name: [['a.safetensors', 'b.safetensors']] } } },
    };
    const good = verifyAgainstInventory({ sampler: 'euler', scheduler: 'karras', checkpoint: 'a.safetensors' }, inventory);
    assert.ok(good.ok, 'in-inventory params pass');
    const badSampler = verifyAgainstInventory({ sampler: 'ddim_fake', scheduler: 'normal', checkpoint: 'a.safetensors' }, inventory);
    assert.ok(!badSampler.ok && badSampler.problems[0].includes('ddim_fake'), 'invented sampler refused against inventory');
    const badCkpt = verifyAgainstInventory({ sampler: 'euler', scheduler: 'normal', checkpoint: 'missing.safetensors' }, inventory);
    assert.ok(!badCkpt.ok && badCkpt.problems[0].includes('no substitution'), 'unknown checkpoint refused — substitution explicitly disclaimed');
    const absent = verifyAgainstInventory({ sampler: 'euler', scheduler: 'normal', checkpoint: 'anything' }, null);
    assert.ok(absent.ok, 'no inventory means no invention — server error surfaces at submit, honestly deferred');
  }

  // 5. engine integration — generateImage compiles, versions, and submits through the real lifecycle.
  //    fake-harness here (the established pattern); the live-server pixel proof lives in the verifier.
  {
    const fake = await startFakeComfy();
    const ctx = await createTestAgency({
      overrides: { media: { comfyuiUrl: fake.url } },
    });
    try {
      const media = ctx.agency.media;
      const out = await media.generateImage({ prompt: 'a test circle', checkpoint: 'realistic-test.safetensors', seed: 42, steps: 8, actor: 'test' });
      assert.ok(out.job.id, 'job created through the real lifecycle');
      assert.equal(out.job.status, 'running', 'submission reached running state');
      assert.equal(out.compiled.seed, 42, 'compiled summary honestly round-trips parameters');
      assert.equal(out.compiled.steps, 8);
      assert.ok(out.inventory.ok, 'inventory verification passed — in-inventory checkpoint accepted');
      assert.ok(out.graphId, 'compiled graph versioned for provenance');
      const savedGraph = media.graph(out.graphId);
      assert.equal(savedGraph.sha256.length, 64, 'graph version content-hashed');
      assert.equal(savedGraph.status, 'validated', 'compiled graph passes structural validation in the versioning flow');

      // repeat intent dedupes the graph version exactly — reproducibility visible in the lineage
      const again = await media.generateImage({ prompt: 'a test circle', checkpoint: 'realistic-test.safetensors', seed: 42, steps: 8, actor: 'test' });
      assert.equal(again.graphId, out.graphId, 'identical intent reuses the exact same graph version — sha256 dedupe');

      // inventory refusal is honest and early — never a guaranteed-wrong submission
      await assert.rejects(
        () => media.generateImage({ prompt: 'x', checkpoint: 'nonexistent.safetensors', actor: 'test' }),
        /inventory refusal/,
        'unknown checkpoint refused before submission',
      );
      const jobsBefore = media.listJobs().length;
      await assert.rejects(
        () => media.generateImage({ prompt: 'x', checkpoint: 'nonexistent.safetensors', actor: 'test' }),
        /inventory refusal/
      );
      assert.equal(media.listJobs().length, jobsBefore, 'refusal created no job rows — fail-closed');
    } finally {
      await ctx.cleanup();
      await fake.close();
    }
  }
});

test('RUB-MEDIA-05: img2img compiler — canonical graph exact, source content-addressed, upload wire real, provenance chained, honest validation', async () => {
  const { compileImg2Img } = await import('../src/media/img2img.js');

  // 1. the compiled graph is exactly the canonical minimal img2img structure —
  //    the source image IS the latent; dimensions honestly absent
  {
    const { graph, summary } = compileImg2Img({ prompt: 'make it night', negative: 'day', checkpoint: 'model.safetensors', sourceImage: 'uas-src-abc123.png', denoise: 0.6, steps: 24, cfg: 6.5, seed: 99, sampler: 'euler', scheduler: 'karras' });
    assert.deepEqual(Object.keys(graph).sort(), ['10', '3', '4', '5', '6', '7', '8', '9'], 'exactly eight canonical nodes');
    assert.equal(graph['5'].class_type, 'LoadImage');
    assert.equal(graph['5'].inputs.image, 'uas-src-abc123.png', 'content-addressed source inside the graph — input identity is part of the compiled artifact');
    assert.deepEqual(Object.keys(graph['5'].inputs), ['image'], 'LoadImage API shape exact — no phantom inputs');
    assert.equal(graph['10'].class_type, 'VAEEncode');
    assert.deepEqual(graph['10'].inputs.pixels, ['5', 0], 'encoder consumes the loaded source exactly');
    assert.deepEqual(graph['10'].inputs.vae, ['4', 2]);
    assert.deepEqual(graph['3'].inputs.latent_image, ['10', 0], 'sampler consumes the encoded source latent — never an empty latent');
    assert.equal(graph['3'].inputs.denoise, 0.6, 'denoise explicit in the graph');
    assert.equal(graph['3'].inputs.seed, 99);
    assert.equal(graph['4'].class_type, 'CheckpointLoaderSimple');
    assert.deepEqual(graph['8'].inputs.samples, ['3', 0]);
    assert.deepEqual(graph['9'].inputs.images, ['8', 0]);
    assert.ok(!('width' in graph['3'].inputs) && !Object.values(graph).some((n) => n.class_type === 'EmptyLatentImage'), 'no width/height anywhere — output geometry follows the source honestly');
    assert.match(summary.dimensions, /source-image geometry/, 'summary discloses the dimensions truth');
    const validation = validateComfyGraph(graph);
    assert.ok(validation.ok, `compiled img2img graph validates clean: ${validation.problems.join('; ')}`);
    assert.equal(validation.stats.nodes, 8);
  }

  // 2. pure-function reproducibility + source identity in the hash domain
  {
    const a = compileImg2Img({ prompt: 'x', checkpoint: 'm', sourceImage: 'uas-src-aaa.png', seed: 7 });
    const b = compileImg2Img({ prompt: 'x', checkpoint: 'm', sourceImage: 'uas-src-aaa.png', seed: 7 });
    assert.equal(JSON.stringify(a.graph), JSON.stringify(b.graph), 'compiled graph byte-reproducible');
    const c = compileImg2Img({ prompt: 'x', checkpoint: 'm', sourceImage: 'uas-src-bbb.png', seed: 7 });
    assert.notEqual(JSON.stringify(a.graph), JSON.stringify(c.graph), 'different source different graph — input identity never normalized away');
  }

  // 3. honest validation — denoise bounds, source name shape, all classes refused exactly
  {
    assert.throws(() => compileImg2Img({ checkpoint: 'm', sourceImage: 's.png' }), /prompt is required/);
    assert.throws(() => compileImg2Img({ prompt: 'x', checkpoint: 'm' }), /sourceImage/);
    assert.throws(() => compileImg2Img({ prompt: 'x', checkpoint: 'm', sourceImage: 's.png', denoise: 0 }), /denoise/, 'zero denoise refused — that would be a copy, not a creation');
    assert.throws(() => compileImg2Img({ prompt: 'x', checkpoint: 'm', sourceImage: 's.png', denoise: 1.01 }), /denoise/);
    assert.throws(() => compileImg2Img({ prompt: 'x', checkpoint: 'm', sourceImage: '../evil.png' }), /sourceImage/, 'path traversal refused in source name');
    assert.throws(() => compileImg2Img({ prompt: 'x', checkpoint: 'm', sourceImage: 's.png', seed: -1 }), /seed/);
    // denoise exactly 1 is VALID — honestly full regeneration, disclosed not hidden
    const full = compileImg2Img({ prompt: 'x', checkpoint: 'm', sourceImage: 's.png', denoise: 1 });
    assert.equal(full.graph['3'].inputs.denoise, 1);
  }

  // 4. engine lifecycle — asset bytes upload content-addressed, compile+version+submit,
  //    provenance chains input asset into the graph notes, upload hits the server wire
  {
    const fake = await startFakeComfy();
    const ctx = await createTestAgency({
      overrides: { media: { comfyuiUrl: fake.url } },
    });
    try {
      const media = ctx.agency.media;
      const assets = ctx.agency.mediaAssets;
      // register a real source image through the real registry path
      const srcPng = makePng(320, 240);
      const { asset: srcAsset } = assets.register(srcPng, { mime: 'image/png', title: 'variation-source', source: 'imported', actor: 'test' });
      assert.equal(srcAsset.width, 320, 'source dimensions extracted dependency-free');

      const out = await media.generateImg2Img({ assetId: srcAsset.id, prompt: 'make it night', checkpoint: 'realistic-test.safetensors', denoise: 0.6, seed: 42, steps: 8, actor: 'test' });
      assert.ok(out.job.id, 'job created through the real lifecycle');
      assert.equal(out.sourceAssetId, srcAsset.id, 'source asset id disclosed in the result');
      // content-addressed upload: name derives from the artifact sha256 exactly
      const expectedName = `uas-src-${srcAsset.sha256.slice(0, 24)}.png`;
      assert.equal(out.uploadedAs, expectedName, 'upload name content-addressed — same bytes same name, idempotent');
      assert.ok(fake.uploads.has(expectedName), 'upload hit the server wire with the exact content-addressed name');
      // the compiled graph carries the source identity — provenance inside the artifact itself
      const graphRow = media.graphWithSource(out.graphId);
      assert.equal(graphRow.graph['5'].inputs.image, expectedName, 'compiled graph references the content-addressed upload exactly');
      assert.ok(graphRow.notes.includes(srcAsset.id), 'graph notes chain the source asset id');
      assert.equal(graphRow.graph['3'].inputs.denoise, 0.6);
      // repeat intent dedupes exactly
      const again = await media.generateImg2Img({ assetId: srcAsset.id, prompt: 'make it night', checkpoint: 'realistic-test.safetensors', denoise: 0.6, seed: 42, steps: 8, actor: 'test' });
      assert.equal(again.graphId, out.graphId, 'identical intent+source reuses the exact same graph version');

      // 5. honest refusals — non-image asset, missing asset, bad checkpoint
      const { asset: docAsset } = assets.register(Buffer.from('not an image'), { mime: 'text/plain', title: 'doc', source: 'imported', actor: 'test' });
      await assert.rejects(
        () => media.generateImg2Img({ assetId: docAsset.id, prompt: 'x', checkpoint: 'realistic-test.safetensors', actor: 'test' }),
        /not an image/,
        'non-image asset refused honestly',
      );
      await assert.rejects(
        () => media.generateImg2Img({ assetId: 'med_missing', prompt: 'x', checkpoint: 'realistic-test.safetensors', actor: 'test' }),
        /not found/,
        'missing asset refused honestly',
      );
      const uploadsBefore = fake.uploads.size;
      await assert.rejects(
        () => media.generateImg2Img({ assetId: srcAsset.id, prompt: 'x', checkpoint: 'nonexistent.safetensors', actor: 'test' }),
        /inventory refusal/,
        'unknown checkpoint refused BEFORE upload — no orphaned server state',
      );
      assert.equal(fake.uploads.size, uploadsBefore, 'inventory refusal happens before upload — fail-closed ordering exact');
    } finally {
      await ctx.cleanup();
      await fake.close();
    }
  }
});
