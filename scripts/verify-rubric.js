#!/usr/bin/env node
// Programmatic verifier for all 19 R5 Parity Rubric checks (RUB-CORE-01..RUB-UI-CLI-01).
// Executes the deterministic black-box node:test suites sequentially, maps each RUB-* check
// to its observed test result, verifies RUBRIC.md & docs/PARITY_RUBRIC.md coverage,
// outputs a summary table + structured JSON, and exits 0 iff 19/19 RUB-* checks pass.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const RUBRIC_ITEMS = [
  { id: 'RUB-CORE-01', file: 'test/core-agency.test.js', r1: 'Core' },
  { id: 'RUB-CORE-02', file: 'test/core-agency.test.js', r1: 'Core' },
  { id: 'RUB-CORE-03', file: 'test/core-agency.test.js', r1: 'Core' },
  { id: 'RUB-DEVIN-01', file: 'test/devin-parity.test.js', r1: 'D1, D5, D6' },
  { id: 'RUB-DEVIN-02', file: 'test/devin-parity.test.js', r1: 'D2, D3, D4' },
  { id: 'RUB-DEVIN-03', file: 'test/devin-parity.test.js', r1: 'D3, D7' },
  { id: 'RUB-DEVIN-04', file: 'test/devin-parity.test.js', r1: 'D8, D9, D10' },
  { id: 'RUB-OPENBOT-01', file: 'test/openbot-parity.test.js', r1: 'O1, O2' },
  { id: 'RUB-OPENBOT-02', file: 'test/openbot-parity.test.js', r1: 'O3, O4' },
  { id: 'RUB-OPENBOT-03', file: 'test/openbot-parity.test.js', r1: 'O5, O6' },
  { id: 'RUB-OPENBOT-04', file: 'test/openbot-parity.test.js', r1: 'O7, O8' },
  { id: 'RUB-OPENBOT-05', file: 'test/openbot-parity.test.js', r1: 'O9, O10' },
  { id: 'RUB-OPENBOT-06', file: 'test/openbot-parity.test.js', r1: 'O11, O12, O13, O14' },
  { id: 'RUB-KWANT-01', file: 'test/kwant-parity.test.js', r1: 'K1, K2' },
  { id: 'RUB-KWANT-02', file: 'test/kwant-parity.test.js', r1: 'K3, K4' },
  { id: 'RUB-KWANT-03', file: 'test/kwant-parity.test.js', r1: 'K5, K6' },
  { id: 'RUB-KWANT-04', file: 'test/kwant-parity.test.js', r1: 'K7, K8, K9, K10' },
  { id: 'RUB-CRYSTAL-01', file: 'test/evolve-mcp-swarm.test.js', r1: 'Evolve' },
  { id: 'RUB-MCP-01', file: 'test/evolve-mcp-swarm.test.js', r1: 'MCP + Apps' },
  { id: 'RUB-SWARM-01', file: 'test/evolve-mcp-swarm.test.js', r1: 'Swarm' },
  { id: 'RUB-UI-CLI-01', file: 'test/ui-cli-e2e.test.js', r1: 'Web/CLI/Docs' },
];

function runTapFile(relFile) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ['--test', '--test-reporter=tap', relFile],
      { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('close', (code) => resolve({ file: relFile, exitCode: code ?? 1, stdout, stderr }));
  });
}

function parseTapResults(tapText) {
  const results = new Map();
  for (const line of String(tapText || '').split(/\r?\n/)) {
    const m = line.match(/^(ok|not ok)\s+\d+\s+-\s+(RUB-[A-Z0-9-]+):/);
    if (m) {
      const ok = m[1] === 'ok' && !/#\s*(SKIP|TODO)/i.test(line);
      const id = m[2];
      const durMatch = line.match(/#.*duration_ms[:=]\s*([\d.]+)/i);
      results.set(id, { ok, durationMs: durMatch ? Number(durMatch[1]) : null, line: line.trim() });
    }
  }
  return results;
}

const uniqueFiles = [...new Set(RUBRIC_ITEMS.map((item) => item.file))];
const observed = new Map();
const fileRuns = [];

for (const file of uniqueFiles) {
  const res = await runTapFile(file);
  fileRuns.push({ file, exitCode: res.exitCode });
  const parsed = parseTapResults(res.stdout);
  for (const [id, info] of parsed.entries()) {
    observed.set(id, info);
  }
}

const rubricMd = fs.existsSync(path.join(ROOT, 'RUBRIC.md'))
  ? fs.readFileSync(path.join(ROOT, 'RUBRIC.md'), 'utf8')
  : '';
const docsRubricMd = fs.existsSync(path.join(ROOT, 'docs', 'PARITY_RUBRIC.md'))
  ? fs.readFileSync(path.join(ROOT, 'docs', 'PARITY_RUBRIC.md'), 'utf8')
  : '';

const reportRows = RUBRIC_ITEMS.map((item) => {
  const run = observed.get(item.id);
  const inRubric = rubricMd.includes(item.id);
  const inDocs = docsRubricMd.includes(item.id);
  const pass = Boolean(run?.ok && inRubric && inDocs);
  return {
    id: item.id,
    r1: item.r1,
    file: item.file,
    status: pass ? 'PASS' : 'FAIL',
    testOk: Boolean(run?.ok),
    documented: inRubric && inDocs,
    durationMs: run?.durationMs ?? null,
  };
});

const passedCount = reportRows.filter((r) => r.status === 'PASS').length;
const totalCount = reportRows.length;
const allFilesZero = fileRuns.every((r) => r.exitCode === 0);
const ok = passedCount === totalCount && allFilesZero;

process.stdout.write('R5 Parity Rubric Verification\n');
process.stdout.write('='.repeat(78) + '\n');
for (const row of reportRows) {
  const dur = row.durationMs != null ? `${row.durationMs.toFixed(1)}ms` : '-';
  process.stdout.write(
    `${row.status.padEnd(6)} ${row.id.padEnd(16)} ${row.r1.padEnd(20)} ${row.file.padEnd(29)} ${dur}\n`,
  );
}
process.stdout.write('='.repeat(78) + '\n');
process.stdout.write(
  JSON.stringify({
    ok,
    passed: passedCount,
    total: totalCount,
    fileRuns,
    rubric: reportRows,
  }, null, 2) + '\n',
);

process.exit(ok ? 0 : 1);
