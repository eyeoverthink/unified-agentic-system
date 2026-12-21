// Clean-room devin-telemetry Attribution Engine:
// Splits multi-file unified patches and computes exact line-level AI-vs-human attribution
// persisted in SQLite code_attributions.
import { newId, nowIso } from '../core/util.js';

function cleanDiffPath(p) {
  if (!p || p === '/dev/null') return null;
  return String(p).replace(/^(?:a|b)\//, '').trim();
}

/**
 * Split a unified git patch into per-file sections with added/removed line counts and hunks.
 */
export function splitPatchByFile(patchText) {
  const lines = String(patchText ?? '').replace(/\r\n/g, '\n').split('\n');
  const files = [];
  let cur = null;
  let curHunk = null;

  const flushHunk = () => {
    if (cur && curHunk) {
      cur.hunks.push(curHunk);
      curHunk = null;
    }
  };
  const flushFile = () => {
    flushHunk();
    if (cur) {
      cur.filePath = cur.newPath || cur.oldPath;
      if (cur.filePath) files.push(cur);
      cur = null;
    }
  };

  for (const line of lines) {
    const gitHdr = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (gitHdr) {
      flushFile();
      cur = {
        filePath: gitHdr[2],
        oldPath: gitHdr[1],
        newPath: gitHdr[2],
        addedLines: 0,
        removedLines: 0,
        addedTextLines: [],
        removedTextLines: [],
        hunks: [],
      };
      continue;
    }
    if (line.startsWith('--- ')) {
      const p = cleanDiffPath(line.slice(4));
      if (!cur) {
        cur = {
          filePath: p,
          oldPath: p,
          newPath: null,
          addedLines: 0,
          removedLines: 0,
          addedTextLines: [],
          removedTextLines: [],
          hunks: [],
        };
      } else {
        cur.oldPath = p;
      }
      continue;
    }
    if (line.startsWith('+++ ')) {
      const p = cleanDiffPath(line.slice(4));
      if (cur) {
        cur.newPath = p;
        if (p) cur.filePath = p;
      }
      continue;
    }
    const hunkHdr = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
    if (hunkHdr && cur) {
      flushHunk();
      curHunk = {
        oldStart: Number(hunkHdr[1]),
        oldCount: Number(hunkHdr[2] ?? 1),
        newStart: Number(hunkHdr[3]),
        newCount: Number(hunkHdr[4] ?? 1),
        header: line,
        lines: [],
      };
      continue;
    }
    if (curHunk) {
      if (line.startsWith('+') && !line.startsWith('+++')) {
        cur.addedLines++;
        cur.addedTextLines.push(line.slice(1));
        curHunk.lines.push(line);
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        cur.removedLines++;
        cur.removedTextLines.push(line.slice(1));
        curHunk.lines.push(line);
      } else if (line.startsWith(' ') || line === '') {
        curHunk.lines.push(line);
      }
    }
  }
  flushFile();
  return files;
}

function splitLines(text) {
  const s = String(text ?? '').replace(/\r\n/g, '\n');
  if (s === '') return [];
  const arr = s.split('\n');
  if (arr.length > 0 && arr.at(-1) === '') arr.pop();
  return arr;
}

/**
 * Compute mapping from afterLines indices to beforeLines indices using LCS DP.
 * Falls back to greedy matching for very large files (>2500 lines) to stay bounded O(N).
 */
function alignLines(beforeLines, afterLines) {
  const n = beforeLines.length;
  const m = afterLines.length;
  if (n === 0 || m === 0) return new Array(m).fill(-1);
  if (n * m > 2_500_000) {
    const map = new Map();
    beforeLines.forEach((l, idx) => {
      if (!map.has(l)) map.set(l, []);
      map.get(l).push(idx);
    });
    let cursor = -1;
    return afterLines.map((l) => {
      const list = map.get(l);
      if (!list) return -1;
      const found = list.find((idx) => idx > cursor);
      if (found !== undefined) { cursor = found; return found; }
      return -1;
    });
  }

  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (beforeLines[i] === afterLines[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
      else dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
    }
  }
  const match = new Array(m).fill(-1);
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (beforeLines[i] === afterLines[j]) {
      match[j] = i;
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return match;
}

function compressHunks(lineAuthors) {
  const hunks = [];
  for (let i = 0; i < lineAuthors.length; i++) {
    const a = lineAuthors[i];
    const last = hunks.at(-1);
    if (last && last.author === a && last.endLine === i) {
      last.endLine = i + 1;
      last.count++;
    } else {
      hunks.push({ startLine: i + 1, endLine: i + 1, author: a, count: 1 });
    }
  }
  return hunks;
}

export class AttributionTracker {
  constructor({ store = null, ledger = null, bus = null } = {}) {
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
    this.fileLines = new Map(); // filePath -> ['agent'|'human', ...]
  }

  #getPrevAuthors(filePath, expectedLen) {
    if (this.fileLines.has(filePath)) return this.fileLines.get(filePath);
    const saved = this.store?.kvGet(`attr:lines:${filePath}`);
    if (Array.isArray(saved)) {
      this.fileLines.set(filePath, saved);
      return saved;
    }
    // Untracked existing lines default to 'human'
    return new Array(expectedLen).fill('human');
  }

  recordEdit({ filePath, commitSha = null, author = 'agent', beforeText = '', afterText = '' }) {
    const role = author === 'human' ? 'human' : 'agent';
    const fp = String(filePath || '').trim();
    if (!fp) throw new Error('filePath is required');

    const beforeLines = splitLines(beforeText);
    const afterLines = splitLines(afterText);
    const prevAuthors = this.#getPrevAuthors(fp, beforeLines.length);
    const aligned = alignLines(beforeLines, afterLines);

    const nextAuthors = afterLines.map((_, j) => {
      const bi = aligned[j];
      if (bi >= 0 && bi < prevAuthors.length) return prevAuthors[bi];
      return role;
    });

    this.fileLines.set(fp, nextAuthors);
    this.store?.kvSet(`attr:lines:${fp}`, nextAuthors);

    const totalLines = nextAuthors.length;
    const agentLines = nextAuthors.filter((a) => a === 'agent').length;
    const humanLines = totalLines - agentLines;
    const hunks = compressHunks(nextAuthors);
    const id = newId('att');
    const created = nowIso();

    if (this.store) {
      this.store.run(
        `INSERT INTO code_attributions (id, file_path, commit_sha, total_lines, agent_lines, human_lines, hunks_json, created)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id, fp, commitSha, totalLines, agentLines, humanLines, JSON.stringify(hunks), created,
      );
    }
    const record = { id, filePath: fp, commitSha, totalLines, agentLines, humanLines, hunks, created };
    this.bus?.publish('attribution.record', record);
    return record;
  }

  recordPatch({ patchText, author = 'agent', commitSha = null }) {
    const role = author === 'human' ? 'human' : 'agent';
    const files = splitPatchByFile(patchText);
    const records = [];
    for (const f of files) {
      const prev = this.fileLines.get(f.filePath) || this.store?.kvGet(`attr:lines:${f.filePath}`) || [];
      const delta = Math.max(0, f.addedLines - f.removedLines);
      const nextLen = Math.max(f.addedLines, prev.length + f.addedLines - f.removedLines);
      const nextAuthors = [...prev.slice(0, Math.max(0, prev.length - f.removedLines)), ...new Array(f.addedLines).fill(role)];
      if (nextAuthors.length < nextLen) {
        while (nextAuthors.length < nextLen) nextAuthors.push(role);
      }
      this.fileLines.set(f.filePath, nextAuthors);
      this.store?.kvSet(`attr:lines:${f.filePath}`, nextAuthors);

      const totalLines = nextAuthors.length;
      const agentLines = nextAuthors.filter((a) => a === 'agent').length;
      const humanLines = totalLines - agentLines;
      const hunks = compressHunks(nextAuthors);
      const id = newId('att');
      const created = nowIso();
      if (this.store) {
        this.store.run(
          `INSERT INTO code_attributions (id, file_path, commit_sha, total_lines, agent_lines, human_lines, hunks_json, created)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          id, f.filePath, commitSha, totalLines, agentLines, humanLines, JSON.stringify(hunks), created,
        );
      }
      records.push({ id, filePath: f.filePath, commitSha, totalLines, agentLines, humanLines, addedLines: f.addedLines, removedLines: f.removedLines, delta, hunks, created });
    }
    return records;
  }

  getFile(filePath) {
    if (!this.store) return null;
    const row = this.store.get('SELECT * FROM code_attributions WHERE file_path = ? ORDER BY created DESC, rowid DESC LIMIT 1', filePath);
    if (!row) return null;
    return {
      id: row.id,
      filePath: row.file_path,
      commitSha: row.commit_sha,
      totalLines: row.total_lines,
      agentLines: row.agent_lines,
      humanLines: row.human_lines,
      hunks: JSON.parse(row.hunks_json || '[]'),
      created: row.created,
    };
  }

  summary({ commitSha = null } = {}) {
    if (!this.store) {
      let totalLines = 0, agentLines = 0, humanLines = 0;
      const byFile = [];
      for (const [filePath, authors] of this.fileLines) {
        const t = authors.length;
        const a = authors.filter((x) => x === 'agent').length;
        const h = t - a;
        totalLines += t; agentLines += a; humanLines += h;
        byFile.push({ filePath, totalLines: t, agentLines: a, humanLines: h });
      }
      return {
        files: byFile.length,
        totalLines,
        agentLines,
        humanLines,
        agentRatio: totalLines ? Math.round((agentLines / totalLines) * 1000) / 1000 : 0,
        byFile,
      };
    }

    const rows = commitSha
      ? this.store.all('SELECT * FROM code_attributions WHERE commit_sha = ? ORDER BY rowid ASC', commitSha)
      : this.store.all('SELECT * FROM code_attributions ORDER BY rowid ASC');

    const latest = new Map();
    for (const r of rows) {
      latest.set(r.file_path, {
        id: r.id,
        filePath: r.file_path,
        commitSha: r.commit_sha,
        totalLines: r.total_lines,
        agentLines: r.agent_lines,
        humanLines: r.human_lines,
        hunks: JSON.parse(r.hunks_json || '[]'),
        created: r.created,
      });
    }
    const byFile = [...latest.values()];
    const totalLines = byFile.reduce((s, f) => s + f.totalLines, 0);
    const agentLines = byFile.reduce((s, f) => s + f.agentLines, 0);
    const humanLines = byFile.reduce((s, f) => s + f.humanLines, 0);
    return {
      files: byFile.length,
      totalLines,
      agentLines,
      humanLines,
      agentRatio: totalLines ? Math.round((agentLines / totalLines) * 1000) / 1000 : 0,
      byFile,
    };
  }
}
