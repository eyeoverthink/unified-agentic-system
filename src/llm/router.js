// Model router: role-based model selection across built-in providers, all 18 OpenBot driver IDs,
// SQLite llm_profiles/llm_profile_endpoints pools, typed FAILOVER_CAUSES (all 11),
// per-profile limited_until backoff, CircuitBreaker, GPU Semaphore, budget_usd tracking,
// confidence triage, and strict no-silent-cloud-fallback for privacy === 'private'.
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  OllamaProvider,
  OpenAICompatProvider,
  GeminiProvider,
  AnthropicProvider,
  ScriptedProvider,
  OPENBOT_DRIVER_IDS,
  LOCAL_DRIVER_IDS,
  ALL_DRIVER_IDS,
  DRIVER_SPECS,
  createProviderDriver,
  isLocalEndpoint,
} from './providers.js';
import { EdgeProvider } from './edge.js';
import { Semaphore, hashEmbed, errorMessage, newId, nowIso } from '../core/util.js';

export const FAILOVER_CAUSES = Object.freeze([
  'billing',
  'usage_limit',
  'provider_unavailable',
  'rate_limit',
  'authentication',
  'network',
  'timeout',
  'empty_answer',
  'model_not_found',
  'invalid_request',
  'provider_internal_error',
]);

export const QUIET_END_SHORT_MS = 30000;
export const QUIET_END_LONG_MS = 120000;

const SAFETY_BLOCK_RE = /\b(content_policy|safety_block|blocked by safety|policy violation|refused by safety filter)\b/i;

export function classifyFailoverCause(err) {
  const status = Number(err?.status || 0);
  const code = String(err?.code || '').toUpperCase();
  const msg = errorMessage(err).toLowerCase();

  if (status === 402 || /\b(billing|insufficient_quota|payment required|credit|balance too low|out of credits)\b/.test(msg)) return 'billing';
  if (/\b(usage.?limit|quota exceeded|monthly limit|daily limit|spending limit)\b/.test(msg)) return 'usage_limit';
  if (status === 429 || /\b(rate.?limit|too many requests|requests per minute|tokens per minute|retry[- ]after)\b/.test(msg)) return 'rate_limit';
  if (status === 401 || status === 403 || /\b(unauthorized|forbidden|invalid api key|authentication|invalid_api_key|auth failed)\b/.test(msg)) return 'authentication';
  if (status === 404 || /\b(model[_\s-]*not[_\s-]*found|unknown model|no such model|does not exist)\b/.test(msg)) return 'model_not_found';
  if (status === 400 || status === 422 || /\b(invalid[_\s-]*request|bad request|malformed|context length exceeded)\b/.test(msg)) return 'invalid_request';
  if (/empty completion|empty response|empty answer/.test(msg)) return 'empty_answer';
  if (code === 'ETIMEDOUT' || status === 408 || status === 504 || /\b(timeout|timed out|aborted due to timeout)\b/.test(msg)) return 'timeout';
  if (['ECONNREFUSED', 'ENOTFOUND', 'ECONNRESET', 'EAI_AGAIN', 'ENETUNREACH'].includes(code) || /\b(econnrefused|enotfound|fetch failed|network|socket hang up)\b/.test(msg)) return 'network';
  if (status === 503 || status === 502 || /\b(unavailable|overloaded|capacity|service unavailable|bad gateway)\b/.test(msg)) return 'provider_unavailable';
  if (status >= 500 || /\b(internal server error|internal_error)\b/.test(msg)) return 'provider_internal_error';
  return 'provider_unavailable';
}

export function backoffMsForCause(cause) {
  switch (cause) {
    case 'rate_limit': return 60000;
    case 'usage_limit': return 300000;
    case 'billing': return 600000;
    case 'authentication': return 600000;
    case 'provider_unavailable': return 30000;
    case 'provider_internal_error': return 20000;
    case 'timeout': return 15000;
    case 'network': return 20000;
    default: return 10000;
  }
}

/** Closed -> (failures >= threshold) -> open -> (cooldown) -> half-open -> success closes / failure re-opens. */
export class CircuitBreaker {
  constructor({ threshold = 3, cooldownMs = 60000 } = {}) {
    this.threshold = threshold;
    this.cooldownMs = cooldownMs;
    this.failures = 0;
    this.state = 'closed';
    this.openedAt = 0;
    this.lastError = null;
    this.lastCause = null;
  }
  canPass() {
    if (this.state === 'open' && Date.now() - this.openedAt >= this.cooldownMs) this.state = 'half-open';
    return this.state !== 'open';
  }
  success() { this.failures = 0; this.state = 'closed'; this.lastError = null; this.lastCause = null; }
  failure(err, cause = null) {
    this.failures++;
    this.lastError = errorMessage(err);
    this.lastCause = cause || classifyFailoverCause(err);
    if (this.state === 'half-open' || this.failures >= this.threshold) {
      this.state = 'open';
      this.openedAt = Date.now();
    }
  }
  toJSON() {
    return {
      state: this.state,
      failures: this.failures,
      lastError: this.lastError,
      lastCause: this.lastCause,
    };
  }
}

