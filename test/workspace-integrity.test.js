import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createTestAgency, startTestServer, httpRequest } from './helpers.js';

// RUB-INTEG-01: workspace data integrity — the duet hostile-review findings,
// each closed and test-enforced:
//   1. edit-tool replacement text is byte-exact — $$ $& $' are NEVER substitutions
//   2. write conflict detection — a save never silently overwrites newer work
//   3. attribution truth — the operator surface is human authorship, not agent
//   4. exec timeout kills the whole tree — no orphaned survivors holding pipes

async function callTool(baseUrl, token, tool, args, { agentId = 'integrity-test' } = {}) {
  const first = await httpRequest(baseUrl, `/api/tools/${encodeURIComponent(tool)}/call`, {
    method: 'POST',
    token,
    body: { args, agentId, privacy: 'normal' },
  });
  assert.equal(first.status, 200, first.text);
  if (!first.json.pending) return first.json;
  const decision = await httpRequest(baseUrl, `/api/approvals/${encodeURIComponent(first.json.approvalId)}`, {
    method: 'POST',
    token,
    body: { approve: true },
  });
  assert.equal(decision.status, 200, decision.text);
  const second = await httpRequest(baseUrl, `/api/tools/${encodeURIComponent(tool)}/call`, {
    method: 'POST',
    token,
    body: { args, agentId, privacy: 'normal', writ: decision.json.writ },
  });
  assert.equal(second.status, 200, second.text);
  return second.json;
}

test('RUB-INTEG-01a: edit replacement text is byte-exact — dollar patterns never substitute', async () => {
  const ctx = await createTestAgency();
  const srv = await startTestServer(ctx.agency);
  try {
    const rel = 'integrity/dollar-proof.sh';
    const original = '#!/bin/sh\necho hello world\necho pid matters\n';
    const w = await callTool(srv.baseUrl, srv.token, 'write', { path: rel, content: original });
    assert.equal(w.ok, true, w.output);

    // the duet repro exactly: replacing with '$$ and $& and $\'' must write those literal bytes
    const replacement = "$$ and $& and $'";
    const e = await callTool(srv.baseUrl, srv.token, 'edit', { path: rel, old_str: 'hello', new_str: replacement });
    assert.equal(e.ok, true, e.output);

    const onDisk = fs.readFileSync(path.join(ctx.workspaceDir, rel), 'utf8');
    assert.equal(onDisk, `#!/bin/sh\necho ${replacement} world\necho pid matters\n`, 'the replacement text must land byte-exact — no $$ collapse, no $& match insertion, no $\' tail duplication');

    // a javascript-shaped payload too — template literals full of dollar signs
    const jsPayload = 'const x = `cost: $$${amount} end`;';
    const e2 = await callTool(srv.baseUrl, srv.token, 'edit', { path: rel, old_str: 'pid matters', new_str: jsPayload });
    assert.equal(e2.ok, true, e2.output);
    const onDisk2 = fs.readFileSync(path.join(ctx.workspaceDir, rel), 'utf8');
    assert.ok(onDisk2.includes(jsPayload), 'js dollar-template must survive byte-exact');

    // replace_all path stays exact as before
    const e3 = await callTool(srv.baseUrl, srv.token, 'edit', { path: rel, old_str: 'echo', new_str: 'echo $0', replace_all: true });
    assert.equal(e3.ok, true, e3.output);
    const onDisk3 = fs.readFileSync(path.join(ctx.workspaceDir, rel), 'utf8');
    assert.ok(!onDisk3.includes('echo hello'), 'replace_all applies');
    assert.ok(onDisk3.includes('echo $0'), 'replace_all replacement is literal');
  } finally {
    await srv.close();
    await ctx.cleanup();
  }
});

