// Hugging Face model discovery for the Model Command Center.
// Read-only API client plus strict repo/path validation. Download execution stays in
// DownloadManager so integrity metering, caps, cancellation, and ledger evidence remain shared.
import { huggingFaceUrl } from '../weights/downloads.js';
import { fetchFollowingRedirects } from '../net/manual-redirects.js';

export const HF_API_BASE = 'https://huggingface.co/api';
export const MODEL_ARTIFACT_EXTENSIONS = Object.freeze([
  '.gguf', '.safetensors', '.bin', '.pt', '.pth', '.onnx', '.npz', '.mlx',
]);

export function validateRepoId(repo) {
  const value = String(repo || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(value)) {
    throw new Error('repo must look like "org/name"');
  }
  return value;
}

export function validateRevision(revision = 'main') {
  const value = String(revision || 'main').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(value) || value.includes('..')) {
    throw new Error('revision must be a simple Hugging Face ref');
  }
  return value;
}

/** HF paths are forward-slash relative paths; reject traversal, drive names and control bytes. */
export function safeModelRelPath(file) {
  const value = String(file || '').trim();
  if (!value || value.length > 500) throw new Error('file path is required');
  if (/^[a-zA-Z]:/.test(value) || value.startsWith('/') || value.includes('\\')) throw new Error('file must be a relative path inside the repo');
  if ([...value].some((c) => c.charCodeAt(0) < 32)) throw new Error('file contains control characters');
  const parts = value.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) throw new Error('file path traversal is not allowed');
  return parts.join('/');
}

export function artifactFormat(file) {
  const lower = String(file || '').toLowerCase();
  for (const ext of MODEL_ARTIFACT_EXTENSIONS) {
    if (lower.endsWith(ext)) return ext.slice(1);
  }
  return null;
}

export function isModelArtifact(file) {
  return Boolean(artifactFormat(file));
}

function encodeRepo(repo) {
  return validateRepoId(repo).split('/').map(encodeURIComponent).join('/');
}

function normalizeSecret(secret) {
  if (!secret) return '';
  if (typeof secret === 'string') return secret;
  if (typeof secret === 'object') return secret.token || secret.apiKey || secret.key || secret.secret || '';
  return '';
}

/** Parse a JSON response with a hard memory cap instead of trusting a network peer's size. */
export async function readJsonBounded(res, { maxBytes = 4 * 1024 * 1024 } = {}) {
  if (!res?.body?.getReader) return res.json();
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = value || new Uint8Array();
    size += chunk.byteLength;
    if (size > maxBytes) {
      try { await reader.cancel(); } catch { /* best-effort stream cleanup */ }
      throw new Error(`JSON response exceeds the ${Math.round(maxBytes / 1024)} KiB probe cap`);
    }
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(size);
  let off = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, off);
    off += chunk.byteLength;
  }
  const text = new TextDecoder().decode(bytes);
  try { return JSON.parse(text); } catch { throw new Error('response was not valid JSON'); }
}

async function hfJson(pathname, { apiBase = HF_API_BASE, token = null, timeoutMs = 15000, fetchImpl = fetch } = {}) {
  const base = String(apiBase || HF_API_BASE).replace(/\/$/, '');
  const bearer = normalizeSecret(token);
  const { response: res } = await fetchFollowingRedirects(`${base}${pathname}`, {
    fetchImpl,
    headers: {
      accept: 'application/json',
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Hugging Face API HTTP ${res.status}${text ? `: ${text.slice(0, 160)}` : ''}`);
  }
  return readJsonBounded(res);
}

export function inferRepoFormat({ tags = [], siblings = [] } = {}) {
  const tagSet = new Set((tags || []).map((t) => String(t).toLowerCase()));
  const files = (siblings || []).map((s) => String(s.rfilename || s.path || s).toLowerCase());
  if (tagSet.has('gguf') || files.some((f) => f.endsWith('.gguf'))) return 'gguf';
  if (tagSet.has('mlx') || files.some((f) => f.includes('mlx'))) return 'mlx';
  if (files.some((f) => f.endsWith('.safetensors'))) return 'safetensors';
  if (files.some((f) => f.endsWith('.bin') || f.endsWith('.pt') || f.endsWith('.pth'))) return 'pytorch';
  return 'unknown';
}

/** Search public/gated-visible HF model repos. No results are invented; API errors propagate honestly. */
export async function searchHuggingFace({
  query,
  format = 'gguf',
  limit = 12,
  token = null,
  apiBase = HF_API_BASE,
  fetchImpl = fetch,
  timeoutMs = 15000,
} = {}) {
  const q = String(query || '').trim();
  if (q.length < 2 || q.length > 120) throw new Error('query must be 2..120 characters');
  const lim = Math.min(50, Math.max(1, Number(limit) || 12));
  const params = new URLSearchParams({ search: q, limit: String(lim), full: 'true' });
  const fmt = String(format || 'all').toLowerCase();
  if (['gguf', 'mlx', 'safetensors'].includes(fmt)) params.set('filter', fmt);
  const rows = await hfJson(`/models?${params}`, { apiBase, token, fetchImpl, timeoutMs });
  if (!Array.isArray(rows)) throw new Error('Hugging Face search returned a non-array payload');
  return rows.map((m) => ({
    id: m.id,
    author: m.author || String(m.id || '').split('/')[0] || null,
    downloads: m.downloads ?? null,
    likes: m.likes ?? null,
    private: Boolean(m.private),
    gated: m.gated || false,
    pipelineTag: m.pipeline_tag || null,
    library: m.library_name || null,
    tags: Array.isArray(m.tags) ? m.tags.slice(0, 24) : [],
    format: inferRepoFormat(m),
    updatedAt: m.lastModified || m.updatedAt || null,
    filesPreview: (m.siblings || []).slice(0, 8).map((s) => s.rfilename).filter(Boolean),
  }));
}

/** List model artifact files in a repo revision, including LFS sha256 where HF publishes it. */
export async function huggingFaceFiles({
  repo,
  revision = 'main',
  token = null,
  apiBase = HF_API_BASE,
  fetchImpl = fetch,
  timeoutMs = 15000,
  limit = 500,
} = {}) {
  const cleanRepo = validateRepoId(repo);
  const cleanRev = validateRevision(revision);
  const rows = await hfJson(
    `/models/${encodeRepo(cleanRepo)}/tree/${encodeURIComponent(cleanRev)}?recursive=true&expand=true`,
    { apiBase, token, fetchImpl, timeoutMs },
  );
  if (!Array.isArray(rows)) throw new Error('Hugging Face tree returned a non-array payload');
  const files = [];
  for (const row of rows.slice(0, Math.max(1, Math.min(2000, limit * 4)))) {
    if (row?.type !== 'file' || !row.path) continue;
    let rel;
    try { rel = safeModelRelPath(row.path); } catch { continue; }
    const format = artifactFormat(rel);
    if (!format) continue;
    const sha = typeof row.lfs?.oid === 'string' && /^[0-9a-f]{64}$/i.test(row.lfs.oid) ? row.lfs.oid.toLowerCase() : null;
    files.push({
      path: rel,
      format,
      size: Number(row.lfs?.size || row.size) || null,
      sha256: sha,
      lastCommit: row.lastCommit?.date || null,
      downloadUrl: huggingFaceUrl(cleanRepo, rel, cleanRev),
    });
    if (files.length >= limit) break;
  }
  return {
    repo: cleanRepo,
    revision: cleanRev,
    count: files.length,
    files,
    provenance: 'huggingface-tree-api-lfs-oid',
  };
}
