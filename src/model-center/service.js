// Model Command Center orchestration service.
// Coordinates local GGUF runtimes, Tailscale/remote OpenAI-compatible endpoints, Hugging Face
// acquisition, exact model-to-agent bindings, and small multi-agent workflow crews.
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { newId, nowIso, slug, errorMessage } from '../core/util.js';
import { isLoopbackHost, isTailscaleIpv4, runtimeProfileId } from './llama.js';
import { searchHuggingFace, huggingFaceFiles, validateRepoId, validateRevision, safeModelRelPath, readJsonBounded } from './hf.js';
import { fetchFollowingRedirects } from '../net/manual-redirects.js';

const ENDPOINT_DRIVERS = new Set(['llamacpp', 'openai-compat', 'ollama']);
const PROFILE_ENDPOINT_PREFIX = 'mcep_';

export function endpointProfileId(endpointId) {
  return `${PROFILE_ENDPOINT_PREFIX}${String(endpointId || '').replace(/[^A-Za-z0-9_-]/g, '_')}`;
}

function normalizeSecret(secret) {
  if (!secret) return '';
  if (typeof secret === 'string') return secret;
  if (typeof secret === 'object') return secret.token || secret.apiKey || secret.key || secret.secret || '';
  return '';
}

function normalizeBaseUrl(url) {
  return String(url || '').replace(/\/+$/, '');
}

function bareEndpointHost(host) {
  return String(host || '').trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '').replace(/\.$/, '');
}

