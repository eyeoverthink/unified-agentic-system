import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  createTestAgency,
  startTestServer,
  httpRequest,
  makeTempWorkspace,
  runCli,
} from './helpers.js';
import {
  induce,
  leaveOneOut,
  applySpec,
  novelWording,
  compileSpec,
} from '../src/evolve/binder-induction.js';
import { McpEchoServer, McpOAuthMockServer } from '../src/protocols/mcp-test-servers.js';
import { MCP_APPS, McpAppsRegistry, MAX_MCP_APP_BYTES } from '../src/mcp-apps/apps.js';
import { createSdkBridgeInlineScript } from '../src/mcp-apps/sdk-bridge.js';
import { SwarmBoard } from '../src/swarm/board.js';
import { Narrator, VIEW_MAX_BYTES } from '../src/swarm/narrator.js';
import { WorktreeCoordinator } from '../src/swarm/worktree-coordinator.js';
import { kuramotoConsensus } from '../src/orchestrator/kuramoto.js';
import { importSidecar } from '../src/automation/sidecar.js';
import { nextCronRun, parseCronSpec } from '../src/automation/scheduler.js';

test('RUB-CRYSTAL-01: skill-crystallizer induce/LOO/applySpec/novelWording/compileSpec (0-model-call routing & refusal on "tax after % #2") + Show-Once SkillFoundry', async () => {
  let llmCalls = 0;
  const ctx = await createTestAgency({
    scriptedHandler: () => {
      llmCalls++;
      return JSON.stringify({ thought: 'should not be called', final: 'fallback', confidence: 0.5 });
    },
  });
  try {
    const { agency } = ctx;

    // 1. Binder induction + LOO + compileSpec + refusal on unseen wording ("tax after % #2")
    const skill = {
      name: 'discount-calc',
      params: {
        properties: {
          price: { type: 'number' },
          pct: { type: 'number' },
        },
      },
    };
    const pos = [
      { task: '$100 is 20% off plus 5% fee', input: { price: 100, pct: 20 } },
      { task: '$80 is 15% off plus 5% fee', input: { price: 80, pct: 15 } },
      { task: '$200 is 25% off plus 5% fee', input: { price: 200, pct: 25 } },
    ];
    const neg = [
      { task: '$50 is 10% off plus 5% tax' },
    ];

    const induced = induce(pos, neg, skill);
    assert.ok(induced.spec && induced.spec.shapes.length >= 1);
    const loo = leaveOneOut(pos, neg, skill);
    assert.equal(loo.length, pos.length);
    assert.equal(loo.every((r) => r.ok), true);

    const bound = applySpec(induced.spec, '$50 is 10% off plus 5% fee');
    assert.deepEqual(bound, { price: 50, pct: 10 });

    const compiledSrc = compileSpec(induced.spec);
    assert.equal(typeof compiledSrc, 'string');
    const compiledFn = new Function(`${compiledSrc}; return bind;`)();
    assert.deepEqual(compiledFn('$120 is 30% off plus 5% fee'), { price: 120, pct: 30 });

    // Refuses novel wording with 'tax after % #2'
    const novel = novelWording(pos, '$50 is 10% off plus 5% tax');
    assert.ok(novel.includes('tax after % #2'), `expected 'tax after % #2' in ${JSON.stringify(novel)}`);
    assert.equal(applySpec(induced.spec, '$50 is 10% off plus 5% tax'), null);

    // 2. Admit crystallized skill & route + invoke with 0 model calls
    const pos2 = [
      { task: '$100 is 20% off', input: { price: 100, pct: 20 } },
      { task: '$80 is 15% off', input: { price: 80, pct: 15 } },
      { task: '$200 is 25% off', input: { price: 200, pct: 25 } },
    ];
    const admitted = await agency.crystallizer.admitDirect({
      name: 'discount_exact',
      description: 'Compute percent off discount price',
      params: {
        type: 'object',
        properties: {
          price: { type: 'number' },
          pct: { type: 'number' },
        },
        required: ['price', 'pct'],
      },
      examples: pos2,
      code: 'function main(input) { return String(Math.round(input.price * (1 - input.pct / 100) * 100) / 100); }',
    });
    assert.ok(admitted.name || admitted.admitted);

    const beforeCalls = llmCalls;
    const learned = await agency.crystallizer.learnBinder('discount_exact');
    assert.equal(learned.admitted, true);
    const routed = await agency.crystallizer.route('$200 is 25% off');
    assert.equal(routed?.skill?.name, 'discount_exact');
    assert.deepEqual(routed.input || routed.args, { price: 200, pct: 25 });
    const inv = await agency.crystallizer.invoke('discount_exact', routed.input || routed.args);
    assert.equal(String(inv.output ?? inv.result ?? inv), '150');
    assert.equal(llmCalls, beforeCalls, 'crystallized skill routing+execution must consume 0 model calls');

    // 3. Show-Once SkillFoundry recording & compilation
    const rec = agency.skillFoundry.startRecording({ name: 'clock-check', agentId: 'tycho' });
    assert.ok(rec.id);
    agency.skillFoundry.recordStep(rec.id, { tool: 'clock', args: {}, output: '2026-12-21' });
    const compiledSkill = await agency.skillFoundry.compileRecording(rec.id, {
      skillName: 'recorded-clock-skill',
      description: 'Deterministic clock check',
      admit: true,
    });
    assert.ok(compiledSkill.skill || compiledSkill.name);
  } finally {
    await ctx.cleanup();
  }
});

