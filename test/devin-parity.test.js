import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

import {
  ROOT,
  createTestAgency,
} from './helpers.js';
import { parseDeepLink, dispatchDeepLink } from '../src/server/deep-links.js';
import { AttributionTracker, splitPatchByFile } from '../src/telemetry/attribution.js';
import { SandboxRuntime, isPrivateIp } from '../src/sandbox/runtime.js';
import { AcpServer, AcpClient, COGNITION_CAPABILITIES } from '../src/protocols/acp.js';
import { ConfigImporters, SUPPORTED_IMPORTERS } from '../src/agents/importers.js';
import { BotProfiles } from '../src/agents/profiles.js';
import { parseSkillFrontmatter } from '../src/evolve/crystallizer.js';
import { BrowserCdp, BrowserPreviewProxy } from '../src/sandbox/browser-cdp.js';

test('RUB-DEVIN-01: PolicyEngine + policy_audit_log, deep links, and AttributionTracker patch split', async () => {
  const ctx = await createTestAgency();
  try {
    const { agency, workspaceDir } = ctx;

    // 1. PolicyEngine rules & audit log persistence
    agency.policy.updatePolicy({
      permissionMode: 'smart',
      ChatMCP: 'all',
      ChatAllowedMcpServers: ['echo-local'],
      ChatDeniedMcpServers: ['blocked-mcp'],
      ChatAgentNetworkFilter: 'allowlist',
      ChatAgentAllowedNetworkDomains: ['example.com'],
      ChatAgentDeniedNetworkDomains: ['evil.example'],
      ChatToolsAutoApprove: ['clock'],
    });
    assert.equal(agency.policy.checkMcpServer('echo-local').allow, true);
    assert.equal(agency.policy.checkMcpServer('blocked-mcp').allow, false);
    assert.equal(agency.policy.checkNetworkDomain('api.example.com').allow, true);
    assert.equal(agency.policy.checkNetworkDomain('evil.example').allow, false);
    assert.equal(agency.policy.checkToolAutoApprove('clock').autoApprove, true);

    agency.policy.setPermissionMode('autonomous');
    assert.equal(agency.policy.getPolicy().permissionMode, 'autonomous');

    const auditEntries = agency.policy.auditLog(20);
    assert.ok(auditEntries.length >= 4, 'policy_audit_log must record evaluations and updates');

    // 2. devin:// & uas:// deep link parsing + dispatch
    const devinParsed = parseDeepLink('devin://session/new?prompt=Build%20tests&repo=unified');
    assert.equal(devinParsed.scheme, 'devin');
    assert.equal(devinParsed.action, 'session');
    assert.equal(devinParsed.params.prompt, 'Build tests');

    const uasParsed = parseDeepLink('uas://mission/open?id=ms_123');
    assert.equal(uasParsed.scheme, 'uas');
    const dispatched = await dispatchDeepLink(agency, 'devin://session/new?prompt=hello');
    assert.equal(dispatched.ok, true);

    // 3. AttributionTracker patch split + AI vs human line attribution
    const tracker = new AttributionTracker(agency.store);
    const patch = [
      'diff --git a/src/a.js b/src/a.js',
      '--- a/src/a.js',
      '+++ b/src/a.js',
      '@@ -1,2 +1,4 @@',
      ' const x = 1;',
      '+const ai1 = 2;',
      '+const ai2 = 3;',
      'diff --git a/src/b.js b/src/b.js',
      '--- a/src/b.js',
      '+++ b/src/b.js',
      '@@ -1,1 +1,2 @@',
      ' export const b = 1;',
      '+export const humanLine = 2;',
    ].join('\n');

    const split = splitPatchByFile(patch);
    assert.equal(split.length, 2);
    assert.equal(split[0].filePath, 'src/a.js');
    assert.equal(split[1].filePath, 'src/b.js');

    tracker.recordEdit({
      filePath: path.join(workspaceDir, 'a.js'),
      commitSha: 'deadbeef01',
      author: 'agent',
      beforeText: 'const x = 1;\n',
      afterText: 'const x = 1;\nconst ai1 = 2;\nconst ai2 = 3;\n',
    });
    tracker.recordEdit({
      filePath: path.join(workspaceDir, 'b.js'),
      commitSha: 'deadbeef02',
      author: 'human',
      beforeText: 'export const b = 1;\n',
      afterText: 'export const b = 1;\nexport const humanLine = 2;\n',
    });

    const summary = tracker.summary();
    assert.ok(summary.agentLines >= 2);
    assert.ok(summary.humanLines >= 1);
    assert.ok(summary.files >= 2);
  } finally {
    await ctx.cleanup();
  }
});

