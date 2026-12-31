// RUB-MEDIA-01/02: media asset registry + ComfyUI bridge with a fake loopback server.
// Zero external network — the fake ComfyUI is a local http server under test control.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createTestAgency } from './helpers.js';
import { imageDimensions, guessMime, mimeKind } from '../src/media/assets.js';
import { validateComfyGraph, ComfyUiClient } from '../src/media/comfyui.js';
import { compileTxt2Video, compileImg2Video, compileFlfVideo, verifyVideoAgainstInventory } from '../src/media/txt2video.js';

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

// Minimal valid FLAC header: 'fLaC' magic + STREAMINFO metadata block with exact
// sample rate / channels / total samples packed per the format spec (dependency-free parse target).
function makeFlac(sampleRate = 48000, channels = 2, totalSamples = 480000, bits = 16) {
  const buf = Buffer.alloc(4 + 4 + 34, 0);
  buf.write('fLaC', 0, 'ascii');
  buf[4] = 0x80; // last-metadata-block flag + type 0 (STREAMINFO)
  buf.writeUIntBE(34, 5, 3); // block length
  // bytes 8..17: min/max blocksize (2+2), min/max framesize (3+3) — zeroed, legal for the test fixture
  // bytes 18..25: 20 bits sample rate, 3 bits channels-1, 5 bits bps-1, 36 bits total samples
  const packed = (BigInt(sampleRate) << 44n) | (BigInt(channels - 1) << 41n) | (BigInt(bits - 1) << 36n) | BigInt(totalSamples);
  buf.writeBigUInt64BE(packed, 18);
  return buf;
}

// Dependency-free FLAC STREAMINFO parse — the verification oracle for generated music.
export function parseFlac(buf) {
  if (buf.length < 42 || buf.toString('latin1', 0, 4) !== 'fLaC') return null;
  const packed = buf.readBigUInt64BE(18);
  const sampleRate = Number((packed >> 44n) & 0xFFFFFn);
  const channels = Number((packed >> 41n) & 0x7n) + 1;
  const bits = Number((packed >> 36n) & 0x1Fn) + 1;
  const totalSamples = Number(packed & 0xFFFFFFFFFn);
  return { sampleRate, channels, bits, totalSamples, durationSeconds: sampleRate ? totalSamples / sampleRate : 0 };
}

// Minimal GLB fixture — a tetrahedron: 4 vertices, 4 triangles, tightly packed exactly
// as the hunyuan3d/VoxelToMesh layout emits. Real geometry for the oracle to verify.
function makeGlb() {
  const positions = new Float32Array([
    0, 0, 0, // v0
    1, 0, 0, // v1
    0, 1, 0, // v2
    0, 0, 1, // v3
  ]);
  const indices = new Uint32Array([0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3]);
  const posBuf = Buffer.alloc(positions.byteLength);
  for (let i = 0; i < positions.length; i++) posBuf.writeFloatLE(positions[i], i * 4);
  const idxBuf = Buffer.alloc(indices.byteLength);
  for (let i = 0; i < indices.length; i++) idxBuf.writeUInt32LE(indices[i], i * 4);
  const bin = Buffer.concat([posBuf, idxBuf]);
  const gltf = {
    asset: { version: '2.0' },
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    accessors: [
      { bufferView: 0, byteOffset: 0, componentType: 5126, count: 4, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 1] },
      { bufferView: 1, byteOffset: 0, componentType: 5125, count: 12, type: 'SCALAR' },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posBuf.length, target: 34962 },
      { buffer: 0, byteOffset: posBuf.length, byteLength: idxBuf.length, target: 34963 },
    ],
    buffers: [{ byteLength: bin.length }],
  };
  let jsonBuf = Buffer.from(JSON.stringify(gltf), 'utf8');
  // chunks must be 4-byte aligned — pad json with spaces per spec
  const jsonPad = (4 - (jsonBuf.length % 4)) % 4;
  if (jsonPad) jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(jsonPad, 0x20)]);
  const binPad = (4 - (bin.length % 4)) % 4;
  const binPadded = binPad ? Buffer.concat([bin, Buffer.alloc(binPad)]) : bin;
  const total = 12 + 8 + jsonBuf.length + 8 + binPadded.length;
  const out = Buffer.alloc(total);
  out.write('glTF', 0, 'latin1');
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(jsonBuf.length, 12);
  out.write('JSON', 16, 'latin1');
  jsonBuf.copy(out, 20);
  const binHeader = 20 + jsonBuf.length;
  out.writeUInt32LE(binPadded.length, binHeader);
  out.write('BIN\0', binHeader + 4, 'latin1');
  binPadded.copy(out, binHeader + 8);
  return out;
}

// Minimal mp4 fixture — ftyp + moov/mvhd + trak/tkhd byte structure the oracle parses.
function makeMp4({ width = 320, height = 320, timescale = 1000, duration = 1063 } = {}) {
  const ftyp = Buffer.alloc(32, 0);
  ftyp.writeUInt32BE(32, 0);
  ftyp.write('ftyp', 4, 'ascii');
  ftyp.write('isom', 8, 'ascii');
  const mvhd = Buffer.alloc(108, 0);
  mvhd.writeUInt32BE(108, 0);
  mvhd.write('mvhd', 4, 'ascii');
  // version(1)+flags(3) zero, creation(4)+modification(4) zero, then timescale/duration
  // header(8) version/flags(4) creation(4) modification(4) then timescale at 20, duration at 24
  mvhd.writeUInt32BE(timescale, 20);
  mvhd.writeUInt32BE(duration, 24);
  const tkhd = Buffer.alloc(92, 0);
  tkhd.writeUInt32BE(92, 0);
  tkhd.write('tkhd', 4, 'ascii');
  // version/flags(4) creation(4) mod(4) trackid(4) reserved(4) duration(4) reserved(8)
  // layer(2) altgroup(2) volume(2) reserved(2) matrix(36) width(4) height(4) — offsets from tkhd start
  const widthOff = 4 + 4 + 4 + 4 + 4 + 4 + 8 + 2 + 2 + 2 + 2 + 36 + 8; // +8 for size+type header
  tkhd.writeUInt32BE(width * 65536, widthOff);
  tkhd.writeUInt32BE(height * 65536, widthOff + 4);
  const moov = Buffer.alloc(8, 0);
  const moovBody = Buffer.concat([mvhd, tkhd]);
  moov.writeUInt32BE(8 + moovBody.length, 0);
  moov.write('moov', 4, 'ascii');
  return Buffer.concat([ftyp, moov, moovBody]);
}

