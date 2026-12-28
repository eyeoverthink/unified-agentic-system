// Model providers and OpenBot 18-driver adapter registry.
// Each provider implements: available(), listModels(), has(model), chat(req), embed(texts, model).
// chat(req) -> { text, model, provider, usage: { prompt, completion }, latencyMs, costUsd?, raw? }
import fs from 'node:fs';
import path from 'node:path';
import { estimateTokens } from '../core/util.js';

export const OPENBOT_DRIVER_IDS = Object.freeze([
  'pi', 'inception', 'deepseek', 'openrouter', 'muse', 'codex', 'claude', 'grok',
  'opencode', 'antigravity', 'cursor', 'cline', 'kimi', 'devin', 'copilot',
  'mistral', 'hermes', 'acp',
]);

export const LOCAL_DRIVER_IDS = Object.freeze([
  'ollama', 'lmstudio', 'vllm', 'llamacpp', 'edge', 'scripted',
]);

export const ALL_DRIVER_IDS = Object.freeze([
  ...OPENBOT_DRIVER_IDS,
  ...LOCAL_DRIVER_IDS,
  'gemini',
  'openai-compat',
]);

export const DRIVER_SPECS = Object.freeze({
  // Local / sovereign drivers
  ollama: { id: 'ollama', name: 'Ollama', protocol: 'ollama', remote: false, defaultEndpoint: 'http://127.0.0.1:11434', defaultModel: 'llama3.1:8b' },
  lmstudio: { id: 'lmstudio', name: 'LM Studio', protocol: 'openai-compat', remote: false, defaultEndpoint: 'http://127.0.0.1:1234/v1', defaultModel: 'local-model' },
  vllm: { id: 'vllm', name: 'vLLM', protocol: 'openai-compat', remote: false, defaultEndpoint: 'http://127.0.0.1:8000/v1', defaultModel: 'local-vllm' },
  llamacpp: { id: 'llamacpp', name: 'llama.cpp Server', protocol: 'openai-compat', remote: false, defaultEndpoint: 'http://127.0.0.1:8080/v1', defaultModel: 'local-gguf' },
  edge: { id: 'edge', name: 'Firebase AI Logic Edge', protocol: 'edge', remote: true, defaultEndpoint: '', defaultModel: 'edge:prefer_on_device' },
  scripted: { id: 'scripted', name: 'Scripted Local Provider', protocol: 'scripted', remote: false, defaultEndpoint: '', defaultModel: 'scripted-local' },
  'openai-compat': { id: 'openai-compat', name: 'OpenAI-Compatible', protocol: 'openai-compat', remote: true, defaultEndpoint: 'https://api.openai.com/v1', defaultModel: 'gpt-4o-mini' },
  gemini: { id: 'gemini', name: 'Google Gemini', protocol: 'gemini', remote: true, defaultEndpoint: 'https://generativelanguage.googleapis.com/v1beta', defaultModel: 'gemini-3.5-flash-lite' },
  // 18 OpenBot provider driver IDs
  pi: { id: 'pi', name: 'Pi Coding Agent', protocol: 'acp-or-compat', remote: true, defaultEndpoint: 'https://api.inflection.ai/v1', defaultModel: 'pi-3' },
  inception: { id: 'inception', name: 'Inception Mercury', protocol: 'openai-compat', remote: true, defaultEndpoint: 'https://api.inceptionlabs.ai/v1', defaultModel: 'mercury-coder-small' },
  deepseek: { id: 'deepseek', name: 'DeepSeek', protocol: 'openai-compat', remote: true, defaultEndpoint: 'https://api.deepseek.com/v1', defaultModel: 'deepseek-chat' },
  openrouter: { id: 'openrouter', name: 'OpenRouter', protocol: 'openai-compat', remote: true, defaultEndpoint: 'https://openrouter.ai/api/v1', defaultModel: 'openrouter/auto' },
  muse: { id: 'muse', name: 'Muse', protocol: 'openai-compat', remote: true, defaultEndpoint: 'https://api.muse.ai/v1', defaultModel: 'muse-1' },
  codex: { id: 'codex', name: 'OpenAI Codex', protocol: 'openai-compat', remote: true, defaultEndpoint: 'https://api.openai.com/v1', defaultModel: 'codex-mini-latest' },
  claude: { id: 'claude', name: 'Anthropic Claude', protocol: 'anthropic', remote: true, defaultEndpoint: 'https://api.anthropic.com/v1', defaultModel: 'claude-sonnet-4-20250514' },
  grok: { id: 'grok', name: 'xAI Grok', protocol: 'openai-compat', remote: true, defaultEndpoint: 'https://api.x.ai/v1', defaultModel: 'grok-3-mini' },
  opencode: { id: 'opencode', name: 'OpenCode', protocol: 'acp-or-compat', remote: true, defaultEndpoint: 'https://api.opencode.ai/v1', defaultModel: 'opencode-default' },
  antigravity: { id: 'antigravity', name: 'Antigravity', protocol: 'gemini', remote: true, defaultEndpoint: 'https://generativelanguage.googleapis.com/v1beta', defaultModel: 'gemini-3.5-pro' },
  cursor: { id: 'cursor', name: 'Cursor Agent', protocol: 'acp-or-compat', remote: true, defaultEndpoint: 'https://api.cursor.sh/v1', defaultModel: 'cursor-small' },
  cline: { id: 'cline', name: 'Cline', protocol: 'acp-or-compat', remote: true, defaultEndpoint: 'https://api.cline.bot/v1', defaultModel: 'cline-default' },
  kimi: { id: 'kimi', name: 'Moonshot Kimi', protocol: 'openai-compat', remote: true, defaultEndpoint: 'https://api.moonshot.cn/v1', defaultModel: 'moonshot-v1-8k' },
  devin: { id: 'devin', name: 'Devin Cloud', protocol: 'acp-or-compat', remote: true, defaultEndpoint: 'https://api.devin.ai/v1', defaultModel: 'devin-3' },
  copilot: { id: 'copilot', name: 'GitHub Copilot', protocol: 'openai-compat', remote: true, defaultEndpoint: 'https://api.githubcopilot.com', defaultModel: 'gpt-4o' },
  mistral: { id: 'mistral', name: 'Mistral AI', protocol: 'openai-compat', remote: true, defaultEndpoint: 'https://api.mistral.ai/v1', defaultModel: 'mistral-small-latest' },
  hermes: { id: 'hermes', name: 'Nous Hermes', protocol: 'openai-compat', remote: true, defaultEndpoint: 'https://inference-api.nousresearch.com/v1', defaultModel: 'hermes-3-llama-3.1-70b' },
  acp: { id: 'acp', name: 'Agent Client Protocol (ACP)', protocol: 'acp', remote: false, defaultEndpoint: 'stdio://acp', defaultModel: 'acp-agent' },
});