test('RUB-MCP-01: Streamable HTTP /mcp + stdio McpServer, uas-mcp grant/revoke, 6 ui:// MCP Apps, McpEchoServer & PKCE OAuth mock', async () => {
  const ctx = await createTestAgency();
  const srv = await startTestServer(ctx.agency);
  const echo = new McpEchoServer();
  const oauth = new McpOAuthMockServer();

  try {
    const { agency, home } = ctx;

    // 1. Streamable HTTP POST /mcp initialize + tools/list + resources/list + tools/call
    const initRes = await httpRequest(srv.baseUrl, '/mcp', {
      method: 'POST',
      token: srv.token,
      body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
    });
    assert.equal(initRes.status, 200);
    assert.ok(initRes.json?.result?.serverInfo);

    const toolsRes = await httpRequest(srv.baseUrl, '/mcp', {
      method: 'POST',
      token: srv.token,
      body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    });
    assert.equal(toolsRes.status, 200);
    assert.ok(Array.isArray(toolsRes.json?.result?.tools) && toolsRes.json.result.tools.length >= 6);

    const resList = await httpRequest(srv.baseUrl, '/mcp', {
      method: 'POST',
      token: srv.token,
      body: { jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} },
    });
    assert.equal(resList.status, 200);
    const uiResources = (resList.json?.result?.resources || []).filter((r) => String(r.uri).startsWith('ui://'));
    assert.equal(uiResources.length, 6);

    // 2. Direct stdio JSON-RPC McpServer message handling
    const directInit = await agency.mcpServer.handle({ jsonrpc: '2.0', id: 10, method: 'initialize', params: {} });
    assert.ok(directInit.result?.capabilities);

    // 3. All 6 ui:// MCP Apps + ext-apps SDK bridge + CSP + aux_pane / global / visibility: ["app"]
    assert.equal(MCP_APPS.length, 6);
    const appReg = new McpAppsRegistry();
    const appsResList = appReg.listResources();
    for (const r of appsResList) {
      const uiMeta = r._meta?.ui || {};
      assert.ok(uiMeta.csp, `${r.uri} must specify CSP metadata`);
      const content = appReg.readResource(r.uri);
      const html = content.contents?.[0]?.text || '';
      assert.ok(Buffer.byteLength(html, 'utf8') <= MAX_MCP_APP_BYTES);
      assert.match(html, /ext-apps|ui\/initialize/i);
    }
    const appTools = appReg.listTools();
    const auxSlot = appTools.some((t) => (t._meta?.['com.google.antigravity/ui']?.entrypoints || []).some((e) => e.type === 'aux_pane'));
    const globalSlot = appTools.some((t) => (t._meta?.['com.google.antigravity/ui']?.entrypoints || []).some((e) => e.type === 'global'));
    assert.ok(auxSlot && globalSlot, 'MCP Apps must cover both aux_pane and global slots');
    assert.ok(appTools.some((t) => Array.isArray(t._meta?.ui?.visibility) && t._meta.ui.visibility.includes('app')));
    assert.match(createSdkBridgeInlineScript(), /ui\/initialize/);

    // 4. bin/uas-mcp.js CLI grant/revoke with --budget-usd and --max-concurrent
    const grantCli = await runCli('bin/uas-mcp.js', [
      'grant',
      'ci-runner',
      'tycho',
      '--budget-usd', '2.5',
      '--max-concurrent', '2',
      '--home', home,
    ]);
    assert.equal(grantCli.exitCode, 0, `grant CLI failed: ${grantCli.stderr}`);
    const granted = JSON.parse(grantCli.stdout.trim());
    assert.ok(granted.name === 'ci-runner' && granted.token);
    assert.equal(granted.budgetUsd ?? granted.budget_usd, 2.5);
    assert.equal(granted.maxConcurrent ?? granted.max_concurrent, 2);

    const revokeCli = await runCli('bin/uas-mcp.js', ['revoke', 'ci-runner', '--home', home]);
    assert.equal(revokeCli.exitCode, 0, `revoke CLI failed: ${revokeCli.stderr}`);

    // 5. McpEchoServer + McpOAuthMockServer PKCE
    const echoInfo = await echo.startHttp(0);
    const echoCall = await fetch(echoInfo.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(echoCall.status, 200);
    const echoJson = await echoCall.json();
    assert.ok(Array.isArray(echoJson.result?.tools));

    const oauthInfo = await oauth.start(0);
    assert.ok(oauthInfo.baseUrl);
    const metaRes = await fetch(`${oauthInfo.baseUrl}/.well-known/oauth-authorization-server`);
    assert.equal(metaRes.status, 200);
    const meta = await metaRes.json();
    assert.ok(meta.code_challenge_methods_supported.includes('S256'));
  } finally {
    await echo.close();
    await oauth.close();
    await srv.close();
    await ctx.cleanup();
  }
});