test('RUB-DEVIN-02: AgentRuntime tool calls, compaction epoch, /btw side-chat, and SandboxRuntime containment', async () => {
  let step = 0;
  const padding = 'x'.repeat(280);
  const ctx = await createTestAgency({
    scriptedHandler: (req) => {
      const sys = String(req.system || '');
      const last = String(req.messages?.[req.messages.length - 1]?.content || '');
      if (last.includes('[BTW Side Question]')) {
        return 'Ephemeral BTW answer: no state modified.';
      }
      if (/summarize the conversation|compaction|condense/i.test(sys) || /summarize.*earlier|compact/i.test(last)) {
        return 'Compacted summary: earlier tool turns verified.';
      }
      step++;
      if (step <= 3) {
        return JSON.stringify({
          thought: `Tool step ${step} ${padding}`,
          tool: 'clock',
          args: {},
        });
      }
      return JSON.stringify({
        thought: 'All tool steps completed',
        final: 'Done after compaction and tool use.',
        confidence: 0.94,
      });
    },
  });

  try {
    const { agency, workspaceDir } = ctx;

    // Force small contextTokens budget so >6 messages triggers compaction during the multi-step run
    const origCtxTokens = agency.cfg.limits.contextTokens;
    agency.cfg.limits.contextTokens = 200;

    const sessionId = 'sess_devin_compact_1';
    const now = new Date().toISOString();
    agency.store.run(
      'INSERT INTO sessions (id, working_directory, backend_type, model, permission_mode, created_at, last_activity_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      sessionId,
      workspaceDir,
      'local',
      'scripted',
      'ask',
      now,
      now,
    );

    const runRes = await agency.runtime.run('tycho', 'Run clock tool repeatedly and summarize', {
      sessionId,
      skillFirst: false,
    });
    agency.cfg.limits.contextTokens = origCtxTokens;

    assert.equal(runRes.final, 'Done after compaction and tool use.');
    assert.ok(runRes.steps.length >= 3, 'expected tool call steps');
    const sessRow = agency.store.get('SELECT current_epoch FROM sessions WHERE id = ?', sessionId);
    assert.ok((runRes.compactionEpoch ?? 0) >= 1 || (sessRow?.current_epoch ?? 0) >= 1, 'compaction_epoch must advance');

    // Verify /btw does not append to session_messages
    const countBefore = agency.store.get('SELECT COUNT(*) AS n FROM session_messages WHERE session_id = ?', sessionId).n;
    const btwRes = await agency.runtime.btw(sessionId, 'What port is the preview proxy using?');
    assert.equal(btwRes.ephemeral, true);
    assert.match(btwRes.answer, /BTW/i);
    const countAfter = agency.store.get('SELECT COUNT(*) AS n FROM session_messages WHERE session_id = ?', sessionId).n;
    assert.equal(countAfter, countBefore, '/btw must not mutate persisted session_messages');

    // SandboxRuntime containment + proxy allow/deny + SOCKS5 CONNECT filter + isolated JS
    const sandbox = agency.sandbox || new SandboxRuntime({ workspaceDir });
    sandbox.addWorkspaceDirectory(workspaceDir);

    const inside = sandbox.resolvePath(path.join(workspaceDir, 'sub', 'file.txt'));
    assert.ok(inside.startsWith(path.resolve(workspaceDir)));
    assert.throws(() => sandbox.resolvePath(path.join(workspaceDir, '..', '..', 'outside.txt')), /outside|escap|workspace|deny|forbidden/i);

    assert.equal(isPrivateIp('127.0.0.1'), true);
    assert.equal(isPrivateIp('10.0.0.5'), true);
    assert.equal(isPrivateIp('169.254.169.254'), true);

    assert.equal((await sandbox.checkNetwork('http://127.0.0.1/', { allowLoopback: false })).allow, false);
    assert.equal((await sandbox.checkNetwork('http://127.0.0.1/', { allowLoopback: true })).allow, true);
    assert.equal((await sandbox.checkNetwork('http://169.254.169.254/')).allow, false);
    assert.equal((await sandbox.evaluateProxyTarget('169.254.169.254', 8080)).allow, false);
    assert.equal((await sandbox.evaluateProxyTarget('127.0.0.1', 8080, { allowLoopback: false })).allow, false);
    assert.equal((await sandbox.evaluateProxyTarget('localhost', 8080, { allowLoopback: true })).allow, true);

    // Build SOCKS5 CONNECT packet (ATYP=0x03 domain & ATYP=0x01 IPv4)
    const buildSocks5Domain = (host, port) => {
      const h = Buffer.from(host, 'utf8');
      const buf = Buffer.alloc(7 + h.length);
      buf[0] = 0x05; buf[1] = 0x01; buf[2] = 0x00; buf[3] = 0x03; buf[4] = h.length;
      h.copy(buf, 5);
      buf.writeUInt16BE(port, 5 + h.length);
      return buf;
    };
    const deniedPkt = await sandbox.checkSocks5ConnectPacket(buildSocks5Domain('169.254.169.254', 80));
    assert.equal(deniedPkt.allow, false);
    const allowedPkt = await sandbox.checkSocks5ConnectPacket(buildSocks5Domain('localhost', 8080));
    assert.equal(allowedPkt.allow, true);

    const jsRes = await sandbox.runJs('console.log(6 * 7);');
    assert.equal(jsRes.exitCode, 0);
    assert.equal(jsRes.stdout.trim(), '42');
  } finally {
    await ctx.cleanup();
  }
});