export function isLocalEndpoint(url) {
  if (!url) return false;
  if (String(url).startsWith('stdio://')) return true;
  try {
    const u = new URL(String(url));
    return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

export class ProviderError extends Error {
  constructor(message, { status = null, code = null, cause = null, provider = null } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
    this.code = code;
    this.cause = cause;
    this.provider = provider;
  }
}

async function httpJson(url, { method = 'GET', body, headers = {}, timeoutMs = 30000, signal, provider = null, forbidRedirects = false } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new ProviderError(`timeout after ${timeoutMs}ms`, { code: 'ETIMEDOUT', provider })), timeoutMs);
  const onAbort = () => ctrl.abort(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(url, {
      method,
      signal: ctrl.signal,
      redirect: forbidRedirects ? 'manual' : 'follow',
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new ProviderError(`HTTP ${res.status} from ${new URL(url).host}: ${text.slice(0, 300)}`, {
        status: res.status,
        provider,
      });
    }
    return text ? JSON.parse(text) : {};
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    throw new ProviderError(e?.message || String(e), { code: e?.code || null, cause: e, provider });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Local GPU inference through Ollama. Streams so cloud-backed tags (gpt-oss:*-cloud) return content. */
export class OllamaProvider {
  constructor(cfg = {}) {
    this.name = 'ollama';
    this.driver = 'ollama';
    this.url = (cfg.url || 'http://127.0.0.1:11434').replace(/\/$/, '');
    this.remote = cfg.remote !== undefined ? Boolean(cfg.remote) : !isLocalEndpoint(this.url);
    this.apiKey = cfg.apiKey || '';
    this.numCtx = cfg.numCtx || 8192;
    this.keepAlive = cfg.keepAlive || '10m';
    this.timeoutMs = cfg.timeoutMs || 240000;
    this.forbidRedirects = Boolean(cfg.forbidRedirects);
    this.modelsDir = cfg.modelsDir || '';
    this.models = [];
    this.lastCheck = 0;
    this.lastError = null;
  }

  authHeaders() {
    return this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {};
  }

  async refresh(force = false) {
    if (!force && Date.now() - this.lastCheck < 15000) return this.models;
    try {
      const data = await httpJson(`${this.url}/api/tags`, { timeoutMs: 4000, provider: this.name, headers: this.authHeaders(), forbidRedirects: this.forbidRedirects });
      this.models = (data.models || []).map((m) => ({
        name: m.name,
        size: m.size,
        family: m.details?.family,
        params: m.details?.parameter_size,
        quant: m.details?.quantization_level,
      }));
      this.lastError = null;
    } catch (e) {
      this.models = [];
      this.lastError = e.message;
    }
    this.lastCheck = Date.now();
    return this.models;
  }

  async available() { await this.refresh(); return this.lastError === null; }
  async listModels() { await this.refresh(); return this.models.map((m) => m.name); }
  has(model) { return this.models.some((m) => m.name === model); }

  onDiskModels() {
    const dir = this.modelsDir;
    if (!dir) return [];
    const lib = path.join(dir, 'manifests', 'registry.ollama.ai', 'library');
    const out = [];
    try {
      for (const name of fs.readdirSync(lib)) {
        for (const tag of fs.readdirSync(path.join(lib, name))) out.push(`${name}:${tag}`);
      }
    } catch { /* directory missing */ }
    return out;
  }

  diagnose() {
    const disk = this.onDiskModels();
    const served = new Set(this.models.map((m) => m.name));
    const missing = disk.filter((m) => !served.has(m));
    const notes = [];
    if (this.lastError) notes.push(`Ollama not reachable at ${this.url}: ${this.lastError}`);
    if (!this.lastError && served.size === 0 && disk.length > 0) {
      notes.push(`Ollama is running but serves 0 models while ${disk.length} exist in ${this.modelsDir}.`);
    }
    return { url: this.url, served: [...served], onDisk: disk, notServed: missing, notes };
  }

  async chat({ model, messages, json = false, temperature = 0.4, topP, maxTokens = 1024, signal, onToken, numCtx, seed, think }) {
    const t0 = Date.now();
    const body = {
      model,
      messages,
      stream: true,
      keep_alive: this.keepAlive,
      ...(think === false ? { think: false } : think === true ? { think: true } : {}),
      options: {
        temperature,
        num_ctx: numCtx || this.numCtx,
        num_predict: maxTokens,
        ...(topP ? { top_p: topP } : {}),
        ...(Number.isInteger(seed) ? { seed } : {}),
      },
    };
    if (json) body.format = 'json';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new ProviderError('ollama chat timeout', { code: 'ETIMEDOUT', provider: this.name })), this.timeoutMs);
    const onAbort = () => ctrl.abort(signal.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    let text = '', promptTokens = 0, completionTokens = 0, thinking = '';
    try {
      const res = await fetch(`${this.url}/api/chat`, {
        method: 'POST',
        body: JSON.stringify(body),
        signal: ctrl.signal,
        redirect: this.forbidRedirects ? 'manual' : 'follow',
        headers: { 'content-type': 'application/json', ...this.authHeaders() },
      });
      if (!res.ok) {
        throw new ProviderError(`ollama HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`, { status: res.status, provider: this.name });
      }
      const decoder = new TextDecoder();
      let buf = '';
      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const evt = JSON.parse(line);
          if (evt.error) throw new ProviderError(`ollama: ${evt.error}`, { provider: this.name });
          const piece = evt.message?.content || '';
          if (evt.message?.thinking) thinking += evt.message.thinking;
          if (piece) { text += piece; onToken?.(piece); }
          if (evt.done) { promptTokens = evt.prompt_eval_count || 0; completionTokens = evt.eval_count || 0; }
        }
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    if (!text && thinking) text = thinking;
    return {
      text,
      model,
      provider: this.name,
      latencyMs: Date.now() - t0,
      usage: {
        prompt: promptTokens || estimateTokens(JSON.stringify(messages)),
        completion: completionTokens || estimateTokens(text),
      },
    };
  }

  async embed(texts, model) {
    const data = await httpJson(`${this.url}/api/embed`, {
      method: 'POST',
      body: { model, input: texts, keep_alive: this.keepAlive },
      timeoutMs: 60000,
      provider: this.name,
      headers: this.authHeaders(),
      forbidRedirects: this.forbidRedirects,
    });
    if (!Array.isArray(data.embeddings)) throw new ProviderError('ollama embed returned no embeddings', { provider: this.name });
    return data.embeddings;
  }
}

/** Any OpenAI-compatible endpoint: LM Studio, llama.cpp server, vLLM, DeepSeek, OpenRouter, xAI, Mistral, etc. */
export class OpenAICompatProvider {
  constructor(cfg = {}) {
    this.name = cfg.name || cfg.driver || 'openai-compat';
    this.driver = cfg.driver || this.name;
    this.url = (cfg.url || cfg.endpoint || '').replace(/\/$/, '');
    this.apiKey = cfg.apiKey || '';
    this.configured = cfg.models || (cfg.model ? [cfg.model] : []);
    this.extraHeaders = cfg.headers || {};
    this.forbidRedirects = Boolean(cfg.forbidRedirects);
    this.remote = cfg.remote !== undefined ? Boolean(cfg.remote) : !isLocalEndpoint(this.url);
    this.models = [...this.configured];
    this.lastError = null;
    this.lastCheck = 0;
  }

  get enabled() { return Boolean(this.url); }
  #headers() {
    return {
      ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      ...this.extraHeaders,
    };
  }

  async refresh(force = false) {
    if (!this.enabled) return [];
    if (!force && Date.now() - this.lastCheck < 30000) return this.models;
    try {
      const data = await httpJson(`${this.url}/models`, { headers: this.#headers(), timeoutMs: 5000, provider: this.name, forbidRedirects: this.forbidRedirects });
      const ids = (data.data || []).map((m) => m.id).filter(Boolean);
      this.models = ids.length ? ids : [...this.configured];
      this.lastError = null;
    } catch (e) {
      this.models = [...this.configured];
      this.lastError = e.message;
    }
    this.lastCheck = Date.now();
    return this.models;
  }

  async available() { if (!this.enabled) return false; await this.refresh(); return this.models.length > 0; }
  async listModels() { return this.refresh(); }
  has(model) { return this.models.includes(model); }

  async chat({ model, messages, json = false, temperature = 0.4, topP, maxTokens = 1024, signal, seed }) {
    const t0 = Date.now();
    const useModel = model || this.configured[0] || 'default';
    const body = {
      model: useModel,
      messages,
      temperature,
      max_tokens: maxTokens,
      ...(topP ? { top_p: topP } : {}),
      ...(Number.isInteger(seed) ? { seed } : {}),
    };
    if (json) body.response_format = { type: 'json_object' };
    const data = await httpJson(`${this.url}/chat/completions`, {
      method: 'POST',
      body,
      headers: this.#headers(),
      timeoutMs: 180000,
      signal,
      provider: this.name,
      forbidRedirects: this.forbidRedirects,
    });
    const text = data.choices?.[0]?.message?.content ?? '';
    return {
      text,
      model: useModel,
      provider: this.name,
      latencyMs: Date.now() - t0,
      usage: {
        prompt: data.usage?.prompt_tokens ?? estimateTokens(JSON.stringify(messages)),
        completion: data.usage?.completion_tokens ?? estimateTokens(text),
      },
    };
  }

  async embed(texts, model) {
    const data = await httpJson(`${this.url}/embeddings`, {
      method: 'POST',
      body: { model, input: texts },
      headers: this.#headers(),
      timeoutMs: 60000,
      provider: this.name,
      forbidRedirects: this.forbidRedirects,
    });
    return (data.data || []).map((d) => d.embedding);
  }
}

/** Anthropic Messages API provider (for `claude` driver). */
export class AnthropicProvider {
  constructor(cfg = {}) {
    this.name = cfg.name || 'anthropic';
    this.driver = cfg.driver || 'claude';
    this.url = (cfg.url || cfg.endpoint || 'https://api.anthropic.com/v1').replace(/\/$/, '');
    this.apiKey = cfg.apiKey || '';
    this.model = cfg.model || 'claude-sonnet-4-20250514';
    this.models = cfg.models || [this.model];
    this.remote = cfg.remote !== undefined ? Boolean(cfg.remote) : !isLocalEndpoint(this.url);
    this.version = cfg.version || '2023-06-01';
    this.lastError = null;
  }

  get enabled() { return Boolean(this.apiKey); }
  async available() { return this.enabled; }
  async listModels() { return this.enabled ? [...this.models] : []; }
  has(model) { return this.enabled && (this.models.includes(model) || model === this.model); }

  async chat({ model, messages, temperature = 0.4, maxTokens = 1024, signal }) {
    const t0 = Date.now();
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const converted = messages.filter((m) => m.role !== 'system').map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: String(m.content ?? ''),
    }));
    const useModel = model || this.model;
    const body = {
      model: useModel,
      max_tokens: maxTokens,
      temperature,
      messages: converted,
      ...(system ? { system } : {}),
    };
    const data = await httpJson(`${this.url}/messages`, {
      method: 'POST',
      body,
      headers: {
        'x-api-key': this.apiKey,
        'anthropic-version': this.version,
      },
      timeoutMs: 120000,
      signal,
      provider: this.name,
    });
    const text = (data.content || []).filter((c) => c.type === 'text').map((c) => c.text || '').join('');
    return {
      text,
      model: useModel,
      provider: this.name,
      latencyMs: Date.now() - t0,
      usage: {
        prompt: data.usage?.input_tokens ?? estimateTokens(JSON.stringify(messages)),
        completion: data.usage?.output_tokens ?? estimateTokens(text),
      },
    };
  }

  async embed() { throw new ProviderError('anthropic provider does not support embeddings', { provider: this.name }); }
}

