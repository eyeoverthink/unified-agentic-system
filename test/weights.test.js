// Weights & training lane: dependency-free header parsing, inventory registry, real streaming
// downloads against loopback fixtures, user-centric dataset building, and training-job lifecycle
// with a test-owned real subprocess trainer. No network, no GPU, no mock training claims.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Store } from '../src/storage/db.js';
import { WeightInventory, parseSafetensorsHeader, parseGgufHeader } from '../src/weights/inventory.js';
import { DownloadManager, huggingFaceUrl, urlForEvidence } from '../src/weights/downloads.js';
import { TrainingEngine, validateTrainingSpec, TRAINING_BOUNDARY } from '../src/weights/training.js';
import { fetchFollowingRedirects } from '../src/net/manual-redirects.js';

function tmpdir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs) {
  for (const d of dirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await sleep(120);
  }
  return null;
}

/** Build a minimal valid safetensors file: 8-byte LE header length + JSON header + pad. */
function makeSafetensors({ tensors = 2, minBytes = 120 * 1024 } = {}) {
  const header = {
    'model.layers.0.self_attn.q_proj.weight': { dtype: 'F16', shape: [64, 64], data_offsets: [0, 8192] },
    'model.layers.0.mlp.gate_proj.weight': { dtype: 'F16', shape: [64, 256], data_offsets: [8192, 40960] },
    __metadata__: { architecture: 'testformer' },
  };
  if (tensors === 1) delete header['model.layers.0.mlp.gate_proj.weight'];
  const headerJson = Buffer.from(JSON.stringify(header), 'utf8');
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(headerJson.length), 0);
  const body = Buffer.concat([len, headerJson]);
  const pad = Math.max(0, minBytes - body.length);
  return Buffer.concat([body, Buffer.alloc(pad)]);
}

/** Build a minimal valid GGUF v3 header with general.architecture metadata. */
function makeGguf({ arch = 'testarch', name = 'test-model', minBytes = 120 * 1024 } = {}) {
  const parts = [];
  const head = Buffer.alloc(24);
  head.writeUInt32LE(0x46554747, 0); // 'GGUF'
  head.writeUInt32LE(3, 4); // version
  head.writeBigUInt64LE(7n, 8); // tensor count
  head.writeBigUInt64LE(2n, 16); // kv count
  parts.push(head);
  const writeKvString = (key, value) => {
    const kb = Buffer.from(key, 'utf8');
    const kh = Buffer.alloc(8);
    kh.writeBigUInt64LE(BigInt(kb.length), 0);
    const type = Buffer.alloc(4);
    type.writeUInt32LE(8, 0); // string type
    const vb = Buffer.from(value, 'utf8');
    const vh = Buffer.alloc(8);
    vh.writeBigUInt64LE(BigInt(vb.length), 0);
    return Buffer.concat([kh, kb, type, vh, vb]);
  };
  parts.push(writeKvString('general.architecture', arch));
  parts.push(writeKvString('general.name', name));
  const body = Buffer.concat(parts);
  const pad = Math.max(0, minBytes - body.length);
  return Buffer.concat([body, Buffer.alloc(pad)]);
}