test('RUB-DEVIN-03: AcpServer / AcpClient JSON-RPC 2.0, cognition.ai/* extensions, and forkFromStep on message_nodes', async () => {
  const ctx = await createTestAgency({
    scriptedHandler: () => JSON.stringify({
      thought: 'ACP turn complete',
      final: 'ACP reply ready',
      confidence: 0.9,
    }),
  });
  try {
    const { agency, workspaceDir } = ctx;
    const server = new AcpServer({
      store: agency.store,
      runtime: agency.runtime,
      ledger: agency.ledger,
    });
    const client = new AcpClient(server);

    const init = await client.request('initialize', { protocolVersion: 2 });
    assert.equal(init.protocolVersion, 2);
    assert.ok(COGNITION_CAPABILITIES);
    assert.ok(init.capabilities);

    const sess = await client.request('session/new', {
      workingDirectory: workspaceDir,
      location: 'local://workspace',
    });
    assert.ok(sess.sessionId);

    const prompt1 = await client.request('session/prompt', {
      sessionId: sess.sessionId,
      prompt: 'First prompt step',
      agentId: 'lumen',
    });
    assert.ok(prompt1.nodeId);

    const prompt2 = await client.request('session/prompt', {
      sessionId: sess.sessionId,
      prompt: 'Second prompt step',
      agentId: 'lumen',
    });
    assert.ok(prompt2.nodeId);

    const nodes = agency.store.all(
      'SELECT * FROM message_nodes WHERE session_id = ? ORDER BY created_at ASC',
      sess.sessionId,
    );
    assert.ok(nodes.length >= 4, 'session/prompt must persist user+assistant message_nodes');

    // Fork from first prompt step
    const forked = await client.request('cognition.ai/revert/forkFromStep', {
      sessionId: sess.sessionId,
      nodeId: prompt1.userNodeId,
      prompt: 'Alternative branch prompt',
    });
    assert.equal(forked.forkedFrom, prompt1.userNodeId);
    assert.ok(forked.newNodeId);

    // Foreground subagent invocation
    const fg = await client.request('cognition.ai/subagent/foreground', {
      sessionId: sess.sessionId,
      agentId: 'tycho',
      prompt: 'Compute 2 + 2',
    });
    assert.equal(fg.status, 'completed');
    assert.ok(fg.output);
  } finally {
    await ctx.cleanup();
  }
});

