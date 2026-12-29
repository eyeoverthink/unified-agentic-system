// Unified Built-in Tool Suite (M4):
//   - Re-exports runSandboxedJs, resolveInWorkspace, calculate from M1 (../core/sandbox-js.js)
//   - Devin Toolbox (read, write, edit, apply_patch, notebook_read, notebook_edit, rg/grep, glob, ls,
//     filetree, add_workspace_directory, exec, exec_output, write_to_process, kill_shell, view_image,
//     browser_preview, browser_tab, page_content, webfetch, web_search)
//   - Agency Tools (calc, time_now, memory_search, memory_save, graph_link, graph_neighbors,
//     ledger_query, code_run, shell, dna_encode, dna_decode)
//   - Agent Shared DB (list_tables, query_data, execute_data, delete_table)
//   - Browser Automation (openbot_browser_*)
//   - CUA (capture_screen, list_capture_sources, cua_act)
//   - MCP Management (list_mcp_servers, save_mcp_server, test_mcp_server, set_mcp_server_enabled, remove_mcp_server)
import fs from 'node:fs';
import path from 'node:path';
import { nowIso, sha256, truncate } from '../core/util.js';
import { encodeDna, decodeDna, gcContent, encodeCodon, decodeCodon } from '../core/dna.js';
import { runSandboxedJs, resolveInWorkspace, calculate } from '../core/sandbox-js.js';
import { SandboxRuntime } from '../sandbox/runtime.js';
import { BrowserCdp, BrowserPreviewProxy } from '../sandbox/browser-cdp.js';
import { ComputerUse } from '../sandbox/computer-use.js';
import { AgentDbSandbox, registerAgentDbTools } from './agent-db-sandbox.js';

export { runSandboxedJs, resolveInWorkspace, calculate };

export function htmlToText(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<(br|p|div|li|h[1-6]|tr)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();
}

export function parseDuckDuckGo(html, max = 8) {
  const results = [];
  const re = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>)?/g;
  let m;
  while ((m = re.exec(html)) && results.length < max) {
    let href = m[1].replace(/&amp;/g, '&');
    const ud = href.match(/[?&]uddg=([^&]+)/);
    if (ud) href = decodeURIComponent(ud[1]);
    if (href.startsWith('//')) href = 'https:' + href;
    results.push({ title: htmlToText(m[2]), url: href, snippet: htmlToText(m[3] || '') });
  }
  return results;
}

function walkFiles(dir, { maxFiles = 2000, ignore = new Set(['.git', 'node_modules', '.uas']) } = {}) {
  const out = [];
  const stack = [dir];
  while (stack.length && out.length < maxFiles) {
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (ignore.has(e.name)) continue;
      const full = path.join(cur, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) out.push(full);
      if (out.length >= maxFiles) break;
    }
  }
  return out;
}

function globToRegExp(pattern) {
  const norm = String(pattern || '*').replace(/\\/g, '/');
  let re = '^';
  for (let i = 0; i < norm.length; i++) {
    const c = norm[i];
    if (c === '*' && norm[i + 1] === '*') {
      re += '.*';
      i++;
      if (norm[i + 1] === '/') i++;
    } else if (c === '*') {
      re += '[^/]*';
    } else if (c === '?') {
      re += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(c)) {
      re += '\\' + c;
    } else {
      re += c;
    }
  }
  return new RegExp(re + '$');
}

function buildTree(dir, prefix = '', depth = 0, maxDepth = 4, state = { count: 0, max: 300 }) {
  if (depth > maxDepth || state.count >= state.max) return [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  entries = entries
    .filter((e) => !['.git', 'node_modules'].includes(e.name))
    .sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1));
  const lines = [];
  for (let i = 0; i < entries.length && state.count < state.max; i++) {
    const e = entries[i];
    const last = i === entries.length - 1;
    state.count++;
    lines.push(`${prefix}${last ? '└── ' : '├── '}${e.name}${e.isDirectory() ? '/' : ''}`);
    if (e.isDirectory()) {
      lines.push(...buildTree(path.join(dir, e.name), prefix + (last ? '    ' : '│   '), depth + 1, maxDepth, state));
    }
  }
  return lines;
}

function applyUnifiedPatchToFile(origText, hunks) {
  const lines = origText.split(/\r?\n/);
  let offset = 0;
  for (const hunk of hunks) {
    const idx = Math.max(0, hunk.oldStart - 1 + offset);
    const expectedOld = [];
    const replacement = [];
    for (const hl of hunk.lines) {
      if (hl.startsWith(' ')) {
        expectedOld.push(hl.slice(1));
        replacement.push(hl.slice(1));
      } else if (hl.startsWith('-')) {
        expectedOld.push(hl.slice(1));
      } else if (hl.startsWith('+')) {
        replacement.push(hl.slice(1));
      }
    }
    let matchAt = idx;
    const matchesAt = (pos) => {
      if (pos < 0 || pos + expectedOld.length > lines.length) return false;
      return expectedOld.every((val, k) => lines[pos + k] === val);
    };
    if (!matchesAt(matchAt)) {
      let found = -1;
      for (let d = 1; d <= 50; d++) {
        if (matchesAt(matchAt - d)) { found = matchAt - d; break; }
        if (matchesAt(matchAt + d)) { found = matchAt + d; break; }
      }
      if (found < 0) throw new Error(`Patch hunk at line ${hunk.oldStart} failed to match target file`);
      matchAt = found;
    }
    lines.splice(matchAt, expectedOld.length, ...replacement);
    offset += replacement.length - expectedOld.length;
  }
  return lines.join('\n');
}