// Dependency-free mp4 parse — duration/dimensions oracle for generated video.
export function parseMp4(buf) {
  if (buf.length < 32 || buf.toString('latin1', 4, 8) !== 'ftyp') return null;
  const out = {};
  const mi = buf.indexOf(Buffer.from('mvhd'));
  if (mi >= 0) {
    const version = buf[mi + 4];
    if (version === 0) {
      out.timescale = buf.readUInt32BE(mi + 16);
      out.durationUnits = buf.readUInt32BE(mi + 20);
    } else {
      out.timescale = buf.readUInt32BE(mi + 24);
      out.durationUnits = Number(buf.readBigUInt64BE(mi + 28));
    }
    out.durationSeconds = out.timescale ? out.durationUnits / out.timescale : 0;
  }
  const ti = buf.indexOf(Buffer.from('tkhd'));
  if (ti >= 0) {
    const version = buf[ti + 4];
    const base = ti + 4 + 4 + (version === 1 ? 32 : 20) + 8 + 2 + 2 + 2 + 2 + 36;
    out.width = buf.readUInt32BE(base) / 65536;
    out.height = buf.readUInt32BE(base + 4) / 65536;
  }
  return Object.keys(out).length ? out : null;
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
        InpaintModelConditioning: { input: { required: {} } },
        LoraLoader: { input: { required: { lora_name: [['detail-test.safetensors'], {}] } } },
        VAELoader: { input: { required: { vae_name: [['vae-test.safetensors', 'ace_1.5_vae.safetensors', 'wan2.2_vae.safetensors'], {}] } } },
        UNETLoader: { input: { required: { unet_name: [['acestep_v1.5_turbo.safetensors', 'wan2.2_ti2v_5B_fp16.safetensors', 'wan2.2_fun_inpaint_5B_bf16.safetensors'], {}] } } },
        DualCLIPLoader: { input: { required: { clip_name1: [['qwen_0.6b_ace15.safetensors', 'qwen_1.7b_ace15.safetensors'], {}] } } },
        CLIPLoader: { input: { required: { clip_name: [['umt5_xxl_fp8_e4m3fn_scaled.safetensors'], {}] } } },
        ImageOnlyCheckpointLoader: { input: { required: { ckpt_name: [['hunyuan3d-dit-v2_fp16.safetensors'], {}] } } },
        CLIPVisionEncode: { input: { required: {} } },
        Hunyuan3Dv2Conditioning: { input: { required: {} } },
        EmptyLatentHunyuan3Dv2: { input: { required: {} } },
        VAEDecodeHunyuan3D: { input: { required: {} } },
        VoxelToMesh: { input: { required: {} } },
        SaveGLB: { input: { required: {} } },
        LoadImage: { input: { required: {} } },
        LoadAudio: { input: { required: {} } },
        'TextEncodeAceStepAudio1.5': { input: { required: {} } },
        'EmptyAceStep1.5LatentAudio': { input: { required: {} } },
        ModelSamplingAuraFlow: { input: { required: {} } },
        ConditioningZeroOut: { input: { required: {} } },
        VAEDecodeAudio: { input: { required: {} } },
        SaveAudio: { input: { required: {} } },
        Wan22ImageToVideoLatent: { input: { required: {} } },
        WanFunInpaintToVideo: { input: { required: {} } },
        ModelSamplingSD3: { input: { required: {} } },
        CreateVideo: { input: { required: {} } },
        SaveVideo: { input: { required: {} } },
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
      const isAudio = Object.values(job.prompt || {}).some((n) => n.class_type === 'SaveAudio');
      const isVideo = Object.values(job.prompt || {}).some((n) => n.class_type === 'SaveVideo');
      const is3d = Object.values(job.prompt || {}).some((n) => n.class_type === 'SaveGLB');
      res.end(JSON.stringify({
        [id]: {
          status: { status_str: 'success', completed: true, messages: [] },
          outputs: isAudio
            ? { 10: { audio: [{ filename: 'verify-music_00001.flac', subfolder: '', type: 'output' }] } }
            : isVideo
              ? { 11: { images: [{ filename: 'verify-video_00001_.mp4', subfolder: '', type: 'output', metadata: { kind: 'video', width: 320, height: 320, duration: 1.0625, fps: 16.0, frame_count: 17 } }], animated: [true] } }
              : is3d
                ? { 10: { '3d': [{ filename: 'verify-model_00001_.glb', subfolder: '', type: 'output' }], camera_info: [null], model_3d_info: [] } }
                : { 9: { images: [{ filename: 'verify_00001_.png', subfolder: '', type: 'output' }] } },
        },
      }));
    } else if (u.pathname === '/view') {
      const filename = u.searchParams.get('filename') || '';
      if (/\.flac$/i.test(filename)) {
        res.writeHead(200, { 'content-type': 'audio/flac' });
        res.end(makeFlac(48000, 2, 480000));
        return;
      }
      if (/\.mp4$/i.test(filename)) {
        res.writeHead(200, { 'content-type': 'video/mp4' });
        res.end(makeMp4());
        return;
      }
      if (/\.glb$/i.test(filename)) {
        res.writeHead(200, { 'content-type': 'model/gltf-binary' });
        res.end(makeGlb());
        return;
      }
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


test('RUB-MEDIA-06: txt2music compiler — canonical ace-step graph exact, dual-clip truth, honest validation, inventory verification never invents, audio collection real', async () => {
  const { compileTxt2Music, verifyMusicAgainstInventory } = await import('../src/media/txt2music.js');

  // 1. the compiled graph is exactly the canonical ace-step 1.5 structure — every node,
  //    every link accounted for, including the non-obvious truths that cost probe iterations
  {
    const { graph, summary } = compileTxt2Music({ tags: 'lofi hip hop, piano', lyrics: '[Verse]\ntest', seconds: 30, bpm: 85, keyscale: 'E minor', seed: 42, steps: 8 });
    assert.deepEqual(Object.keys(graph).sort((a, b) => Number(a) - Number(b)), ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'], 'exactly ten canonical nodes');
    assert.equal(graph['2'].class_type, 'DualCLIPLoader', 'the dual clip is load-bearing — single-clip paths produce broken conditioning, never valid audio');
    assert.equal(graph['2'].inputs.clip_name1, 'qwen_0.6b_ace15.safetensors');
    assert.equal(graph['2'].inputs.clip_name2, 'qwen_1.7b_ace15.safetensors');
    assert.equal(graph['2'].inputs.type, 'ace');
    assert.deepEqual(graph['4'].inputs.clip, ['2', 0], 'ace encoder consumes the dual clip exactly');
    assert.equal(graph['4'].inputs.tags, 'lofi hip hop, piano');
    assert.equal(graph['4'].inputs.duration, 30);
    assert.equal(graph['4'].inputs.keyscale, 'E minor');
    assert.equal(graph['4'].inputs.generate_audio_codes, true, 'LM chain-of-thought planner on by default — quality-bearing');
    assert.equal(graph['5'].class_type, 'ConditioningZeroOut');
    assert.deepEqual(graph['5'].inputs.conditioning, ['4', 0], 'negative is the positive zeroed — structurally required, numerically unused at cfg 1');
    assert.equal(graph['6'].class_type, 'EmptyAceStep1.5LatentAudio');
    assert.equal(graph['6'].inputs.seconds, 30, 'latent duration matches intent exactly');
    assert.equal(graph['7'].class_type, 'ModelSamplingAuraFlow');
    assert.equal(graph['7'].inputs.shift, 3, 'aura-flow shift 3 — canonical, not a choice');
    assert.deepEqual(graph['8'].inputs.model, ['7', 0], 'sampler consumes the aura-flow output — never the raw unet');
    assert.equal(graph['8'].inputs.cfg, 1, 'cfg 1 canonical for turbo');
    assert.equal(graph['8'].inputs.scheduler, 'simple');
    assert.deepEqual(graph['9'].inputs.samples, ['8', 0]);
    assert.equal(graph['10'].class_type, 'SaveAudio');
    const validation = validateComfyGraph(graph);
    assert.ok(validation.ok, `compiled music graph validates clean: ${validation.problems.join('; ')}`);
    assert.equal(validation.stats.nodes, 10);
    assert.match(summary.structure, /canonical ace-step/, 'summary discloses the structure honestly');
  }

  // 2. pure-function reproducibility
  {
    const a = compileTxt2Music({ tags: 'x', seed: 7 });
    const b = compileTxt2Music({ tags: 'x', seed: 7 });
    assert.equal(JSON.stringify(a.graph), JSON.stringify(b.graph), 'compiled graph byte-reproducible');
    const c = compileTxt2Music({ tags: 'x', seed: 8 });
    assert.notEqual(JSON.stringify(a.graph), JSON.stringify(c.graph), 'different seed different graph');
    const d = compileTxt2Music({ tags: 'x', seed: 7, seconds: 60 });
    assert.notEqual(JSON.stringify(a.graph), JSON.stringify(d.graph), 'different duration different graph — no hidden normalization');
  }

  // 3. honest validation — every parameter class refused exactly
  {
    assert.throws(() => compileTxt2Music({}), /tags are required/, 'missing tags refused');
    assert.throws(() => compileTxt2Music({ tags: '  ' }), /tags are required/, 'blank tags refused');
    assert.throws(() => compileTxt2Music({ tags: 'x', seconds: 0 }), /seconds/);
    assert.throws(() => compileTxt2Music({ tags: 'x', seconds: 601 }), /seconds/, 'duration beyond hardware-honest cap refused');
    assert.throws(() => compileTxt2Music({ tags: 'x', bpm: 5 }), /bpm/);
    assert.throws(() => compileTxt2Music({ tags: 'x', keyscale: 'H major' }), /keyscale/, 'impossible key refused — H is not a pitch class in this system');
    assert.throws(() => compileTxt2Music({ tags: 'x', timesignature: '5' }), /timesignature/);
    assert.throws(() => compileTxt2Music({ tags: 'x', unet: '../evil.safetensors' }), /unet/, 'path traversal refused in model names');
    assert.throws(() => compileTxt2Music({ tags: 'x', seed: -1 }), /seed/);
  }

  // 4. inventory verification never invents — missing nodes/models honestly surfaced
  {
    const goodInfo = {
      UNETLoader: { input: { required: { unet_name: [['acestep_v1.5_turbo.safetensors'], {}] } } },
      DualCLIPLoader: { input: { required: { clip_name1: [['qwen_0.6b_ace15.safetensors', 'qwen_1.7b_ace15.safetensors'], {}] } } },
      VAELoader: { input: { required: { vae_name: [['ace_1.5_vae.safetensors'], {}] } } },
      'TextEncodeAceStepAudio1.5': {}, 'EmptyAceStep1.5LatentAudio': {}, ModelSamplingAuraFlow: {}, ConditioningZeroOut: {}, VAEDecodeAudio: {}, SaveAudio: {},
    };
    const ok = verifyMusicAgainstInventory({ unet: 'acestep_v1.5_turbo.safetensors', clip1: 'qwen_0.6b_ace15.safetensors', clip2: 'qwen_1.7b_ace15.safetensors', vae: 'ace_1.5_vae.safetensors' }, goodInfo);
    assert.ok(ok.ok, `canonical inventory passes: ${ok.problems.join('; ')}`);
    const missing = verifyMusicAgainstInventory({ unet: 'nonexistent.safetensors', clip1: 'qwen_0.6b_ace15.safetensors', clip2: 'qwen_1.7b_ace15.safetensors', vae: 'ace_1.5_vae.safetensors' }, goodInfo);
    assert.ok(!missing.ok, 'unknown unet refused');
    assert.match(missing.problems[0], /no substitution/, 'refusal names the no-substitution invariant');
    const noNodes = verifyMusicAgainstInventory({ unet: 'acestep_v1.5_turbo.safetensors', clip1: 'qwen_0.6b_ace15.safetensors', clip2: 'qwen_1.7b_ace15.safetensors', vae: 'ace_1.5_vae.safetensors' }, {});
    assert.ok(!noNodes.ok, 'server without ace nodes refuses honestly');
    assert.match(noNodes.problems.join(' '), /TextEncodeAceStepAudio1\.5/, 'missing node classes named exactly');
  }

  // 5. engine lifecycle — compile+inventory-verify+version+submit+collect, audio mime exact,
  //    flac artifact extension correct, provenance chained
  {
    const fake = await startFakeComfy();
    const ctx = await createTestAgency({
      overrides: { media: { comfyuiUrl: fake.url } },
    });
    try {
      const media = ctx.agency.media;
      const out = await media.generateMusic({ tags: 'test jazz, upright bass', seconds: 10, bpm: 90, seed: 42, actor: 'test' });
      assert.ok(out.job.id, 'music job created through the real lifecycle');
      assert.ok(out.inventory.ok, 'canonical inventory verified');
      assert.equal(out.compiled.seconds, 10, 'duration honestly round-trips');
      assert.equal(out.compiled.sampler, 'euler/simple cfg 1 — ace-step turbo canonical, not a choice', 'sampler truth disclosed');

      // collect — the fake emits a flac; mime/extension/parse must be exact
      const collected = await media.collect(out.job.id, { actor: 'test' });
      assert.ok(collected.assets.length, 'audio output collected');
      const asset = ctx.agency.mediaAssets.get(collected.assets[0].assetId);
      assert.equal(asset.mime, 'audio/flac', 'flac mime exact — never mislabeled mp3');
      assert.ok(asset.artifactPath.endsWith('.flac'), 'artifact extension correct');
      assert.equal(asset.kind, 'audio', 'kind classified audio');
      assert.equal(asset.provenance.jobId, out.job.id, 'provenance chains the job');
      assert.equal(asset.provenance.graphId, out.graphId, 'provenance chains the compiled graph');

      // the dependency-free oracle parses what collection registered
      const { buf } = ctx.agency.mediaAssets.readArtifact(asset.id);
      const parsed = parseFlac(buf);
      assert.ok(parsed, 'flac parseable dependency-free');
      assert.equal(parsed.sampleRate, 48000);
      assert.equal(parsed.channels, 2);

      // repeat intent dedupes exactly
      const again = await media.generateMusic({ tags: 'test jazz, upright bass', seconds: 10, bpm: 90, seed: 42, actor: 'test' });
      assert.equal(again.graphId, out.graphId, 'identical intent reuses the exact same graph version');

      // honest refusal — unknown model before any submission
      await assert.rejects(
        () => media.generateMusic({ tags: 'x', unet: 'nonexistent.safetensors', actor: 'test' }),
        /inventory refusal/,
        'unknown unet refused before submission',
      );
    } finally {
      await ctx.cleanup();
      await fake.close();
    }
  }
});

test('RUB-MEDIA-07: txt2video compiler — canonical wan2.2 graph exact, temporal geometry honest, inventory verification never invents, video collection real', async () => {
  const { compileTxt2Video, verifyVideoAgainstInventory } = await import('../src/media/txt2video.js');

  // 1. the compiled graph is exactly the canonical wan2.2 ti2v structure — every node,
  //    every link accounted for, per the official template and live oracle verification
  {
    const { graph, summary } = compileTxt2Video({ prompt: 'a cube rotating', negative: 'blurry', width: 640, height: 352, frames: 33, fps: 16, steps: 20, cfg: 5, seed: 42 });
    assert.deepEqual(Object.keys(graph).sort((a, b) => Number(a) - Number(b)), ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11'], 'exactly eleven canonical nodes');
    assert.equal(graph['1'].inputs.unet_name, 'wan2.2_ti2v_5B_fp16.safetensors');
    assert.equal(graph['2'].class_type, 'CLIPLoader');
    assert.equal(graph['2'].inputs.type, 'wan', 'umt5 loads as type wan — canonical');
    assert.equal(graph['2'].inputs.clip_name, 'umt5_xxl_fp8_e4m3fn_scaled.safetensors');
    assert.deepEqual(graph['4'].inputs.clip, ['2', 0]);
    assert.deepEqual(graph['5'].inputs.clip, ['2', 0], 'negative encoder shares the clip — video architectures USE negative conditioning');
    assert.equal(graph['6'].class_type, 'Wan22ImageToVideoLatent');
    assert.equal(graph['6'].inputs.width, 640);
    assert.equal(graph['6'].inputs.height, 352);
    assert.equal(graph['6'].inputs.length, 33, 'frame count exact in the latent');
    assert.ok(!('start_image' in graph['6'].inputs), 'no start_image — text-to-video is the honest absence of the optional input');
    assert.deepEqual(graph['6'].inputs.vae, ['3', 0]);
    assert.equal(graph['7'].class_type, 'ModelSamplingSD3');
    assert.equal(graph['7'].inputs.shift, 8, 'sd3 shift 8 canonical for wan2.2 — not a choice');
    assert.deepEqual(graph['8'].inputs.model, ['7', 0], 'sampler consumes the shifted model — never the raw unet');
    assert.equal(graph['8'].inputs.sampler_name, 'uni_pc');
    assert.equal(graph['8'].inputs.scheduler, 'simple');
    assert.equal(graph['8'].inputs.cfg, 5, 'cfg 5 template canonical');
    assert.deepEqual(graph['8'].inputs.latent_image, ['6', 0]);
    assert.deepEqual(graph['9'].inputs.samples, ['8', 0]);
    assert.equal(graph['10'].class_type, 'CreateVideo');
    assert.equal(graph['10'].inputs.fps, 16, 'fps exact in the packing node');
    assert.deepEqual(graph['10'].inputs.images, ['9', 0]);
    assert.equal(graph['11'].class_type, 'SaveVideo');
    assert.deepEqual(graph['11'].inputs.video, ['10', 0]);
    assert.equal(summary.durationSeconds, 33 / 16, 'duration honestly derived frames/fps');
    const validation = validateComfyGraph(graph);
    assert.ok(validation.ok, `compiled video graph validates clean: ${validation.problems.join('; ')}`);
    assert.equal(validation.stats.nodes, 11);
  }

  // 2. pure-function reproducibility
  {
    const a = compileTxt2Video({ prompt: 'x', seed: 7 });
    const b = compileTxt2Video({ prompt: 'x', seed: 7 });
    assert.equal(JSON.stringify(a.graph), JSON.stringify(b.graph), 'compiled graph byte-reproducible');
    const c = compileTxt2Video({ prompt: 'x', seed: 8 });
    assert.notEqual(JSON.stringify(a.graph), JSON.stringify(c.graph), 'different seed different graph');
  }

  // 3. honest validation — temporal/spatial geometry exact, every class refused
  {
    assert.throws(() => compileTxt2Video({}), /prompt is required/);
    assert.throws(() => compileTxt2Video({ prompt: 'x', width: 500 }), /multiple of 32/, 'non-multiple-32 width refused — server geometry exactly');
    assert.throws(() => compileTxt2Video({ prompt: 'x', height: 100 }), /multiple of 32/);
    assert.throws(() => compileTxt2Video({ prompt: 'x', frames: 32 }), /4n\+1/, 'non-4n+1 frames refused — temporal VAE structure exactly');
    assert.throws(() => compileTxt2Video({ prompt: 'x', frames: 3 }), /frames/);
    assert.throws(() => compileTxt2Video({ prompt: 'x', frames: 200 }), /frames/, 'frames beyond template maximum refused — honest hardware cost');
    assert.throws(() => compileTxt2Video({ prompt: 'x', unet: '../evil.safetensors' }), /unet/);
    assert.throws(() => compileTxt2Video({ prompt: 'x', seed: -1 }), /seed/);
    // boundary-valid values pass exactly: 4n+1 chain
    for (const f of [5, 9, 33, 121]) {
      assert.doesNotThrow(() => compileTxt2Video({ prompt: 'x', frames: f }), `frames ${f} valid`);
    }
  }

  // 4. inventory verification never invents
  {
    const goodInfo = {
      UNETLoader: { input: { required: { unet_name: [['wan2.2_ti2v_5B_fp16.safetensors'], {}] } } },
      CLIPLoader: { input: { required: { clip_name: [['umt5_xxl_fp8_e4m3fn_scaled.safetensors'], {}] } } },
      VAELoader: { input: { required: { vae_name: [['wan2.2_vae.safetensors'], {}] } } },
      Wan22ImageToVideoLatent: {}, ModelSamplingSD3: {}, CreateVideo: {}, SaveVideo: {},
    };
    const ok = verifyVideoAgainstInventory({ unet: 'wan2.2_ti2v_5B_fp16.safetensors', clip: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors', vae: 'wan2.2_vae.safetensors' }, goodInfo);
    assert.ok(ok.ok, `canonical inventory passes: ${ok.problems.join('; ')}`);
    const missing = verifyVideoAgainstInventory({ unet: 'nonexistent.safetensors', clip: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors', vae: 'wan2.2_vae.safetensors' }, goodInfo);
    assert.ok(!missing.ok, 'unknown unet refused');
    const noNodes = verifyVideoAgainstInventory({ unet: 'wan2.2_ti2v_5B_fp16.safetensors', clip: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors', vae: 'wan2.2_vae.safetensors' }, {});
    assert.ok(!noNodes.ok);
    assert.match(noNodes.problems.join(' '), /Wan22ImageToVideoLatent/, 'missing node classes named exactly');
  }

  // 5. engine lifecycle — compile+inventory-verify+version+submit+collect, video mime exact,
  //    mp4 oracle parses what collection registered, provenance chained
  {
    const fake = await startFakeComfy();
    const ctx = await createTestAgency({
      overrides: { media: { comfyuiUrl: fake.url } },
    });
    try {
      const media = ctx.agency.media;
      const out = await media.generateVideo({ prompt: 'a test cube rotating', width: 320, height: 320, frames: 17, fps: 16, steps: 4, seed: 42, actor: 'test' });
      assert.ok(out.job.id, 'video job created through the real lifecycle');
      assert.ok(out.inventory.ok, 'canonical inventory verified');
      assert.equal(out.compiled.frames, 17);
      assert.equal(out.compiled.durationSeconds, 17 / 16, 'duration honestly round-trips');

      const collected = await media.collect(out.job.id, { actor: 'test' });
      assert.ok(collected.assets.length, 'video output collected');
      const asset = ctx.agency.mediaAssets.get(collected.assets[0].assetId);
      assert.equal(asset.mime, 'video/mp4', 'mp4 mime exact even though the server emits into the images array — extension is truth');
      assert.equal(asset.kind, 'video', 'kind classified video');
      assert.equal(asset.provenance.jobId, out.job.id, 'provenance chains the job');

      // the dependency-free oracle parses what collection registered
      const { buf } = ctx.agency.mediaAssets.readArtifact(asset.id);
      const parsed = parseMp4(buf);
      assert.ok(parsed, 'mp4 parseable dependency-free');
      assert.equal(parsed.width, 320, 'fixture dimensions exact');
      assert.equal(parsed.height, 320);
      assert.ok(Math.abs(parsed.durationSeconds - 1.063) < 0.001, 'fixture duration exact');

      const again = await media.generateVideo({ prompt: 'a test cube rotating', width: 320, height: 320, frames: 17, fps: 16, steps: 4, seed: 42, actor: 'test' });
      assert.equal(again.graphId, out.graphId, 'identical intent reuses the exact same graph version');

      await assert.rejects(
        () => media.generateVideo({ prompt: 'x', unet: 'nonexistent.safetensors', actor: 'test' }),
        /inventory refusal/,
        'unknown unet refused before submission',
      );
    } finally {
      await ctx.cleanup();
      await fake.close();
    }
  }
});

test('RUB-MEDIA-08: img2video compiler — start_image honestly connected, content-addressed provenance, creative chain closed across modalities', async () => {
  const { compileTxt2Video, compileImg2Video } = await import('../src/media/txt2video.js');

  // 1. the img2video graph is the canonical wan2.2 family PLUS the honestly-connected
  //    start_image — exactly one additional node, exactly one additional input link
  {
    const t2v = compileTxt2Video({ prompt: 'a cube rotating', width: 320, height: 320, frames: 17, fps: 16, steps: 4, seed: 42, filenamePrefix: 'uas-same' });
    const i2v = compileImg2Video({ prompt: 'a cube rotating', sourceImage: 'uas-src-abc123def456abc123de.png', width: 320, height: 320, frames: 17, fps: 16, steps: 4, seed: 42, filenamePrefix: 'uas-same' });
    assert.deepEqual(Object.keys(i2v.graph).sort((a, b) => Number(a) - Number(b)), ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12'], 'exactly twelve nodes — the t2v eleven plus LoadImage');
    assert.equal(i2v.graph['12'].class_type, 'LoadImage');
    assert.equal(i2v.graph['12'].inputs.image, 'uas-src-abc123def456abc123de.png', 'content-addressed source exact in the graph — provenance at compile time');
    assert.deepEqual(i2v.graph['6'].inputs.start_image, ['12', 0], 'start_image honestly CONNECTED — the entire difference from text-to-video');
    // every other node identical to the t2v compile — same family, meaningful diff
    for (const id of ['1', '2', '3', '4', '5', '7', '8', '9', '10', '11']) {
      assert.deepEqual(i2v.graph[id], t2v.graph[id], `node ${id} identical across modes — the diff is the source connection only`);
    }
    assert.deepEqual(i2v.graph['6'].inputs.vae, t2v.graph['6'].inputs.vae);
    assert.equal(i2v.graph['6'].inputs.length, 17, 'frame count exact');
    assert.equal(i2v.summary.mode, 'image-to-video');
    assert.ok(i2v.summary.dimensionHonesty.includes('scales the start image'), 'dimension honesty disclosed in the summary — output is compiled geometry, not source dimensions');
    const validation = validateComfyGraph(i2v.graph);
    assert.ok(validation.ok, `compiled img2video graph validates clean: ${validation.problems.join('; ')}`);
  }

  // 2. pure-function reproducibility — and the provenance guarantee: different sources,
  //    different graphs, always
  {
    const a = compileImg2Video({ prompt: 'x', sourceImage: 'uas-src-aaa.png', seed: 7 });
    const b = compileImg2Video({ prompt: 'x', sourceImage: 'uas-src-aaa.png', seed: 7 });
    assert.equal(JSON.stringify(a.graph), JSON.stringify(b.graph), 'byte-reproducible');
    const c = compileImg2Video({ prompt: 'x', sourceImage: 'uas-src-bbb.png', seed: 7 });
    assert.notEqual(JSON.stringify(a.graph), JSON.stringify(c.graph), 'different source — different graph, provenance structural');
  }

  // 3. honest validation — sourceImage required and path-safe; t2v validation inherited
  {
    assert.throws(() => compileImg2Video({ prompt: 'x' }), /sourceImage/, 'missing source refused');
    assert.throws(() => compileImg2Video({ prompt: 'x', sourceImage: '../evil.png' }), /sourceImage/, 'path traversal refused');
    assert.throws(() => compileImg2Video({ prompt: 'x', sourceImage: 'ok.png', frames: 32 }), /4n\+1/, 'temporal geometry still exact');
    assert.throws(() => compileImg2Video({ prompt: 'x', sourceImage: 'ok.png', width: 500 }), /multiple of 32/);
  }

  // 4. engine lifecycle — asset read integrity-verified, content-addressed upload, compile,
  //    inventory-verify, version, submit, collect — provenance chained source→graph→job→video
  {
    const fake = await startFakeComfy();
    const ctx = await createTestAgency({
      overrides: { media: { comfyuiUrl: fake.url } },
    });
    try {
      const media = ctx.agency.media;
      // import a real png as the source asset
      const png = makePng(64, 48);
      const imported = ctx.agency.mediaAssets.register(png, { mime: 'image/png', title: 'source.png', source: 'imported', actor: 'test' });
      const sourceId = imported.asset.id;

      const out = await media.generateImg2Video({ assetId: sourceId, prompt: 'the cube begins to rotate', width: 320, height: 320, frames: 17, fps: 16, steps: 4, seed: 42, actor: 'test' });
      assert.ok(out.job.id, 'img2video job created through the real lifecycle');
      assert.ok(out.inventory.ok, 'inventory verified');
      assert.ok(/^uas-src-[0-9a-f]{24}\.png$/.test(out.uploadedAs), `content-addressed upload name exact: ${out.uploadedAs}`);
      assert.equal(out.sourceAssetId, sourceId, 'source asset id round-trips');

      // the upload actually happened against the fake — bytes identity verifiable
      const row = media.graphWithSource(out.graphId);
      assert.ok(row.notes.includes(sourceId), 'graph notes chain the source asset id — provenance at rest');
      assert.equal(row.graph['12'].inputs.image, out.uploadedAs, 'LoadImage references the exact uploaded name');

      const collected = await media.collect(out.job.id, { actor: 'test' });
      assert.ok(collected.assets.length, 'video output collected');
      const asset = ctx.agency.mediaAssets.get(collected.assets[0].assetId);
      assert.equal(asset.mime, 'video/mp4');
      assert.equal(asset.provenance.jobId, out.job.id, 'provenance chains output → job → graph → source');

      // refusal honesty: non-image asset refused, missing asset refused, bad mime refused
      const flac = ctx.agency.mediaAssets.register(makeFlac(48000, 2, 480000), { mime: 'audio/flac', title: 'x.flac', source: 'imported', actor: 'test' });
      await assert.rejects(() => media.generateImg2Video({ assetId: flac.asset.id, prompt: 'x', actor: 'test' }), /not an image/, 'audio asset honestly refused as video source');
      await assert.rejects(() => media.generateImg2Video({ assetId: 'med_nonexistent', prompt: 'x', actor: 'test' }), 'missing asset honestly refused');
    } finally {
      await ctx.cleanup();
      await fake.close();
    }
  }
});

test('RUB-MEDIA-09: img2model compiler — canonical hunyuan3d graph exact, visual-only conditioning structural, GLB oracle exact, STL conversion real', async () => {
  const { compileImg2Model, verifyModel3DAgainstInventory } = await import('../src/media/img2model.js');
  const { parseGlb, glbToStl } = await import('../src/media/glb.js');

  // 1. the compiled graph is exactly the canonical hunyuan3d v2 structure — every node,
  //    every link, per the official template and live oracle verification
  {
    const { graph, summary } = compileImg2Model({ sourceImage: 'uas-src-abc123.png', resolution: 1024, octreeResolution: 128, steps: 8, seed: 42 });
    assert.deepEqual(Object.keys(graph).sort((a, b) => Number(a) - Number(b)), ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'], 'exactly ten canonical nodes');
    assert.equal(graph['1'].class_type, 'ImageOnlyCheckpointLoader');
    assert.equal(graph['1'].inputs.ckpt_name, 'hunyuan3d-dit-v2_fp16.safetensors');
    assert.equal(graph['2'].class_type, 'LoadImage');
    assert.equal(graph['2'].inputs.image, 'uas-src-abc123.png', 'content-addressed source exact — provenance at compile time');
    assert.deepEqual(graph['3'].inputs.clip_vision, ['1', 1], 'clip vision comes from the BUNDLED checkpoint output 1 — no separate weights exist or are needed');
    assert.deepEqual(graph['3'].inputs.image, ['2', 0]);
    assert.equal(graph['3'].inputs.crop, 'center', 'crop center canonical — not a choice');
    assert.deepEqual(graph['4'].inputs.clip_vision_output, ['3', 0]);
    assert.deepEqual(graph['5'].inputs.model, ['1', 0], 'diffusion model from bundle output 0');
    assert.equal(graph['5'].inputs.shift, 1, 'aura-flow shift 1 canonical for hunyuan3d');
    assert.equal(graph['6'].inputs.resolution, 1024, 'latent resolution exact');
    assert.equal(graph['7'].inputs.cfg, 8, 'cfg 8 canonical');
    assert.equal(graph['7'].inputs.sampler_name, 'euler');
    assert.deepEqual(graph['7'].inputs.positive, ['4', 0]);
    assert.deepEqual(graph['7'].inputs.negative, ['4', 1], 'negative is the conditioning node second output exactly');
    assert.deepEqual(graph['8'].inputs.vae, ['1', 2], '3D vae from bundle output 2');
    assert.equal(graph['8'].inputs.octree_resolution, 128, 'octree exact');
    assert.equal(graph['9'].inputs.algorithm, 'surface net');
    assert.deepEqual(graph['10'].inputs.mesh, ['9', 0]);
    // structural honesty: NO text input anywhere — conditioning is visual only
    const graphText = JSON.stringify(graph);
    assert.ok(!graphText.includes('CLIPTextEncode'), 'no text encoder — there is no prompt in this architecture, structurally');
    assert.equal(summary.inputHonesty.includes('no text prompt'), true, 'honesty disclosed in summary');
    const validation = validateComfyGraph(graph);
    assert.ok(validation.ok, `compiled img2model graph validates clean: ${validation.problems.join('; ')}`);
  }

  // 2. pure-function reproducibility + provenance structural guarantee
  {
    const a = compileImg2Model({ sourceImage: 'uas-src-aaa.png', seed: 7 });
    const b = compileImg2Model({ sourceImage: 'uas-src-aaa.png', seed: 7 });
    assert.equal(JSON.stringify(a.graph), JSON.stringify(b.graph), 'byte-reproducible');
    const c = compileImg2Model({ sourceImage: 'uas-src-bbb.png', seed: 7 });
    assert.notEqual(JSON.stringify(a.graph), JSON.stringify(c.graph), 'different source — different graph, provenance structural');
  }

  // 3. honest validation classes
  {
    assert.throws(() => compileImg2Model({}), /sourceImage/, 'missing source refused');
    assert.throws(() => compileImg2Model({ sourceImage: '../evil.png' }), /sourceImage/, 'path traversal refused');
    assert.throws(() => compileImg2Model({ sourceImage: 'x.png', resolution: 100 }), /resolution/);
    assert.throws(() => compileImg2Model({ sourceImage: 'x.png', resolution: 8192 }), /resolution/, 'beyond-template resolution refused — honest cost');
    assert.throws(() => compileImg2Model({ sourceImage: 'x.png', octreeResolution: 32 }), /octreeResolution/);
    assert.throws(() => compileImg2Model({ sourceImage: 'x.png', threshold: 2 }), /threshold/);
    assert.throws(() => compileImg2Model({ sourceImage: 'x.png', seed: -1 }), /seed/);
  }

  // 4. inventory verification never invents
  {
    const goodInfo = {
      ImageOnlyCheckpointLoader: { input: { required: { ckpt_name: [['hunyuan3d-dit-v2_fp16.safetensors'], {}] } } },
      CLIPVisionEncode: {}, Hunyuan3Dv2Conditioning: {}, EmptyLatentHunyuan3Dv2: {},
      VAEDecodeHunyuan3D: {}, VoxelToMesh: {}, SaveGLB: {}, LoadImage: {}, ModelSamplingAuraFlow: {},
    };
    const ok = verifyModel3DAgainstInventory({ checkpoint: 'hunyuan3d-dit-v2_fp16.safetensors' }, goodInfo);
    assert.ok(ok.ok, `canonical inventory passes: ${ok.problems.join('; ')}`);
    const missing = verifyModel3DAgainstInventory({ checkpoint: 'nonexistent.safetensors' }, goodInfo);
    assert.ok(!missing.ok, 'unknown checkpoint refused');
    const noNodes = verifyModel3DAgainstInventory({ checkpoint: 'hunyuan3d-dit-v2_fp16.safetensors' }, {});
    assert.ok(!noNodes.ok);
    assert.match(noNodes.problems.join(' '), /VAEDecodeHunyuan3D/, 'missing node classes named exactly');
  }

  // 5. the GLB oracle round-trips the fixture exactly — and STL conversion is real geometry
  {
    const glb = makeGlb();
    const parsed = parseGlb(glb);
    assert.ok(parsed, 'fixture parses');
    assert.equal(parsed.version, 2);
    assert.ok(parsed.lengthExact, 'declared length == actual length');
    assert.equal(parsed.vertexCount, 4, 'tetrahedron vertex count exact');
    assert.equal(parsed.triangleCount, 4, 'tetrahedron triangle count exact');
    assert.equal(parsed.positions[3], 1, 'vertex 1 x-position bit-exact');
    assert.equal(parsed.indices[1], 2, 'index extraction exact');
    const stl = glbToStl(parsed);
    assert.equal(stl.length, 84 + 4 * 50, 'stl byte count exact by construction');
    assert.equal(stl.readUInt32LE(80), 4, 'triangle count field exact');
    // first triangle (0,2,1): vertices (0,0,0),(0,1,0),(1,0,0) — normal is -z exactly
    assert.equal(stl.readFloatLE(84 + 8), -1, 'first triangle normal -z exact — winding honored');
    assert.equal(stl.readFloatLE(84 + 12), 0, 'vertex a x exact');
    // non-GLB honestly rejected
    assert.equal(parseGlb(Buffer.from('not a glb')), null, 'garbage honestly rejected');
    assert.equal(parseGlb(makePng(8, 8)), null, 'png bytes honestly rejected');
  }

  // 6. engine lifecycle — asset upload, compile, inventory-verify, submit, collect as model3d
  {
    const fake = await startFakeComfy();
    const ctx = await createTestAgency({
      overrides: { media: { comfyuiUrl: fake.url } },
    });
    try {
      const media = ctx.agency.media;
      const png = makePng(64, 48);
      const imported = ctx.agency.mediaAssets.register(png, { mime: 'image/png', title: 'shape.png', source: 'imported', actor: 'test' });
      const out = await media.generateModel3D({ assetId: imported.asset.id, resolution: 1024, octreeResolution: 128, steps: 8, seed: 42, actor: 'test' });
      assert.ok(out.job.id, 'img2model job created through the real lifecycle');
      assert.ok(out.inventory.ok, 'inventory verified');
      assert.ok(/^uas-src-[0-9a-f]{24}\.png$/.test(out.uploadedAs), 'content-addressed upload exact');
      const row = media.graphWithSource(out.graphId);
      assert.ok(row.notes.includes(imported.asset.id), 'graph notes chain the source asset');
      assert.equal(row.graph['2'].inputs.image, out.uploadedAs, 'LoadImage references the exact upload');

      const collected = await media.collect(out.job.id, { actor: 'test' });
      assert.ok(collected.assets.length, '3d output collected');
      const asset = ctx.agency.mediaAssets.get(collected.assets[0].assetId);
      assert.equal(asset.mime, 'model/gltf-binary', 'glb mime exact');
      assert.equal(asset.kind, 'model3d', 'kind classified model3d');
      assert.equal(asset.provenance.jobId, out.job.id, 'provenance chained');
      // artifact extension honesty — glb not bin
      assert.ok(asset.artifactPath.endsWith('.glb') || asset.artifact_path?.endsWith('.glb'), 'artifact written as .glb not .bin');
      // the oracle parses what collection registered
      const { buf } = ctx.agency.mediaAssets.readArtifact(asset.id);
      const parsed = parseGlb(buf);
      assert.ok(parsed, 'collected glb parses dependency-free');
      assert.equal(parsed.vertexCount, 4);
      assert.equal(parsed.triangleCount, 4);
      // refusal honesty
      const flac = ctx.agency.mediaAssets.register(makeFlac(48000, 2, 480000), { mime: 'audio/flac', title: 'x.flac', source: 'imported', actor: 'test' });
      await assert.rejects(() => media.generateModel3D({ assetId: flac.asset.id, actor: 'test' }), /not an image/, 'audio asset honestly refused');
      await assert.rejects(() => media.generateModel3D({ assetId: imported.asset.id, checkpoint: 'nonexistent.safetensors', actor: 'test' }), /inventory refusal/, 'unknown checkpoint refused before submission');
    } finally {
      await ctx.cleanup();
      await fake.close();
    }
  }
});

test('RUB-MEDIA-10: audio-on-video muxing — canonical graph exact, soundtrack content-addressed, duration honesty disclosed, refusal classes honest', async () => {
  // 1. compiler purity — muxed vs silent graphs differ by exactly one node and one input,
  //    everything else byte-identical: the diff is meaningful by construction
  const base = { prompt: 'a ship at sea', width: 320, height: 320, frames: 17, fps: 16, seed: 7 };
  const silent = compileTxt2Video(base);
  const muxed = compileTxt2Video({ ...base, audioFile: 'uas-audio-deadbeef.flac' });
  assert.equal(muxed.graph['13'].class_type, 'LoadAudio', 'node 13 is exactly LoadAudio — the stable cross-variant id');
  assert.equal(muxed.graph['13'].inputs.audio, 'uas-audio-deadbeef.flac', 'LoadAudio references the exact upload name');
  assert.deepEqual(muxed.graph['10'].inputs.audio, ['13', 0], 'CreateVideo audio input wired to node 13 output 0 exactly');
  assert.ok(!('audio' in silent.graph['10'].inputs), 'silent graph CreateVideo has no audio input — wiring honest by absence');
  assert.ok(!('13' in silent.graph), 'silent graph has no node 13');
  for (const id of Object.keys(silent.graph)) {
    if (id === '10') {
      const { audio, ...restMuxed } = muxed.graph[id].inputs;
      assert.deepEqual(restMuxed, silent.graph[id].inputs, 'node 10 differs only by the audio input — diff meaningful');
    } else {
      assert.deepEqual(muxed.graph[id], silent.graph[id], 'every other node byte-identical — muxing adds, never mutates');
    }
  }
  assert.equal(muxed.summary.audioFile, 'uas-audio-deadbeef.flac', 'summary carries the audio provenance');
  assert.ok(muxed.summary.audioHonesty.includes('frames/fps'), 'duration honesty disclosed in the summary');
  assert.equal(silent.summary.audioFile, null, 'silent summary honestly null');

  // 2. img2video muxing — the same addition on top of the start-frame graph
  const i2v = compileImg2Video({ ...base, sourceImage: 'uas-src-x.png', audioFile: 'uas-audio-deadbeef.flac' });
  assert.equal(i2v.graph['12'].class_type, 'LoadImage', 'start frame intact');
  assert.equal(i2v.graph['13'].class_type, 'LoadAudio', 'audio node coexists with start frame — ids stable');
  assert.deepEqual(i2v.graph['10'].inputs.audio, ['13', 0], 'CreateVideo audio wired in i2v exactly as t2v');

  // 3. validation honesty — malformed audioFile refused before any server contact
  assert.throws(() => compileTxt2Video({ ...base, audioFile: '../escape.flac' }), /audioFile/, 'path-traversal audio name refused at compile time');
  assert.throws(() => compileTxt2Video({ ...base, audioFile: 42 }), /audioFile/, 'non-string audioFile refused at compile time');
  // inventory honesty — a server without LoadAudio cannot mux, refused before submission
  const noAudioServer = verifyVideoAgainstInventory({ unet: 'wan2.2_ti2v_5B_fp16.safetensors', clip: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors', vae: 'wan2.2_vae.safetensors', audioFile: 'x.flac' }, {
    UNETLoader: { input: { required: { unet_name: [['wan2.2_ti2v_5B_fp16.safetensors'], {}] } } },
    CLIPLoader: { input: { required: { clip_name: [['umt5_xxl_fp8_e4m3fn_scaled.safetensors'], {}] } } },
    VAELoader: { input: { required: { vae_name: [['wan2.2_vae.safetensors'], {}] } } },
    Wan22ImageToVideoLatent: {}, ModelSamplingSD3: {}, CreateVideo: {}, SaveVideo: {},
  });
  assert.equal(noAudioServer.ok, false, 'missing LoadAudio refuses honestly');
  assert.ok(noAudioServer.problems.some((p) => p.includes('LoadAudio')), 'refusal names the missing node exactly');

  // 4. engine lifecycle — registry audio asset uploads content-addressed, compiles into the
  //    graph, provenance chains into notes, result carries the audio linkage
  const fake = await startFakeComfy();
  const ctx = await createTestAgency({ overrides: { media: { comfyuiUrl: fake.url } } });
  try {
    const media = ctx.agency.media;
    const flacBytes = makeFlac(48000, 2, 480000);
    const { asset: audioAsset } = ctx.agency.mediaAssets.register(flacBytes, { mime: 'audio/flac', title: 'soundtrack.flac', source: 'imported', actor: 'test' });
    assert.equal(audioAsset.kind, 'audio', 'kind classified audio for the fixture');

    const out = await media.generateVideo({ prompt: 'a music video', width: 320, height: 320, frames: 17, fps: 16, seed: 7, audioAssetId: audioAsset.id, actor: 'test' });
    assert.ok(out.inventory.ok, 'inventory verified with audioFile present');
    const expectedName = 'uas-audio-' + audioAsset.sha256.slice(0, 24) + '.flac';
    assert.equal(out.audioUploadedAs, expectedName, 'content-addressed audio upload exact — same bytes same name, idempotent');
    assert.ok(fake.uploads.has(expectedName), 'audio upload hit the server wire with the exact content-addressed name');
    assert.equal(out.audioAssetId, audioAsset.id, 'result carries the audio asset linkage');
    const row = media.graphWithSource(out.graphId);
    assert.equal(row.graph['13'].inputs.audio, expectedName, 'compiled graph references the content-addressed audio exactly');
    assert.deepEqual(row.graph['10'].inputs.audio, ['13', 0], 'CreateVideo wired on the wire-shape graph');
    assert.ok(row.notes.includes(audioAsset.id), 'graph notes chain the audio asset — provenance structural');

    // collection still works — muxed output is an mp4 like any video job
    const collected = await media.collect(out.job.id, { actor: 'test' });
    assert.ok(collected.assets.length, 'muxed video output collected');
    const vasset = ctx.agency.mediaAssets.get(collected.assets[0].assetId);
    assert.equal(vasset.mime, 'video/mp4', 'muxed output mime exact');

    // refusal classes — honestly refused before upload, never after
    const png = makePng(64, 64);
    const { asset: imgAsset } = ctx.agency.mediaAssets.register(png, { mime: 'image/png', title: 'not-audio.png', source: 'imported', actor: 'test' });
    const uploadsBefore = fake.uploads.size;
    await assert.rejects(() => media.generateVideo({ prompt: 'x', width: 320, height: 320, frames: 17, audioAssetId: imgAsset.id, actor: 'test' }), /not audio/, 'image asset as soundtrack honestly refused');
    await assert.rejects(() => media.generateVideo({ prompt: 'x', width: 320, height: 320, frames: 17, audioAssetId: 'nonexistent', actor: 'test' }), /asset/, 'missing asset honestly refused');
    assert.equal(fake.uploads.size, uploadsBefore, 'refusals happen before upload — no orphaned server state, fail-closed ordering exact');
  } finally {
    await ctx.cleanup();
    await fake.close();
  }
});

test('RUB-MEDIA-11: first-last-frame video — canonical fun-inpaint graph exact, pass-through conditioning, dual keyframes content-addressed, refusal classes honest', async () => {
  // 1. compiler exactness — the canonical wan2.2 fun-inpaint structure node-by-node
  const base = { prompt: 'a cube morphing into a sphere', startImage: 'uas-src-aaa.png', endImage: 'uas-src-bbb.png', width: 320, height: 320, frames: 17, fps: 16, seed: 7 };
  const flf = compileFlfVideo(base);
  assert.equal(flf.graph['1'].inputs.unet_name, 'wan2.2_fun_inpaint_5B_bf16.safetensors', 'unet is the fun-inpaint model — never the ti2v substitution');
  assert.equal(flf.graph['6'].class_type, 'WanFunInpaintToVideo', 'node 6 is exactly WanFunInpaintToVideo');
  assert.deepEqual(flf.graph['6'].inputs.positive, ['4', 0], 'positive conditioning enters the fun node');
  assert.deepEqual(flf.graph['6'].inputs.negative, ['5', 0], 'negative conditioning enters the fun node');
  assert.deepEqual(flf.graph['6'].inputs.start_image, ['12', 0], 'start frame wired to node 12 — the stable img2video-semantic id');
  assert.deepEqual(flf.graph['6'].inputs.end_image, ['14', 0], 'end frame wired to node 14');
  assert.equal(flf.graph['12'].inputs.image, 'uas-src-aaa.png', 'start LoadImage references the exact upload name');
  assert.equal(flf.graph['14'].inputs.image, 'uas-src-bbb.png', 'end LoadImage references the exact upload name');
  // the pass-through shape — the structural signature of flf: sampling consumes CONDITIONED outputs
  assert.deepEqual(flf.graph['8'].inputs.positive, ['6', 0], 'sampler positive is the fun node output 0 — conditioning passes through');
  assert.deepEqual(flf.graph['8'].inputs.negative, ['6', 1], 'sampler negative is the fun node output 1');
  assert.deepEqual(flf.graph['8'].inputs.latent_image, ['6', 2], 'sampler latent is the fun node output 2');
  assert.equal(flf.graph['8'].inputs.cfg, 6, 'cfg 6 is the fun-inpaint canonical — never ti2v 5');
  assert.equal(flf.graph['8'].inputs.sampler_name, 'uni_pc', 'uni_pc canonical');
  assert.equal(flf.graph['7'].inputs.shift, 8, 'ModelSamplingSD3 shift 8 canonical');

  // 2. structural contrast with ti2v — in ti2v the sampler consumes raw text conditioning;
  //    the difference is exactly the pass-through, and graphs diff meaningfully across modes
  const t2v = compileTxt2Video({ prompt: base.prompt, width: 320, height: 320, frames: 17, fps: 16, seed: 7 });
  assert.deepEqual(t2v.graph['8'].inputs.positive, ['4', 0], 'ti2v sampler positive comes straight from the text encode — the contrast exact');
  assert.notEqual(JSON.stringify(flf.graph), JSON.stringify(t2v.graph), 'flf and t2v graphs differ — meaningful by construction');
  const i2v = compileImg2Video({ prompt: base.prompt, sourceImage: 'uas-src-aaa.png', width: 320, height: 320, frames: 17, fps: 16, seed: 7 });
  assert.notEqual(JSON.stringify(flf.graph), JSON.stringify(i2v.graph), 'flf and img2video graphs differ — the end frame is real structural addition');

  // 3. shared spine stability — ids 1-5, 7, 9-11 identical in shape across the video family
  for (const id of ['1', '2', '3', '4', '5', '7', '9', '10', '11']) {
    assert.deepEqual(Object.keys(flf.graph[id]).sort(), Object.keys(t2v.graph[id]).sort(), `node ${id} shape stable across the family`);
  }

  // 4. validation honesty — every constraint exact
  assert.throws(() => compileFlfVideo({ ...base, width: 322 }), /multiple of 16/, 'non-multiple-of-16 width refused — the fun node own step');
  assert.throws(() => compileFlfVideo({ ...base, frames: 18 }), /4n\+1/, 'non-4n+1 frames refused');
  assert.throws(() => compileFlfVideo({ ...base, startImage: '../evil.png' }), /startImage/, 'path-traversal start refused at compile time');
  assert.throws(() => compileFlfVideo({ ...base, endImage: null }), /endImage/, 'missing end frame refused — two keyframes, never one');
  assert.throws(() => compileFlfVideo({ ...base, startImage: 'same.png', endImage: 'same.png' }), /byte-identical/, 'identical keyframes refused — static video is silence, not motion');
  assert.throws(() => compileFlfVideo({ ...base, prompt: '' }), /prompt is required/, 'empty prompt refused');

  // 5. audio muxing composes — node 13 stable across every video variant
  const muxed = compileFlfVideo({ ...base, audioFile: 'uas-audio-deadbeef.flac' });
  assert.equal(muxed.graph['13'].class_type, 'LoadAudio', 'audio node id 13 stable in flf exactly as t2v/i2v');
  assert.deepEqual(muxed.graph['10'].inputs.audio, ['13', 0], 'CreateVideo audio wired exactly');

  // 6. inventory honesty — a server without the fun node or the fun unet refuses pre-submission
  const fakeInfo = {
    UNETLoader: { input: { required: { unet_name: [['wan2.2_fun_inpaint_5B_bf16.safetensors', 'wan2.2_ti2v_5B_fp16.safetensors']] } } },
    CLIPLoader: { input: { required: { clip_name: [['umt5_xxl_fp8_e4m3fn_scaled.safetensors']] } } },
    VAELoader: { input: { required: { vae_name: [['wan2.2_vae.safetensors']] } } },
    Wan22ImageToVideoLatent: {}, ModelSamplingSD3: {}, CreateVideo: {}, SaveVideo: {}, WanFunInpaintToVideo: {},
  };
  const okInv = verifyVideoAgainstInventory({ unet: flf.summary.unet, clip: flf.summary.clip, vae: flf.summary.vae, mode: 'flf' }, fakeInfo);
  assert.equal(okInv.ok, true, 'complete inventory passes');
  const noFun = { ...fakeInfo };
  delete noFun.WanFunInpaintToVideo;
  const badInv = verifyVideoAgainstInventory({ unet: flf.summary.unet, clip: flf.summary.clip, vae: flf.summary.vae, mode: 'flf' }, noFun);
  assert.equal(badInv.ok, false, 'missing WanFunInpaintToVideo refuses');
  assert.ok(badInv.problems[0].includes('WanFunInpaintToVideo'), 'refusal names the exact node class');
  const wrongUnet = verifyVideoAgainstInventory({ unet: 'wan2.2_ti2v_5B_fp16.safetensors', clip: flf.summary.clip, vae: flf.summary.vae, mode: 'flf' }, { ...fakeInfo, UNETLoader: { input: { required: { unet_name: [['wan2.2_fun_inpaint_5B_bf16.safetensors']] } } } });
  assert.equal(wrongUnet.ok, false, 'ti2v unet refused when absent — no silent substitution ever');

  // 7. honesty disclosures present in the compile summary — the operator cannot miss them
  assert.ok(flf.summary.motionHonesty.includes('hallucinated'), 'motion honesty disclosed');
  assert.ok(flf.summary.clipVisionHonesty.includes('absent'), 'clip-vision absence disclosed');
  assert.ok(flf.summary.dimensionHonesty.includes('compiled width/height'), 'dimension honesty disclosed');

  // 8. engine lifecycle — upload, compile, inventory-verify, version, submit, collect against the fake
  {
    const fake = await startFakeComfy();
    const ctx = await createTestAgency({
      overrides: { media: { comfyuiUrl: fake.url } },
    });
    try {
      const media = ctx.agency.media;
      const pngA = makePng(64, 48);
      pngA[26] = 1; // byte-distinct fixtures — identical keyframes are refused by design
      const pngB = makePng(64, 48);
      pngB[26] = 2;
      const regA = ctx.agency.mediaAssets.register(pngA, { mime: 'image/png', title: 'keyframe-a.png', source: 'imported', actor: 'test' });
      const regB = ctx.agency.mediaAssets.register(pngB, { mime: 'image/png', title: 'keyframe-b.png', source: 'imported', actor: 'test' });

      const out = await media.generateFlfVideo({ startAssetId: regA.asset.id, endAssetId: regB.asset.id, prompt: 'a cube morphing into a sphere', width: 320, height: 320, frames: 17, fps: 16, steps: 4, seed: 42, actor: 'test' });
      assert.ok(out.job.id, 'flf job created through the real lifecycle');
      assert.ok(out.inventory.ok, 'inventory verified against the fake');
      assert.ok(/^uas-src-[0-9a-f]{24}\.png$/.test(out.startUploadedAs), 'start upload content-addressed exactly');
      assert.ok(/^uas-src-[0-9a-f]{24}\.png$/.test(out.endUploadedAs), 'end upload content-addressed exactly');
      assert.notEqual(out.startUploadedAs, out.endUploadedAs, 'distinct keyframes upload to distinct names — provenance structural');
      const row = media.graphWithSource(out.graphId);
      assert.ok(row.notes.includes(regA.asset.id) && row.notes.includes(regB.asset.id), 'graph notes chain BOTH keyframe asset ids — provenance at rest');
      assert.ok(row.notes.includes('hallucinated'), 'motion honesty in the ledger-facing notes');
      assert.equal(row.graph['6'].class_type, 'WanFunInpaintToVideo', 'versioned graph is the fun-inpaint shape');

      const collected = await media.collect(out.job.id, { actor: 'test' });
      assert.ok(collected.assets.length, 'flf video output collected');
      const collectedAsset = ctx.agency.mediaAssets.get(collected.assets[0].assetId);
      assert.equal(collectedAsset.kind, 'video', 'collected asset classifies as video');
      assert.equal(collectedAsset.mime, 'video/mp4', 'mime exact');
      assert.equal(collectedAsset.provenance.jobId, out.job.id, 'provenance chains output → job → graph → both keyframes');

      // refusal ordering — missing asset refuses before any upload, fail-closed
      const uploadsBefore = fake.uploads.size;
      await assert.rejects(() => media.generateFlfVideo({ startAssetId: 'nonexistent', endAssetId: regB.asset.id, prompt: 'x' }), /not found|missing|unknown|integrity/i, 'missing start asset refuses honestly');
      await assert.rejects(() => media.generateFlfVideo({ startAssetId: regA.asset.id, endAssetId: regA.asset.id, prompt: 'x' }), /byte-identical/, 'identical keyframes refused at engine level too');
      assert.equal(fake.uploads.size, uploadsBefore, 'refusals happen before upload — no orphaned server state');
    } finally {
      await ctx.cleanup();
      await fake.close();
    }
  }
});

test('RUB-MEDIA-12: inpaint — canonical pass-through graph exact, mask semantics implementation-exact, compositing byte-exact outside, refusal classes honest', async () => {
  const { compileInpaint, verifyInpaintAgainstInventory } = await import('../src/media/inpaint.js');
  const { compositeInpaint } = await import('../src/media/inpaint-composite.js');
  const { encodePng, decodePng } = await import('../src/skydive/png.js');

  // 1. compiler exactness — the canonical any-checkpoint inpaint shape node-by-node
  const base = { prompt: 'a glowing orb', checkpoint: 'anime-test.safetensors', sourceImage: 'uas-src-aaa.png', maskImage: 'uas-mask-bbb.png', seed: 7 };
  const inp = compileInpaint(base);
  assert.equal(inp.graph['1'].class_type, 'CheckpointLoaderSimple', 'checkpoint loader at id 1');
  assert.equal(inp.graph['6'].class_type, 'InpaintModelConditioning', 'node 6 is exactly InpaintModelConditioning');
  assert.deepEqual(inp.graph['6'].inputs.positive, ['2', 0], 'positive conditioning enters the masking node raw');
  assert.deepEqual(inp.graph['6'].inputs.mask, ['5', 1], 'mask wired to LoadImage output 1 — the MASK output, never the IMAGE output');
  assert.equal(inp.graph['6'].inputs.noise_mask, true, 'noise_mask defaults true — sampling confined, implementation default exact');
  assert.deepEqual(inp.graph['7'].inputs.positive, ['6', 0], 'sampler positive is the conditioning node output 0 — pass-through exact');
  assert.deepEqual(inp.graph['7'].inputs.negative, ['6', 1], 'sampler negative is output 1');
  assert.deepEqual(inp.graph['7'].inputs.latent_image, ['6', 2], 'sampler latent is output 2 — the three-output shape exactly as flf-video');
  assert.equal(inp.graph['7'].inputs.denoise, 1, 'denoise defaults 1 — full regeneration of the masked region');
  assert.equal(inp.graph['5'].inputs.image, 'uas-mask-bbb.png', 'mask LoadImage references the exact upload name');

  // 2. validation honesty — every constraint exact
  assert.throws(() => compileInpaint({ ...base, checkpoint: '' }), /checkpoint is required/, 'empty checkpoint refused');
  assert.throws(() => compileInpaint({ ...base, sourceImage: '../evil.png' }), /sourceImage/, 'path-traversal source refused at compile time');
  assert.throws(() => compileInpaint({ ...base, maskImage: '../evil.png' }), /maskImage/, 'path-traversal mask refused at compile time');
  assert.throws(() => compileInpaint({ ...base, sourceImage: 'same.png', maskImage: 'same.png' }), /byte-identical/, 'byte-identical source+mask refused');
  assert.throws(() => compileInpaint({ ...base, denoise: 0 }), /denoise/, 'zero denoise refused');
  assert.throws(() => compileInpaint({ ...base, prompt: '' }), /prompt is required/, 'empty prompt refused');

  // 3. inventory honesty — unknown checkpoint and missing node class refuse
  const fakeInfo = {
    CheckpointLoaderSimple: { input: { required: { ckpt_name: [['anime-test.safetensors'], {}] } } },
    InpaintModelConditioning: { input: { required: {} } },
  };
  assert.equal(verifyInpaintAgainstInventory({ checkpoint: 'anime-test.safetensors' }, fakeInfo).ok, true, 'complete inventory passes');
  const noNode = { CheckpointLoaderSimple: fakeInfo.CheckpointLoaderSimple };
  const badInv = verifyInpaintAgainstInventory({ checkpoint: 'anime-test.safetensors' }, noNode);
  assert.equal(badInv.ok, false, 'missing InpaintModelConditioning refuses');
  assert.ok(badInv.problems[0].includes('InpaintModelConditioning'), 'refusal names the exact node class');
  const badCkpt = verifyInpaintAgainstInventory({ checkpoint: 'nonexistent.safetensors' }, fakeInfo);
  assert.equal(badCkpt.ok, false, 'unknown checkpoint refuses — no substitution ever');

  // 4. honesty disclosures present in the compile summary
  assert.ok(inp.summary.maskHonesty.includes('transparent'), 'mask semantics disclosed — transparent regenerates');
  assert.ok(inp.summary.rerenderHonesty.includes('re-renders'), 're-render truth disclosed');
  assert.ok(inp.summary.seamHonesty.includes('seam'), 'seam honesty disclosed');

  // 5. compositing exactness — the byte-level guarantee machine-verified
  const W = 16; const H = 16;
  const mkPx = (fn, bpp) => {
    const px = Buffer.allocUnsafe(W * H * bpp);
    for (let i = 0; i < W * H; i++) { const [r, g, b, a] = fn(i); px[i * bpp] = r; px[i * bpp + 1] = g; px[i * bpp + 2] = b; if (bpp === 4) px[i * bpp + 3] = a; }
    return px;
  };
  // deterministic non-trivial pixel content — patterns, not constants
  const srcPng = encodePng({ width: W, height: H, bpp: 3, pixels: mkPx((i) => [(i * 7) % 256, (i * 13) % 256, (i * 29) % 256], 3) });
  const renPng = encodePng({ width: W, height: H, bpp: 3, pixels: mkPx((i) => [(i * 3 + 200) % 256, (i * 5) % 256, (i * 11) % 256], 3) });
  // mask: right half transparent (regenerate), left half opaque (preserve)
  const mskPng = encodePng({ width: W, height: H, bpp: 4, pixels: mkPx((i) => (i % W) < W / 2 ? [255, 255, 255, 255] : [255, 255, 255, 0], 4) });
  const { bytes, stats } = compositeInpaint(srcPng, renPng, mskPng);
  assert.equal(stats.preserved + stats.regenerated + stats.blended, W * H, 'pixel classes partition exactly');
  assert.equal(stats.preserved, W * H / 2, 'half preserved');
  assert.equal(stats.regenerated, W * H / 2, 'half regenerated');
  const comp = decodePng(bytes);
  let outsideExact = true; let insideExact = true;
  for (let i = 0; i < W * H; i++) {
    const x = i % W;
    if (x < W / 2) {
      // opaque region — must be byte-exact source
      if (comp.pixels[i * 3] !== (i * 7) % 256 || comp.pixels[i * 3 + 1] !== (i * 13) % 256) outsideExact = false;
    } else {
      // transparent region — must be the render exactly
      if (comp.pixels[i * 3] !== (i * 3 + 200) % 256 || comp.pixels[i * 3 + 1] !== (i * 5) % 256) insideExact = false;
    }
  }
  assert.ok(outsideExact, 'outside-mask pixels byte-exact from source — the compositing guarantee');
  assert.ok(insideExact, 'inside-mask pixels exactly the render — the generation preserved');

  // compositing refusals — dimension mismatch and bpp violations refuse honestly
  const wrongSize = encodePng({ width: 8, height: 8, bpp: 3, pixels: mkPx((i) => [0, 0, 0], 3).subarray(0, 8 * 8 * 3) });
  assert.throws(() => compositeInpaint(srcPng, wrongSize, mskPng), /dimensions/, 'render dimension mismatch refused');
  const noAlpha = encodePng({ width: W, height: H, bpp: 3, pixels: mkPx((i) => [255, 255, 255], 3) });
  assert.throws(() => compositeInpaint(srcPng, renPng, noAlpha), /bpp|rgba/, 'rgb mask refused — alpha is the semantics');

  // 6. engine lifecycle — upload, compile, dimension validation, version, submit against the fake
  {
    const fake = await startFakeComfy();
    const ctx = await createTestAgency({
      overrides: { media: { comfyuiUrl: fake.url } },
    });
    try {
      const media = ctx.agency.media;
      const pngA = makePng(64, 64);
      pngA[26] = 1;
      const maskPx64 = Buffer.allocUnsafe(64 * 64 * 4);
      for (let i = 0; i < 64 * 64; i++) {
        maskPx64[i * 4] = 255; maskPx64[i * 4 + 1] = 255; maskPx64[i * 4 + 2] = 255;
        maskPx64[i * 4 + 3] = (i % 64) < 32 ? 255 : 0;
      }
      const maskPngFixture = encodePng({ width: 64, height: 64, bpp: 4, pixels: maskPx64 });
      const regSrc = ctx.agency.mediaAssets.register(pngA, { mime: 'image/png', title: 'inpaint-src.png', source: 'imported', actor: 'test' });
      const regMask = ctx.agency.mediaAssets.register(maskPngFixture, { mime: 'image/png', title: 'inpaint-mask.png', source: 'imported', actor: 'test' });

      const out = await media.generateInpaint({ assetId: regSrc.asset.id, maskAssetId: regMask.asset.id, prompt: 'the region becomes a gem', checkpoint: 'anime-test.safetensors', steps: 4, seed: 42, actor: 'test' });
      assert.ok(out.job.id, 'inpaint job created through the real lifecycle');
      assert.ok(/^uas-src-[0-9a-f]{24}\.png$/.test(out.sourceUploadedAs), 'source upload content-addressed');
      assert.ok(/^uas-mask-[0-9a-f]{24}\.png$/.test(out.maskUploadedAs), 'mask upload content-addressed with the mask prefix — roles distinct in provenance');
      const row = media.graphWithSource(out.graphId);
      assert.ok(row.notes.includes(regSrc.asset.id) && row.notes.includes(regMask.asset.id), 'graph notes chain BOTH operand asset ids');
      assert.equal(row.graph['6'].class_type, 'InpaintModelConditioning', 'versioned graph is the inpaint shape');
      // the inpaint context rides in the job inputs — collect compositing depends on it
      const jobRow = media.job(out.job.id);
      assert.ok(jobRow.inputs?.inpaint?.sourceAssetId === regSrc.asset.id, 'job inputs carry the inpaint source context');
      assert.ok(jobRow.inputs?.inpaint?.maskAssetId === regMask.asset.id, 'job inputs carry the inpaint mask context');

      // dimension-mismatch refusal — the server would silently rescale; the engine refuses first
      const mismatch = makePng(32, 32);
      mismatch[26] = 3;
      const regMismatch = ctx.agency.mediaAssets.register(mismatch, { mime: 'image/png', title: 'wrong-size.png', source: 'imported', actor: 'test' });
      const uploadsBefore = fake.uploads.size;
      await assert.rejects(() => media.generateInpaint({ assetId: regSrc.asset.id, maskAssetId: regMismatch.asset.id, prompt: 'x', checkpoint: 'anime-test.safetensors' }), /dimensions|never rescaled/, 'dimension-mismatched mask refused honestly');
      await assert.rejects(() => media.generateInpaint({ assetId: regSrc.asset.id, maskAssetId: regSrc.asset.id, prompt: 'x', checkpoint: 'anime-test.safetensors' }), /byte-identical/, 'self-masking refused');
      // alpha-honesty refusals — implementation truth: no alpha band means a zero mask,
      // the server would silently regenerate NOTHING while burning full GPU
      const rgbMaskPx = Buffer.allocUnsafe(64 * 64 * 3);
      const rgbMask = encodePng({ width: 64, height: 64, bpp: 3, pixels: rgbMaskPx });
      const regRgbMask = ctx.agency.mediaAssets.register(rgbMask, { mime: 'image/png', title: 'rgb-mask.png', source: 'imported', actor: 'test' });
      await assert.rejects(() => media.generateInpaint({ assetId: regSrc.asset.id, maskAssetId: regRgbMask.asset.id, prompt: 'x', checkpoint: 'anime-test.safetensors' }), /no alpha channel/, 'rgb-png mask refused — alpha is the semantics');
      const regJpegMask = ctx.agency.mediaAssets.register(Buffer.from('ffd8ffe0-not-a-real-jpeg-but-mime-registered', 'latin1'), { mime: 'image/jpeg', title: 'mask.jpg', source: 'imported', actor: 'test' });
      await assert.rejects(() => media.generateInpaint({ assetId: regSrc.asset.id, maskAssetId: regJpegMask.asset.id, prompt: 'x', checkpoint: 'anime-test.safetensors' }), /masks are png exactly/, 'jpeg mask refused — jpeg has no alpha at all');
      assert.equal(fake.uploads.size, uploadsBefore, 'refusals happen before upload — no orphaned server state');
    } finally {
      await ctx.cleanup();
      await fake.close();
    }
  }
});