function seedTeaching(store, { statement, kind = 'correction', examples = [], confidence = 0.8 }) {
  const id = `t-${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date().toISOString();
  store.run(
    `INSERT INTO teachings (id, kind, statement, context, agent_id, memory_id, examples_json, counterexamples_json, source, status, importance, confidence, allow_remote, feedback_positive, feedback_negative, created_by, created, updated)
     VALUES (?, ?, ?, '', NULL, NULL, ?, '[]', 'operator', 'active', 0.8, ?, 0, 0, 0, 'operator', ?, ?)`,
    id, kind, statement, JSON.stringify(examples), confidence, now, now);
  return id;
}

test('RUB-WEIGHTS-01: dependency-free header parsing, directory scan, registry lifecycle, hashing', async () => {
  const home = tmpdir('uas-w01-home-');
  const scanDir = tmpdir('uas-w01-scan-');
  const store = new Store(':memory:');
  try {
    // --- pure parsers ---
    const st = parseSafetensorsHeader(makeSafetensors());
    assert.equal(st.format, 'safetensors');
    assert.equal(st.tensors, 2);
    assert.equal(st.architecture, 'testformer');
    assert.ok(st.dtypes.includes('F16'));
    assert.equal(parseSafetensorsHeader(Buffer.alloc(4)), null);
    assert.equal(parseSafetensorsHeader(Buffer.from('not a safetensors file at all, just text')), null);

    const gg = parseGgufHeader(makeGguf());
    assert.equal(gg.format, 'gguf');
    assert.equal(gg.version, 3);
    assert.equal(gg.tensors, 7);
    assert.equal(gg.architecture, 'testarch');
    assert.equal(gg.name, 'test-model');
    assert.equal(parseGgufHeader(Buffer.from('definitely not gguf')), null);

    // --- directory scan into the registry ---
    const inv = new WeightInventory({ store, home, ollama: { url: 'http://127.0.0.1:1', modelsDir: null } });
    fs.writeFileSync(path.join(scanDir, 'alpha.safetensors'), makeSafetensors());
    fs.mkdirSync(path.join(scanDir, 'nested'));
    fs.writeFileSync(path.join(scanDir, 'nested', 'beta.gguf'), makeGguf());
    fs.writeFileSync(path.join(scanDir, 'tiny.safetensors'), Buffer.alloc(1024)); // below floor — must be skipped
    fs.writeFileSync(path.join(scanDir, 'notes.txt'), 'not a weight file');

    const summary = await inv.scanDirectories([scanDir]);
    assert.equal(summary.found, 2);
    assert.equal(summary.inspected, 2);

    const rows = inv.list();
    assert.equal(rows.length, 2);
    const alpha = rows.find((r) => r.filename === 'alpha.safetensors');
    const beta = rows.find((r) => r.filename === 'beta.gguf');
    assert.equal(alpha.format, 'safetensors');
    assert.equal(alpha.arch.architecture, 'testformer');
    assert.equal(beta.format, 'gguf');
    assert.equal(beta.arch.architecture, 'testarch');
    assert.equal(alpha.hash_state, 'unhashed');

    // scanning is idempotent — no duplicate rows
    await inv.scanDirectories([scanDir]);
    assert.equal(inv.list().length, 2);

    // explicit hash computes the real streaming digest
    const expected = createHash('sha256').update(fs.readFileSync(alpha.path)).digest('hex');
    const hashed = await inv.hashWeight(alpha.id);
    assert.equal(hashed.sha256, expected);
    assert.equal(inv.list().find((r) => r.id === alpha.id).hash_state, 'hashed');

    // disappearing files are marked not-present on rescan
    fs.rmSync(path.join(scanDir, 'nested', 'beta.gguf'));
    const rescan = await inv.scanDirectories([scanDir]);
    assert.equal(rescan.missing, 1);
    assert.equal(inv.list().find((r) => r.filename === 'beta.gguf').present, false);

    // stats reflect reality
    const stats = inv.stats();
    assert.equal(stats.total, 1);
    assert.ok(stats.byFormat.safetensors.count >= 1);
  } finally {
    store.close();
    cleanup(home, scanDir);
  }
});

test('RUB-WEIGHTS-02: ollama manifest resolution, download lifecycle with integrity verification', async (t) => {
  const home = tmpdir('uas-w02-home-');
  const ollamaDir = tmpdir('uas-w02-ollama-');
  const dlDir = tmpdir('uas-w02-dl-');
  const store = new Store(':memory:');

  // --- fixture ollama tree: content-addressed blob + v1 and v2 manifests ---
  const blobBytes = makeGguf({ arch: 'fixturellama' });
  const blobHash = createHash('sha256').update(blobBytes).digest('hex');
  fs.mkdirSync(path.join(ollamaDir, 'blobs'), { recursive: true });
  fs.writeFileSync(path.join(ollamaDir, 'blobs', `sha256-${blobHash}`), blobBytes);
  const manifest = JSON.stringify({
    schemaVersion: 2,
    layers: [
      { mediaType: 'application/vnd.ollama.image.model', digest: `sha256:${blobHash}`, size: blobBytes.length },
      { mediaType: 'application/vnd.ollama.image.template', digest: 'sha256:' + '0'.repeat(64), size: 10 },
    ],
  });
  fs.mkdirSync(path.join(ollamaDir, 'manifests', 'registry.ollama.ai', 'library', 'testmodel'), { recursive: true });
  fs.writeFileSync(path.join(ollamaDir, 'manifests', 'registry.ollama.ai', 'library', 'testmodel', 'latest'), manifest);
  fs.mkdirSync(path.join(ollamaDir, 'manifests-v2', 'ollama.com', 'eyeoverthink', 'customline'), { recursive: true });
  fs.writeFileSync(path.join(ollamaDir, 'manifests-v2', 'ollama.com', 'eyeoverthink', 'customline', '3b'), manifest);

  // --- API-only custom registration fixture: no manifest-tree entry at all ---
  const customBytes = makeGguf({ arch: 'customapi', name: 'custom-only' });
  const customHash = createHash('sha256').update(customBytes).digest('hex');
  fs.writeFileSync(path.join(ollamaDir, 'blobs', `sha256-${customHash}`), customBytes);
  const customManifest = Buffer.from(JSON.stringify({
    schemaVersion: 2,
    layers: [
      { mediaType: 'application/vnd.ollama.image.model', digest: `sha256:${customHash}`, size: customBytes.length },
      { mediaType: 'application/vnd.ollama.image.template', digest: 'sha256:' + '2'.repeat(64), size: 10 },
    ],
  }), 'utf8');
  const customManifestHash = createHash('sha256').update(customManifest).digest('hex');
  fs.writeFileSync(path.join(ollamaDir, 'blobs', `sha256-${customManifestHash}`), customManifest);

  // --- fixture download server ---
  const payload = Buffer.concat([Buffer.from('weight-bytes-'), crypto_random(64 * 1024)]);
  const payloadHash = createHash('sha256').update(payload).digest('hex');
  let redirectTargetAuth = 'not-requested';
  const redirectTarget = http.createServer((req, res) => {
    redirectTargetAuth = req.headers.authorization || null;
    res.writeHead(200, { 'content-length': payload.length });
    res.end(payload);
  });
  await new Promise((r) => redirectTarget.listen(0, '127.0.0.1', r));
  const redirectTargetPort = redirectTarget.address().port;
  const server = http.createServer((req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        models: [
          {
            name: 'custom-only:latest', digest: customManifestHash, size: customBytes.length,
            details: { family: 'customfam', parameter_size: '0.1B', quantization_level: 'Q4_K_M' },
          },
          {
            name: 'testmodel:latest', digest: '1'.repeat(64), size: blobBytes.length,
            details: { family: 'fixturefam', parameter_size: '0.1B', quantization_level: 'Q4_K_M' },
          },
          {
            name: 'unresolved:latest', digest: '3'.repeat(64), size: 12345,
            details: { family: 'missingfam', parameter_size: '0.1B', quantization_level: 'Q4_K_M' },
          },
        ],
      }));
    } else if (req.url === '/weights/cross-redirect.bin') {
      res.writeHead(302, { location: `http://127.0.0.1:${redirectTargetPort}/weights/good.bin` });
      res.end();
    } else if (req.url === '/weights/good.bin') {
      res.writeHead(200, { 'content-length': payload.length });
      res.end(payload);
    } else if (req.url === '/weights/slow.bin') {
      res.writeHead(200, { 'content-length': payload.length * 4 });
      const chunk = payload.subarray(0, 4096);
      let sent = 0;
      const timer = setInterval(() => {
        if (sent >= payload.length * 4 || res.writableEnded) { clearInterval(timer); try { res.end(); } catch { /* ignore */ } return; }
        res.write(chunk);
        sent += chunk.length;
      }, 50);
      req.on('close', () => clearInterval(timer));
    } else {
      res.writeHead(404); res.end('nope');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // --- ollama scan: unreachable server but valid tree → disk inventory still works ---
    const inv = new WeightInventory({ store, home, ollama: { url: 'http://127.0.0.1:1', modelsDir: ollamaDir } });
    const scan = await inv.scanOllama();
    assert.equal(scan.reachable, false);
    assert.equal(scan.onDisk, 1); // same blob behind two tags → one weight row, aliased
    const rows = inv.list({ source: 'ollama' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].sha256, blobHash);
    assert.equal(rows[0].hash_state, 'content-addressed');
    assert.equal(rows[0].arch.architecture, 'fixturellama');
    const tags = [rows[0].ollama_tag, ...(rows[0].meta.aliases || [])];
    assert.ok(tags.includes('testmodel:latest'), `expected testmodel:latest in ${tags}`);
    assert.ok(tags.includes('eyeoverthink/customline:3b'), `expected namespaced tag in ${tags}`);

    // --- API-first scan: custom-created registrations are canonical API truth even without a tree entry ---
    assert.equal(fs.existsSync(path.join(ollamaDir, 'manifests-v2', 'ollama.com', 'library', 'custom-only', 'latest')), false);
    const invApi = new WeightInventory({ store, home, ollama: { url: base, modelsDir: ollamaDir } });
    const apiScan = await invApi.scanOllama();
    assert.equal(apiScan.reachable, true);
    assert.equal(apiScan.served, 3);
    assert.equal(apiScan.apiResolved, 1);
    assert.equal(apiScan.treeResolved, 2);
    assert.equal(apiScan.onDisk, 2);
    assert.deepEqual(apiScan.tags.sort(), ['custom-only:latest', 'testmodel:latest', 'unresolved:latest']);
    assert.deepEqual(apiScan.missingTags, ['unresolved:latest']);
    const rowsAfterApi = invApi.list({ source: 'ollama' });
    assert.equal(rowsAfterApi.length, 2);
    const customRow = rowsAfterApi.find((r) => r.sha256 === customHash);
    assert.ok(customRow, 'API-only custom model blob was not inventoried');
    assert.equal(customRow.ollama_tag, 'custom-only:latest');
    assert.equal(customRow.arch.architecture, 'customapi');
    assert.equal(customRow.arch.servedFamily, 'customfam');
    assert.equal(customRow.meta.resolution, 'api-digest-blob');
    const representedTags = rowsAfterApi.flatMap((r) => [r.ollama_tag, ...(r.meta.aliases || [])]);
    for (const tag of ['custom-only:latest', 'testmodel:latest', 'eyeoverthink/customline:3b']) {
      assert.ok(representedTags.includes(tag), `expected ${tag} represented in inventory aliases`);
    }

    // --- downloads: verified success ---
    const dl = new DownloadManager({ store, destDir: dlDir });
    const good = await dl.start({ url: `${base}/weights/good.bin`, sha256: payloadHash });
    const goodDone = await waitFor(() => dl.get(good.id).status === 'completed', 8000);
    assert.ok(goodDone, 'good download did not complete');
    const goodRow = dl.get(good.id);
    assert.equal(goodRow.bytes_done, payload.length);
    assert.equal(goodRow.sha256_actual, payloadHash);
    assert.ok(fs.existsSync(goodRow.dest_path));
    assert.equal(createHash('sha256').update(fs.readFileSync(goodRow.dest_path)).digest('hex'), payloadHash);

    // --- redirects are followed hop-by-hop; bearer credentials never cross origins ---
    const redirected = await dl.start({
      url: `${base}/weights/cross-redirect.bin`,
      destPath: `${dlDir}/redirected.bin`,
      sha256: payloadHash,
      headers: { authorization: 'Bearer redirect-secret' },
    });
    await waitFor(() => dl.get(redirected.id).status === 'completed', 8000);
    assert.equal(createHash('sha256').update(fs.readFileSync(`${dlDir}/redirected.bin`)).digest('hex'), payloadHash);
    assert.equal(redirectTargetAuth, null, 'cross-origin redirect target must not receive the original bearer token');

    // --- integrity failure: mismatched expected hash fails and removes bytes ---
    const bad = await dl.start({ url: `${base}/weights/good.bin`, destPath: `${dlDir}/corrupt-check.bin`, sha256: 'f'.repeat(64) });
    await waitFor(() => dl.get(bad.id).status === 'failed', 8000);
    const badRow = dl.get(bad.id);
    assert.match(badRow.error, /sha256 mismatch/);
    assert.equal(fs.existsSync(badRow.dest_path), false, 'corrupt download must not stay on disk');

    // --- http error surfacing ---
    const missing = await dl.start({ url: `${base}/weights/absent.bin`, destPath: `${dlDir}/absent.bin` });
    await waitFor(() => dl.get(missing.id).status === 'failed', 8000);
    assert.match(dl.get(missing.id).error, /HTTP 404/);

    // --- bounded queueing + cancellation ---
    const slow = await dl.start({ url: `${base}/weights/slow.bin`, destPath: `${dlDir}/slow.bin` });
    const slow2 = await dl.start({ url: `${base}/weights/slow.bin`, destPath: `${dlDir}/slow-2.bin` });
    await waitFor(() => dl.get(slow.id).status === 'running' && dl.get(slow2.id).status === 'running', 8000);
    const queued = await dl.start({ url: `${base}/weights/good.bin`, destPath: `${dlDir}/queued.bin`, sha256: payloadHash });
    assert.equal(dl.get(queued.id).status, 'queued', 'third download must wait behind the two active slots');
    assert.equal(dl.get(queued.id).active, false);
    const queuedCancel = dl.cancel(queued.id);
    assert.equal(queuedCancel.queued, true);
    assert.equal(dl.get(queued.id).status, 'cancelled');
    dl.cancel(slow.id);
    dl.cancel(slow2.id);
    const cancelled = await waitFor(() => ['cancelled', 'failed'].includes(dl.get(slow.id).status) && ['cancelled', 'failed'].includes(dl.get(slow2.id).status), 8000);
    assert.ok(cancelled, 'slow downloads never cancelled');
    assert.equal(fs.existsSync(`${dl.get(slow.id).dest_path}.part`), false, 'partial bytes must be cleaned up');
    assert.equal(fs.existsSync(`${dl.get(slow2.id).dest_path}.part`), false, 'partial bytes must be cleaned up');

    // --- url validation ---
    assert.throws(() => huggingFaceUrl('not-a-repo', 'x.bin'), /org\/name/);
    assert.equal(huggingFaceUrl('unsloth/llama-3-8b', 'model.safetensors', 'main'),
      'https://huggingface.co/unsloth/llama-3-8b/resolve/main/model.safetensors');
    await assert.rejects(() => dl.start({ url: 'file:///etc/passwd' }), /http\/https/);
    assert.equal(
      urlForEvidence('https://user:pass@models.example:8443/file.bin?token=secret#frag'),
      'https://models.example:8443/file.bin',
      'persistent download evidence must not retain URL credentials, tokens, or fragments',
    );
    const downgradeCalls = [];
    await assert.rejects(
      () => fetchFollowingRedirects('https://models.example/file.bin', {
        fetchImpl: async (url) => {
          downgradeCalls.push(String(url));
          return new Response(null, { status: 302, headers: { location: 'http://models.example/file.bin' } });
        },
      }),
      /downgrade/,
    );
    assert.deepEqual(downgradeCalls, ['https://models.example/file.bin'], 'an https→http downgrade target must never be connected');

    // --- interrupted rows from a dead process fail closed instead of haunting the queue ---
    const staleNow = new Date().toISOString();
    store.run("INSERT INTO download_jobs (id, url, dest_path, status, bytes_total, bytes_done, actor, created, updated) VALUES ('stale-running', 'http://127.0.0.1/x', ?, 'running', NULL, 0, 'test', ?, ?)", `${dlDir}/stale.bin`, staleNow, staleNow);
    const recovered = new DownloadManager({ store, destDir: dlDir });
    assert.equal(recovered.get('stale-running').status, 'failed');
    assert.match(recovered.get('stale-running').error, /process restart/);
  } finally {
    store.close();
    server.closeAllConnections?.();
    redirectTarget.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await new Promise((r) => redirectTarget.close(r));
    cleanup(home, ollamaDir, dlDir);
  }
});