test('RUB-SWARM-01: SwarmBoard @mention/@all + Kuramoto + .uas/worktrees/swarm-* + Narrator 64KB + sidecar + CRON_TZ', async () => {
  const ctx = await createTestAgency();
  const gitTmp = makeTempWorkspace('uas-git-wt-');
  let wtCoord = null;
  try {
    const { agency } = ctx;

    // 1. SwarmBoard @mention / @all routing & dispatch
    const swarmDir = path.join(ctx.home, 'swarm');
    const board = agency.swarm?.board || new SwarmBoard({ dir: swarmDir, store: agency.store, ledger: agency.ledger, bus: agency.bus });
    board.registerMember('tycho', { role: 'reason' });
    board.registerMember('lumen', { role: 'writer' });

    const targetsMention = board.routeTargets({ text: 'Please verify @tycho immediately', agent: 'lumen' });
    assert.ok(targetsMention.delivered.includes('tycho'));
    const targetsAll = board.routeTargets({ text: 'Status check @all', agent: 'tycho' });
    assert.ok(targetsAll.all && targetsAll.delivered.includes('lumen'));

    const posted = board.post({ agent: 'tycho', text: 'Coordinate review @lumen', channel: 'main' });
    const postedSeq = posted.message.seq;
    assert.ok(postedSeq >= 1);

    // 2. Kuramoto phase-coupled consensus converges
    const consensus = kuramotoConsensus([
      [1, 0, 0, 0],
      [0.98, 0.02, 0, 0],
      [0, 0, 1, 0],
    ]);
    assert.ok(consensus.r >= 0);
    assert.ok(consensus.majority.includes(0) && consensus.majority.includes(1));

    // 3. WorktreeCoordinator .uas/worktrees/swarm-* creation & cleanup inside a real temp git repo
    execFileSync('git', ['init'], { cwd: gitTmp.workspaceDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@local.test'], { cwd: gitTmp.workspaceDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: gitTmp.workspaceDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(gitTmp.workspaceDir, 'README.md'), '# test\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: gitTmp.workspaceDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: gitTmp.workspaceDir, stdio: 'ignore' });

    wtCoord = new WorktreeCoordinator({ repoDir: gitTmp.workspaceDir });
    assert.equal(await wtCoord.isGitRepo(), true);
    const wt = await wtCoord.create('alpha');
    assert.ok(wt.path.includes(path.join('.uas', 'worktrees', 'swarm-')), `unexpected worktree path ${wt.path}`);
    assert.equal(fs.existsSync(wt.path), true);
    await wtCoord.cleanupAll();

    // 4. Narrator 64KB limit & citation validation
    assert.equal(VIEW_MAX_BYTES, 64 * 1024);
    const narrator = new Narrator({ dir: swarmDir, board });
    const tooBig = { summary: 'x'.repeat(70000), boardSeq: 1, citations: [1] };
    const validView = narrator.writeView({
      title: 'Swarm Status',
      summary: 'All workers synchronized.',
      citations: [postedSeq],
      boardSeq: postedSeq,
    }, { headSeq: postedSeq });
    assert.ok(validView);

    assert.throws(() => narrator.writeView(tooBig, { headSeq: postedSeq }), /65536|limit|exceed/i);

    // 5. sidecar.json forces enabled: false + agentapi routing + CRON_TZ Intl.DateTimeFormat
    const importedSidecar = importSidecar({
      builtin: 'schedule',
      restart_policy: 'always',
      display_name: 'Sidecar Check',
      enabled: true,
      args: ['CRON_TZ=America/New_York 30 9 * * *', 'agentapi', 'new-conversation', '--', 'Run sidecar review'],
    }, { scheduler: agency.automation.scheduler });
    assert.ok(importedSidecar.routine || importedSidecar.importedCount >= 1 || importedSidecar.id);
    const storedRoutine = agency.automation.scheduler.list().find((r) => r.name === 'Sidecar Check');
    assert.ok(storedRoutine);
    assert.equal(storedRoutine.enabled, false, 'sidecar.json import must force enabled: false');

    const tzSpec = parseCronSpec('CRON_TZ=America/New_York 30 9 * * *');
    assert.equal(tzSpec.tz, 'America/New_York');
    const nextRun = nextCronRun(tzSpec, new Date('2026-06-01T12:00:00Z'));
    assert.equal(nextRun.toISOString(), '2026-06-01T13:30:00.000Z');

    // Verify DST spring-forward boundary (2026-03-08 02:00 EST -> 03:00 EDT = 07:00Z)
    const dstSpec = parseCronSpec('CRON_TZ=America/New_York 0 3 * * *');
    const dstRun = nextCronRun(dstSpec, new Date('2026-03-08T06:45:00Z'));
    assert.equal(dstRun.toISOString(), '2026-03-08T07:00:00.000Z');
  } finally {
    await wtCoord?.shutdown?.();
    gitTmp.cleanup();
    await ctx.cleanup();
  }
});