/** Gemini Developer API provider. */
export class GeminiProvider {
  constructor(cfg = {}) {
    this.name = cfg.name || 'gemini';
    this.driver = cfg.driver || 'gemini';
    this.url = (cfg.url || cfg.endpoint || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, '');
    this.apiKey = cfg.apiKey || '';
    this.model = cfg.model || 'gemini-3.5-flash-lite';
    this.models = cfg.models || [this.model];
    this.remote = cfg.remote !== undefined ? Boolean(cfg.remote) : true;
    this.lastError = null;
  }

  get enabled() { return Boolean(this.apiKey); }
  async available() { return this.enabled; }
  async listModels() { return this.enabled ? [...this.models] : []; }
  has(model) { return this.enabled && (this.models.includes(model) || model === this.model); }

  async chat({ model, messages, json = false, temperature = 0.4, maxTokens = 1024, signal }) {
    const t0 = Date.now();
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const contents = messages.filter((m) => m.role !== 'system').map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));
    const body = {
      contents,
      generationConfig: {
        temperature,
        maxOutputTokens: maxTokens,
        ...(json ? { responseMimeType: 'application/json' } : {}),
      },
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    };
    const useModel = model || this.model;
    const url = `${this.url}/models/${encodeURIComponent(useModel)}:generateContent`;
    const data = await httpJson(url, {
      method: 'POST',
      body,
      headers: { 'x-goog-api-key': this.apiKey },
      timeoutMs: 120000,
      signal,
      provider: this.name,
    });
    const text = (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
    return {
      text,
      model: useModel,
      provider: this.name,
      latencyMs: Date.now() - t0,
      usage: {
        prompt: data.usageMetadata?.promptTokenCount ?? 0,
        completion: data.usageMetadata?.candidatesTokenCount ?? estimateTokens(text),
      },
    };
  }

  async embed() { throw new ProviderError('gemini provider is not used for embeddings', { provider: this.name }); }
}