function crypto_random(n) {
  const buf = Buffer.alloc(n);
  for (let i = 0; i < n; i += 4) buf.writeUInt32LE(Math.floor(Math.random() * 0xffffffff), i);
  return buf;
}

test('RUB-WEIGHTS-03: dataset building from real teachings, spec validation, training lifecycle with real subprocess', async () => {
  const home = tmpdir('uas-w03-home-');
  const weightsHome = path.join(home, 'weights');
  fs.mkdirSync(weightsHome, { recursive: true });
  const store = new Store(':memory:');
  try {
    // --- dataset building ---
    const noTrainer = new TrainingEngine({ store, home: weightsHome, trainerCommand: null });
    seedTeaching(store, {
      statement: 'Never claim verification you did not execute.',
      kind: 'constraint',
      examples: [{ input: 'Did the tests pass?', output: 'I have not run them yet — running now before answering.' }],
    });
    seedTeaching(store, {
      statement: 'Vaughn prefers concise direct answers without filler.',
      kind: 'preference',
      examples: [{ input: 'Explain the diff', output: 'Three files changed: parser, routes, tests. The parser fix is the behavioral one.' }],
    });
    seedTeaching(store, { statement: 'Low confidence lesson', confidence: 0.2 });

    const ds = noTrainer.buildDataset({ name: 'vaughn-lessons-v1', minConfidence: 0.5 });
    assert.equal(ds.example_count, 2); // the 0.2-confidence lesson is excluded
    const lines = fs.readFileSync(ds.artifact_path, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    const first = JSON.parse(lines[0]);
    assert.equal(first.messages[0].role, 'system');
    assert.equal(first.messages[1].role, 'user');
    assert.equal(first.messages[2].role, 'assistant');
    assert.ok(first.teaching_id);
    const digest = createHash('sha256').update(fs.readFileSync(ds.artifact_path)).digest('hex');
    assert.equal(ds.sha256, digest);

    // dataset refuses empty teaching pools honestly
    assert.throws(() => noTrainer.buildDataset({ name: 'empty', kinds: ['nonexistent-kind'] }), /no active teachings/);

    // --- spec validation ---
    assert.equal(validateTrainingSpec({ method: 'lora', baseModel: 'qwen3:8b' }).ok, true);
    const badRank = validateTrainingSpec({ method: 'lora', baseModel: 'x', rank: 999 });
    assert.equal(badRank.ok, false);
    assert.match(badRank.problems.join(';'), /rank/);
    assert.equal(validateTrainingSpec({ method: 'evil', baseModel: 'x' }).ok, false);
    assert.equal(validateTrainingSpec({ method: 'lora', baseModel: 'x', learningRate: 5 }).ok, false);
    assert.equal(validateTrainingSpec({ method: 'lora', baseModel: 'x', epochs: 500 }).ok, false);

    // --- submit requires a configured trainer (honest refusal, not a fake run) ---
    await assert.rejects(
      () => noTrainer.submit({ name: 'x', spec: { method: 'lora', baseModel: 'qwen3:8b' }, datasetId: ds.id }),
      /no trainer command configured/);

    // --- full lifecycle with a real test-owned subprocess trainer ---
    const stubTrainer = path.join(home, 'stub-trainer.js');
    fs.writeFileSync(stubTrainer, `
      // Test-owned trainer: proves the orchestration contract end-to-end.
      // Reads the manifest+dataset the IDE rendered, writes a real weight artifact to {output}.
      const fs = require('fs');
      const path = require('path');
      const outDir = process.argv[2];
      const jobDir = path.dirname(outDir);
      const manifest = JSON.parse(fs.readFileSync(path.join(jobDir, 'manifest.json'), 'utf8'));
      const dataset = fs.readFileSync(path.join(jobDir, 'dataset.jsonl'), 'utf8').trim().split('\\n');
      console.log('stub-trainer method=' + manifest.spec.method + ' base=' + manifest.spec.baseModel + ' examples=' + dataset.length);
      // write a minimal valid safetensors artifact (>100 KiB so it registers)
      const header = { 'adapter.lora_a.weight': { dtype: 'F16', shape: [16, 64], data_offsets: [0, 2048] }, __metadata__: { architecture: 'lora-adapter', base: manifest.spec.baseModel } };
      const hj = Buffer.from(JSON.stringify(header), 'utf8');
      const len = Buffer.alloc(8); len.writeBigUInt64LE(BigInt(hj.length), 0);
      const body = Buffer.concat([len, hj]);
      fs.writeFileSync(path.join(outDir, 'adapter.safetensors'), Buffer.concat([body, Buffer.alloc(120 * 1024 - body.length)]));
      console.log('stub-trainer wrote adapter.safetensors');
    `);

    const inv = new WeightInventory({ store, home: weightsHome, ollama: { url: 'http://127.0.0.1:1', modelsDir: null } });
    const engine = new TrainingEngine({
      store, home: weightsHome, inventory: inv,
      trainerCommand: `node "${stubTrainer}" {output}`,
    });

    const job = await engine.submit({
      name: 'vaughn-lora-r16',
      spec: { method: 'lora', baseModel: 'qwen3:8b', rank: 16, epochs: 2, learningRate: 2e-4 },
      datasetId: ds.id,
    });
    assert.equal(job.executor, 'command');
    assert.ok(job.job_dir.includes('jobs'));

    const finished = await waitFor(() => {
      const j = engine.getJob(job.id);
      return ['completed', 'failed'].includes(j.status) ? j : null;
    }, 15000);
    assert.ok(finished, 'training job never finished');
    assert.equal(finished.status, 'completed', `expected completed, got ${finished.status}: ${finished.error}`);
    assert.equal(finished.exit_code, 0);
    assert.ok(finished.output_weight_id, 'output artifact not linked');

    // the artifact is real: registered in the weight inventory with training provenance and a parseable header
    const artifact = inv.list({ source: 'training' }).find((w) => w.id === finished.output_weight_id);
    assert.ok(artifact, 'artifact missing from inventory');
    assert.equal(artifact.format, 'safetensors');
    assert.equal(artifact.arch.architecture, 'lora-adapter');
    assert.equal(artifact.meta.trainingJob, job.id);
    assert.equal(artifact.meta.baseModel, 'qwen3:8b');

    // job dir contract: manifest + dataset + log all real
    const manifest = JSON.parse(fs.readFileSync(path.join(job.job_dir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.spec.method, 'lora');
    assert.equal(manifest.spec.datasetExamples, 2);
    assert.match(manifest.boundary, /orchestration-only/);
    const log = engine.logTail(job.id);
    assert.match(log.log, /stub-trainer method=lora base=qwen3:8b examples=2/);
    assert.match(log.log, /wrote adapter\.safetensors/);

    // --- cancellation of a live trainer ---
    const hangTrainer = path.join(home, 'hang-trainer.js');
    fs.writeFileSync(hangTrainer, 'setInterval(() => {}, 1000); console.log("hanging trainer running");');
    const engine2 = new TrainingEngine({
      store, home: weightsHome, inventory: inv,
      trainerCommand: `node "${hangTrainer}" {output}`,
    });
    const hang = await engine2.submit({ name: 'hang-job', spec: { method: 'qlora', baseModel: 'x' }, datasetId: ds.id });
    await waitFor(() => engine2.getJob(hang.id).status === 'running');
    engine2.cancel(hang.id);
    const cancelledJob = await waitFor(() => {
      const j = engine2.getJob(hang.id);
      return j.status === 'cancelled' ? j : null;
    }, 10000);
    assert.ok(cancelledJob, `job never cancelled (status ${engine2.getJob(hang.id).status})`);

    // --- reconcile marks orphaned running jobs failed after a runtime restart ---
    const orphanId = 'train-orphan-test';
    const now = new Date().toISOString();
    store.run(
      `INSERT INTO training_jobs (id, name, method, base_model, dataset_id, spec_json, status, executor, job_dir, actor, created, updated, started)
       VALUES (?, 'orphan', 'lora', 'x', ?, '{}', 'running', 'command', ?, 'operator', ?, ?, ?)`,
      orphanId, ds.id, path.join(weightsHome, 'jobs', orphanId), now, now, now);
    const reconciled = engine2.reconcile();
    assert.equal(reconciled, 1);
    assert.equal(engine2.getJob(orphanId).status, 'failed');
    assert.match(engine2.getJob(orphanId).error, /runtime restarted/);

    // boundary language is exported and honest
    assert.match(TRAINING_BOUNDARY, /orchestration-only/);
    assert.match(TRAINING_BOUNDARY, /does not|operator/);
  } finally {
    store.close();
    cleanup(home);
  }
});

test('RUB-WEIGHTS-04: active-job caps and duplicate protections', async () => {
  const home = tmpdir('uas-w04-home-');
  const weightsHome = path.join(home, 'weights');
  fs.mkdirSync(weightsHome, { recursive: true });
  const store = new Store(':memory:');
  try {
    seedTeaching(store, { statement: 'lesson for cap test', examples: [] });
    const hangTrainer = path.join(home, 'hang-trainer.js');
    fs.writeFileSync(hangTrainer, 'setInterval(() => {}, 500);');
    const engine = new TrainingEngine({
      store, home: weightsHome,
      trainerCommand: `node "${hangTrainer}" {output}`,
    });
    const ds = engine.buildDataset({ name: 'cap-ds' });
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const j = await engine.submit({ name: `cap-${i}`, spec: { method: 'lora', baseModel: 'x' }, datasetId: ds.id });
      ids.push(j.id);
    }
    await assert.rejects(
      () => engine.submit({ name: 'cap-4', spec: { method: 'lora', baseModel: 'x' }, datasetId: ds.id }),
      /at most 3 training jobs/);
    for (const id of ids) engine.cancel(id);
    await waitFor(() => engine.listJobs({}).every((j) => j.status === 'cancelled'), 10000);
    assert.ok(engine.listJobs({}).every((j) => j.status === 'cancelled'));
  } finally {
    store.close();
    cleanup(home);
  }
});
