// Repository Project Map Scanner -> Mermaid + Cytoscape architectural graph JSON (dev_project_maps).
import fs from 'node:fs';
import path from 'node:path';
import { newId, nowIso } from '../core/util.js';

const SOURCE_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py']);
const IGNORE_DIRS = new Set(['.git', 'node_modules', '.uas', 'dist', 'coverage']);

function walkSourceFiles(root, maxFiles = 500) {
  const out = [];
  const stack = [root];
  while (stack.length && out.length < maxFiles) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (IGNORE_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile() && SOURCE_EXTS.has(path.extname(e.name).toLowerCase())) out.push(full);
      if (out.length >= maxFiles) break;
    }
  }
  return out;
}

function safeNodeId(rel) {
  return 'n_' + rel.replace(/[^a-zA-Z0-9_]/g, '_');
}

export class ProjectMap {
  constructor({ store = null } = {}) {
    this.store = store;
  }

  scan(repoDir, { repoId = null, maxFiles = 400 } = {}) {
    const root = path.resolve(repoDir);
    const files = walkSourceFiles(root, maxFiles);
    const relFiles = files.map((f) => path.relative(root, f).replace(/\\/g, '/'));
    const fileSet = new Set(relFiles);

    const nodes = relFiles.map((rel) => ({
      data: {
        id: rel,
        label: path.posix.basename(rel),
        group: rel.includes('/') ? rel.split('/').slice(0, 2).join('/') : 'root',
      },
    }));

    const edges = [];
    const seenEdge = new Set();
    const importRe = /(?:import\s+[^'"]*from\s+|import\s*\(|require\s*\()\s*['"](\.\.?\/[^'"]+)['"]/g;

    for (let i = 0; i < files.length; i++) {
      const rel = relFiles[i];
      let content = '';
      try { content = fs.readFileSync(files[i], 'utf8'); } catch { continue; }
      let m;
      while ((m = importRe.exec(content)) !== null) {
        const spec = m[1];
        const joined = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
        const candidates = [joined, `${joined}.js`, `${joined}.mjs`, `${joined}.ts`, `${joined}/index.js`];
        const target = candidates.find((c) => fileSet.has(c)) || joined;
        const key = `${rel}->${target}`;
        if (!seenEdge.has(key)) {
          seenEdge.add(key);
          edges.push({ data: { id: `e_${edges.length + 1}`, source: rel, target } });
        }
      }
    }

    const mermaidLines = ['flowchart LR'];
    for (const n of nodes.slice(0, 120)) {
      mermaidLines.push(`  ${safeNodeId(n.data.id)}["${n.data.id}"]`);
    }
    for (const e of edges.slice(0, 200)) {
      mermaidLines.push(`  ${safeNodeId(e.data.source)} --> ${safeNodeId(e.data.target)}`);
    }
    const mermaid = mermaidLines.join('\n');
    const graph = {
      format: 'cytoscape-json',
      elements: { nodes, edges },
      nodes: nodes.map((n) => n.data),
      edges: edges.map((e) => e.data),
    };

    const id = newId('pmap');
    const updated = nowIso();
    this.store?.run(
      'INSERT INTO dev_project_maps (id, repo_id, graph_json, mermaid, updated) VALUES (?, ?, ?, ?, ?)',
      id, repoId, JSON.stringify(graph), mermaid, updated,
    );

    return { id, repoId, graph, mermaid, stats: { files: nodes.length, edges: edges.length }, updated };
  }
}