/** Deterministic in-process scripted provider for offline tests, loopback harnesses, and dry runs. */
export class ScriptedProvider {
  constructor({ name = 'scripted', driver = 'scripted', models = ['scripted-local'], remote = false, handler = null, responses = null } = {}) {
    this.name = name;
    this.driver = driver;
    this.models = [...models];
    this.remote = remote;
    this.handler = handler;
    this.responses = Array.isArray(responses) ? [...responses] : null;
    this.calls = [];
  }

  get enabled() { return true; }
  async refresh() { return this.models; }
  async available() { return true; }
  async listModels() { return [...this.models]; }
  has(model) { return this.models.includes(model) || this.models.includes('*'); }

  async chat(req) {
    const t0 = Date.now();
    this.calls.push(req);
    let out;
    if (typeof this.handler === 'function') {
      out = await this.handler(req);
    } else if (this.responses && this.responses.length > 0) {
      out = this.responses.shift();
    } else {
      const last = [...(req.messages || [])].reverse().find((m) => m.role === 'user')?.content || '';
      out = req.json
        ? JSON.stringify({ thought: 'scripted response', final: `Processed: ${String(last).slice(0, 120)}`, confidence: 0.9 })
        : `Processed: ${String(last).slice(0, 120)}`;
    }
    if (out instanceof Error) throw out;
    const text = typeof out === 'string' ? out : (out?.text ?? JSON.stringify(out));
    return {
      text,
      model: req.model || this.models[0] || 'scripted-local',
      provider: this.name,
      latencyMs: Date.now() - t0,
      usage: {
        prompt: out?.usage?.prompt ?? estimateTokens(JSON.stringify(req.messages || [])),
        completion: out?.usage?.completion ?? estimateTokens(text),
      },
    };
  }