const HIGH_STAKES = /\b(identity|memory|repair|protocol|chain|continuity|security|delete|payment|legal|medical|private key|credential)\b/i;

export class ModelRouter {
  constructor(cfg = {}, { edgeHub = null, tracer = null, bus = null, store = null, membrane = null, vault = null } = {}) {
    this.cfg = {
      ollama: { url: 'http://127.0.0.1:11434', numCtx: 8192, keepAlive: '10m', timeoutMs: 240000 },
      openaiCompat: { url: '', apiKey: '', models: [] },
      gemini: { apiKey: '', model: 'gemini-3.5-flash-lite' },
      anthropic: { apiKey: '', model: 'claude-sonnet-4-20250514' },
      models: { reason: ['llama3.1:8b'], plan: ['llama3.1:8b'], code: ['llama3.1:8b'], fast: ['llama3.2:latest'], critic: ['llama3.1:8b'], embed: ['nomic-embed-text:latest'] },
      limits: { localConcurrency: 1 },
      edge: { enabled: true, overflow: { enabled: false, roles: [] } },
      ...cfg,
    };
    this.tracer = tracer;
    this.bus = bus;
    this.store = store;
    this.membrane = membrane;
    this.vault = vault;

    this.ollama = new OllamaProvider(this.cfg.ollama || {});
    this.openai = new OpenAICompatProvider(this.cfg.openaiCompat || {});
    this.gemini = new GeminiProvider(this.cfg.gemini || {});
    this.anthropic = new AnthropicProvider(this.cfg.anthropic || {});
    this.edge = edgeHub ? new EdgeProvider(edgeHub) : null;
    this.providers = [this.ollama, this.openai, this.gemini, this.anthropic, this.edge].filter(Boolean);
    this.drivers = new Map();
    this.profileProviders = new Map(); // profileId -> provider instance
    this.breakers = new Map();
    this.gpu = new Semaphore(this.cfg.limits?.localConcurrency || 1);
    this.usage = { calls: 0, promptTokens: 0, completionTokens: 0, costUsd: 0, byModel: {} };
    this.meters = new AsyncLocalStorage();
    this.extra = [];
    this.quietEnds = new Map(); // key -> { until, durationMs, reason }
  }

  /** Register an additional provider (plugins, tests). It takes precedence over built-ins. */
  addProvider(provider) {
    this.extra.unshift(provider);
    if (!this.providers.includes(provider)) this.providers.unshift(provider);
    return provider;
  }

  /** Register or configure a driver adapter for any of the 18 OpenBot driver IDs or local drivers. */
  registerDriver(driverId, config = {}) {
    const provider = createProviderDriver(driverId, {
      ...config,
      edgeHub: this.edge?.hub,
      edgeProvider: this.edge,
    });
    this.drivers.set(driverId, provider);
    if (config.asExtra !== false) this.addProvider(provider);
    return provider;
  }

  driverSpecs() {
    return Object.values(DRIVER_SPECS).map((s) => ({
      ...s,
      isOpenBotDriver: OPENBOT_DRIVER_IDS.includes(s.id),
      isLocalDriver: LOCAL_DRIVER_IDS.includes(s.id),
      registered: this.drivers.has(s.id),
    }));
  }

  breaker(key) {
    let b = this.breakers.get(key);
    if (!b) { b = new CircuitBreaker(); this.breakers.set(key, b); }
    return b;
  }

