// Model Command Center tests: HF metadata parsing, endpoint trust validation,
// vault-backed profile hydration, exact no-fallback agent binding, managed llama.cpp lifecycle,
// and a real multi-agent crew workflow over a test-owned OpenAI-compatible subprocess.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createTestAgency } from './helpers.js';
import { ModelRouter } from '../src/llm/router.js';
import { LlamaRuntimeManager, runtimeProfileId, BoundedLogFile } from '../src/model-center/llama.js';
import { parseTailscaleStatus } from '../src/model-center/tailscale.js';
import { searchHuggingFace, huggingFaceFiles, safeModelRelPath, readJsonBounded } from '../src/model-center/hf.js';
import { validateEndpointUrl, assertEndpointNetworkPolicy } from '../src/model-center/service.js';

function tmpdir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs) {
  for (const d of dirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* Windows retry hygiene, never the assertion */ }
  }
}

async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

async function closeServer(server) {
  if (!server) return;
  server.closeAllConnections?.();
  server.closeIdleConnections?.();
  await new Promise((resolve) => server.close(() => resolve()));
}

/** Minimal valid GGUF v3 header, padded above the inventory floor. */
function makeGguf({ arch = 'testarch', name = 'test-model', minBytes = 120 * 1024 } = {}) {
  const parts = [];
  const head = Buffer.alloc(24);
  head.writeUInt32LE(0x46554747, 0);
  head.writeUInt32LE(3, 4);
  head.writeBigUInt64LE(7n, 8);
  head.writeBigUInt64LE(2n, 16);
  parts.push(head);
  const writeKvString = (key, value) => {
    const kb = Buffer.from(key, 'utf8');
    const kh = Buffer.alloc(8);
    kh.writeBigUInt64LE(BigInt(kb.length), 0);
    const type = Buffer.alloc(4);
    type.writeUInt32LE(8, 0);
    const vb = Buffer.from(value, 'utf8');
    const vh = Buffer.alloc(8);
    vh.writeBigUInt64LE(BigInt(vb.length), 0);
    return Buffer.concat([kh, kb, type, vh, vb]);
  };
  parts.push(writeKvString('general.architecture', arch));
  parts.push(writeKvString('general.name', name));
  const body = Buffer.concat(parts);
  return Buffer.concat([body, Buffer.alloc(Math.max(0, minBytes - body.length))]);
}

function writeFakeLlamaServer(dir) {
  const file = path.join(dir, 'fake-llama-server.cjs');
  fs.writeFileSync(file, `
const http = require('http');
const fs = require('fs');
function arg(flag) { const i = process.argv.indexOf(flag); return i >= 0 ? process.argv[i + 1] : null; }
if (process.argv.includes('--version')) { console.log('fake llama-server 1.0'); process.exit(0); }
if (process.argv.includes('--list-devices')) {
  console.log('Available devices:\\n  Vulkan9: Fake Test GPU (4096 MiB, 4096 MiB free)');
  process.exit(0);
}
const host = arg('--host') || '127.0.0.1';
const port = Number(arg('--port') || 0);
const alias = arg('--alias') || 'fake-model';
const keyFile = arg('--api-key-file');
const key = fs.readFileSync(keyFile, 'utf8').trim().split(/\\r?\\n/)[0];
globalThis.__fakeRequests = { chats: 0, models: 0 };
const server = http.createServer((req, res) => {
  const send = (code, obj) => {
    const text = JSON.stringify(obj);
    res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  };
  if (req.headers.authorization !== 'Bearer ' + key) return send(401, { error: 'unauthorized' });
  if (req.method === 'GET' && req.url === '/v1/models') {
    globalThis.__fakeRequests.models++;
    return send(200, { object: 'list', data: [{ id: alias, object: 'model', owned_by: 'test' }] });
  }
  if (req.method === 'POST' && req.url === '/v1/chat/completions') {
    globalThis.__fakeRequests.chats++;
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      if (body.model !== alias) return send(404, { error: 'wrong model' });
      return send(200, {
        id: 'chatcmpl-fake', object: 'chat.completion', model: alias,
        choices: [{ index: 0, message: { role: 'assistant', content: '{"thought":"verified path","final":"runtime-bound-ok","confidence":0.91}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
      });
    });
    return;
  }
  return send(404, { error: 'not found' });
});
server.listen(port, host, () => console.log('fake llama ready'));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`);
  return file;
}