  async embed() { throw new ProviderError('scripted provider has no embeddings by default', { provider: this.name }); }
}

/**
 * ACP / agentic bridge provider adapter (supports local stdio/HTTP ACP endpoints or custom transport).
 */
export class AcpDriverProvider {
  constructor(cfg = {}) {
    this.name = cfg.name || cfg.driver || 'acp';
    this.driver = cfg.driver || 'acp';
    this.endpoint = cfg.endpoint || cfg.url || 'stdio://acp';
    this.remote = cfg.remote !== undefined ? Boolean(cfg.remote) : !isLocalEndpoint(this.endpoint);
    this.models = cfg.models || [cfg.model || DRIVER_SPECS[this.driver]?.defaultModel || 'acp-agent'];
    this.transport = cfg.transport || null; // optional injected async handler(req)
    this.apiKey = cfg.apiKey || '';
  }

  get enabled() { return Boolean(this.transport || this.endpoint); }
  async refresh() { return this.models; }
  async available() { return this.enabled; }
  async listModels() { return [...this.models]; }
  has(model) { return this.models.includes(model); }

  async chat(req) {
    const t0 = Date.now();
    if (typeof this.transport === 'function') {
      const res = await this.transport(req);
      const text = typeof res === 'string' ? res : String(res?.text ?? '');
      return {
        text,
        model: req.model || this.models[0],
        provider: this.name,
        latencyMs: Date.now() - t0,
        usage: res?.usage || { prompt: estimateTokens(JSON.stringify(req.messages || [])), completion: estimateTokens(text) },
      };
    }
    if (/^https?:\/\//i.test(this.endpoint)) {
      const data = await httpJson(`${this.endpoint.replace(/\/$/, '')}/acp/chat`, {
        method: 'POST',
        body: { model: req.model || this.models[0], messages: req.messages, json: req.json },
        headers: this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {},
        timeoutMs: 120000,
        signal: req.signal,
        provider: this.name,
      });
      const text = data.text || data.result?.text || '';
      return {
        text,
        model: req.model || this.models[0],
        provider: this.name,
        latencyMs: Date.now() - t0,
        usage: data.usage || { prompt: estimateTokens(JSON.stringify(req.messages || [])), completion: estimateTokens(text) },
      };
    }
    throw new ProviderError(`ACP driver "${this.driver}" requires a live HTTP endpoint or injected transport`, { provider: this.name });
  }
}