test('RUB-INTEG-01b: write conflict detection — saves never silently overwrite newer work', async () => {
  const ctx = await createTestAgency();
  const srv = await startTestServer(ctx.agency);
  try {
    const rel = 'integrity/conflict-proof.txt';

    // create the file — no base needed, nothing to clobber
    const w1 = await callTool(srv.baseUrl, srv.token, 'write', { path: rel, content: 'version one\n' });
    assert.equal(w1.ok, true, w1.output);
    assert.ok(w1.data.sha256, 'write returns the written hash for re-pinning');

    // the editor reads with metadata — pins the base hash
    const read = await callTool(srv.baseUrl, srv.token, 'read', { path: rel, withMeta: true });
    assert.equal(read.ok, true, read.output);
    assert.equal(typeof read.data, 'object', 'withMeta returns the metadata object');
    assert.equal(read.data.text, 'version one\n');
    assert.match(read.data.sha256, /^[0-9a-f]{64}$/);
    assert.equal(typeof read.data.mtimeMs, 'number');
    assert.equal(typeof read.data.size, 'number');

    // backward compatibility: read without withMeta stays a plain string
    const plain = await callTool(srv.baseUrl, srv.token, 'read', { path: rel });
    assert.equal(plain.ok, true);
    assert.equal(typeof plain.data, 'string', 'read without withMeta is unchanged for agents');

    // someone else writes newer work (an agent without any base — legitimate blind write)
    const w2 = await callTool(srv.baseUrl, srv.token, 'write', { path: rel, content: 'version two — newer work\n' });
    assert.equal(w2.ok, true, w2.output);

    // the editor's save with the stale base MUST be refused, and the disk untouched
    const stale = await callTool(srv.baseUrl, srv.token, 'write', { path: rel, content: 'editor stale content\n', baseSha256: read.data.sha256 });
    assert.equal(stale.ok, false, 'stale-base write must be refused');
    assert.match(stale.output, /CONFLICT:/, 'the refusal is typed CONFLICT');
    assert.match(stale.output, /re-read and merge/, 'the refusal names the honest actions');
    assert.equal(fs.readFileSync(path.join(ctx.workspaceDir, rel), 'utf8'), 'version two — newer work\n', 'newer work is never silently overwritten');

    // a save pinned at the CURRENT truth succeeds — no false positives
    const repinned = await callTool(srv.baseUrl, srv.token, 'read', { path: rel, withMeta: true });
    const w3 = await callTool(srv.baseUrl, srv.token, 'write', { path: rel, content: 'version three\n', baseSha256: repinned.data.sha256 });
    assert.equal(w3.ok, true, `current-base write must pass: ${w3.output}`);
    assert.equal(fs.readFileSync(path.join(ctx.workspaceDir, rel), 'utf8'), 'version three\n');

    // deliberate overwrite without base still works — the escape hatch is explicit choice
    const w4 = await callTool(srv.baseUrl, srv.token, 'write', { path: rel, content: 'deliberate overwrite\n' });
    assert.equal(w4.ok, true, w4.output);

    // creation of a brand-new file with a base pinned is not conflicted — nothing to clobber
    const w5 = await callTool(srv.baseUrl, srv.token, 'write', { path: 'integrity/brand-new.txt', content: 'new\n', baseSha256: '0'.repeat(64) });
    assert.equal(w5.ok, true, 'creation never conflicts');
  } finally {
    await srv.close();
    await ctx.cleanup();
  }
});

test('RUB-INTEG-01c: attribution truth — operator-surface writes are human authorship', async () => {
  const ctx = await createTestAgency();
  const srv = await startTestServer(ctx.agency);
  try {
    // the IDE's reserved identity — the operator's own instrument
    await callTool(srv.baseUrl, srv.token, 'write', { path: 'integrity/attr-human.txt', content: 'typed by the operator\n' }, { agentId: 'vaughn-ide' });
    // a genuine agent identity
    await callTool(srv.baseUrl, srv.token, 'write', { path: 'integrity/attr-agent.txt', content: 'written by an agent\n' }, { agentId: 'agent-real-01' });
    // the bare operator default
    await callTool(srv.baseUrl, srv.token, 'write', { path: 'integrity/attr-operator.txt', content: 'operator default\n' }, { agentId: 'operator' });

    const rows = ctx.agency.store.all('SELECT file_path, agent_lines, human_lines FROM code_attributions');
    // attribution rows key on path.relative — backslashes on windows; normalize for lookup
    const byFile = Object.fromEntries(rows.map((r) => [r.file_path.replace(/\\/g, '/'), r]));

    const human = byFile['integrity/attr-human.txt'];
    assert.ok(human, 'attribution row exists for the operator-surface write');
    assert.equal(human.human_lines, 1, 'vaughn-ide writes are HUMAN authorship');
    assert.equal(human.agent_lines, 0, 'zero agent credit for the operator typing');

    const agent = byFile['integrity/attr-agent.txt'];
    assert.ok(agent, 'attribution row exists for the agent write');
    assert.equal(agent.agent_lines, 1, 'real agent writes are agent authorship');
    assert.equal(agent.human_lines, 0);

    const op = byFile['integrity/attr-operator.txt'];
    assert.ok(op, 'attribution row exists for the operator default');
    assert.equal(op.human_lines, 1, 'the bare operator id is human authorship');
  } finally {
    await srv.close();
    await ctx.cleanup();
  }
});

