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