test('RUB-DEVIN-04: ConfigImporters multi-IDE, Orca SOUL.md profiles, all 13 skills YAML, BrowserPreviewProxy + BrowserCdp', async () => {
  const ctx = await createTestAgency();
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body><h1>Preview OK</h1><button id="go">Go</button></body></html>');
  });
  let proxy = null;

  try {
    const { agency, workspaceDir } = ctx;

    // 1. ConfigImporters multi-IDE import + space move export/import
    const ideDir = path.join(workspaceDir, 'ide-fixture');
    fs.mkdirSync(path.join(ideDir, '.cursor', 'rules'), { recursive: true });
    fs.writeFileSync(path.join(ideDir, '.cursorrules'), 'Always write deterministic tests.', 'utf8');
    fs.writeFileSync(path.join(ideDir, '.windsurfrules'), 'Prefer small modules.', 'utf8');
    fs.writeFileSync(path.join(ideDir, 'CLAUDE.md'), '# Project Rules\nNo external calls in tests.', 'utf8');

    const importers = new ConfigImporters({ store: agency.store, registry: agency.agents, ledger: agency.ledger });
    assert.ok(SUPPORTED_IMPORTERS.length >= 4);
    const imported = importers.importWorkspace(ideDir);
    assert.ok(Array.isArray(imported.detected) && imported.detected.length >= 2, 'must detect >= 2 IDE rule files');
    assert.ok(Array.isArray(imported.rules) && imported.rules.length >= 2, 'must extract >= 2 imported rules');
    assert.ok(Array.isArray(imported.agents), 'must return agents list');

    const moved = importers.exportSpaceMove({ spaceId: 'test-space' });
    assert.equal(moved.format, 'uas-space-move/1');
    const reimported = importers.importSpaceMove(moved, { prefix: 'mv' });
    assert.equal(reimported.spaceId, 'test-space');

    // 2. BotProfiles Orca SOUL.md + MEMORY.md + syncToRegistry
    const profiles = new BotProfiles({ workspaceDir, homeDir: ctx.home, registry: agency.agents });
    profiles.writeProfile('custom-scout', {
      soul: '# Custom Scout\nVerify claims carefully.',
      memory: '- Prefers primary evidence.',
      config: { role: 'research', model: 'llama3.1:8b' },
    });
    const readBack = profiles.readProfile('custom-scout');
    assert.match(readBack.soul, /Custom Scout/);
    assert.ok(profiles.listProfiles().some((p) => p.bot?.id === 'custom-scout' || p.bot?.name === 'custom-scout'));
    const synced = profiles.syncToRegistry();
    assert.ok(synced.length >= 1);
    assert.ok(agency.agents.get(synced[0].id));

    // 3. Validate all 13 skills/devin-sessions/*.md YAML frontmatter
    const devinSkillsDir = path.join(ROOT, 'skills', 'devin-sessions');
    const skillFiles = fs.readdirSync(devinSkillsDir).filter((f) => f.endsWith('.md')).sort();
    assert.equal(skillFiles.length, 13, `expected 13 devin-sessions skills, got ${skillFiles.length}`);
    for (const file of skillFiles) {
      const raw = fs.readFileSync(path.join(devinSkillsDir, file), 'utf8');
      const parsed = parseSkillFrontmatter(raw);
      assert.ok(parsed.frontmatter?.name, `${file} missing YAML frontmatter name`);
      assert.ok(parsed.body && parsed.body.trim().length > 20, `${file} body unexpectedly empty`);
    }

    // 4. BrowserPreviewProxy + BrowserCdp snapshot refs
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamPort = upstream.address().port;

    proxy = new BrowserPreviewProxy({ sandbox: null });
    const reg = await proxy.registerTarget(`http://127.0.0.1:${upstreamPort}`);
    assert.ok(reg.id);
    assert.ok(reg.previewUrl);
    const proxyRes = await fetch(reg.previewUrl);
    assert.equal(proxyRes.status, 200);
    const proxyHtml = await proxyRes.text();
    assert.match(proxyHtml, /Preview OK/);

    const cdp = new BrowserCdp({ cfg: agency.cfg, sandbox: null, ledger: agency.ledger });
    const tab = await cdp.open({ url: `http://127.0.0.1:${upstreamPort}/` });
    assert.ok(tab.id || tab.tabId);
    const tabId = tab.id || tab.tabId;
    const snap = await cdp.snapshot(tabId);
    assert.ok(Array.isArray(snap.refs) && snap.refs.length >= 1, 'snapshot must return element refs');
    const buttonRef = snap.refs.find((r) => r.tag === 'button')?.ref || snap.refs[0].ref;
    const clicked = await cdp.click(tabId, buttonRef);
    assert.equal(clicked.ok, true);
    const extracted = await cdp.extract(tabId);
    assert.match(String(extracted.text || extracted.html || JSON.stringify(extracted)), /Preview OK/);
    await cdp.closeTab(tabId);
  } finally {
    await proxy?.close?.();
    await new Promise((resolve) => upstream.close(resolve));
    await ctx.cleanup();
  }
});