  #resolveApiKey(apiKeyRef) {
    if (!apiKeyRef || !this.vault?.get) return '';
    try {
      const secret = this.vault.get(apiKeyRef)?.secret;
      if (typeof secret === 'string') return secret;
      if (secret && typeof secret === 'object') return secret.apiKey || secret.token || secret.key || secret.secret || '';
    } catch { /* locked/missing vault entries fail closed through provider authentication */ }
    return '';
  }

  #redactedConfig(config = {}) {
    const out = { ...config };
    if ('apiKey' in out) {
      delete out.apiKey;
      out.apiKeyConfigured = true;
    }
    if ('provider' in out) delete out.provider;
    return out;
  }

  #instantiateProfile({ id, driver, endpoint, apiKeyRef = null, config = {}, endpoints = [] }) {
    if (config.provider) {
      this.profileProviders.set(id, config.provider);
      return config.provider;
    }
    if (driver === 'edge') return null;
    const spec = DRIVER_SPECS[driver];
    const apiKey = config.apiKey || this.#resolveApiKey(apiKeyRef);
    const p = createProviderDriver(driver, {
      name: `profile:${id}`,
      driver,
      url: endpoint,
      endpoint,
      apiKey,
      model: config.model || spec?.defaultModel,
      models: config.models || (config.model ? [config.model] : endpoints.map((e) => e.model).filter(Boolean)),
      remote: config.remote !== undefined ? Boolean(config.remote) : (endpoint ? !isLocalEndpoint(endpoint) : spec?.remote),
      transport: config.transport,
      forbidRedirects: Boolean(config.forbidRedirects),
    });
    this.profileProviders.set(id, p);
    return p;
  }

  #sealProfileKey(id, apiKey, endpoint = null, refOverride = null) {
    if (!apiKey || !this.vault?.set) return null;
    const ref = refOverride || `llm-prof-${String(id).replace(/[^A-Za-z0-9_-]/g, '_')}`;
    this.vault.set({
      id: ref,
      source: 'llm-profile',
      kind: 'api_key',
      label: `LLM profile ${id}`,
      origin: endpoint || null,
      secret: apiKey,
      meta: { profileId: id, neverDisplay: true },
    });
    return ref;
  }

  /** Move pre-hardening plaintext config.apiKey rows into the vault, then redact the row. */
  #migrateLegacyProfileSecret(row, config) {
    if (!config?.apiKey || !this.store || !this.vault?.set) return { apiKeyRef: row.api_key_ref, config };
    try {
      const ref = this.#sealProfileKey(row.id, config.apiKey, row.endpoint, row.api_key_ref || null);
      const redacted = this.#redactedConfig(config);
      redacted.apiKeyConfigured = true;
      this.store.run('UPDATE llm_profiles SET api_key_ref = ?, config_json = ?, updated = ? WHERE id = ?', ref, JSON.stringify(redacted), nowIso(), row.id);
      return { apiKeyRef: ref, config: redacted };
    } catch {
      // A locked/unavailable vault must not prevent local routing. The row remains redacted in
      // every API response; the next successful upsert/hydration retries the migration.
      return { apiKeyRef: row.api_key_ref, config };
    }
  }

  /** Instantiate persisted profiles after a restart. Secrets are resolved transiently from the vault. */
  hydrateProfiles() {
    if (!this.store) return 0;
    let hydrated = 0;
    const rows = this.store.all('SELECT * FROM llm_profiles ORDER BY priority ASC');
    for (const row of rows) {
      const rawConfig = JSON.parse(row.config_json || '{}');
      if (!row.enabled) {
        if (rawConfig.apiKey) this.#migrateLegacyProfileSecret(row, rawConfig);
        continue;
      }
      if (this.profileProviders.has(row.id)) {
        if (rawConfig.apiKey) this.#migrateLegacyProfileSecret(row, rawConfig);
        continue;
      }
      const endpoints = this.store.all('SELECT * FROM llm_profile_endpoints WHERE profile_id = ? ORDER BY priority ASC', row.id);
      const migrated = this.#migrateLegacyProfileSecret(row, rawConfig);
      this.#instantiateProfile({
        id: row.id,
        driver: row.driver,
        endpoint: row.endpoint,
        apiKeyRef: migrated.apiKeyRef,
        config: rawConfig.apiKey ? rawConfig : migrated.config,
        endpoints,
      });
      hydrated++;
    }
    return hydrated;
  }

  /** Drop a disabled/dead profile's in-memory adapter so its decrypted credential does not linger needlessly. */
  retireProfileProvider(profileId) {
    return this.profileProviders.delete(profileId);
  }

  /** Persist or update an LLM profile in SQLite `llm_profiles`. */
  upsertProfile({
    id = newId('prof'),
    driver,
    name,
    endpoint = null,
    protocol = null,
    apiKeyRef = null,
    priority = 100,
    budgetUsd = null,
    config = {},
    enabled = true,
    endpoints = null,
  }) {
    if (!ALL_DRIVER_IDS.includes(driver)) {
      throw new Error(`Unsupported driver "${driver}".`);
    }
    const spec = DRIVER_SPECS[driver];
    const ep = endpoint ?? spec?.defaultEndpoint ?? '';
    const proto = protocol ?? spec?.protocol ?? 'openai-compat';
    const now = nowIso();
    const runtimeConfig = { ...(config || {}) };
    const priorKeyRef = this.store?.get('SELECT api_key_ref FROM llm_profiles WHERE id = ?', id)?.api_key_ref || null;
    let keyRef = apiKeyRef || priorKeyRef || null;
    if (runtimeConfig.apiKey) {
      keyRef = this.#sealProfileKey(id, runtimeConfig.apiKey, ep, keyRef);
      if (!keyRef) throw new Error('apiKey requires the encrypted vault; pass apiKeyRef or configure a vault-backed router');
    }
    const persistConfig = this.#redactedConfig(runtimeConfig);
    if (keyRef && !persistConfig.apiKeyConfigured) persistConfig.apiKeyConfigured = true;
    if (this.store) {
      this.store.run(
        `INSERT INTO llm_profiles (id, driver, name, endpoint, protocol, api_key_ref, priority, limited_until, budget_usd, spent_usd, config_json, enabled, updated)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, 0, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET driver=excluded.driver, name=excluded.name, endpoint=excluded.endpoint,
           protocol=excluded.protocol, api_key_ref=excluded.api_key_ref, priority=excluded.priority,
           budget_usd=excluded.budget_usd, config_json=excluded.config_json, enabled=excluded.enabled, updated=excluded.updated`,
        id, driver, name || driver, ep, proto, keyRef, priority, budgetUsd, JSON.stringify(persistConfig), enabled ? 1 : 0, now,
      );
      if (Array.isArray(endpoints)) {
        this.store.run('DELETE FROM llm_profile_endpoints WHERE profile_id = ?', id);
        for (const item of endpoints) {
          this.store.run(
            'INSERT INTO llm_profile_endpoints (id, profile_id, url, model, priority, enabled) VALUES (?, ?, ?, ?, ?, ?)',
            item.id || newId('pe'), id, item.url || ep, item.model, item.priority ?? 100, item.enabled === false ? 0 : 1,
          );
        }
      }
    }
    const effectiveEndpoints = Array.isArray(endpoints)
      ? endpoints
      : (this.store ? this.store.all('SELECT * FROM llm_profile_endpoints WHERE profile_id = ? ORDER BY priority ASC', id) : []);
    if (enabled) {
      this.#instantiateProfile({ id, driver, endpoint: ep, apiKeyRef: keyRef, config: runtimeConfig, endpoints: effectiveEndpoints });
    } else {
      this.retireProfileProvider(id);
    }
    return this.getProfile(id);
  }

  getProfile(id) {
    if (!this.store) return null;
    const r = this.store.get('SELECT * FROM llm_profiles WHERE id = ?', id);
    if (!r) return null;
    const endpoints = this.store.all('SELECT * FROM llm_profile_endpoints WHERE profile_id = ? ORDER BY priority ASC', id);
    return { ...r, enabled: Boolean(r.enabled), config: this.#redactedConfig(JSON.parse(r.config_json || '{}')), endpoints };
  }

  listProfiles({ enabledOnly = false } = {}) {
    if (!this.store) return [];
    const rows = this.store.all(`SELECT * FROM llm_profiles ${enabledOnly ? 'WHERE enabled = 1' : ''} ORDER BY priority ASC, name ASC`);
    return rows.map((r) => ({ ...r, enabled: Boolean(r.enabled), config: this.#redactedConfig(JSON.parse(r.config_json || '{}')) }));
  }

  setProfileLimitedUntil(profileId, untilMs) {
    if (!this.store || !profileId) return;
    this.store.run('UPDATE llm_profiles SET limited_until = ?, updated = ? WHERE id = ?', untilMs, nowIso(), profileId);
  }

  isProfileAvailable(profile) {
    if (!profile || !profile.enabled) return false;
    if (profile.limited_until && Number(profile.limited_until) > Date.now()) return false;
    if (profile.budget_usd != null && Number(profile.spent_usd || 0) >= Number(profile.budget_usd)) return false;
    return true;
  }

  recordBudgetSpend({ profileId = null, agentId = null, model = 'unknown', promptTokens = 0, completionTokens = 0, costUsd = 0, latencyMs = 0 }) {
    const cost = Number(costUsd) || 0;
    this.usage.costUsd = Math.round((this.usage.costUsd + cost) * 1e6) / 1e6;
    if (!this.store) return;
    this.store.run(
      'INSERT INTO model_usage (id, profile_id, model, prompt_tokens, completion_tokens, cost_usd, latency_ms, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      newId('mu'), profileId, model, promptTokens | 0, completionTokens | 0, cost, latencyMs | 0, nowIso(),
    );
    if (profileId) {
      this.store.run('UPDATE llm_profiles SET spent_usd = spent_usd + ?, updated = ? WHERE id = ?', cost, nowIso(), profileId);
    }
    if (agentId) {
      const today = nowIso().slice(0, 10);
      const row = this.store.get('SELECT * FROM bot_budgets WHERE agent_id = ?', agentId);
      if (row) {
        const base = row.reset_day === today ? Number(row.spent_today_usd || 0) : 0;
        this.store.run('UPDATE bot_budgets SET spent_today_usd = ?, reset_day = ? WHERE agent_id = ?', base + cost, today, agentId);
      }
    }
  }

  setBotBudget(agentId, { dailyUsd = null, monthlyUsd = null } = {}) {
    if (!this.store) return;
    const today = nowIso().slice(0, 10);
    this.store.run(
      `INSERT INTO bot_budgets (agent_id, daily_usd, monthly_usd, spent_today_usd, reset_day)
       VALUES (?, ?, ?, 0, ?)
       ON CONFLICT(agent_id) DO UPDATE SET daily_usd = excluded.daily_usd, monthly_usd = excluded.monthly_usd`,
      agentId, dailyUsd, monthlyUsd, today,
    );
  }

  checkBotBudget(agentId) {
    if (!this.store || !agentId) return { ok: true };
    const row = this.store.get('SELECT * FROM bot_budgets WHERE agent_id = ?', agentId);
    if (!row) return { ok: true };
    const today = nowIso().slice(0, 10);
    const spentToday = row.reset_day === today ? Number(row.spent_today_usd || 0) : 0;
    if (row.daily_usd != null && spentToday >= Number(row.daily_usd)) {
      return { ok: false, reason: `agent ${agentId} exceeded daily budget ($${spentToday.toFixed(4)} >= $${row.daily_usd})` };
    }
    return { ok: true, spentToday, dailyUsd: row.daily_usd, monthlyUsd: row.monthly_usd };
  }

  async refresh() {
    this.hydrateProfiles();
    const providers = [...new Set([...this.providers, ...this.profileProviders.values()])];
    await Promise.all(providers.map((p) => p.refresh?.(true)));
  }

  /** Does this candidate send data off the machine? */
  isRemote(c) {
    if (!c) return true;
    if ((c.provider === this.ollama || c.provider?.driver === 'ollama') && String(c.model).endsWith('-cloud')) return true;
    if (c.profile && c.profile.endpoint && isLocalEndpoint(c.profile.endpoint)) return false;
    if (c.provider?.remote === false) return false;
    if (c.provider?.remote === true) return true;
    if (c.provider === this.edge) return String(c.model) !== 'edge:only_on_device';
    if (c.provider === this.gemini || c.provider === this.anthropic) return true;
    if (c.provider === this.openai) return !isLocalEndpoint(this.openai.url);
    if (c.provider === this.ollama) return String(c.model).endsWith('-cloud');
    return true;
  }

  /** Resolve the ordered candidate list for a role (or explicit model) given privacy constraints. */
  async candidates({ role = 'reason', model = null, privacy = 'normal', seed, driver = null, profileId = null } = {}) {
    this.hydrateProfiles();
    // Built-ins refresh here; profile providers deliberately do not probe on every agent turn.
    // Their endpoint rows carry explicit model lists so an unreachable remote endpoint cannot
    // stall unrelated private/local routing work.
    await Promise.all(this.providers.map((p) => p.refresh?.()));
    const wanted = model ? [model, ...(this.cfg.models?.[role] || [])] : [...(this.cfg.models?.[role] || [])];
    const out = [];
    const seen = new Set();
    const allowCloud = privacy !== 'private';

    const push = (provider, m, extra = {}) => {
      if (!provider) return;
      const key = `${provider.name}:${m}`;
      if (seen.has(key)) return;
      const cand = { provider, model: m, key, ...extra };
      if (!allowCloud && this.isRemote(cand)) return;
      if (driver && provider.driver !== driver && provider.name !== driver) return;
      const quiet = this.quietEnds.get(key);
      if (quiet && quiet.until > Date.now()) return;
      seen.add(key);
      if (this.breaker(key).canPass()) out.push(cand);
    };

    // 0. Explicit exact-profile binding (Model Command Center agents). This is intentionally
    // narrower than normal routing: one configured profile and configured model, no fallback.
    if (profileId) {
      const prof = this.getProfile(profileId);
      if (!prof) throw new Error(`explicit model profile ${profileId} not found`);
      if (!this.isProfileAvailable(prof)) throw new Error(`explicit model profile ${profileId} is disabled, cooling down, or over budget`);
      const prov = this.profileProviders.get(prof.id);
      if (!prov) throw new Error(`explicit model profile ${profileId} has no live provider adapter`);
      const eps = this.store
        ? this.store.all('SELECT * FROM llm_profile_endpoints WHERE profile_id = ? AND enabled = 1 ORDER BY priority ASC', prof.id)
        : (prof.endpoints || []);
      const endpointModels = eps.map((ep) => ep.model).filter(Boolean);
      if (model && endpointModels.length && !endpointModels.includes(model)) {
        throw new Error(`model ${model} is not served by explicit profile ${profileId}`);
      }
      const configuredModel = prof.config?.model || null;
      if (!model && configuredModel && endpointModels.length && !endpointModels.includes(configuredModel)) {
        throw new Error(`configured model ${configuredModel} is not served by explicit profile ${profileId}`);
      }
      const models = model ? [model] : (configuredModel ? [configuredModel] : (prof.config?.exactOnly ? [] : [...endpointModels]));
      if (!models.length) throw new Error(`explicit model profile ${profileId} has no exact configured/probed model`);
      for (const m of [...new Set(models)]) {
        const ep = eps.find((item) => item.model === m) || null;
        push(prov, m, { profile: prof, endpoint: ep });
      }
      return out;
    }

    // 1. GPU overflow to on-device edge when local GPU is busy
    if (this.#overflowToEdge({ role, model, privacy, seed })) {
      push(this.edge, privacy === 'private' ? 'edge:only_on_device' : 'edge:prefer_on_device', { overflow: true });
    }

    // 2. Explicit edge request
    if (model && String(model).startsWith('edge:') && this.edge?.has(model)) {
      push(this.edge, privacy === 'private' ? 'edge:only_on_device' : model);
    }

    // 3. Explicit registered drivers / extra plugin & test providers
    for (const p of this.extra) {
      for (const m of wanted) if (p.has?.(m)) push(p, m);
      if (out.length === 0 || (driver && (p.driver === driver || p.name === driver))) {
        for (const m of (p.models || [])) push(p, typeof m === 'string' ? m : m.name);
      }
    }

    // 4. Configured SQLite llm_profiles ordered by priority
    for (const prof of this.listProfiles({ enabledOnly: true })) {
      if (!this.isProfileAvailable(prof) || prof.config?.exactOnly) continue;
      const prov = this.profileProviders.get(prof.id);
      if (!prov) continue;
      const eps = this.store.all('SELECT * FROM llm_profile_endpoints WHERE profile_id = ? AND enabled = 1 ORDER BY priority ASC', prof.id);
      if (eps.length) {
        for (const ep of eps) push(prov, ep.model, { profile: prof, endpoint: ep });
      } else {
        for (const m of wanted) if (prov.has?.(m)) push(prov, m, { profile: prof });
        if (prof.config?.model) push(prov, prof.config.model, { profile: prof });
      }
    }

    // 5. Built-in providers along requested models
    for (const m of wanted) {
      if (String(m).startsWith('edge:') && this.edge?.has(m)) push(this.edge, privacy === 'private' ? 'edge:only_on_device' : m);
      else if (this.ollama.has(m)) push(this.ollama, m);
      else if (this.openai.has(m)) push(this.openai, m);
      else if (this.anthropic.has(m)) push(this.anthropic, m);
      else if (this.gemini.has(m)) push(this.gemini, m);
    }

    // 6. Fallback enumeration if role list exhausted
    if (out.length === 0) {
      for (const m of this.ollama.models.map((x) => x.name)) {
        if (/embed/.test(m)) continue;
        push(this.ollama, m);
        if (out.length >= 2) break;
      }
    }
    if (this.edge?.hub.available) {
      if (privacy !== 'private' || this.edge.hub.liveWorkers().some((w) => w.onDevice === 'available')) {
        push(this.edge, privacy === 'private' ? 'edge:only_on_device' : 'edge:prefer_on_device');
      }
    }
    if (allowCloud) {
      for (const m of (this.openai.models || []).slice(0, 1)) push(this.openai, m);
      if (this.anthropic.enabled) push(this.anthropic, this.anthropic.model);
      if (this.gemini.enabled) push(this.gemini, this.gemini.model);
    }
    return out;
  }

  #overflowToEdge({ role, model, privacy, seed }) {
    const ov = this.cfg.edge?.overflow;
    if (!ov?.enabled || model || Number.isInteger(seed) || !this.edge?.hub.available) return false;
    if (!(ov.roles || []).includes(role)) return false;
    if (this.gpu.active < this.gpu.max) return false;
    if (privacy === 'private') return this.edge.hub.liveWorkers().some((w) => w.onDevice === 'available');
    return true;
  }

  /**
   * Chat with automatic failover across candidates.
   * Strictly enforces no-silent-cloud-fallback when privacy === 'private'.
   */
  async chat(req = {}) {
    const privacy = req.privacy || 'normal';
    const budgetCheck = this.checkBotBudget(req.agentId);
    if (!budgetCheck.ok) throw new Error(budgetCheck.reason);

    const cands = await this.candidates(req);
    if (cands.length === 0) {
      if (privacy === 'private') {
        throw new Error(`No local/on-device model available for private role "${req.role || 'reason'}"; cloud fallback is strictly forbidden in private mode.`);
      }
      const diag = this.ollama.diagnose();
      throw new Error(`No model available for role "${req.role || 'reason'}". ${diag.notes.join(' ') || 'Install an Ollama model or configure a provider.'}`);
    }

    const errors = [];
    let sealed = null;
    for (const c of cands) {
      // Double-check strict private guard right before execution
      if (privacy === 'private' && this.isRemote(c)) {
        errors.push(`${c.key} [privacy]: remote/network backend refused in private mode`);
        continue;
      }
      const span = req.span?.child(`llm ${c.model}`, { kind: 'llm', attrs: { provider: c.provider.name, model: c.model, role: req.role } });
      const crossing = privacy === 'sealed' && this.isRemote(c);
      try {
        let creq = { ...req, model: c.model };
        if (crossing) {
          if (!this.membrane) throw new Error('privacy "sealed" needs the membrane, which is not configured');
          sealed ??= await this.membrane.sealMessages(req.messages);
          creq = { ...creq, messages: sealed.messages, onToken: undefined };
        }
        const run = () => c.provider.chat(creq);
        let res = c.provider === this.ollama && !String(c.model).endsWith('-cloud') ? await this.gpu.run(run) : await run();
        if (!res.text || !res.text.trim()) {
          throw new ProviderError('empty completion', { provider: c.provider.name });
        }
        if (SAFETY_BLOCK_RE.test(res.text)) {
          this.quietEnds.set(c.key, { until: Date.now() + QUIET_END_SHORT_MS, durationMs: QUIET_END_SHORT_MS, reason: 'safety_block' });
          throw new ProviderError('safety block detected in response', { provider: c.provider.name });
        }
        if (crossing) {
          res = {
            ...res,
            text: sealed.session.unseal(res.text, { json: req.json }),
            sealed: { withheld: { ...sealed.session.counts }, total: sealed.session.size },
          };
          this.membrane.record({
            session: sealed.session,
            payload: sealed.payload,
            provider: c.provider.name,
            model: c.model,
            origin: req.role || 'reason',
            missionId: req.missionId,
          });
        }
        this.breaker(c.key).success();
        this.#account(res);
        const costUsd = Number(res.costUsd ?? req.estimatedCostUsd ?? 0);
        this.recordBudgetSpend({
          profileId: c.profile?.id || null,
          agentId: req.agentId || null,
          model: `${c.provider.name}:${c.model}`,
          promptTokens: res.usage?.prompt || 0,
          completionTokens: res.usage?.completion || 0,
          costUsd,
          latencyMs: res.latencyMs || 0,
        });
        const meter = this.meters.getStore();
        if (meter) {
          meter.calls++;
          meter.tokens += (res.usage?.prompt || 0) + (res.usage?.completion || 0);
          if (c.overflow) meter.overflow++;
          if (this.isRemote(c)) meter.remote++;
        }
        this.bus?.publish('router.call', {
          provider: c.provider.name,
          model: c.model,
          role: req.role || 'reason',
          remote: this.isRemote(c),
          sealed: Boolean(crossing),
          overflow: Boolean(c.overflow),
          inferenceSource: res.inferenceSource || null,
          missionId: req.missionId || null,
          ms: res.latencyMs || 0,
        }, { ephemeral: true });
        span?.end('ok', { latencyMs: res.latencyMs, promptTokens: res.usage?.prompt, completionTokens: res.usage?.completion });
        return res;
      } catch (e) {
        if (req.signal?.aborted) { span?.end('aborted'); throw e; }
        const cause = classifyFailoverCause(e);
        this.breaker(c.key).failure(e, cause);
        if (c.profile?.id && ['rate_limit', 'usage_limit', 'billing', 'authentication', 'provider_unavailable'].includes(cause)) {
          this.setProfileLimitedUntil(c.profile.id, Date.now() + backoffMsForCause(cause));
        }
        errors.push(`${c.key} [${cause}]: ${errorMessage(e)}`);
        span?.end('error', { error: errorMessage(e), cause });
        this.bus?.publish('router.fallback', { from: c.key, cause, error: errorMessage(e) });
      }
    }
    throw new Error(`All model candidates failed: ${errors.join(' | ')}`);
  }

  /**
   * Confidence triage: draft on a fast model that must end with "CONF: 0.xx".
   */
  async triaged(req, { threshold = 0.7 } = {}) {
    const lastUser = [...(req.messages || [])].reverse().find((m) => m.role === 'user')?.content || '';
    const highStakes = HIGH_STAKES.test(lastUser);
    if (!highStakes) {
      const draftMessages = [...req.messages, { role: 'user', content: 'After your answer, on the final line write "CONF: <0..1>" with your honest confidence.' }];
      try {
        const draft = await this.chat({ ...req, role: 'fast', messages: draftMessages });
        const m = draft.text.match(/CONF:\s*([01](?:\.\d+)?)/i);
        const conf = m ? Number(m[1]) : null;
        if (conf !== null && conf >= threshold) {
          return {
            ...draft,
            text: draft.text.replace(/\n?\s*CONF:\s*[01](?:\.\d+)?\s*$/i, '').trim(),
            confidence: conf,
            escalated: false,
          };
        }
        const res = await this.chat(req);
        return { ...res, confidence: conf, escalated: true, reason: conf === null ? 'no confidence reported' : `confidence ${conf} < ${threshold}` };
      } catch {
        // fall through to main model
      }
    }
    const res = await this.chat(req);
    return { ...res, escalated: highStakes, reason: highStakes ? 'high-stakes prompt' : 'draft failed' };
  }

  /** Embeddings: nomic-embed-text through Ollama when served, otherwise deterministic local hashing. */
  async embed(texts) {
    const list = Array.isArray(texts) ? texts : [texts];
    const embedModel = (this.cfg.models?.embed || []).find((m) => this.ollama.has(m));
    if (embedModel && this.breaker(`ollama:${embedModel}`).canPass()) {
      try {
        const vecs = await this.ollama.embed(list.map((t) => String(t).slice(0, 8000)), embedModel);
        this.breaker(`ollama:${embedModel}`).success();
        return { model: embedModel, vectors: vecs };
      } catch (e) {
        this.breaker(`ollama:${embedModel}`).failure(e, classifyFailoverCause(e));
      }
    }
    return { model: 'hash-384', vectors: list.map((t) => hashEmbed(t, 384)) };
  }

  async metered(fn) {
    const meter = { calls: 0, tokens: 0, overflow: 0, remote: 0 };
    const t0 = Date.now();
    const result = await this.meters.run(meter, fn);
    return { result, meter: { ...meter, ms: Date.now() - t0 } };
  }

  #account(res) {
    this.usage.calls++;
    this.usage.promptTokens += res.usage?.prompt || 0;
    this.usage.completionTokens += res.usage?.completion || 0;
    const k = `${res.provider}:${res.model}`;
    const m = (this.usage.byModel[k] ||= { calls: 0, latencyMs: 0 });
    m.calls++;
    m.latencyMs += res.latencyMs || 0;
  }

  async status() {
    await Promise.all(this.providers.map((p) => p.refresh?.(true)));
    const roles = {};
    for (const role of Object.keys(this.cfg.models || {})) {
      const c = await this.candidates({ role });
      roles[role] = c.slice(0, 3).map((x) => x.key);
    }
    return {
      ollama: this.ollama.diagnose(),
      openaiCompat: { enabled: this.openai.enabled, models: this.openai.models, error: this.openai.lastError },
      gemini: { enabled: this.gemini.enabled, model: this.gemini.enabled ? this.gemini.model : null },
      anthropic: { enabled: this.anthropic.enabled, model: this.anthropic.enabled ? this.anthropic.model : null },
      edge: this.edge ? this.edge.hub.snapshot() : null,
      drivers: this.driverSpecs(),
      profiles: this.listProfiles(),
      roles,
      breakers: Object.fromEntries([...this.breakers].map(([k, b]) => [k, b.toJSON()])),
      usage: this.usage,
    };
  }
}