function parseUnifiedDiff(patchText) {
  const rawLines = String(patchText || '').replace(/\r\n/g, '\n').split('\n');
  const files = [];
  let cur = null;
  let curHunk = null;
  for (const line of rawLines) {
    if (line.startsWith('--- ')) {
      cur = { oldFile: line.slice(4).replace(/^a\//, '').trim(), newFile: null, hunks: [] };
      curHunk = null;
      continue;
    }
    if (line.startsWith('+++ ') && cur) {
      cur.newFile = line.slice(4).replace(/^b\//, '').trim();
      files.push(cur);
      continue;
    }
    const hm = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (hm && cur) {
      curHunk = { oldStart: Number(hm[1]), newStart: Number(hm[3]), lines: [] };
      cur.hunks.push(curHunk);
      continue;
    }
    if (curHunk && (line.startsWith(' ') || line.startsWith('+') || line.startsWith('-'))) {
      curHunk.lines.push(line);
    }
  }
  return files;
}

export function registerBuiltinTools(registry, deps = {}) {
  const cfg = deps.cfg || registry.cfg || { workspaceDir: process.cwd(), home: path.join(process.cwd(), 'data'), security: { httpAllowlist: ['localhost', '127.0.0.1'] } };
  const policy = deps.policy || registry.policy || null;
  const approvals = deps.approvals || registry.approvals || null;
  const sandbox = deps.sandbox || new SandboxRuntime({ cfg, policy, ledger: deps.ledger });
  const browser = deps.browser || new BrowserCdp({ cfg, sandbox, vault: deps.vault, ledger: deps.ledger, bus: deps.bus, policy, approvals });
  const previewProxy = deps.previewProxy || new BrowserPreviewProxy({ sandbox });
  const cua = deps.cua || new ComputerUse({ ledger: deps.ledger, bus: deps.bus });
  const agentDb = deps.agentDb || new AgentDbSandbox({ cfg, ledger: deps.ledger });
  const { memory, ledger, store, attribution, mcpStore, mcpTestFn } = deps;
  const assertBrowserEnabled = () => {
    if (policy?.checkFeature) {
      const check = policy.checkFeature('BrowserChatTools');
      if (!check.allow) throw new Error(check.reason || 'BrowserChatTools disabled by enterprise policy');
    }
  };

  const resolve = (p) => sandbox.resolvePath(p);

  // ---------- Agency Core Tools ----------
  registry.register({
    name: 'calc',
    category: 'agency',
    description: 'Evaluate a math expression exactly (+ - * / % ^, sqrt, log, ln, sin, cos, min, max, pi, e, phi).',
    params: { type: 'object', required: ['expression'], properties: { expression: { type: 'string', maxLength: 500 } } },
    run: ({ expression }) => ({ expression, result: calculate(expression) }),
  });

  registry.register({
    name: 'time_now',
    category: 'agency',
    description: 'Current date and time (ISO 8601, local timezone name).',
    run: () => ({ iso: nowIso(), local: new Date().toString(), tz: Intl.DateTimeFormat().resolvedOptions().timeZone }),
  });

  registry.register({
    name: 'memory_search',
    category: 'memory',
    description: 'Search agency memory (semantic + keyword + graph).',
    params: { type: 'object', required: ['query'], properties: { query: { type: 'string', maxLength: 1000 }, k: { type: 'integer', minimum: 1, maximum: 15 } } },
    run: async ({ query, k = 5 }) => {
      if (!memory) return [];
      return (await memory.recall(query, { k })).map((r) => ({ id: r.id, kind: r.kind, score: r.score, content: truncate(r.content, 700) }));
    },
  });

  registry.register({
    name: 'memory_save',
    category: 'memory',
    description: 'Save a durable fact or finding to agency memory with tags.',
    params: {
      type: 'object',
      required: ['content'],
      properties: {
        content: { type: 'string', maxLength: 4000 },
        kind: { type: 'string', enum: ['fact', 'semantic', 'episodic', 'reflection'] },
        tags: { type: 'array', items: { type: 'string', maxLength: 40 }, maxItems: 8 },
        importance: { type: 'number', minimum: 0, maximum: 1 },
      },
    },
    run: async ({ content, kind = 'fact', tags = [], importance = 0.6 }, ctx) => {
      if (!memory) return { ok: false, reason: 'memory not configured' };
      return memory.write({ content, kind, tags, importance, agentId: ctx.agentId, source: ctx.missionId ? `mission:${ctx.missionId}` : 'tool' });
    },
  });

  registry.register({
    name: 'graph_link',
    category: 'memory',
    description: 'Record a relation in the knowledge graph.',
    params: { type: 'object', required: ['src', 'rel', 'dst'], properties: { src: { type: 'string', maxLength: 120 }, rel: { type: 'string', maxLength: 60 }, dst: { type: 'string', maxLength: 120 } } },
    run: ({ src, rel, dst }) => {
      memory?.link(src, rel, dst);
      return { linked: [src, rel, dst] };
    },
  });

  registry.register({
    name: 'graph_neighbors',
    category: 'memory',
    description: 'List known relations of an entity in the knowledge graph.',
    params: { type: 'object', required: ['entity'], properties: { entity: { type: 'string', maxLength: 120 } } },
    run: ({ entity }) => (memory ? memory.neighbors(entity, 25) : []),
  });

  registry.register({
    name: 'ledger_query',
    category: 'agency',
    description: 'Read recent entries from the signed, hash-chained agency ledger.',
    params: { type: 'object', properties: { kind: { type: 'string', maxLength: 60 }, limit: { type: 'integer', minimum: 1, maximum: 50 } } },
    run: ({ kind = null, limit = 15 }) => (
      ledger ? ledger.list({ kind, limit }).map((e) => ({ seq: e.seq, ts: e.ts, kind: e.kind, actor: e.actor, data: e.data })) : []
    ),
  });

  registry.register({
    name: 'code_run',
    category: 'agency',
    description: 'Run a JavaScript (Node) program in a --permission sandbox (no env, 10 s, 128 MB).',
    params: { type: 'object', required: ['code'], properties: { code: { type: 'string', maxLength: 60000 } } },
    timeoutMs: 15000,
    run: ({ code }) => runSandboxedJs(code, { cwd: sandbox.primaryRoot }),
  });

  registry.register({
    name: 'dna_encode',
    category: 'agency',
    description: 'Encode text as DNA (2-bit nucleotides) or as a Carbon X codon frame.',
    params: { type: 'object', required: ['text'], properties: { text: { type: 'string', maxLength: 20000 }, format: { type: 'string', enum: ['dna', 'codon'] } } },
    run: ({ text, format = 'dna' }) => {
      const strand = format === 'codon' ? encodeCodon(text) : encodeDna(text);
      return { format, length: strand.length, gc: Math.round(gcContent(strand) * 1000) / 1000, strand: truncate(strand, 4000) };
    },
  });

  registry.register({
    name: 'dna_decode',
    category: 'agency',
    description: 'Decode a DNA strand (2-bit) or Carbon X codon frame back to text.',
    params: { type: 'object', required: ['strand'], properties: { strand: { type: 'string', maxLength: 200000 }, format: { type: 'string', enum: ['dna', 'codon'] } } },
    run: ({ strand, format = 'dna' }) => ({ text: (format === 'codon' ? decodeCodon(strand) : decodeDna(strand)).toString('utf8') }),
  });

  // ---------- Devin File & Workspace Toolbox ----------
  const readImpl = ({ path: rel, offset = 1, limit = null, withMeta = false }) => {
    const p = resolve(rel);
    const st = fs.statSync(p);
    if (st.size > 2_000_000) throw new Error('file larger than 2 MB');
    const raw = fs.readFileSync(p, 'utf8');
    if (withMeta) {
      // the write-conflict base: the editor pins what it read, and write refuses
      // to silently overwrite anything newer (duet review: save wiped newer work)
      return { text: raw, sha256: sha256(raw), mtimeMs: st.mtimeMs, size: st.size };
    }
    if (offset === 1 && limit == null) return raw;
    const lines = raw.split(/\r?\n/);
    const start = Math.max(0, (offset | 0) - 1);
    const slice = limit != null ? lines.slice(start, start + Math.max(1, limit | 0)) : lines.slice(start);
    return slice.join('\n');
  };

  registry.register({
    name: 'read',
    category: 'files',
    untrusted: true,
    description: 'Read a text file from the workspace sandbox (optional 1-based line offset & limit; withMeta returns {text,sha256,mtimeMs,size} for write-conflict pinning).',
    params: {
      type: 'object',
      required: ['path'],
      properties: { path: { type: 'string', maxLength: 500 }, offset: { type: 'integer', minimum: 1 }, limit: { type: 'integer', minimum: 1 }, withMeta: { type: 'boolean' } },
    },
    run: readImpl,
  });

  registry.register({
    name: 'fs_read',
    category: 'files',
    untrusted: true,
    description: 'Read a text file from the workspace sandbox (withMeta returns {text,sha256,mtimeMs,size} for write-conflict pinning).',
    params: { type: 'object', required: ['path'], properties: { path: { type: 'string', maxLength: 500 } } },
    run: readImpl,
  });

  // The operator-surface reserved identities are the human's own instruments —
  // writes through them are human authorship, not agent work (duet review: the
  // editor's saves were miscredited to an agent because vaughn-ide is truthy).
  const OPERATOR_SURFACE_IDS = new Set(['operator', 'vaughn-ide']);
  const authorOf = (ctx) => (ctx && ctx.agentId && !OPERATOR_SURFACE_IDS.has(ctx.agentId)) ? 'agent' : 'human';

  const writeImpl = ({ path: rel, content, baseSha256 = null }, ctx) => {
    const p = resolve(rel);
    const beforeText = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    if (baseSha256 != null && fs.existsSync(p) && sha256(beforeText) !== String(baseSha256)) {
      // optimistic concurrency: the caller pinned what they read — anything newer
      // on disk is someone else's work and silently overwriting it is data loss.
      // the refusal carries the current hash so the caller can rebase deliberately.
      throw new Error(`CONFLICT: file changed on disk since it was read — current sha256 ${sha256(beforeText)} vs base ${baseSha256}; re-read and merge, or retry without baseSha256 to overwrite deliberately`);
    }
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
    attribution?.recordEdit?.({ filePath: path.relative(sandbox.primaryRoot, p), author: authorOf(ctx), beforeText, afterText: content });
    return { written: path.relative(sandbox.primaryRoot, p), bytes: Buffer.byteLength(content, 'utf8'), sha256: sha256(content) };
  };

  registry.register({
    name: 'write',
    category: 'files',
    risk: 'approval',
    description: 'Write a text file in the workspace sandbox (creates parent folders). Optional baseSha256: refuses with CONFLICT if the file changed on disk since that hash was read — never silently overwrites newer work.',
    params: { type: 'object', required: ['path', 'content'], properties: { path: { type: 'string', maxLength: 500 }, content: { type: 'string', maxLength: 500000 }, baseSha256: { type: 'string', maxLength: 64 } } },
    run: writeImpl,
  });

  registry.register({
    name: 'fs_write',
    category: 'files',
    risk: 'approval',
    description: 'Write a text file in the workspace sandbox. Optional baseSha256: refuses with CONFLICT if the file changed on disk since that hash was read.',
    params: { type: 'object', required: ['path', 'content'], properties: { path: { type: 'string', maxLength: 500 }, content: { type: 'string', maxLength: 500000 }, baseSha256: { type: 'string', maxLength: 64 } } },
    run: writeImpl,
  });

  registry.register({
    name: 'edit',
    category: 'files',
    risk: 'approval',
    description: 'Replace an exact string occurrence in a workspace file.',
    params: {
      type: 'object',
      required: ['path', 'old_str', 'new_str'],
      properties: {
        path: { type: 'string', maxLength: 500 },
        old_str: { type: 'string', maxLength: 200000 },
        new_str: { type: 'string', maxLength: 200000 },
        replace_all: { type: 'boolean' },
      },
    },
    run: ({ path: rel, old_str, new_str, replace_all = false }, ctx) => {
      const p = resolve(rel);
      const beforeText = fs.readFileSync(p, 'utf8');
      if (!beforeText.includes(old_str)) throw new Error('old_str not found in file');
      const afterText = replace_all ? beforeText.split(old_str).join(new_str) : beforeText.replace(old_str, () => new_str);
      fs.writeFileSync(p, afterText, 'utf8');
      attribution?.recordEdit?.({ filePath: path.relative(sandbox.primaryRoot, p), author: authorOf(ctx), beforeText, afterText });
      return { edited: path.relative(sandbox.primaryRoot, p), bytes: Buffer.byteLength(afterText, 'utf8') };
    },
  });

  registry.register({
    name: 'apply_patch',
    category: 'files',
    risk: 'approval',
    description: 'Apply a unified diff patch to files inside the workspace sandbox.',
    params: { type: 'object', required: ['patch'], properties: { patch: { type: 'string', maxLength: 500000 } } },
    run: ({ patch }, ctx) => {
      const files = parseUnifiedDiff(patch);
      if (!files.length) throw new Error('No valid unified diff hunks found in patch');
      const applied = [];
      for (const f of files) {
        const rel = f.newFile === '/dev/null' ? f.oldFile : f.newFile;
        const p = resolve(rel);
        if (f.newFile === '/dev/null') {
          if (fs.existsSync(p)) fs.unlinkSync(p);
          applied.push({ path: rel, action: 'deleted' });
          continue;
        }
        const beforeText = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
        const afterText = applyUnifiedPatchToFile(beforeText, f.hunks);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, afterText, 'utf8');
        attribution?.recordEdit?.({ filePath: path.relative(sandbox.primaryRoot, p), author: authorOf(ctx), beforeText, afterText });
        applied.push({ path: rel, hunks: f.hunks.length });
      }
      return { ok: true, files: applied };
    },
  });

  registry.register({
    name: 'notebook_read',
    category: 'files',
    untrusted: true,
    description: 'Read cells from a Jupyter .ipynb notebook in the workspace.',
    params: { type: 'object', required: ['path'], properties: { path: { type: 'string', maxLength: 500 } } },
    run: ({ path: rel }) => {
      const nb = JSON.parse(fs.readFileSync(resolve(rel), 'utf8'));
      return {
        nbformat: nb.nbformat,
        cells: (nb.cells || []).map((c, idx) => ({
          index: idx,
          cell_type: c.cell_type,
          source: Array.isArray(c.source) ? c.source.join('') : String(c.source || ''),
        })),
      };
    },
  });

  registry.register({
    name: 'notebook_edit',
    category: 'files',
    risk: 'approval',
    description: 'Edit, insert, or delete a cell in a Jupyter .ipynb notebook.',
    params: {
      type: 'object',
      required: ['path', 'cell_index'],
      properties: {
        path: { type: 'string', maxLength: 500 },
        cell_index: { type: 'integer', minimum: 0 },
        mode: { type: 'string', enum: ['replace', 'insert', 'delete'] },
        cell_type: { type: 'string', enum: ['code', 'markdown', 'raw'] },
        source: { type: 'string', maxLength: 100000 },
      },
    },
    run: ({ path: rel, cell_index, mode = 'replace', cell_type = 'code', source = '' }) => {
      const p = resolve(rel);
      const nb = JSON.parse(fs.readFileSync(p, 'utf8'));
      nb.cells = Array.isArray(nb.cells) ? nb.cells : [];
      if (mode === 'delete') {
        if (cell_index >= nb.cells.length) throw new Error('cell_index out of range');
        nb.cells.splice(cell_index, 1);
      } else if (mode === 'insert') {
        nb.cells.splice(cell_index, 0, { cell_type, metadata: {}, source: source.split(/(?<=\n)/), ...(cell_type === 'code' ? { outputs: [], execution_count: null } : {}) });
      } else {
        if (cell_index >= nb.cells.length) throw new Error('cell_index out of range');
        nb.cells[cell_index].source = source.split(/(?<=\n)/);
        if (cell_type) nb.cells[cell_index].cell_type = cell_type;
      }
      fs.writeFileSync(p, JSON.stringify(nb, null, 2), 'utf8');
      return { ok: true, cells: nb.cells.length };
    },
  });

  // a hit in a mounted folder is named by its full path, because a path that climbs
  // out of the built-in workspace cannot be opened again
  const hitPath = (f) => {
    const rel = path.relative(sandbox.primaryRoot, f);
    return (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel) ? f : rel).replace(/\\/g, '/');
  };

  const rgImpl = ({ pattern, path: rel = '.', maxResults = 100 }) => {
    const base = resolve(rel);
    const re = new RegExp(pattern, 'i');
    const files = fs.statSync(base).isFile() ? [base] : walkFiles(base);
    const hits = [];
    for (const f of files) {
      let text;
      try {
        if (fs.statSync(f).size > 1_000_000) continue;
        text = fs.readFileSync(f, 'utf8');
      } catch { continue; }
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) {
          hits.push({ file: hitPath(f), line: i + 1, text: lines[i].slice(0, 240) });
          if (hits.length >= maxResults) return hits;
        }
      }
    }
    return hits;
  };

  registry.register({
    name: 'rg',
    category: 'files',
    untrusted: true,
    description: 'Search files in the workspace using a regular expression.',
    params: { type: 'object', required: ['pattern'], properties: { pattern: { type: 'string', maxLength: 300 }, path: { type: 'string', maxLength: 400 }, maxResults: { type: 'integer', minimum: 1, maximum: 500 } } },
    run: rgImpl,
  });

  registry.register({
    name: 'grep',
    category: 'files',
    untrusted: true,
    description: 'Alias for rg: search workspace files by regex.',
    params: { type: 'object', required: ['pattern'], properties: { pattern: { type: 'string', maxLength: 300 }, path: { type: 'string', maxLength: 400 }, maxResults: { type: 'integer', minimum: 1, maximum: 500 } } },
    run: rgImpl,
  });

  registry.register({
    name: 'glob',
    category: 'files',
    description: 'Find files in the workspace matching a glob pattern (e.g. **/*.js).',
    params: { type: 'object', required: ['pattern'], properties: { pattern: { type: 'string', maxLength: 300 }, dir: { type: 'string', maxLength: 400 } } },
    run: ({ pattern, dir = '.' }) => {
      const base = resolve(dir);
      const re = globToRegExp(pattern);
      return walkFiles(base)
        .map((f) => path.relative(base, f).replace(/\\/g, '/'))
        .filter((rel) => re.test(rel));
    },
  });

  const lsImpl = ({ dir = '.', path: pArg = null }) => {
    const p = resolve(pArg ?? dir);
    return fs.readdirSync(p, { withFileTypes: true }).slice(0, 300).map((d) => ({
      name: d.name,
      type: d.isDirectory() ? 'dir' : 'file',
      size: d.isFile() ? fs.statSync(path.join(p, d.name)).size : null,
    }));
  };

  registry.register({
    name: 'ls',
    category: 'files',
    description: 'List files and folders in a workspace directory.',
    params: { type: 'object', properties: { dir: { type: 'string', maxLength: 400 }, path: { type: 'string', maxLength: 400 } } },
    run: lsImpl,
  });

  registry.register({
    name: 'fs_list',
    category: 'files',
    description: 'List files in the workspace sandbox.',
    params: { type: 'object', properties: { dir: { type: 'string', maxLength: 400 } } },
    run: lsImpl,
  });

  registry.register({
    name: 'filetree',
    category: 'files',
    description: 'Render a bounded directory tree of the workspace.',
    params: { type: 'object', properties: { dir: { type: 'string', maxLength: 400 }, maxDepth: { type: 'integer', minimum: 1, maximum: 8 } } },
    run: ({ dir = '.', maxDepth = 4 }) => {
      const p = resolve(dir);
      return buildTree(p, '', 0, maxDepth).join('\n');
    },
  });

  registry.register({
    name: 'add_workspace_directory',
    category: 'files',
    risk: 'approval',
    description: 'Mount an additional directory into the workspace sandbox.',
    params: { type: 'object', required: ['dir'], properties: { dir: { type: 'string', maxLength: 500 } } },
    run: ({ dir }) => sandbox.addWorkspaceDirectory(dir),
  });

  // ---------- PTY / Exec Toolbox ----------
  registry.register({
    name: 'exec',
    category: 'exec',
    risk: 'approval',
    timeoutMs: 70000,
    description: 'Execute a shell command in the workspace sandbox (sync or background).',
    params: {
      type: 'object',
      required: ['command'],
      properties: {
        command: { type: 'string', maxLength: 4000 },
        cwd: { type: 'string', maxLength: 400 },
        background: { type: 'boolean' },
        timeoutMs: { type: 'integer', minimum: 100, maximum: 120000 },
      },
    },
    run: ({ command, cwd, background = false, timeoutMs = 60000 }) => sandbox.exec(command, { cwd, background, timeoutMs }),
  });

  registry.register({
    name: 'shell',
    category: 'exec',
    risk: 'approval',
    timeoutMs: 70000,
    description: 'Run a shell command in the workspace (human approval required).',
    params: { type: 'object', required: ['command'], properties: { command: { type: 'string', maxLength: 4000 } } },
    run: ({ command }) => sandbox.exec(command),
  });

  registry.register({
    name: 'exec_output',
    category: 'exec',
    description: 'Read stdout/stderr and status of a background exec shellId.',
    params: { type: 'object', required: ['shellId'], properties: { shellId: { type: 'string', maxLength: 80 }, waitMs: { type: 'integer', minimum: 0, maximum: 30000 } } },
    run: ({ shellId, waitMs = 0 }) => sandbox.execOutput(shellId, { waitMs }),
  });

  registry.register({
    name: 'write_to_process',
    category: 'exec',
    risk: 'approval',
    description: 'Write stdin input to a running background shell process.',
    params: { type: 'object', required: ['shellId', 'input'], properties: { shellId: { type: 'string', maxLength: 80 }, input: { type: 'string', maxLength: 20000 } } },
    run: ({ shellId, input }) => sandbox.writeToProcess(shellId, input),
  });

  registry.register({
    name: 'kill_shell',
    category: 'exec',
    risk: 'approval',
    description: 'Terminate a running background shell process.',
    params: { type: 'object', required: ['shellId'], properties: { shellId: { type: 'string', maxLength: 80 } } },
    run: ({ shellId }) => sandbox.killShell(shellId),
  });

  // ---------- Web, Preview & Image Toolbox ----------
  registry.register({
    name: 'view_image',
    category: 'media',
    description: 'Read an image file in the workspace and return metadata + base64 bytes.',
    params: { type: 'object', required: ['path'], properties: { path: { type: 'string', maxLength: 500 } } },
    run: ({ path: rel }) => {
      const p = resolve(rel);
      const buf = fs.readFileSync(p);
      if (buf.length > 5 * 1024 * 1024) throw new Error('image exceeds 5 MB limit');
      const ext = path.extname(p).toLowerCase();
      const mimeMap = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml' };
      return { path: path.relative(sandbox.primaryRoot, p), mimeType: mimeMap[ext] || 'application/octet-stream', bytes: buf.length, sha256: sha256(buf), dataBase64: buf.toString('base64') };
    },
  });

  const webfetchRun = async ({ url, method = 'GET', body = null }) => {
    const chk = await sandbox.checkNetwork(url, { allowLoopback: true, requireAllowlist: true });
    if (!chk.allow) throw new Error(chk.reason);
    const headers = browser.identity.headersForRequest(chk.url.href, body ? { 'content-type': 'application/json' } : {});
    const res = await fetch(chk.url.href, {
      method,
      headers,
      body: body ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
    });
    browser.identity.recordResponseHeaders(chk.url.href, res.headers);
    if (res.status >= 300 && res.status < 400) {
      throw new Error(`redirect to ${res.headers.get('location')} refused`);
    }
    const ct = res.headers.get('content-type') || '';
    const text = await res.text();
    const clean = /html/i.test(ct) ? htmlToText(text) : text;
    return `HTTP ${res.status} ${chk.url.href}\n\n${truncate(clean, 20000)}`;
  };

  registry.register({
    name: 'webfetch',
    category: 'web',
    untrusted: true,
    egress: true,
    timeoutMs: 20000,
    description: 'Fetch an allowlisted URL and return readable text.',
    params: { type: 'object', required: ['url'], properties: { url: { type: 'string', maxLength: 2000 }, method: { type: 'string', enum: ['GET', 'POST'] }, body: { type: 'object' } } },
    run: webfetchRun,
  });

  registry.register({
    name: 'http_get',
    category: 'web',
    untrusted: true,
    egress: true,
    timeoutMs: 20000,
    description: 'Fetch an allowlisted web page or API and return readable text.',
    params: { type: 'object', required: ['url'], properties: { url: { type: 'string', maxLength: 2000 } } },
    run: ({ url }) => webfetchRun({ url, method: 'GET' }),
  });

  registry.register({
    name: 'http_post',
    category: 'web',
    risk: 'approval',
    untrusted: true,
    egress: true,
    timeoutMs: 20000,
    description: 'POST JSON to an allowlisted URL.',
    params: { type: 'object', required: ['url', 'body'], properties: { url: { type: 'string', maxLength: 2000 }, body: { type: 'object' } } },
    run: ({ url, body }) => webfetchRun({ url, method: 'POST', body }),
  });

  registry.register({
    name: 'web_search',
    category: 'web',
    untrusted: true,
    egress: true,
    timeoutMs: 20000,
    description: 'Search the web via DuckDuckGo HTML or configured search endpoint.',
    params: { type: 'object', required: ['query'], properties: { query: { type: 'string', maxLength: 300 }, max: { type: 'integer', minimum: 1, maximum: 10 }, endpoint: { type: 'string', maxLength: 500 } } },
    run: async ({ query, max = 6, endpoint = null }) => {
      const target = endpoint || `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
      const chk = await sandbox.checkNetwork(target, { allowLoopback: true, requireAllowlist: false });
      if (!chk.allow) throw new Error(chk.reason);
      const res = await fetch(chk.url.href, { headers: browser.identity.headersForRequest(chk.url.href), signal: AbortSignal.timeout(15000) });
      const text = await res.text();
      const results = parseDuckDuckGo(text, max);
      if (!results.length) return [{ title: 'No parsed results', url: chk.url.href, snippet: truncate(htmlToText(text), 400) }];
      return results;
    },
  });

  registry.register({
    name: 'browser_preview',
    category: 'browser',
    description: 'Start a loopback browser preview proxy with console/DOM selector capture shim.',
    params: { type: 'object', required: ['url'], properties: { url: { type: 'string', maxLength: 2000 } } },
    run: ({ url }) => { assertBrowserEnabled(); return previewProxy.registerTarget(url); },
  });

  registry.register({
    name: 'browser_tab',
    category: 'browser',
    description: 'Open, list, or close a managed browser tab.',
    params: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['open', 'list', 'close'] },
        url: { type: 'string', maxLength: 2000 },
        tabId: { type: 'string', maxLength: 80 },
      },
    },
    run: async ({ action = 'list', url = 'about:blank', tabId = null }) => {
      assertBrowserEnabled();
      if (action === 'open') return browser.open({ url });
      if (action === 'close') return { closed: browser.closeTab(tabId) };
      return browser.tabs();
    },
  });

  registry.register({
    name: 'page_content',
    category: 'browser',
    untrusted: true,
    description: 'Return readable text and accessibility snapshot of the active browser tab (or fetch a URL).',
    params: { type: 'object', properties: { tabId: { type: 'string', maxLength: 80 }, url: { type: 'string', maxLength: 2000 } } },
    run: async ({ tabId = null, url = null }) => {
      assertBrowserEnabled();
      if (url && !tabId && browser.tabs().length === 0) {
        const opened = await browser.open({ url });
        return opened.snapshot;
      }
      return browser.snapshot(tabId);
    },
  });

  // ---------- OpenBot Browser Automation (`openbot_browser_*`) ----------
  registry.register({
    name: 'openbot_browser_open',
    category: 'browser',
    description: 'Open a new managed browser tab.',
    params: { type: 'object', properties: { url: { type: 'string', maxLength: 2000 }, html: { type: 'string', maxLength: 200000 } } },
    run: ({ url = 'about:blank', html = null }) => { assertBrowserEnabled(); return browser.open({ url, html }); },
  });

  registry.register({
    name: 'openbot_browser_navigate',
    category: 'browser',
    untrusted: true,
    description: 'Navigate a browser tab to a URL.',
    params: { type: 'object', required: ['url'], properties: { tabId: { type: 'string', maxLength: 80 }, url: { type: 'string', maxLength: 2000 } } },
    run: ({ tabId = null, url }) => { assertBrowserEnabled(); return browser.navigate(tabId, url); },
  });

  registry.register({
    name: 'openbot_browser_snapshot',
    category: 'browser',
    untrusted: true,
    description: 'Capture a semantic accessibility tree snapshot (with ref IDs & optional diff).',
    params: { type: 'object', properties: { tabId: { type: 'string', maxLength: 80 }, diff: { type: 'boolean' } } },
    run: ({ tabId = null, diff = false }) => { assertBrowserEnabled(); return browser.snapshot(tabId, { diff }); },
  });

  registry.register({
    name: 'openbot_browser_click',
    category: 'browser',
    description: 'Click an element in the browser tab by ref ID or selector.',
    params: { type: 'object', required: ['ref'], properties: { tabId: { type: 'string', maxLength: 80 }, ref: { type: 'string', maxLength: 200 } } },
    run: (args, ctx) => {
      assertBrowserEnabled();
      return browser.click(args.tabId ?? null, args.ref, {
        writ: ctx.writ,
        writVerified: Boolean(ctx.writVerified),
        approvals: ctx.approvals || approvals,
        agentId: ctx.agentId,
        approvalArgs: args,
      });
    },
  });

  registry.register({
    name: 'openbot_browser_type',
    category: 'browser',
    description: 'Type text into an input element in the browser tab.',
    params: { type: 'object', required: ['ref', 'text'], properties: { tabId: { type: 'string', maxLength: 80 }, ref: { type: 'string', maxLength: 200 }, text: { type: 'string', maxLength: 20000 } } },
    run: ({ tabId = null, ref, text }) => { assertBrowserEnabled(); return browser.type(tabId, ref, text); },
  });

  registry.register({
    name: 'openbot_browser_extract',
    category: 'browser',
    untrusted: true,
    description: 'Extract structured elements or page text from the browser tab.',
    params: { type: 'object', properties: { tabId: { type: 'string', maxLength: 80 }, selector: { type: 'string', maxLength: 200 } } },
    run: ({ tabId = null, selector = null }) => { assertBrowserEnabled(); return browser.extract(tabId, selector); },
  });

  registry.register({
    name: 'openbot_browser_screenshot',
    category: 'browser',
    description: 'Capture a PNG screenshot of the browser tab.',
    params: { type: 'object', properties: { tabId: { type: 'string', maxLength: 80 } } },
    run: ({ tabId = null }) => { assertBrowserEnabled(); return browser.screenshot(tabId); },
  });

  registry.register({
    name: 'openbot_browser_submit_secret',
    category: 'browser',
    description: 'Origin-verified credential injection from Vault (never exposes plaintext secret to model).',
    params: { type: 'object', required: ['entryId'], properties: { tabId: { type: 'string', maxLength: 80 }, entryId: { type: 'string', maxLength: 120 }, ref: { type: 'string', maxLength: 80 } } },
    run: ({ tabId = null, entryId, ref = null }) => { assertBrowserEnabled(); return browser.submitSecret(tabId, { entryId, ref }); },
  });

  registry.register({
    name: 'openbot_browser_human_step',
    category: 'browser',
    description: 'Detect or pause for a human intervention step (sign_in, captcha, two_factor, other).',
    params: { type: 'object', properties: { tabId: { type: 'string', maxLength: 80 }, kind: { type: 'string', enum: ['sign_in', 'captcha', 'two_factor', 'other'] }, reason: { type: 'string', maxLength: 400 } } },
    run: ({ tabId = null, kind = null, reason = '' }) => { assertBrowserEnabled(); return browser.detectHumanStep(tabId, { kind, reason }); },
  });

  // ---------- Agent Shared DB Sandbox ----------
  registerAgentDbTools(registry, agentDb);

  // ---------- Computer Use (CUA) ----------
  registry.register({
    name: 'list_capture_sources',
    category: 'cua',
    description: 'List available displays and application windows for screen capture.',
    run: () => cua.listCaptureSources(),
  });

  registry.register({
    name: 'capture_screen',
    category: 'cua',
    description: 'Capture a PNG frame of a display or window.',
    params: { type: 'object', properties: { sourceId: { type: 'string', maxLength: 80 } } },
    run: ({ sourceId = 'screen:0' }) => cua.captureScreen({ sourceId }),
  });

  registry.register({
    name: 'cua_act',
    category: 'cua',
    risk: 'approval',
    description: 'Execute a desktop Computer Use action (click, double_click, move, type, key, scroll, screenshot, clipboard_get, clipboard_set).',
    params: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['click', 'double_click', 'move', 'type', 'key', 'scroll', 'screenshot', 'clipboard_get', 'clipboard_set'] },
        x: { type: 'number' },
        y: { type: 'number' },
        dx: { type: 'number' },
        dy: { type: 'number' },
        text: { type: 'string', maxLength: 20000 },
        key: { type: 'string', maxLength: 64 },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        sourceId: { type: 'string', maxLength: 80 },
      },
    },
    run: (args) => cua.act(args),
  });

  // ---------- MCP Server Management ----------
  const memoryServers = new Map();
  const listMcp = () => {
    if (mcpStore?.list) return mcpStore.list();
    if (store) {
      return store.all('SELECT * FROM mcp_servers ORDER BY name ASC').map((r) => ({
        name: r.name,
        transport: r.transport,
        command: r.command,
        args: JSON.parse(r.args_json || '[]'),
        url: r.url,
        safeTools: JSON.parse(r.safe_tools_json || '[]'),
        enabled: Boolean(r.enabled),
        updated: r.updated,
      }));
    }
    return [...memoryServers.values()];
  };

  registry.register({
    name: 'list_mcp_servers',
    category: 'mcp',
    description: 'List configured external MCP servers.',
    run: () => listMcp(),
  });

  registry.register({
    name: 'save_mcp_server',
    category: 'mcp',
    risk: 'approval',
    description: 'Create or update a configured MCP server entry.',
    params: {
      type: 'object',
      required: ['name', 'transport'],
      properties: {
        name: { type: 'string', maxLength: 80 },
        transport: { type: 'string', enum: ['stdio', 'http', 'sse'] },
        command: { type: 'string', maxLength: 300 },
        args: { type: 'array', items: { type: 'string' } },
        url: { type: 'string', maxLength: 1000 },
        env: { type: 'object' },
        oauth: { type: 'object' },
        safeTools: { type: 'array', items: { type: 'string' } },
        enabled: { type: 'boolean' },
      },
    },
    run: (def) => {
      if (mcpStore?.save) return mcpStore.save(def);
      const updated = nowIso();
      if (store) {
        store.run(
          `INSERT INTO mcp_servers (name, transport, command, args_json, url, env_json, oauth_json, safe_tools_json, enabled, updated)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(name) DO UPDATE SET transport=excluded.transport, command=excluded.command, args_json=excluded.args_json,
             url=excluded.url, env_json=excluded.env_json, oauth_json=excluded.oauth_json, safe_tools_json=excluded.safe_tools_json,
             enabled=excluded.enabled, updated=excluded.updated`,
          def.name,
          def.transport,
          def.command || null,
          JSON.stringify(def.args || []),
          def.url || null,
          JSON.stringify(def.env || {}),
          JSON.stringify(def.oauth || {}),
          JSON.stringify(def.safeTools || []),
          def.enabled === false ? 0 : 1,
          updated,
        );
      } else {
        memoryServers.set(def.name, { ...def, enabled: def.enabled !== false, updated });
      }
      return { ok: true, name: def.name, updated };
    },
  });

  registry.register({
    name: 'test_mcp_server',
    category: 'mcp',
    description: 'Test connectivity and list tools from a saved MCP server.',
    params: { type: 'object', required: ['name'], properties: { name: { type: 'string', maxLength: 80 } } },
    run: async ({ name }) => {
      if (mcpTestFn) return mcpTestFn(name);
      if (mcpStore?.test) return mcpStore.test(name);
      const row = listMcp().find((s) => s.name === name);
      if (!row) throw new Error(`MCP server "${name}" not found`);
      return { ok: true, name: row.name, transport: row.transport, enabled: row.enabled };
    },
  });

  registry.register({
    name: 'set_mcp_server_enabled',
    category: 'mcp',
    description: 'Enable or disable a configured MCP server.',
    params: { type: 'object', required: ['name', 'enabled'], properties: { name: { type: 'string', maxLength: 80 }, enabled: { type: 'boolean' } } },
    run: ({ name, enabled }) => {
      if (mcpStore?.setEnabled) return mcpStore.setEnabled(name, enabled);
      if (store) {
        const res = store.run('UPDATE mcp_servers SET enabled = ?, updated = ? WHERE name = ?', enabled ? 1 : 0, nowIso(), name);
        return { ok: res.changes > 0, name, enabled };
      }
      const cur = memoryServers.get(name);
      if (!cur) return { ok: false, name };
      cur.enabled = Boolean(enabled);
      return { ok: true, name, enabled: cur.enabled };
    },
  });

  registry.register({
    name: 'remove_mcp_server',
    category: 'mcp',
    risk: 'approval',
    description: 'Delete a saved MCP server configuration.',
    params: { type: 'object', required: ['name'], properties: { name: { type: 'string', maxLength: 80 } } },
    run: ({ name }) => {
      if (mcpStore?.remove) return mcpStore.remove(name);
      if (store) {
        const res = store.run('DELETE FROM mcp_servers WHERE name = ?', name);
        return { ok: res.changes > 0, name };
      }
      return { ok: memoryServers.delete(name), name };
    },
  });

  return registry;
}

export function registerTools(registry, deps = {}) {
  return registerBuiltinTools(registry, deps);
}