/**
 * Factory creating a concrete provider instance for any of the 18 OpenBot driver IDs or local drivers.
 */
export function createProviderDriver(driverId, cfg = {}) {
  const id = String(driverId || '').toLowerCase().trim();
  const spec = DRIVER_SPECS[id];
  if (!spec) {
    throw new Error(`Unknown provider driver "${driverId}". Supported: ${ALL_DRIVER_IDS.join(', ')}`);
  }
  const merged = {
    name: cfg.name || id,
    driver: id,
    url: cfg.url || cfg.endpoint || spec.defaultEndpoint,
    endpoint: cfg.endpoint || cfg.url || spec.defaultEndpoint,
    apiKey: cfg.apiKey || '',
    model: cfg.model || spec.defaultModel,
    models: cfg.models || (cfg.model ? [cfg.model] : [spec.defaultModel]),
    remote: cfg.remote !== undefined ? Boolean(cfg.remote) : (cfg.url || cfg.endpoint ? !isLocalEndpoint(cfg.url || cfg.endpoint) : spec.remote),
    ...cfg,
  };

  if (id === 'ollama') return new OllamaProvider(merged);
  if (id === 'scripted') return new ScriptedProvider(merged);
  if (spec.protocol === 'anthropic') return new AnthropicProvider(merged);
  if (spec.protocol === 'gemini') return new GeminiProvider(merged);
  if (spec.protocol === 'acp' || (spec.protocol === 'acp-or-compat' && (cfg.transport || String(merged.url).startsWith('stdio://')))) {
    return new AcpDriverProvider(merged);
  }
  if (spec.protocol === 'edge') {
    if (!cfg.edgeHub) throw new Error('edge driver requires edgeHub');
    return cfg.edgeProvider || null;
  }
  return new OpenAICompatProvider(merged);
}

/** Helper to enumerate all supported provider driver descriptors (including all 18 OpenBot IDs). */
export function listDriverSpecs() {
  return Object.values(DRIVER_SPECS).map((s) => ({ ...s }));
}