function parseIpv6Groups(value) {
  const input = bareEndpointHost(value);
  if (!net.isIPv6(input)) return null;
  let text = input;
  const embedded = [];
  if (text.includes('.')) {
    const idx = text.lastIndexOf(':');
    if (idx < 0) return null;
    const ipv4 = text.slice(idx + 1);
    if (!net.isIPv4(ipv4)) return null;
    const b = ipv4.split('.').map(Number);
    embedded.push(((b[0] << 8) | b[1]), ((b[2] << 8) | b[3]));
    text = text.slice(0, idx);
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parseGroups = (s) => (s ? s.split(':').filter(Boolean).map((x) => parseInt(x, 16)) : []);
  const head = parseGroups(halves[0] || '');
  const tail = halves.length === 2 ? parseGroups(halves[1] || '') : [];
  const fixed = head.length + tail.length + embedded.length;
  if ((halves.length === 1 && fixed !== 8) || fixed > 8) return null;
  const zeros = halves.length === 2 ? Array(8 - fixed).fill(0) : [];
  const groups = [...head, ...zeros, ...tail, ...embedded];
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

function classifyIpv4Endpoint(ip) {
  const [a, b] = ip.split('.').map(Number);
  if (a === 0 || a >= 224) return 'blocked';
  if (a === 127) return 'loopback';
  if (a === 100 && b >= 64 && b <= 127) return 'tailscale';
  if (a === 169 && b === 254) return 'blocked';
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || a === 192 && b === 168 || (a === 198 && (b === 18 || b === 19))) return 'private';
  return 'public';
}

function classifyEndpointIp(ip) {
  const host = bareEndpointHost(ip);
  if (net.isIPv4(host)) return classifyIpv4Endpoint(host);
  if (!net.isIPv6(host)) return 'hostname';
  const groups = parseIpv6Groups(host);
  if (!groups) return 'blocked';
  if (groups.every((g) => g === 0)) return 'blocked';
  if (groups.every((g, i) => (i === 7 ? g === 1 : g === 0))) return 'loopback';
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const hi = groups[6];
    const lo = groups[7];
    return classifyIpv4Endpoint(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  if (groups[0] === 0xfd7a && groups[1] === 0x115c && groups[2] === 0xa1e0) return 'tailscale';
  if ((groups[0] & 0xff00) === 0xff00) return 'blocked';
  if ((groups[0] & 0xffc0) === 0xfe80) return 'blocked';
  if ((groups[0] & 0xfe00) === 0xfc00) return 'private';
  return 'public';
}

function enforceEndpointAddressClasses(classes, protocol, host) {
  if (!classes.length) throw new Error(`endpoint host ${host} has no resolvable address`);
  if (classes.includes('blocked')) {
    throw new Error(`endpoint host ${host} resolves to an unspecified/link-local/multicast/refused address`);
  }
  if (classes.includes('private') && protocol === 'http:') {
    throw new Error('plaintext HTTP endpoints are allowed only on loopback or the tailnet; use HTTPS for internet/LAN endpoints');
  }
  if (protocol === 'http:' && !classes.every((c) => c === 'loopback' || c === 'tailscale')) {
    throw new Error('plaintext HTTP endpoints are allowed only on loopback or the tailnet; use HTTPS for internet/LAN endpoints');
  }
}

/** Validate operator-supplied model endpoints without silently widening network trust. */
export function validateEndpointUrl(raw) {
  let url;
  try { url = new URL(String(raw || '').trim()); } catch { throw new Error('endpoint url is not valid'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('endpoint must be http or https');
  if (url.username || url.password) throw new Error('credentials in endpoint URLs are refused; use the vault-backed api key field');
  if (url.hash) throw new Error('endpoint URL fragments are not allowed');
  if (/[?&](api[-_]?key|token|access_token|key)=/i.test(url.search)) throw new Error('tokens in endpoint query strings are refused; use the vault-backed api key field');
  const host = bareEndpointHost(url.hostname);
  if (!host) throw new Error('endpoint host is required');
  if (['metadata.google.internal'].includes(host)) throw new Error(`endpoint host ${host} is refused`);
  const port = url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('endpoint port is invalid');
  const ipClass = net.isIP(host) ? classifyEndpointIp(host) : 'hostname';
  if (ipClass === 'blocked') throw new Error(`endpoint host ${host} is refused`);
  const tailnetHost = ipClass === 'tailscale' || host.endsWith('.ts.net');
  if (ipClass !== 'hostname') enforceEndpointAddressClasses([ipClass], url.protocol, host);
  if (url.protocol === 'http:' && !(isLoopbackHost(host) || ipClass === 'loopback') && !tailnetHost) {
    throw new Error('plaintext HTTP endpoints are allowed only on loopback or the tailnet; use HTTPS for internet/LAN endpoints');
  }
  url.hash = '';
  return normalizeBaseUrl(url.toString());
}

/** Resolve endpoint hostnames once at registration/probe time and fail closed on private/plaintext or DNS ambiguity. */
export async function assertEndpointNetworkPolicy(raw, { lookup = dns.lookup } = {}) {
  const normalized = validateEndpointUrl(raw);
  const url = new URL(normalized);
  const host = bareEndpointHost(url.hostname);
  if (net.isIP(host)) {
    enforceEndpointAddressClasses([classifyEndpointIp(host)], url.protocol, host);
    return { url: normalized, host, addresses: [host] };
  }
  let records;
  try {
    records = await lookup(host, { all: true, verbatim: true });
  } catch (err) {
    throw new Error(`endpoint host ${host} could not be resolved; endpoint registration/probing fails closed (${errorMessage(err)})`);
  }
  const addresses = (records || []).map((r) => r.address).filter(Boolean);
  enforceEndpointAddressClasses(addresses.map(classifyEndpointIp), url.protocol, host);
  return { url: normalized, host, addresses };
}

function endpointRow(row) {
  if (!row) return null;
  return {
    ...row,
    enabled: Boolean(row.enabled),
    models: JSON.parse(row.models_json || '[]'),
    meta: JSON.parse(row.meta_json || '{}'),
  };
}

function bindingRow(row) {
  if (!row) return null;
  return { ...row, meta: JSON.parse(row.meta_json || '{}') };
}

function validAgentIdFromName(name) {
  const base = slug(name, 28).replace(/^_+|_+$/g, '') || 'agent';
  return `mc_${base}`.slice(0, 40);
}

export class ModelCenterService {
  constructor({
    store,
    ledger = null,
    bus = null,
    home,
    inventory,
    downloads,
    router,
    agents,
    workflows,
    vault,
    runtimeManager,
    tailscale,
    fetchImpl = fetch,
    hfApiBase = undefined,
  } = {}) {
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
    this.home = home;
    this.inventory = inventory;
    this.downloads = downloads;
    this.router = router;
    this.agents = agents;
    this.workflows = workflows;
    this.vault = vault;
    this.runtimes = runtimeManager;
    this.tailscale = tailscale;
    this.fetchImpl = fetchImpl;
    this.hfApiBase = hfApiBase;
    this.tailscaleCache = { at: 0, value: null };
  }

  async capabilities() {
    const [llama, ts] = await Promise.all([
      this.runtimes.detect(),
      this.tailscaleStatus({ cacheMs: 10000 }),
    ]);
    const inventory = this.inventory?.stats?.() || { total: 0, totalBytes: 0, hashed: 0, byFormat: {} };
    const runtimeRows = this.runtimes.list({ limit: 200 });
    return {
      llama,
      tailscale: ts,
      inventory,
      counts: {
        runtimes: runtimeRows.length,
        running: runtimeRows.filter((r) => r.status === 'running').length,
        endpoints: this.store.get('SELECT COUNT(*) AS n FROM model_endpoints')?.n || 0,
        boundAgents: this.store.get('SELECT COUNT(*) AS n FROM model_agent_bindings')?.n || 0,
      },
      drivers: ['llamacpp', 'ollama', 'openai-compat'],
      boundaries: [
        'GGUF serving is real llama.cpp process orchestration with HTTP health and chat smoke probes; no inference is claimed before a probe succeeds',
        'MLX/safetensors/PyTorch artifacts can be inventoried and downloaded, but this lane does not execute them unless an external compatible endpoint is registered',
        'MLX execution is not available on this Windows host through llama.cpp; use a macOS/MLX endpoint and register it explicitly',
        'Ollama remains owned by the Ollama application; this lane inventories its blobs and can register/probe its endpoint, but does not secretly manage the Ollama daemon',
        'plaintext HTTP remote endpoints are restricted to loopback or tailnet addresses; credentials go into the encrypted vault, never into URLs, profile rows, logs, or ledger payloads',
        'the default vault is encrypted-at-rest with a local keyfile; it does not defend against an attacker who can already read both the data directory and vault.key as this operating-system user',
        'Hugging Face acquisition is operator-initiated, size-capped, streaming, and sha256-verified whenever the HF tree API publishes an LFS oid',
        'exact-bound agents use one configured/probed model on the selected backend only; endpoints with no model evidence cannot invent a default, failure surfaces honestly, and skill-first routing is bypassed because that router itself would use default model roles',
      ],
    };
  }

  async tailscaleStatus({ cacheMs = 0 } = {}) {
    if (cacheMs && this.tailscaleCache.value && Date.now() - this.tailscaleCache.at < cacheMs) return this.tailscaleCache.value;
    const value = await this.tailscale.status();
    this.tailscaleCache = { at: Date.now(), value };
    return value;
  }

  /**
   * Operator-initiated tailnet-only inference service discovery. This probes a small bounded set
   * of model-server ports, never registers anything automatically, and refuses non-tailnet hosts.
   */
  async probeTailscaleServices({ host, ports = null, actor = 'operator', timeoutMs = 900 } = {}) {
    const cleanHost = String(host || '').trim().toLowerCase().replace(/\.$/, '');
    const tailscaleName = /^[a-z0-9][a-z0-9.-]{0,240}\.ts\.net$/.test(cleanHost) && !cleanHost.includes('..');
    if (!isTailscaleIpv4(cleanHost) && !tailscaleName) {
      throw new Error('tailscale service probes are limited to a tailnet IPv4 address or .ts.net name');
    }
    // A .ts.net string is only a claim until resolution proves the address family. Validate it
    // through the same fail-closed policy as endpoint registration so plaintext discovery cannot
    // be redirected onto a LAN/public address by DNS.
    await assertEndpointNetworkPolicy(`http://${cleanHost}`);
    const requested = Array.isArray(ports) && ports.length ? ports : [11434, 8080, 1234];
    const cleanPorts = [...new Set(requested.map((p) => Number(p)).filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535))].slice(0, 8);
    if (!cleanPorts.length) throw new Error('at least one valid TCP port is required');
    const timeout = Math.min(3000, Math.max(250, Number(timeoutMs) || 900));

    const probePort = async (port) => {
      const base = `http://${cleanHost}:${port}`;
      const found = [];
      const tryJson = async (url) => {
        const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(timeout), redirect: 'manual' });
        if (!res.ok) return { status: res.status, data: null };
        return { status: res.status, data: await readJsonBounded(res, { maxBytes: 1024 * 1024 }).catch(() => null) };
      };
      try {
        const tags = await tryJson(`${base}/api/tags`);
        if (tags?.data && Array.isArray(tags.data.models)) {
          found.push({
            driver: 'ollama',
            url: base,
            models: [...new Set(tags.data.models.map((m) => m?.name || m?.model).filter(Boolean))].slice(0, 40),
            proof: '/api/tags returned an Ollama-shaped model list',
          });
        } else if ([401, 403].includes(tags?.status)) {
          found.push({
            driver: 'ollama',
            url: base,
            models: [],
            authRequired: true,
            proof: '/api/tags requires authentication; service shape unproven until a vault key is registered',
          });
        }
      } catch { /* closed/refused/non-JSON is simply not a candidate */ }
      try {
        const result = await tryJson(`${base}/v1/models`);
        const rows = result?.data?.data || result?.data?.models;
        if (Array.isArray(rows)) {
          found.push({
            driver: 'openai-compat',
            url: `${base}/v1`,
            models: [...new Set(rows.map((m) => (typeof m === 'string' ? m : m?.id || m?.name || m?.model)).filter(Boolean))].slice(0, 40),
            proof: '/v1/models returned an OpenAI-shaped model list',
          });
        } else if ([401, 403].includes(result?.status)) {
          found.push({
            driver: 'openai-compat',
            url: `${base}/v1`,
            models: [],
            authRequired: true,
            proof: '/v1/models requires authentication; service shape unproven until a vault key is registered',
          });
        }
      } catch { /* closed/refused/non-JSON is simply not a candidate */ }
      return found;
    };

    const nested = await Promise.all(cleanPorts.map(probePort));
    const seen = new Set();
    const candidates = nested.flat().filter((c) => {
      const key = `${c.driver}|${c.url}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    this.ledger?.append('modelcenter.tailscale.probe', { host: cleanHost, ports: cleanPorts, candidates: candidates.length }, actor);
    return {
      host: cleanHost,
      ports: cleanPorts,
      candidates,
      probedAt: nowIso(),
      boundary: 'operator-initiated tailnet-only service probe; candidates are not registered until the operator explicitly registers and probes one',
    };
  }

  // ---------- Hugging Face acquisition ----------

  #hfToken(tokenVaultId = null) {
    if (tokenVaultId) {
      const entry = this.vault?.get?.(tokenVaultId);
      if (!entry) throw new Error(`vault token ${tokenVaultId} not found`);
      return normalizeSecret(entry.secret);
    }
    return process.env.HF_TOKEN || process.env.HUGGING_FACE_HUB_TOKEN || '';
  }

  async searchHf({ query, format = 'gguf', limit = 12, tokenVaultId = null } = {}) {
    const token = this.#hfToken(tokenVaultId);
    return searchHuggingFace({ query, format, limit, token, apiBase: this.hfApiBase, fetchImpl: this.fetchImpl });
  }

  async hfFiles({ repo, revision = 'main', tokenVaultId = null } = {}) {
    const token = this.#hfToken(tokenVaultId);
    return huggingFaceFiles({ repo, revision, token, apiBase: this.hfApiBase, fetchImpl: this.fetchImpl });
  }

  async downloadHf({ repo, file, revision = 'main', tokenVaultId = null, actor = 'operator' } = {}) {
    const cleanRepo = validateRepoId(repo);
    const cleanRev = validateRevision(revision);
    const rel = safeModelRelPath(file);
    const listing = await this.hfFiles({ repo: cleanRepo, revision: cleanRev, tokenVaultId });
    const found = listing.files.find((f) => f.path === rel);
    if (!found) throw new Error(`${rel} is not a model artifact file published in ${cleanRepo}@${cleanRev}`);
    const token = this.#hfToken(tokenVaultId);
    const root = path.resolve(this.downloads.destDir, 'hf', ...cleanRepo.split('/'), cleanRev.replace(/[\\/]/g, '_'));
    const dest = path.resolve(root, ...rel.split('/'));
    if (!dest.startsWith(root + path.sep)) throw new Error('download destination escapes the model download root');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const headers = token ? { authorization: `Bearer ${token}` } : null;
    const job = await this.downloads.start({
      url: found.downloadUrl,
      destPath: dest,
      sha256: found.sha256,
      actor,
      headers,
      weightHint: { source: 'huggingface', repo: cleanRepo, revision: cleanRev, path: rel, format: found.format },
    });
    this.ledger?.append('modelcenter.hf.download', {
      id: job.id, repo: cleanRepo, revision: cleanRev, path: rel, size: found.size,
      sha256Pinned: Boolean(found.sha256), authenticated: Boolean(token),
    }, actor);
    return { ...job, repo: cleanRepo, revision: cleanRev, file: rel, expectedBytes: found.size, sha256Pinned: Boolean(found.sha256), authenticated: Boolean(token) };
  }

  // ---------- Remote endpoints ----------

  #endpointRow(id) {
    return endpointRow(this.store.get('SELECT * FROM model_endpoints WHERE id = ?', id));
  }

  listEndpoints({ limit = 100 } = {}) {
    return this.store.all('SELECT * FROM model_endpoints ORDER BY updated DESC LIMIT ?', Math.min(200, Math.max(1, limit))).map(endpointRow);
  }

  #endpointSecret(ref) {
    if (!ref) return '';
    try { return normalizeSecret(this.vault?.get?.(ref)?.secret); } catch { return ''; }
  }

  async registerEndpoint({
    label,
    url,
    driver = 'llamacpp',
    model = null,
    apiKey = null,
    apiKeyRef = null,
    source = 'manual',
    enabled = true,
    probe = true,
    actor = 'operator',
  } = {}) {
    const cleanUrl = validateEndpointUrl(url);
    const cleanDriver = String(driver || 'llamacpp');
    if (!ENDPOINT_DRIVERS.has(cleanDriver)) throw new Error(`driver must be one of ${[...ENDPOINT_DRIVERS].join(', ')}`);
    const cleanLabel = String(label || '').trim();
    if (cleanLabel.length < 2 || cleanLabel.length > 100) throw new Error('endpoint label must be 2..100 characters');
    if (apiKey && apiKeyRef) throw new Error('pass either apiKey or apiKeyRef, not both');
    if (apiKeyRef) {
      let referenced = '';
      try { referenced = normalizeSecret(this.vault?.get?.(apiKeyRef)?.secret); } catch { referenced = ''; }
      if (!referenced) throw new Error(`apiKeyRef ${apiKeyRef} is unavailable or unusable by this vault`);
    }
    await assertEndpointNetworkPolicy(cleanUrl);
    const id = newId('mce');
    let keyRef = apiKeyRef || null;
    if (apiKey) {
      keyRef = `mc-ep-${id}`;
      this.vault.set({
        id: keyRef,
        source: 'model-center',
        kind: 'api_key',
        label: `model endpoint ${cleanLabel}`,
        origin: cleanUrl,
        secret: String(apiKey),
        meta: { endpointId: id, scope: 'remote model endpoint', neverDisplay: true },
      });
    }
    const now = nowIso();
    this.store.run(
      `INSERT INTO model_endpoints (id, label, driver, url, protocol, api_key_ref, source, enabled, status, models_json, meta_json, actor, created, updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unprobed', '[]', ?, ?, ?, ?)`,
      id, cleanLabel, cleanDriver, cleanUrl, cleanDriver === 'ollama' ? 'ollama' : 'openai-compat',
      keyRef, source, enabled ? 1 : 0, JSON.stringify({ modelHint: model || null }), actor, now, now,
    );
    this.ledger?.append('modelcenter.endpoint.register', { id, driver: cleanDriver, source, enabled: Boolean(enabled), apiKeyConfigured: Boolean(keyRef) }, actor);
    const probeResult = probe ? await this.probeEndpoint(id, { actor }) : null;
    return { ...this.#endpointRow(id), probe: probeResult };
  }

  async probeEndpoint(id, { actor = 'operator' } = {}) {
    const ep = this.#endpointRow(id);
    if (!ep) throw new Error('endpoint not found');
    const started = Date.now();
    try {
      await assertEndpointNetworkPolicy(ep.url);
      const key = this.#endpointSecret(ep.api_key_ref);
      if (ep.api_key_ref && !key) throw new Error(`endpoint credential ${ep.api_key_ref} is unavailable; refusing to probe as if unauthenticated`);
      const headers = key ? { authorization: `Bearer ${key}` } : {};
      let models = [];
      let apiBase = ep.url;
      if (ep.driver === 'ollama') {
        const { response: res } = await fetchFollowingRedirects(`${normalizeBaseUrl(ep.url)}/api/tags`, {
          fetchImpl: this.fetchImpl,
          headers,
          signal: AbortSignal.timeout(8000),
          maxRedirects: 0,
          validateUrl: assertEndpointNetworkPolicy,
        });
        if (!res.ok) throw new Error(`/api/tags HTTP ${res.status}`);
        const data = await readJsonBounded(res, { maxBytes: 1024 * 1024 });
        models = (data.models || []).map((m) => m.name || m.model).filter(Boolean);
      } else {
        const base = normalizeBaseUrl(ep.url);
        const candidates = base.endsWith('/v1') ? [`${base}/models`] : [`${base}/v1/models`, `${base}/models`];
        let lastError = null;
        let success = false;
        for (const candidate of candidates) {
          try {
            const { response: res } = await fetchFollowingRedirects(candidate, {
              fetchImpl: this.fetchImpl,
              headers,
              signal: AbortSignal.timeout(8000),
              maxRedirects: 0,
              validateUrl: assertEndpointNetworkPolicy,
            });
            if (!res.ok) throw new Error(`/models HTTP ${res.status}`);
            const data = await readJsonBounded(res, { maxBytes: 1024 * 1024 });
            models = (data.data || data.models || []).map((m) => m.id || m.name || m.model).filter(Boolean);
            apiBase = candidate.endsWith('/models') ? candidate.slice(0, -'/models'.length) : base;
            success = true;
            break;
          } catch (err) { lastError = err; }
        }
        if (!success) throw lastError || new Error('no OpenAI-compatible /models probe succeeded');
      }
      const uniqueModels = [...new Set(models)].slice(0, 100);
      const hint = ep.meta?.modelHint;
      // a hint the server's probed list does not hold is not exact model evidence: select
      // nothing and name the miss, never silently substitute the server's first model
      const hintMiss = Boolean(hint) && uniqueModels.length > 0 && !uniqueModels.includes(hint);
      const selected = hint
        ? (uniqueModels.includes(hint) ? hint : null)
        : (uniqueModels[0] || null);
      const profileModels = uniqueModels.length ? uniqueModels : (selected ? [selected] : []);
      const meta = { ...ep.meta, apiBase, selectedModel: selected };
      if (hintMiss) meta.modelHintMiss = hint;
      else delete meta.modelHintMiss;
      this.store.run(
        "UPDATE model_endpoints SET status = 'online', models_json = ?, last_error = NULL, last_probed = ?, updated = ?, meta_json = ? WHERE id = ?",
        JSON.stringify(uniqueModels), nowIso(), nowIso(), JSON.stringify(meta), id,
      );
      let profile = null;
      if (hintMiss && !this.#servedBindings(id, uniqueModels)) {
        // serving anything under a model the operator did not choose would be silent
        // substitution: routing for this endpoint stays down until an exact model is chosen
        const missProfileId = endpointProfileId(id);
        this.store.run('UPDATE llm_profiles SET enabled = 0, updated = ? WHERE id = ?', nowIso(), missProfileId);
        this.router?.retireProfileProvider?.(missProfileId);
      } else {
        profile = this.router?.upsertProfile?.({
          id: endpointProfileId(id),
          driver: ep.driver,
          name: `Endpoint ${ep.label}`,
          endpoint: apiBase,
          protocol: ep.driver === 'ollama' ? 'ollama' : 'openai-compat',
          apiKeyRef: ep.api_key_ref,
          priority: 12,
          enabled: Boolean(ep.enabled),
          config: {
            model: selected,
            models: profileModels,
            endpointId: id,
            managed: true,
            source: 'model-center',
            forbidRedirects: true,
            // no model is chosen here, but agents bound to a model this server still has
            // keep it: the profile then answers only a request that names its exact model
            ...(hintMiss ? { exactOnly: true } : {}),
          },
          endpoints: profileModels.slice(0, 100).map((m, i) => ({ url: apiBase, model: m, priority: i + 1 })),
        });
      }
      this.ledger?.append('modelcenter.endpoint.probe', { id, ok: true, modelCount: uniqueModels.length, latencyMs: Date.now() - started, ...(hintMiss ? { hintMiss: hint } : {}) }, actor);
      return { ok: true, endpoint: this.#endpointRow(id), models: uniqueModels, latencyMs: Date.now() - started, profile, ...(hintMiss ? { hintMiss: hint } : {}) };
    } catch (err) {
      this.store.run(
        "UPDATE model_endpoints SET status = 'error', last_error = ?, last_probed = ?, updated = ? WHERE id = ?",
        errorMessage(err), nowIso(), nowIso(), id,
      );
      const failedProfileId = endpointProfileId(id);
      this.store.run('UPDATE llm_profiles SET enabled = 0, updated = ? WHERE id = ?', nowIso(), failedProfileId);
      this.router?.retireProfileProvider?.(failedProfileId);
      this.ledger?.append('modelcenter.endpoint.probe', { id, ok: false, error: errorMessage(err).slice(0, 180) }, actor);
      return { ok: false, endpoint: this.#endpointRow(id), error: errorMessage(err) };
    }
  }

  /** How many agents are bound to this endpoint with a model that is in the given list. */
  #servedBindings(id, models) {
    return this.store.all('SELECT model FROM model_agent_bindings WHERE endpoint_id = ?', id).filter((b) => models.includes(b.model)).length;
  }

  setEndpointEnabled(id, enabled, { actor = 'operator' } = {}) {
    const ep = this.#endpointRow(id);
    if (!ep) throw new Error('endpoint not found');
    this.store.run('UPDATE model_endpoints SET enabled = ?, updated = ? WHERE id = ?', enabled ? 1 : 0, nowIso(), id);
    const profileId = endpointProfileId(id);
    const on = enabled && ep.status === 'online' && (!ep.meta?.modelHintMiss || this.#servedBindings(id, ep.models));
    this.store.run('UPDATE llm_profiles SET enabled = ?, updated = ? WHERE id = ?', on ? 1 : 0, nowIso(), profileId);
    if (!enabled) this.router?.retireProfileProvider?.(profileId);
    this.ledger?.append('modelcenter.endpoint.enabled', { id, enabled: Boolean(enabled) }, actor);
    return this.#endpointRow(id);
  }

  /** Choose the one exact model an online endpoint profile will serve to bound agents. */
  setEndpointModel(id, model, { actor = 'operator' } = {}) {
    const ep = this.#endpointRow(id);
    if (!ep) throw new Error('endpoint not found');
    const cleanModel = String(model || '').trim();
    if (cleanModel.length < 1 || cleanModel.length > 180 || [...cleanModel].some((c) => c.charCodeAt(0) < 32)) {
      throw new Error('model must be 1..180 visible characters');
    }
    if (!ep.models.includes(cleanModel)) {
      throw new Error(`model ${cleanModel} is not in this endpoint's probed model list`);
    }
    const meta = { ...ep.meta, modelHint: cleanModel, selectedModel: cleanModel };
    delete meta.modelHintMiss;
    this.store.run('UPDATE model_endpoints SET meta_json = ?, updated = ? WHERE id = ?', JSON.stringify(meta), nowIso(), id);
    if (ep.status === 'online') {
      const apiBase = ep.meta?.apiBase || ep.url;
      const models = ep.models;
      this.router?.upsertProfile?.({
        id: endpointProfileId(id),
        driver: ep.driver,
        name: `Endpoint ${ep.label}`,
        endpoint: apiBase,
        protocol: ep.driver === 'ollama' ? 'ollama' : 'openai-compat',
        apiKeyRef: ep.api_key_ref,
        priority: 12,
        enabled: Boolean(ep.enabled),
        config: {
          model: cleanModel,
          models,
          endpointId: id,
          managed: true,
          source: 'model-center',
          forbidRedirects: true,
        },
        endpoints: models.slice(0, 100).map((m, i) => ({ url: apiBase, model: m, priority: i + 1 })),
      });
    }
    this.ledger?.append('modelcenter.endpoint.model', { id, model: cleanModel }, actor);
    return this.#endpointRow(id);
  }

  /** Delete an endpoint registration. Owned vault credentials are retired; operator-supplied shared refs are not. */
  deleteEndpoint(id, { actor = 'operator' } = {}) {
    const ep = this.#endpointRow(id);
    if (!ep) throw new Error('endpoint not found');
    const profileId = endpointProfileId(id);
    this.store.run('UPDATE llm_profiles SET enabled = 0, updated = ? WHERE id = ?', nowIso(), profileId);
    this.router?.retireProfileProvider?.(profileId);
    this.store.run('DELETE FROM model_endpoints WHERE id = ?', id);
    let credentialRetired = false;
    if (ep.api_key_ref === `mc-ep-${id}`) {
      try { credentialRetired = Boolean(this.vault?.delete?.(ep.api_key_ref)); } catch { credentialRetired = false; }
    }
    this.ledger?.append('modelcenter.endpoint.delete', {
      id,
      profileDisabled: true,
      credentialRetired,
      sharedCredentialPreserved: Boolean(ep.api_key_ref && !credentialRetired),
    }, actor);
    return { id, deleted: true, profileDisabled: true, credentialRetired, sharedCredentialPreserved: Boolean(ep.api_key_ref && !credentialRetired) };
  }

  // ---------- Exact model-backed agents and small crews ----------

  #profileForBinding({ runtimeId = null, endpointId = null, profileId = null, model = null } = {}) {
    let base = null;
    if (profileId) {
      const profile = this.router.getProfile(profileId);
      if (!profile) throw new Error(`profile ${profileId} not found`);
      base = { profile, runtimeId: null, endpointId: null, backendLabel: profile.name || profile.id };
    } else if (runtimeId) {
      const runtime = this.runtimes.get(runtimeId);
      if (!runtime) throw new Error(`runtime ${runtimeId} not found`);
      if (runtime.status !== 'running') throw new Error(`runtime ${runtimeId} is ${runtime.status}; bind agents only to healthy runtimes`);
      const profile = this.router.getProfile(runtimeProfileId(runtimeId));
      if (!profile) throw new Error(`runtime ${runtimeId} has no router profile`);
      base = { profile, runtimeId, endpointId: null, backendLabel: runtime.alias };
    } else if (endpointId) {
      const endpoint = this.#endpointRow(endpointId);
      if (!endpoint) throw new Error(`endpoint ${endpointId} not found`);
      if (!endpoint.enabled || endpoint.status !== 'online') throw new Error(`endpoint ${endpointId} is ${endpoint.status}/${endpoint.enabled ? 'enabled' : 'disabled'}; probe it before binding`);
      const profile = this.router.getProfile(endpointProfileId(endpointId));
      if (!profile) throw new Error(`endpoint ${endpointId} has no router profile`);
      base = { profile, runtimeId: null, endpointId, backendLabel: endpoint.label };
    } else {
      throw new Error('runtimeId, endpointId, or profileId is required');
    }
    if (!base.profile.enabled) throw new Error(`profile ${base.profile.id} is disabled; enable/probe the backend before binding`);
    const endpointModels = (base.profile.endpoints || []).map((ep) => ep.model).filter(Boolean);
    const uniqueModels = [...new Set(endpointModels)];
    const requested = model ? String(model).trim() : null;
    if (requested && (requested.length > 180 || [...requested].some((c) => c.charCodeAt(0) < 32))) throw new Error('model must be 1..180 visible characters');
    let exactModel = requested || base.profile.config?.model || null;
    if (!exactModel && uniqueModels.length === 1 && !base.profile.config?.exactOnly) exactModel = uniqueModels[0];
    if (!exactModel) throw new Error(`profile ${base.profile.id} has no exact configured model; choose one explicitly before binding`);
    if (uniqueModels.length && !uniqueModels.includes(exactModel)) throw new Error(`model ${exactModel} is not served by profile ${base.profile.id}`);
    return { ...base, model: exactModel };
  }

  createAgent({
    id = null,
    name,
    role = 'operator-agent',
    prompt = null,
    description = '',
    runtimeId = null,
    endpointId = null,
    profileId = null,
    model = null,
    tools = ['memory_search'],
    modelRole = 'reason',
    actor = 'operator',
  } = {}) {
    const cleanName = String(name || '').trim();
    if (cleanName.length < 2 || cleanName.length > 80) throw new Error('agent name must be 2..80 characters');
    const binding = this.#profileForBinding({ runtimeId, endpointId, profileId, model });
    const exactModel = binding.model;
    const agentId = id || validAgentIdFromName(cleanName);
    const existing = this.agents.get(agentId);
    if (existing && existing.source !== 'model-center') throw new Error(`agent id ${agentId} already exists outside Model Center; choose a different name/id`);
    const systemPrompt = prompt || `You are ${cleanName}, an agent running on the exact model backend ${binding.backendLabel}. Answer within your role, use tools only when needed, and say plainly when the backend or evidence is insufficient.`;
    const agent = this.agents.upsert({
      id: agentId,
      name: cleanName,
      role,
      description: description || `Model Center agent bound to ${binding.backendLabel}${exactModel ? ` (${exactModel})` : ''}`,
      modelRole,
      tools,
      prompt: systemPrompt,
      source: 'model-center',
      meta: {
        modelProfileId: binding.profile.id,
        modelBackend: {
          profileId: binding.profile.id,
          model: exactModel,
          runtimeId: binding.runtimeId,
          endpointId: binding.endpointId,
          label: binding.backendLabel,
        },
      },
    });
    this.store.run(
      `INSERT INTO model_agent_bindings (agent_id, profile_id, model, runtime_id, endpoint_id, backend_label, actor, created, updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET profile_id=excluded.profile_id, model=excluded.model, runtime_id=excluded.runtime_id,
         endpoint_id=excluded.endpoint_id, backend_label=excluded.backend_label, actor=excluded.actor, updated=excluded.updated`,
      agentId, binding.profile.id, exactModel, binding.runtimeId, binding.endpointId, binding.backendLabel, actor, nowIso(), nowIso(),
    );
    this.ledger?.append('modelcenter.agent.bind', {
      agentId, profileId: binding.profile.id, model: exactModel, runtimeId: binding.runtimeId, endpointId: binding.endpointId,
    }, actor);
    return { agent, binding: { agentId, profileId: binding.profile.id, model: exactModel, runtimeId: binding.runtimeId, endpointId: binding.endpointId, backendLabel: binding.backendLabel } };
  }

  listBoundAgents({ limit = 100 } = {}) {
    return this.store.all('SELECT * FROM model_agent_bindings ORDER BY updated DESC LIMIT ?', Math.min(200, Math.max(1, limit))).map(bindingRow);
  }

  createCrew({
    name,
    purpose,
    runtimeId = null,
    endpointId = null,
    profileId = null,
    model = null,
    actor = 'operator',
  } = {}) {
    if (!name || String(name).trim().length < 2 || String(name).trim().length > 80) throw new Error('crew name must be 2..80 characters');
    if (!purpose || String(purpose).trim().length < 4 || String(purpose).trim().length > 500) throw new Error('crew purpose must be 4..500 characters');
    const base = slug(name, 22);
    const specs = [
      {
        suffix: 'builder', role: 'draft-builder',
        prompt: `You are the builder in crew ${name}. Produce a concrete, useful first answer or artifact for the assigned task. Be specific, concise, and honest about uncertainty. Crew purpose: ${purpose}`,
      },
      {
        suffix: 'critic', role: 'adversarial-critic',
        prompt: `You are the critic in crew ${name}. Review the builder output for factual errors, missing constraints, security/privacy risks, and unverified claims. Return actionable corrections only. Crew purpose: ${purpose}`,
      },
      {
        suffix: 'synthesizer', role: 'final-synthesizer',
        prompt: `You are the synthesizer in crew ${name}. Combine the draft and critique into the best final answer. Preserve caveats, remove noise, and do not claim unexecuted verification. Crew purpose: ${purpose}`,
      },
    ];
    const created = specs.map((spec) => this.createAgent({
      id: `mc_${base}_${spec.suffix}`.slice(0, 40),
      name: `${name} ${spec.suffix}`,
      role: spec.role,
      prompt: spec.prompt,
      runtimeId,
      endpointId,
      profileId,
      model,
      tools: ['memory_search'],
      actor,
    }));
    const [builder, critic, synthesizer] = created.map((c) => c.agent.id);
    const workflowId = `mcw_${base}`.slice(0, 40);
    const workflow = this.workflows.save({
      id: workflowId,
      name: `${name} model crew`,
      description: `Three-agent draft/critique/synthesize workflow bound to exact Model Center backends. Purpose: ${purpose}`,
      def: {
        nodes: [
          { id: 'input_task', type: 'input', data: { field: 'task' } },
          { id: 'draft', type: 'agent', data: { agent: builder, task: 'Task:\n{{input_task}}\n\nCreate the best first answer or artifact.' } },
          { id: 'critique', type: 'agent', data: { agent: critic, task: 'Original task:\n{{input_task}}\n\nDraft to critique:\n{{draft}}\n\nFind concrete flaws and improvements.' } },
          { id: 'synthesize', type: 'agent', data: { agent: synthesizer, task: 'Original task:\n{{input_task}}\n\nDraft:\n{{draft}}\n\nCritique:\n{{critique}}\n\nProduce the final answer.' } },
          { id: 'final', type: 'output', data: {} },
        ],
        edges: [
          { from: 'input_task', to: 'draft' },
          { from: 'draft', to: 'critique' },
          { from: 'critique', to: 'synthesize' },
          { from: 'synthesize', to: 'final' },
        ],
      },
    });
    this.ledger?.append('modelcenter.crew.create', { name, workflowId, agents: [builder, critic, synthesizer] }, actor);
    return {
      crew: { name, purpose, agents: created, workflow },
      usage: `run workflow ${workflowId} with input {\"task\":\"...\"}`,
      boundary: 'this is a real orchestrated three-agent workflow; it does not claim consensus truth or verification beyond what the backends actually return',
    };
  }

  status() {
    return {
      capabilities: null, // async capabilities endpoint is authoritative
      runtimes: this.runtimes.list({ limit: 100 }),
      endpoints: this.listEndpoints({ limit: 100 }),
      bindings: this.listBoundAgents({ limit: 100 }),
      downloads: this.downloads.list({ limit: 30 }),
    };
  }
}