test('RUB-INTEG-01e: documentation truth — README tool-count claims match the live registry', async () => {
  const ctx = await createTestAgency();
  try {
    // duet review: the tool count was given as 176, 189, 276 and 290 in different
    // places while the real count was 331 — docs drift is dishonesty by staleness.
    // every numeric tool-count claim in the README must equal the live registry.
    const live = ctx.agency.tools.tools.size;
    const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    const claims = [...readme.matchAll(/(\d+)(?:\s+registered|\s+wired|\s+built-in|-tool|\s+)(?:\s+tool|tools)/gi)].map((m) => ({ count: Number(m[1]), at: m.index }));
    assert.ok(claims.length >= 3, `expected several tool-count claims in the README, found ${claims.length}`);
    for (const c of claims) {
      assert.equal(c.count, live, `README claims ${c.count} tools but the live registry has ${live} — update the docs or the drift test lies`);
    }
  } finally {
    await ctx.cleanup();
  }
});

test('RUB-INTEG-01d: exec timeout kills the whole tree — no orphaned survivors', async (t) => {
  const ctx = await createTestAgency();
  const srv = await startTestServer(ctx.agency);
  try {
    // a command whose grandchild heartbeats to a file while the shell waits:
    // if the timeout kills only the shell, the grandchild survives and keeps beating.
    const stamp = path.join(ctx.workspaceDir, 'integrity-heartbeat.txt').replace(/\\/g, '/');
    const hbWriter = `node -e "require('fs').writeFileSync(process.argv[1],'start');setInterval(()=>require('fs').appendFileSync(process.argv[1],'.'),80)" "${stamp}"`;
    const command = process.platform === 'win32'
      ? `start /b ${hbWriter} & ping -n 30 127.0.0.1 >nul`
      : `${hbWriter} & sleep 25`;

    const started = Date.now();
    const res = await callTool(srv.baseUrl, srv.token, 'exec', { command, timeoutMs: 2000 });
    const elapsed = Date.now() - started;

    assert.equal(res.ok, true, res.output);
    assert.equal(res.data?.timedOut ?? JSON.parse(res.output)?.timedOut, true, 'the exec reports its own timeout honestly');

    // duet's exact failure shape: the timeout must return near the deadline, not after 25s
    assert.ok(elapsed < 10000, `timeout enforced timely — returned in ${elapsed}ms, not when the command would naturally end`);

    // the tree-kill proof: heartbeats must STOP, not merely the shell die
    await new Promise((r) => setTimeout(r, 1200));
    const stampPath = path.join(ctx.workspaceDir, 'integrity-heartbeat.txt');
    if (process.platform !== 'win32') assert.ok(fs.existsSync(stampPath), 'the grandchild really ran — without its file this test would prove nothing');
    const size1 = fs.existsSync(stampPath) ? fs.statSync(stampPath).size : 0;
    await new Promise((r) => setTimeout(r, 700));
    const size2 = fs.existsSync(stampPath) ? fs.statSync(stampPath).size : 0;
    assert.equal(size2, size1, `grandchild heartbeat must stop after the tree kill (grew ${size1} -> ${size2} — an orphan survived)`);
  } finally {
    await srv.close();
    await ctx.cleanup();
  }
}, { timeout: 30000 });