test('RUB-MODELCENTER-01: HF metadata parsing, path traversal refusal, tailscale parsing, endpoint trust rules', async () => {
  const sha = 'a'.repeat(64);
  const fixture = await listen((req, res) => {
    const send = (obj) => {
      const text = JSON.stringify(obj);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(text);
    };
    if (req.url.startsWith('/models?')) {
      return send([{
        id: 'org/demo-gguf', downloads: 10, likes: 2, tags: ['gguf', 'text-generation'],
        siblings: [{ rfilename: 'model.gguf' }, { rfilename: 'tokenizer.json' }],
      }]);
    }
    if (req.url.startsWith('/models/org/demo-gguf/tree/main')) {
      return send([
        { type: 'file', path: 'model.gguf', size: 1234, lfs: { oid: sha, size: 1234 } },
        { type: 'file', path: 'tokenizer.json', size: 100 },
        { type: 'file', path: 'nested/part.safetensors', size: 2222, lfs: { oid: 'b'.repeat(64), size: 2222 } },
      ]);
    }
    res.writeHead(404); res.end('not found');
  });
  try {
    const found = await searchHuggingFace({ query: 'demo', format: 'gguf', apiBase: fixture.url });
    assert.equal(found[0].id, 'org/demo-gguf');
    assert.equal(found[0].format, 'gguf');

    const files = await huggingFaceFiles({ repo: 'org/demo-gguf', apiBase: fixture.url });
    assert.equal(files.count, 2);
    assert.equal(files.files[0].path, 'model.gguf');
    assert.equal(files.files[0].sha256, sha);
    assert.match(files.files[0].downloadUrl, /^https:\/\/huggingface\.co\/org\/demo-gguf\/resolve\/main\/model\.gguf$/);

    assert.equal(safeModelRelPath('nested/model.gguf'), 'nested/model.gguf');
    assert.throws(() => safeModelRelPath('../outside.gguf'), /traversal|relative/);
    assert.throws(() => safeModelRelPath('C:/evil.gguf'), /relative/);
  } finally {
    await closeServer(fixture.server);
  }

  const ts = parseTailscaleStatus({
    BackendState: 'Running',
    MagicDNSSuffix: 'example.ts.net',
    Self: { ID: 'self', HostName: 'self-host', DNSName: 'self.example.ts.net.', OS: 'windows', TailscaleIPs: ['100.64.0.1'], Online: true },
    Peer: {
      one: { ID: 'peer1', HostName: 'peer-one', DNSName: 'peer-one.example.ts.net.', OS: 'macOS', TailscaleIPs: ['100.64.0.2'], Online: true, Active: true },
    },
  });
  assert.equal(ts.backendState, 'Running');
  assert.equal(ts.peers.length, 1);
  assert.equal(ts.peers[0].online, true);
  assert.equal(ts.self.dnsName, 'self.example.ts.net');

  assert.equal(validateEndpointUrl('http://127.0.0.1:8080/v1'), 'http://127.0.0.1:8080/v1');
  assert.equal(validateEndpointUrl('https://models.example.com/v1'), 'https://models.example.com/v1');
  assert.equal(validateEndpointUrl('http://100.64.0.2:8080/v1'), 'http://100.64.0.2:8080/v1');
  assert.throws(() => validateEndpointUrl('http://models.example.com/v1'), /plaintext HTTP/);
  assert.throws(() => validateEndpointUrl('http://user:pass@127.0.0.1:8080/v1'), /credentials/);
  assert.throws(() => validateEndpointUrl('http://127.0.0.1:8080/v1?token=abc'), /query strings/);
  assert.equal(validateEndpointUrl('https://192.168.1.20:8443/v1'), 'https://192.168.1.20:8443/v1', 'private LAN endpoints are permitted only when TLS-protected');
  assert.equal(validateEndpointUrl('http://[::ffff:127.0.0.1]:8080/v1'), 'http://[::ffff:7f00:1]:8080/v1', 'IPv4-mapped loopback cannot bypass loopback classification');
  assert.throws(() => validateEndpointUrl('http://[::]:8080/v1'), /refused/, 'unspecified IPv6 must not be treated as a connectable endpoint');
  await assert.rejects(
    () => assertEndpointNetworkPolicy('http://fake.ts.net/v1', { lookup: async () => [{ address: '192.168.1.20', family: 4 }] }),
    /plaintext HTTP/,
    'a tailnet-looking hostname that resolves to a LAN address must not receive plaintext HTTP trust',
  );
  await assert.rejects(
    () => assertEndpointNetworkPolicy('https://metadata.example/v1', { lookup: async () => [{ address: '169.254.169.254', family: 4 }] }),
    /unspecified\/link-local\/multicast\/refused/,
    'DNS indirection must not bypass cloud metadata/link-local refusal',
  );
  await assert.rejects(
    () => assertEndpointNetworkPolicy('https://unresolvable.example/v1', { lookup: async () => { throw new Error('nxdomain'); } }),
    /could not be resolved/,
    'DNS failure fails closed rather than probing blindly',
  );
  const lanHttps = await assertEndpointNetworkPolicy('https://lan.example/v1', { lookup: async () => [{ address: '192.168.1.20', family: 4 }] });
  assert.equal(lanHttps.url, 'https://lan.example/v1', 'TLS-protected LAN endpoints remain permitted after resolution');
  assert.deepEqual(await readJsonBounded(new Response('{"ok":true}'), { maxBytes: 1024 }), { ok: true });
  await assert.rejects(
    () => readJsonBounded(new Response(`{"x":"${'a'.repeat(1024 * 1024)}"}`), { maxBytes: 1024 * 1024 }),
    /probe cap/,
    'network JSON probes must have a hard memory cap',
  );

  const discoveryCtx = await createTestAgency();
  try {
    const probedUrls = [];
    discoveryCtx.agency.modelCenter.fetchImpl = async (url) => {
      const u = String(url);
      probedUrls.push(u);
      if (u === 'http://100.64.0.2:11434/api/tags') {
        return new Response(JSON.stringify({ models: [{ name: 'tail-ollama:latest' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u === 'http://100.64.0.2:8080/v1/models') {
        return new Response(JSON.stringify({ object: 'list', data: [{ id: 'tail-openai-model' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u === 'http://100.64.0.2:1234/v1/models') {
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'content-type': 'application/json' } });
      }
      throw new Error('connection refused');
    };
    const discovery = await discoveryCtx.agency.modelCenter.probeTailscaleServices({ host: '100.64.0.2', actor: 'test' });
    assert.equal(discovery.candidates.length, 3);
    assert.equal(discovery.candidates.some((c) => c.driver === 'ollama' && c.url === 'http://100.64.0.2:11434'), true);
    assert.equal(discovery.candidates.some((c) => c.driver === 'openai-compat' && c.url === 'http://100.64.0.2:8080/v1'), true);
    assert.equal(discovery.candidates.some((c) => c.driver === 'openai-compat' && c.url === 'http://100.64.0.2:1234/v1' && c.authRequired), true, 'auth-protected model endpoints must surface as unproven leads rather than vanish');
    assert.equal(probedUrls.some((u) => u.includes(':1234/')), true, 'the bounded default port set must actually be probed');
    assert.equal(discoveryCtx.agency.modelCenter.listEndpoints().length, 0, 'discovery must never auto-register endpoints');
    assert.equal(discoveryCtx.agency.tools.get('model_center_tailscale_probe').egress, true, 'tailnet discovery must cross the membrane as network egress');
    assert.equal(discoveryCtx.agency.tools.get('model_center_endpoint_probe').egress, true, 'endpoint probes must cross the membrane as network egress');
    await assert.rejects(() => discoveryCtx.agency.modelCenter.probeTailscaleServices({ host: '192.168.1.20' }), /tailnet/);
  } finally {
    await discoveryCtx.cleanup();
  }
});

test('RUB-MODELCENTER-02: endpoint registration stores secrets only in vault, rehydrates profiles, and exact-bound agents never fall back', async () => {
  const secret = 'test-secret-never-logged';
  const requests = [];
  const chatModels = [];
  let failPrimary = false;
  let serveEmptyModels = false;
  let redirectChat = false;
  const endpoint = await listen((req, res) => {
    requests.push({ url: req.url, method: req.method, auth: req.headers.authorization === `Bearer ${secret}` });
    const send = (code, obj) => {
      const text = JSON.stringify(obj);
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(text);
    };
    if (req.method === 'GET' && req.url === '/redirect/v1/models') {
      res.writeHead(302, { location: '/v1/models' });
      res.end();
      return;
    }
    if (req.headers.authorization !== `Bearer ${secret}`) return send(401, { error: 'unauthorized' });
    if (req.method === 'GET' && req.url === '/v1/models') {
      return send(200, { object: 'list', data: serveEmptyModels ? [] : [{ id: 'remote-test-model', object: 'model' }, { id: 'backup-model', object: 'model' }] });
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions' && redirectChat) {
      res.writeHead(302, { location: '/v1/chat/completions' });
      res.end();
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const body = JSON.parse(raw || '{}');
        chatModels.push(body.model);
        if (body.model !== 'remote-test-model') return send(500, { error: 'internal server error: fallback model must never be contacted' });
        if (failPrimary) return send(500, { error: 'internal server error: primary deliberately down for no-fallback proof' });
        send(200, {
          id: 'chatcmpl-remote', model: 'remote-test-model',
          choices: [{ index: 0, message: { role: 'assistant', content: '{"thought":"endpoint path","final":"endpoint-bound-ok","confidence":0.92}' } }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        });
      });
      return;
    }
    return send(404, { error: 'not found' });
  });

  const emptyEndpoint = await listen((req, res) => {
    const text = JSON.stringify(req.method === 'GET' && req.url === '/v1/models' ? { object: 'list', data: [] } : { error: 'not found' });
    res.writeHead(req.url === '/v1/models' ? 200 : 404, { 'content-type': 'application/json' });
    res.end(text);
  });
  let scriptedCalls = 0;
  const ctx = await createTestAgency({
    scriptedHandler: () => {
      scriptedCalls++;
      return { text: '{"thought":"scripted fallback","final":"scripted-should-not-win","confidence":0.1}' };
    },
  });
  try {
    const registered = await ctx.agency.modelCenter.registerEndpoint({
      label: 'Loopback remote test',
      url: `${endpoint.url}/v1`,
      driver: 'llamacpp',
      apiKey: secret,
      actor: 'test',
    });
    assert.equal(registered.status, 'online');
    assert.deepEqual(registered.models, ['remote-test-model', 'backup-model']);
    assert.equal(registered.probe.ok, true);
    await assert.rejects(
      () => ctx.agency.modelCenter.registerEndpoint({ label: 'Broken Key Reference', url: `${endpoint.url}/v1`, apiKeyRef: 'missing-key-ref', actor: 'test' }),
      /apiKeyRef .* unavailable/,
    );
    const emptyRegistered = await ctx.agency.modelCenter.registerEndpoint({ label: 'Empty Model List', url: `${emptyEndpoint.url}/v1`, driver: 'llamacpp', actor: 'test' });
    assert.equal(emptyRegistered.status, 'online', 'an empty /models response is endpoint health evidence, but not model evidence');
    assert.deepEqual(emptyRegistered.models, []);
    assert.throws(
      () => ctx.agency.modelCenter.createAgent({ name: 'Unproven Empty Backend', endpointId: emptyRegistered.id, actor: 'test' }),
      /no exact configured model/,
      'an endpoint with zero probed/hinted models must not invent a default exact model',
    );
    await assert.rejects(
      () => ctx.agency.router.chat({ profileId: `mcep_${emptyRegistered.id}`, messages: [{ role: 'user', content: 'hello' }] }),
      /no exact configured\/probed model/,
    );
    const hintedEmptyRegistered = await ctx.agency.modelCenter.registerEndpoint({ label: 'Hinted Empty Model List', url: `${emptyEndpoint.url}/v1`, driver: 'llamacpp', model: 'unproven-hint', actor: 'test' });
    assert.equal(hintedEmptyRegistered.meta.selectedModel, null, 'a model hint unsupported by the probed model list is not exact model evidence');
    assert.throws(
      () => ctx.agency.modelCenter.createAgent({ name: 'Unproven Hint Backend', endpointId: hintedEmptyRegistered.id, actor: 'test' }),
      /no exact configured model/,
    );
    const missedHintRegistered = await ctx.agency.modelCenter.registerEndpoint({ label: 'Hinted Populated Model List', url: `${endpoint.url}/v1`, driver: 'llamacpp', apiKey: secret, model: 'not-on-this-server', actor: 'test' });
    assert.equal(missedHintRegistered.status, 'online', 'a reachable server with a populated model list is still endpoint health evidence');
    assert.equal(missedHintRegistered.meta.selectedModel, null, 'a hint missing from a populated probed list must never silently substitute the server first model');
    assert.equal(missedHintRegistered.meta.modelHintMiss, 'not-on-this-server', 'the miss is named so the operator can choose');
    assert.equal(missedHintRegistered.probe.hintMiss, 'not-on-this-server', 'the probe result carries the miss for immediate surfacing');
    const missProfileRow = ctx.agency.store.get('SELECT * FROM llm_profiles WHERE id = ?', `mcep_${missedHintRegistered.id}`);
    assert.equal(!missProfileRow || missProfileRow.enabled === 0, true, 'serving anything under an unchosen model would be silent substitution: routing stays down');
    const chosen = ctx.agency.modelCenter.setEndpointModel(missedHintRegistered.id, 'backup-model', { actor: 'test' });
    assert.equal(chosen.meta.selectedModel, 'backup-model');
    assert.equal(chosen.meta.modelHintMiss, undefined, 'choosing an exact model clears the miss');
    assert.equal(ctx.agency.router.getProfile(`mcep_${missedHintRegistered.id}`).config.model, 'backup-model', 'routing comes up once the operator chooses');

    const redirectRegistered = await ctx.agency.modelCenter.registerEndpoint({ label: 'Redirecting Endpoint', url: `${endpoint.url}/redirect/v1`, driver: 'llamacpp', apiKey: secret, actor: 'test' });
    assert.equal(redirectRegistered.status, 'error');
    assert.match(redirectRegistered.last_error, /redirect/i, 'credential-bearing endpoint probes must refuse redirects instead of following them blindly');

    const profile = ctx.agency.router.getProfile(registered.probe.profile.id);
    assert.equal(profile.enabled, true);
    assert.equal(profile.config.model, 'remote-test-model');
    assert.equal(Object.hasOwn(profile.config, 'apiKey'), false);
    assert.equal(JSON.stringify(ctx.agency.store.get('SELECT * FROM llm_profiles WHERE id = ?', profile.id)).includes(secret), false);

    assert.throws(() => ctx.agency.modelCenter.setEndpointModel(registered.id, 'missing-model'), /not in this endpoint's probed model list/);
    const switched = ctx.agency.modelCenter.setEndpointModel(registered.id, 'backup-model', { actor: 'test' });
    assert.equal(switched.meta.selectedModel, 'backup-model');
    assert.equal(ctx.agency.router.getProfile(profile.id).config.model, 'backup-model');
    const restored = ctx.agency.modelCenter.setEndpointModel(registered.id, 'remote-test-model', { actor: 'test' });
    assert.equal(restored.meta.selectedModel, 'remote-test-model');
    assert.equal(ctx.agency.router.getProfile(profile.id).config.model, 'remote-test-model');

    // Generic profile upserts follow the same invariant: inline keys are sealed and redacted before persistence.
    const generic = ctx.agency.router.upsertProfile({
      id: 'prof_generic_secret_test',
      driver: 'llamacpp',
      name: 'Generic secret redaction proof',
      endpoint: `${endpoint.url}/v1`,
      config: { model: 'remote-test-model', models: ['remote-test-model'], apiKey: secret },
      endpoints: [{ url: `${endpoint.url}/v1`, model: 'remote-test-model', priority: 1 }],
    });
    assert.equal(Boolean(generic.api_key_ref), true);
    assert.equal(JSON.stringify(ctx.agency.store.get('SELECT * FROM llm_profiles WHERE id = ?', generic.id)).includes(secret), false);
    const rotatedSecret = 'rotated-inline-secret-never-persisted';
    const rotated = ctx.agency.router.upsertProfile({
      id: generic.id,
      driver: 'llamacpp',
      name: 'Generic secret redaction proof',
      endpoint: `${endpoint.url}/v1`,
      config: { model: 'remote-test-model', models: ['remote-test-model'], apiKey: rotatedSecret },
      endpoints: [{ url: `${endpoint.url}/v1`, model: 'remote-test-model', priority: 1 }],
    });
    assert.equal(rotated.api_key_ref, generic.api_key_ref, 'secret rotation must update the same vault entry instead of proliferating keys');
    assert.equal(ctx.agency.vault.get(generic.api_key_ref).secret, rotatedSecret);
    const preserved = ctx.agency.router.upsertProfile({
      id: generic.id,
      driver: 'llamacpp',
      name: 'Generic secret redaction proof',
      endpoint: `${endpoint.url}/v1`,
      config: { model: 'remote-test-model', models: ['remote-test-model'] },
      endpoints: [{ url: `${endpoint.url}/v1`, model: 'remote-test-model', priority: 1 }],
    });
    assert.equal(preserved.api_key_ref, generic.api_key_ref, 'secret-free profile updates must preserve the existing vault reference');
    assert.equal(ctx.agency.vault.get(generic.api_key_ref).secret, rotatedSecret);
    const omittedEndpoints = ctx.agency.router.upsertProfile({
      id: generic.id,
      driver: 'llamacpp',
      name: 'Generic secret redaction proof',
      endpoint: `${endpoint.url}/v1`,
      config: { model: 'remote-test-model', models: ['remote-test-model'] },
    });
    assert.equal(omittedEndpoints.endpoints.length, 1, 'omitting endpoints must preserve existing rows; only an explicit empty array clears them');

    // Pre-hardening rows with plaintext config.apiKey are migrated on hydration: sealed in the
    // vault, redacted in SQLite, and never exposed through getProfile().
    const legacySecret = 'legacy-plaintext-secret-never-persisted';
    ctx.agency.store.run(
      `INSERT INTO llm_profiles (id, driver, name, endpoint, protocol, config_json, enabled, updated)
       VALUES ('prof_legacy_plaintext_test', 'llamacpp', 'Legacy plaintext migration proof', ?, 'openai-compat', ?, 1, ?)`,
      `${endpoint.url}/v1`,
      JSON.stringify({ model: 'remote-test-model', models: ['remote-test-model'], apiKey: legacySecret }),
      new Date().toISOString(),
    );
    assert.equal(JSON.stringify(ctx.agency.store.get('SELECT * FROM llm_profiles WHERE id = ?', 'prof_legacy_plaintext_test')).includes(legacySecret), true);
    const legacyRouter = new ModelRouter(ctx.agency.cfg, { store: ctx.agency.store, vault: ctx.agency.vault });
    legacyRouter.hydrateProfiles();
    const legacyRow = ctx.agency.store.get('SELECT * FROM llm_profiles WHERE id = ?', 'prof_legacy_plaintext_test');
    assert.equal(Boolean(legacyRow.api_key_ref), true);
    assert.equal(JSON.stringify(legacyRow).includes(legacySecret), false);
    assert.equal(legacyRouter.getProfile('prof_legacy_plaintext_test').config.apiKeyConfigured, true);
    assert.equal(Object.hasOwn(legacyRouter.getProfile('prof_legacy_plaintext_test').config, 'apiKey'), false);
    assert.equal(ctx.agency.vault.get(legacyRow.api_key_ref).secret, legacySecret);

    // Restart-style hydration: a fresh router over the same store has no provider instances until hydrateProfiles().
    const router2 = new ModelRouter(ctx.agency.cfg, { store: ctx.agency.store, vault: ctx.agency.vault });
    assert.equal(router2.profileProviders.has(profile.id), false);
    assert.equal(router2.hydrateProfiles() >= 1, true);
    const direct = await router2.chat({
      profileId: profile.id,
      privacy: 'private',
      messages: [{ role: 'user', content: 'prove exact routing' }],
      maxTokens: 32,
    });
    assert.equal(direct.text.includes('endpoint-bound-ok'), true);
    assert.equal(scriptedCalls, 0, 'fresh-router exact profile must not touch unrelated plugin fallback');
    assert.equal(requests.some((r) => r.url === '/v1/chat/completions' && r.auth), true);

    // The profile exposes a second model, but exact binding means the configured model only:
    // when it fails, the error surfaces and the backup model is never contacted.
    failPrimary = true;
    await assert.rejects(
      () => ctx.agency.router.chat({
        profileId: profile.id,
        privacy: 'private',
        messages: [{ role: 'user', content: 'prove no same-endpoint model fallback' }],
        maxTokens: 32,
      }),
      /All model candidates failed|primary deliberately down/,
    );
    failPrimary = false;
    assert.equal(chatModels.includes('backup-model'), false, 'exact binding must never fall back to another model on the same endpoint');

    const bound = ctx.agency.modelCenter.createAgent({
      name: 'Endpoint Bound Tester',
      role: 'routing-proof',
      profileId: profile.id,
      actor: 'test',
    });
    assert.equal(bound.binding.profileId, profile.id);
    assert.equal(bound.binding.model, 'remote-test-model');
    assert.equal(ctx.agency.store.get('SELECT * FROM model_agent_bindings WHERE agent_id = ?', bound.agent.id).model, 'remote-test-model');
    assert.throws(
      () => ctx.agency.modelCenter.createAgent({ name: 'Invalid Exact Model', endpointId: registered.id, model: 'missing-model', actor: 'test' }),
      /not served by profile/,
    );
    const backupBound = ctx.agency.modelCenter.createAgent({ name: 'Backup Exact Model', endpointId: registered.id, model: 'backup-model', actor: 'test' });
    assert.equal(backupBound.binding.model, 'backup-model', 'operators/agents can pin a non-default exact model explicitly');
    let skillRouteCalls = 0;
    const originalRoute = ctx.agency.crystallizer?.route?.bind(ctx.agency.crystallizer);
    if (ctx.agency.crystallizer) {
      ctx.agency.crystallizer.route = async (...args) => {
        skillRouteCalls++;
        return originalRoute(...args);
      };
    }
    let answer;
    try {
      answer = await ctx.agency.ask(bound.agent.id, 'hello exact backend', { privacy: 'private' });
    } finally {
      if (ctx.agency.crystallizer) ctx.agency.crystallizer.route = originalRoute;
    }
    assert.equal(skillRouteCalls, 0, 'exact-bound agents must not make hidden skill-routing calls through default model roles');
    assert.equal(answer.final, 'endpoint-bound-ok');
    assert.equal(answer.model, 'remote-test-model');
    assert.equal(scriptedCalls, 0, 'bound agent must not fall back to the scripted provider');

    // Re-probes replace model evidence completely: if the endpoint later reports zero models,
    // stale rows from the earlier healthy probe must disappear rather than remain bindable proof.
    serveEmptyModels = true;
    const emptied = await ctx.agency.modelCenter.probeEndpoint(registered.id, { actor: 'test' });
    assert.equal(emptied.ok, true);
    assert.deepEqual(emptied.models, []);
    assert.equal(ctx.agency.router.getProfile(profile.id).endpoints.length, 0, 'an empty re-probe must clear stale endpoint model rows');
    assert.throws(
      () => ctx.agency.modelCenter.createAgent({ name: 'Stale Evidence Bind', profileId: profile.id, actor: 'test' }),
      /no exact configured model/,
    );
    serveEmptyModels = false;
    const replenished = await ctx.agency.modelCenter.probeEndpoint(registered.id, { actor: 'test' });
    assert.deepEqual(replenished.models, ['remote-test-model', 'backup-model'], 'a later healthy re-probe must restore current model evidence explicitly');

    ctx.agency.modelCenter.setEndpointEnabled(registered.id, false, { actor: 'test' });
    assert.equal(ctx.agency.router.profileProviders.has(profile.id), false, 'disabling an endpoint must drop the provider holding its decrypted credential');
    await assert.rejects(
      () => ctx.agency.ask(bound.agent.id, 'hello again', { privacy: 'private' }),
      /disabled|cooling down|over budget/,
    );
    assert.equal(scriptedCalls, 0, 'disabled exact profile must fail, never silently fall back');
    assert.throws(
      () => ctx.agency.modelCenter.createAgent({ name: 'Disabled Backend Bind', profileId: profile.id, actor: 'test' }),
      /disabled/,
      'direct profile binding must refuse disabled backends instead of creating dead agents',
    );
    const disabledProbe = await ctx.agency.modelCenter.probeEndpoint(registered.id, { actor: 'test' });
    assert.equal(disabledProbe.ok, true, 'operators may still probe a disabled endpoint deliberately');
    assert.equal(ctx.agency.router.profileProviders.has(profile.id), false, 'probing a disabled endpoint must update evidence without resurrecting its decrypted-credential provider');
    ctx.agency.modelCenter.setEndpointEnabled(registered.id, true, { actor: 'test' });
    const reenabledAnswer = await ctx.agency.ask(bound.agent.id, 'hello after re-enable', { privacy: 'private' });
    assert.equal(reenabledAnswer.final, 'endpoint-bound-ok', 're-enabled endpoint profiles must lazily rehydrate their provider');
    assert.equal(ctx.agency.router.profileProviders.has(profile.id), true);
    redirectChat = true;
    await assert.rejects(
      () => ctx.agency.router.chat({ profileId: profile.id, privacy: 'private', messages: [{ role: 'user', content: 'redirect proof' }], maxTokens: 16 }),
      /HTTP 302/,
      'managed exact-bound credentials must not silently follow inference-time redirects',
    );
    redirectChat = false;
    ctx.agency.vault.delete(registered.api_key_ref);
    const missingCredentialProbe = await ctx.agency.modelCenter.probeEndpoint(registered.id, { actor: 'test' });
    assert.equal(missingCredentialProbe.ok, false);
    assert.match(missingCredentialProbe.error, /credential .* unavailable/, 'a missing configured credential must fail closed rather than probe as unauthenticated');

    ctx.agency.vault.set({ id: 'shared-endpoint-key-ref', source: 'test', kind: 'api_key', label: 'shared endpoint key', secret });
    const sharedRefEndpoint = await ctx.agency.modelCenter.registerEndpoint({ label: 'Shared Ref Delete Proof', url: `${endpoint.url}/v1`, apiKeyRef: 'shared-endpoint-key-ref', probe: false, actor: 'test' });
    const sharedDelete = ctx.agency.modelCenter.deleteEndpoint(sharedRefEndpoint.id, { actor: 'test' });
    assert.equal(sharedDelete.deleted, true);
    assert.equal(sharedDelete.sharedCredentialPreserved, true, 'deleting an endpoint must not delete an operator-owned shared vault reference');
    assert.equal(Boolean(ctx.agency.vault.get('shared-endpoint-key-ref')), true);
    const ownedKeyEndpoint = await ctx.agency.modelCenter.registerEndpoint({ label: 'Owned Key Delete Proof', url: `${endpoint.url}/v1`, apiKey: secret, probe: false, actor: 'test' });
    assert.equal(Boolean(ctx.agency.vault.get(ownedKeyEndpoint.api_key_ref)), true);
    const ownedDelete = ctx.agency.modelCenter.deleteEndpoint(ownedKeyEndpoint.id, { actor: 'test' });
    assert.equal(ownedDelete.credentialRetired, true, 'deleting an endpoint must retire the vault credential created specifically for it');
    assert.equal(ctx.agency.vault.get(ownedKeyEndpoint.api_key_ref), null);
    assert.equal(ctx.agency.modelCenter.listEndpoints().some((ep) => ep.id === ownedKeyEndpoint.id), false);
  } finally {
    await ctx.cleanup();
    await closeServer(endpoint.server);
    await closeServer(emptyEndpoint.server);
  }
});

test('RUB-MODELCENTER-02b: when the chosen model disappears, agents bound to a model that is still served keep it, and nothing else is served', async () => {
  let models = ['alpha', 'beta'];
  const asked = [];
  const endpoint = await listen((req, res) => {
    const send = (obj) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'GET') return send({ data: models.map((id) => ({ id })) });
    let raw = '';
    req.on('data', (c) => { raw += c; });
    return req.on('end', () => {
      const { model } = JSON.parse(raw);
      asked.push(model);
      send({ model, choices: [{ message: { role: 'assistant', content: JSON.stringify({ thought: 't', final: `from ${model}`, confidence: 0.9 }) } }], usage: {} });
    });
  });
  const ctx = await createTestAgency();
  try {
    const { modelCenter: mc, router } = ctx.agency;
    const ep = await mc.registerEndpoint({ label: 'Two Models', url: `${endpoint.url}/v1`, driver: 'llamacpp', actor: 'test' });
    const profileId = `mcep_${ep.id}`;
    mc.setEndpointModel(ep.id, 'alpha', { actor: 'test' });
    const onAlpha = mc.createAgent({ name: 'On Alpha', endpointId: ep.id, actor: 'test' }).agent.id;
    mc.setEndpointModel(ep.id, 'beta', { actor: 'test' });
    const onBeta = mc.createAgent({ name: 'On Beta', endpointId: ep.id, actor: 'test' }).agent.id;
    mc.setEndpointModel(ep.id, 'alpha', { actor: 'test' });

    models = ['beta'];
    assert.equal((await mc.probeEndpoint(ep.id, { actor: 'test' })).hintMiss, 'alpha');
    const kept = async (why) => {
      assert.equal((await ctx.agency.ask(onBeta, 'hello', { privacy: 'private' })).final, 'from beta', why);
      asked.length = 0;
      await assert.rejects(() => router.candidates({ model: 'alpha', profileId }), /alpha is not served/);
      await assert.rejects(() => router.candidates({ profileId }), /no exact/, 'a request that names no model gets none');
      assert.equal((await router.candidates({ role: 'reason' })).some((c) => c.profile?.id === profileId), false, 'ordinary routing leaves the endpoint alone');
      assert.throws(() => mc.createAgent({ name: 'New One', endpointId: ep.id, actor: 'test' }), /no exact configured model/, 'one model left is still not a choice');
      await assert.rejects(() => ctx.agency.ask(onAlpha, 'hello', { privacy: 'private' }), /alpha is not served/);
      assert.deepEqual(asked, [], 'no other model was asked');
    };
    await kept('its model is still served');
    mc.setEndpointEnabled(ep.id, false, { actor: 'test' });
    await assert.rejects(() => router.candidates({ model: 'beta', profileId }), /disabled/);
    mc.setEndpointEnabled(ep.id, true, { actor: 'test' });
    await kept('the same after off and on');

    // nobody is bound to what is left: the endpoint stays down, also after off and on
    models = ['gamma'];
    await mc.probeEndpoint(ep.id, { actor: 'test' });
    assert.equal(router.getProfile(profileId).enabled, false);
    mc.setEndpointEnabled(ep.id, false, { actor: 'test' });
    mc.setEndpointEnabled(ep.id, true, { actor: 'test' });
    assert.equal(router.getProfile(profileId).enabled, false, 'enabling does not choose a model');

    // the chosen model is back: ordinary service again
    models = ['alpha', 'beta'];
    await mc.probeEndpoint(ep.id, { actor: 'test' });
    assert.equal(router.getProfile(profileId).config.model, 'alpha');
    assert.equal((await router.candidates({ role: 'reason' })).some((c) => c.profile?.id === profileId), true);
  } finally {
    await ctx.cleanup();
    await closeServer(endpoint.server);
  }
});

test('RUB-MODELCENTER-03: managed llama.cpp lifecycle uses API-key auth, smoke proof, exact agent binding, and clean stop', async () => {
  const dir = tmpdir('uas-mc-runtime-');
  const ctx = await createTestAgency();
  let manager = null;
  let runtime = null;
  try {
    const modelPath = path.join(dir, 'fixture.gguf');
    fs.writeFileSync(modelPath, makeGguf());
    const boundedLogPath = path.join(dir, 'bounded.log');
    const boundedLog = new BoundedLogFile(boundedLogPath, { maxBytes: 8192 });
    boundedLog.write(Buffer.alloc(7000, 'a'));
    boundedLog.write(Buffer.alloc(7000, 'b'));
    await new Promise((resolve, reject) => boundedLog.end((err) => (err ? reject(err) : resolve())));
    assert.equal(fs.statSync(boundedLogPath).size <= 8192, true, 'runtime log capture must be byte-capped rather than filling disk');
    assert.equal(fs.readFileSync(boundedLogPath, 'utf8').includes('log truncated'), true);
    const fakeServer = writeFakeLlamaServer(dir);
    manager = new LlamaRuntimeManager({
      store: ctx.agency.store,
      ledger: ctx.agency.ledger,
      bus: ctx.agency.bus,
      home: path.join(dir, 'runtime-home'),
      inventory: ctx.agency.weightInventory,
      router: ctx.agency.router,
      vault: ctx.agency.vault,
      tailscale: ctx.agency.tailscaleClient,
      serverPath: process.execPath,
      serverArgPrefix: [fakeServer],
    });

    const detect = await manager.detect({ force: true });
    assert.equal(detect.available, true);
    assert.equal(detect.devices[0].id, 'Vulkan9');

    runtime = await manager.start({
      modelPath,
      alias: 'fixture-test-gguf',
      ctxSize: 1024,
      gpuLayers: '0',
      device: 'Vulkan9',
      startupTimeoutMs: 10000,
      actor: 'test',
    });
    assert.equal(runtime.status, 'running');
    assert.equal(runtime.live, true);
    assert.equal(runtime.config.device, 'Vulkan9');
    assert.match(runtime.endpoint, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    assert.equal(fs.existsSync(path.join(dir, 'runtime-home', 'model-runtimes', runtime.id, 'api.key')), false, 'startup API key file must be transient once llama-server has loaded it');

    const profile = ctx.agency.router.getProfile(runtimeProfileId(runtime.id));
    assert.equal(profile.enabled, true);
    assert.equal(profile.config.model, 'fixture-test-gguf');
    assert.equal(profile.config.remote, false, 'a managed llama.cpp process remains local even if explicitly bound to this machine\'s tailnet address');
    assert.equal(Object.hasOwn(profile.config, 'apiKey'), false);
    assert.equal(Boolean(profile.api_key_ref), true);

    const smoke = await manager.smoke(runtime.id, { prompt: 'say ready' });
    assert.equal(smoke.ok, true);
    assert.equal(smoke.text.includes('runtime-bound-ok'), true);

    const bound = ctx.agency.modelCenter.createAgent({
      name: 'Runtime Bound Tester',
      role: 'runtime-proof',
      profileId: profile.id,
      actor: 'test',
    });
    const answer = await ctx.agency.ask(bound.agent.id, 'hello runtime backend', { privacy: 'private', skillFirst: false });
    assert.equal(answer.final, 'runtime-bound-ok');
    assert.equal(answer.model, 'fixture-test-gguf');

    const stopped = await manager.stop(runtime.id, { actor: 'test' });
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.last_error, null, 'deliberate taskkill termination must not be mislabeled as a runtime failure');
    assert.equal(ctx.agency.router.getProfile(profile.id).enabled, false);
    assert.equal(ctx.agency.router.profileProviders.has(profile.id), false, 'stopping a runtime must drop the in-memory provider holding its decrypted API key');
    assert.equal(ctx.agency.vault.get(profile.api_key_ref), null, 'stopping a runtime must retire its vault-held API credential');
    runtime = null;
  } finally {
    if (runtime && manager) await manager.stop(runtime.id).catch(() => {});
    await ctx.cleanup();
    cleanup(dir);
  }
});

test('RUB-MODELCENTER-04: exact-bound crew creates a valid draft/critique/synthesize workflow and executes it end to end', async () => {
  const dir = tmpdir('uas-mc-crew-');
  const ctx = await createTestAgency();
  let manager = null;
  let runtime = null;
  try {
    const modelPath = path.join(dir, 'crew.gguf');
    fs.writeFileSync(modelPath, makeGguf());
    const fakeServer = writeFakeLlamaServer(dir);
    manager = new LlamaRuntimeManager({
      store: ctx.agency.store,
      ledger: ctx.agency.ledger,
      bus: ctx.agency.bus,
      home: path.join(dir, 'runtime-home'),
      inventory: ctx.agency.weightInventory,
      router: ctx.agency.router,
      vault: ctx.agency.vault,
      tailscale: ctx.agency.tailscaleClient,
      serverPath: process.execPath,
      serverArgPrefix: [fakeServer],
    });
    runtime = await manager.start({ modelPath, alias: 'crew-fixture', startupTimeoutMs: 10000, actor: 'test' });
    const profileId = runtimeProfileId(runtime.id);

    const crew = ctx.agency.modelCenter.createCrew({
      name: 'Proof Crew',
      purpose: 'prove exact multi-agent orchestration',
      profileId,
      actor: 'test',
    });
    assert.equal(crew.crew.agents.length, 3);
    assert.equal(crew.crew.workflow.id.startsWith('mcw_proof_crew'), true);
    for (const item of crew.crew.agents) {
      assert.equal(item.binding.profileId, profileId);
      assert.equal(item.agent.meta.modelProfileId, profileId);
    }

    const run = await ctx.agency.workflows.run(crew.crew.workflow.id, { task: 'Return a short proof that the crew ran.' });
    assert.equal(run.status, 'completed');
    assert.equal(run.nodes.draft.status, 'done');
    assert.equal(run.nodes.critique.status, 'done');
    assert.equal(run.nodes.synthesize.status, 'done');
    assert.equal(String(run.output).includes('runtime-bound-ok'), true);
  } finally {
    if (runtime && manager) await manager.stop(runtime.id).catch(() => {});
    await ctx.cleanup();
    cleanup(dir);
  }
});

test('RUB-MODELCENTER-05: HF acquisition pipeline verifies every byte against the pinned LFS sha256 before completion', async () => {
  const ctx = await createTestAgency();
  const originalFetch = globalThis.fetch;
  const artifact = makeGguf({ arch: 'downloadarch', name: 'hf-download-proof' });
  const sha256 = createHash('sha256').update(artifact).digest('hex');
  const requested = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    requested.push(u);
    if (u.startsWith('https://huggingface.co/api/models/org/download-demo/tree/main')) {
      return new Response(JSON.stringify([
        { type: 'file', path: 'proof.gguf', size: artifact.length, lfs: { oid: sha256, size: artifact.length } },
      ]), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://huggingface.co/org/download-demo/resolve/main/proof.gguf')) {
      return new Response(artifact, { status: 200, headers: { 'content-length': String(artifact.length) } });
    }
    return originalFetch(url, opts);
  };
  ctx.agency.modelCenter.fetchImpl = globalThis.fetch;
  try {
    const job = await ctx.agency.modelCenter.downloadHf({ repo: 'org/download-demo', file: 'proof.gguf', actor: 'test' });
    assert.equal(job.sha256Pinned, true);
    let row = null;
    for (let i = 0; i < 80; i++) {
      row = ctx.agency.downloads.get(job.id);
      if (['completed', 'failed', 'cancelled'].includes(row?.status)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(row?.status, 'completed', row?.error || 'download did not finish');
    assert.equal(row.bytes_done, artifact.length);
    assert.equal(row.sha256_actual, sha256);
    assert.equal(fs.readFileSync(row.dest_path).equals(artifact), true);
    assert.equal(requested.some((u) => u.includes('/api/models/org/download-demo/tree/main')), true);
    assert.equal(requested.some((u) => u.includes('/org/download-demo/resolve/main/proof.gguf')), true);
    assert.equal(fs.existsSync(`${row.dest_path}.part`), false);
  } finally {
    globalThis.fetch = originalFetch;
    await ctx.cleanup();
  }
});
