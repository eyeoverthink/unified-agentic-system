import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  ROOT,
  createTestAgency,
  startTestServer,
  httpRequest,
  makeTempWorkspace,
  runCli,
} from './helpers.js';
import { issueReceipt } from '../src/core/receipt.js';
import { verifyReceipt } from '../src/core/receipt-verify.js';
import { nextCronRun, parseCronSpec } from '../src/automation/scheduler.js';
import { crc32 } from '../src/pocket/engine.js';
import { renderPocketHtml } from '../src/pocket/kits.js';
import { induce, applySpec, novelWording, compileSpec } from '../src/evolve/binder-induction.js';
import { createMcpAppMessageHandler } from '../web/components/mcp-app-host.js';
import { renderScottOs } from '../web/components/scott-os.js';
import { renderSwarmBoard } from '../web/components/swarm-board.js';
import { renderPocketStudio } from '../web/components/pocket-studio.js';
import { renderCrmMail } from '../web/components/crm-mail.js';

function makeMockContainer() {
  const nodes = new Map();
  return {
    innerHTML: '',
    querySelector: (sel) => (sel.startsWith('#') ? nodes.get(sel.slice(1)) || null : null),
    querySelectorAll: () => [],
    _nodes: nodes,
  };
}

function parseAndVerifyStoredZip(buf) {
  assert.ok(Buffer.isBuffer(buf) && buf.length >= 22, 'buffer must be at least 22 bytes');
  // Locate End of Central Directory (0x06054b50)
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, 'EOCD signature 0x06054b50 not found');
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  assert.equal(cdOffset + cdSize, eocdOffset, 'central directory size/offset must align with EOCD');

  const files = new Map();
  let ptr = cdOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    assert.equal(buf.readUInt32LE(ptr), 0x02014b50, `CDH[${idx}] signature mismatch`);
    const method = buf.readUInt16LE(ptr + 10);
    assert.equal(method, 0, `CDH[${idx}] expected stored method 0, got ${method}`);
    const cdCrc = buf.readUInt32LE(ptr + 16);
    const compSize = buf.readUInt32LE(ptr + 20);
    const uncompSize = buf.readUInt32LE(ptr + 24);
    assert.equal(compSize, uncompSize, `CDH[${idx}] stored sizes must match`);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localOffset = buf.readUInt32LE(ptr + 42);
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    // Verify Local File Header at localOffset
    assert.equal(buf.readUInt32LE(localOffset), 0x04034b50, `LFH[${name}] signature mismatch`);
    const lfMethod = buf.readUInt16LE(localOffset + 8);
    const lfCrc = buf.readUInt32LE(localOffset + 14);
    const lfCompSize = buf.readUInt32LE(localOffset + 18);
    const lfUncompSize = buf.readUInt32LE(localOffset + 22);
    const lfNameLen = buf.readUInt16LE(localOffset + 26);
    const lfExtraLen = buf.readUInt16LE(localOffset + 28);
    assert.equal(lfMethod, 0);
    assert.equal(lfCrc, cdCrc, `CRC mismatch between LFH and CDH for ${name}`);
    assert.equal(lfCompSize, compSize);
    assert.equal(lfUncompSize, uncompSize);
    const dataStart = localOffset + 30 + lfNameLen + lfExtraLen;
    const data = buf.subarray(dataStart, dataStart + uncompSize);
    assert.equal(crc32(data), cdCrc, `CRC-32 payload verification failed for ${name}`);
    files.set(name, data);
  }
  assert.equal(ptr, cdOffset + cdSize, 'central directory traversal must consume exact cdSize');
  return files;
}

test('CHALLENGER-01: MissionEngine redacted hash coherence for logic_chain and consensus receipts', async () => {
  const SECRET = 'sk-proj-secret1234567890abcdef';
  const ctx = await createTestAgency({
    scriptedHandler: (req) => {
      if (req.json) {
        return JSON.stringify({
          new_logic: [`Use token ${SECRET}`],
          improved_logic: [],
          contradictions: [],
          implementation_steps: ['Verify redacted hash'],
          test_cases: ['Check offline receipt'],
          unsupported_claims: [],
          remaining_dependencies: [],
          votes: [],
        });
      }
      return JSON.stringify({
        thought: 'Completed with secret sample',
        final: `Output includes ${SECRET} inline`,
        confidence: 0.91,
      });
    },
  });

  try {
    const { agency } = ctx;

    // 1. logic_chain mode
    const mLogic = agency.missions.create('Logic chain secret redaction parity', { mode: 'logic_chain' });
    const dLogic = await agency.missions.waitFor(mLogic.id, 15000);
    assert.equal(dLogic.status, 'completed');
    assert.equal(dLogic.result.deliverable.includes(SECRET), false, 'logic_chain deliverable must redact secrets');
    assert.match(dLogic.result.deliverable, /\[REDACTED:api-key\]/);

    const rLogic = issueReceipt(agency, dLogic.id, { includeGoal: true });
    const vLogic = await verifyReceipt(rLogic, { deliverable: dLogic.result.deliverable });
    assert.equal(vLogic.ok, true, `logic_chain receipt failed: ${JSON.stringify(vLogic.checks.filter((c) => !c.ok))}`);

    const vLogicTampered = await verifyReceipt(rLogic, { deliverable: `${dLogic.result.deliverable}\ntampered` });
    assert.equal(vLogicTampered.ok, false);

    // 2. consensus mode
    const mCons = agency.missions.create('Consensus secret redaction parity', { mode: 'consensus' });
    const dCons = await agency.missions.waitFor(mCons.id, 15000);
    assert.equal(dCons.status, 'completed');
    assert.equal(dCons.result.deliverable.includes(SECRET), false, 'consensus deliverable must redact secrets');
    assert.match(dCons.result.deliverable, /\[REDACTED:api-key\]/);

    const rCons = issueReceipt(agency, dCons.id, { includeGoal: true });
    const vCons = await verifyReceipt(rCons, { deliverable: dCons.result.deliverable });
    assert.equal(vCons.ok, true, `consensus receipt failed: ${JSON.stringify(vCons.checks.filter((c) => !c.ok))}`);
  } finally {
    await ctx.cleanup();
  }
});

test('CHALLENGER-02: POST /api/routines/import-sidecar forces enabled:false, rejects wildcard grants, and CRON_TZ DST boundaries', async () => {
  const ctx = await createTestAgency();
  const srv = await startTestServer(ctx.agency);

  try {
    // 1. Valid sidecar import over HTTP forces enabled: false even when enabled: true is passed
    const impRes = await httpRequest(srv.baseUrl, '/api/routines/import-sidecar', {
      method: 'POST',
      token: srv.token,
      body: {
        sidecar: {
          builtin: 'schedule',
          restart_policy: 'always',
          display_name: 'HTTP Sidecar NY',
          enabled: true,
          args: ['CRON_TZ=America/New_York 30 9 * * *', 'agentapi', 'new-conversation', '--', 'Daily NY digest'],
          agent_permissions: {
            access_grants: ['read_file(docs/README.md)'],
          },
        },
      },
    });
    assert.ok(impRes.status === 200 || impRes.status === 201, `expected 200/201, got ${impRes.status}: ${impRes.text}`);
    assert.equal(impRes.json.enabled, false);
    assert.equal(impRes.json.routine.enabled, false);
    assert.equal(impRes.json.routine.tz, 'America/New_York');
    assert.equal(impRes.json.routine.cron, '30 9 * * *');

    // 2. Wildcard access_grants must be rejected
    for (const badGrant of ['command(*)', 'read_file(*)', 'read_file(/)', 'write_file(*)', 'mcp(*)', 'read_url(*)', 'allow(*)']) {
      const badRes = await httpRequest(srv.baseUrl, '/api/routines/import-sidecar', {
        method: 'POST',
        token: srv.token,
        body: {
          sidecar: {
            builtin: 'schedule',
            restart_policy: 'always',
            display_name: `Wildcard ${badGrant}`,
            args: ['CRON_TZ=America/New_York 0 9 * * *', 'agentapi', 'new-conversation', '--', 'Check'],
            agent_permissions: { access_grants: [badGrant] },
          },
        },
      });
      assert.equal(badRes.status, 400, `wildcard grant ${badGrant} must be rejected with 400, got ${badRes.status}`);
    }

    // 3. CRON_TZ=America/New_York UTC conversion & DST boundaries
    const estSpec = parseCronSpec('CRON_TZ=America/New_York 30 9 * * *');
    assert.equal(nextCronRun(estSpec, new Date('2026-01-15T14:00:00Z')).toISOString(), '2026-01-15T14:30:00.000Z'); // EST UTC-5
    assert.equal(nextCronRun(estSpec, new Date('2026-06-01T12:00:00Z')).toISOString(), '2026-06-01T13:30:00.000Z'); // EDT UTC-4

    // Nonexistent 02:30 on US spring-forward day (2026-03-08) skips to next day 02:30 EDT (06:30Z)
    const springSkipped = nextCronRun('CRON_TZ=America/New_York 30 2 * * *', new Date('2026-03-08T06:00:00Z'));
    assert.equal(springSkipped.toISOString(), '2026-03-09T06:30:00.000Z');

    // Fall-back day (2026-11-01): 01:30 EDT occurs at 05:30Z
    const fallBack = nextCronRun('CRON_TZ=America/New_York 30 1 * * *', new Date('2026-11-01T04:00:00Z'));
    assert.equal(fallBack.toISOString(), '2026-11-01T05:30:00.000Z');

    // Spring-forward 03:00 EDT boundary: starting from 01:45 EST (06:45Z), 03:00 EDT (07:00Z) exists 15 minutes later!
    const springThreeAm = nextCronRun('CRON_TZ=America/New_York 0 3 * * *', new Date('2026-03-08T06:45:00Z'));
    assert.equal(
      springThreeAm.toISOString(),
      '2026-03-08T07:00:00.000Z',
      'nextCronRun must not skip 03:00 EDT across the 15-minute spring-forward jump',
    );
  } finally {
    await srv.close();
    await ctx.cleanup();
  }
});

test('CHALLENGER-03: MCP Apps hostCapabilities.updateModelContext, app tool execution, and XSS HTML escaping', async () => {
  const ctx = await createTestAgency();
  try {
    const { agency } = ctx;

    // 1. web/components/mcp-app-host.js ui/initialize returns updateModelContext: true even without DOM document global
    const prevDoc = globalThis.document;
    delete globalThis.document;
    const posted = [];
    try {
      const iframe = { contentWindow: { postMessage: (msg, targetOrigin) => posted.push({ msg, targetOrigin }) }, style: {} };
      const handler = createMcpAppMessageHandler({ iframe, api: async () => ({}) });
      await handler({
        source: iframe.contentWindow,
        data: { jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: {} },
      });
    } finally {
      if (prevDoc !== undefined) globalThis.document = prevDoc;
    }
    assert.equal(posted.length, 1);
    assert.equal(posted[0].msg?.result?.hostCapabilities?.updateModelContext, true);

    // 2. McpAppsRegistry tools execute cleanly without TypeError
    const xss = '<script>alert(1)</script>';
    const postRes = await agency.mcpApps.callTool('app_swarm_post', { agent: 'tycho', text: `Board ${xss}` }, { caller: 'app', agency });
    assert.notEqual(postRes.isError, true);
    assert.equal(postRes.structuredContent?.message?.text, `Board ${xss}`);

    const feedRes = await agency.mcpApps.callTool('app_swarm_feed', {}, { caller: 'app', agency });
    assert.notEqual(feedRes.isError, true);
    assert.ok(Array.isArray(feedRes.structuredContent?.posts));

    const snapRes = await agency.mcpApps.callTool('app_swarm_snapshot', {}, { caller: 'app', agency });
    assert.notEqual(snapRes.isError, true);
    assert.ok(Array.isArray(snapRes.structuredContent?.posts));

    const pkRes = await agency.mcpApps.callTool('app_pocket_create', { kit: 'wall', title: `Wall ${xss}` }, { caller: 'app', agency });
    assert.notEqual(pkRes.isError, true);
    assert.equal(pkRes.structuredContent?.title, `Wall ${xss}`);

    // 3. XSS HTML-escaping across rendered fragments
    const scottEl = makeMockContainer();
    renderScottOs(scottEl, { state: { missions: [{ id: 'ms_xss', goal: xss, status: 'completed' }] } });
    assert.equal(scottEl.innerHTML.includes(xss), false, 'Scott OS mission goal must be HTML-escaped');
    assert.ok(scottEl.innerHTML.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

    const boardEl = makeMockContainer();
    renderSwarmBoard(boardEl, { state: { swarmBoard: [{ seq: 1, agent: xss, channel: xss, text: xss }] } });
    assert.equal(boardEl.innerHTML.includes(xss), false, 'Swarm board post/agent/channel must be HTML-escaped');
    assert.ok(boardEl.innerHTML.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

    const pocketHtml = renderPocketHtml({ code: 'xss1', kit: 'wall', title: xss, version: 1, state: {} });
    assert.equal(pocketHtml.includes(xss), false, 'renderPocketHtml title must be HTML-escaped');

    const studioEl = makeMockContainer();
    renderPocketStudio(studioEl, { state: { pocketApps: [{ code: 'xss1', kit: 'wall', title: xss, version: 1, hasPin: false }], madeKits: [] } });
    assert.equal(studioEl.innerHTML.includes(xss), false, 'renderPocketStudio pocket title must be HTML-escaped');

    const crmEl = makeMockContainer();
    renderCrmMail(crmEl, {
      state: {
        channels: { channels: [{ id: 'c1', name: xss, kind: 'internal' }], adapters: [] },
        crmCustomers: [{ name: xss, status: 'active', ltv_cents: 100 }],
        crmProposals: [],
        emails: [{ subject: xss, sender: xss, recipient: xss, status: 'sent' }],
      },
    });
    assert.equal(crmEl.innerHTML.includes(xss), false, 'renderCrmMail fields must be HTML-escaped');
  } finally {
    await ctx.cleanup();
  }
});

test('CHALLENGER-04: GET /api/channels -> renderCrmMail coherence and pocket-studio starter code passes MadeKits.check/dryRun', async () => {
  const ctx = await createTestAgency();
  const srv = await startTestServer(ctx.agency);

  try {
    const { agency } = ctx;
    agency.channels.createChannel({ id: 'ops-chan', kind: 'internal', name: 'Ops Channel' });

    const chRes = await httpRequest(srv.baseUrl, '/api/channels', { token: srv.token });
    assert.equal(chRes.status, 200);
    assert.equal(Array.isArray(chRes.json), false, 'GET /api/channels returns { channels, adapters } object');
    assert.ok(Array.isArray(chRes.json.channels));

    const crmEl = makeMockContainer();
    renderCrmMail(crmEl, {
      state: {
        channels: chRes.json,
        crmCustomers: [],
        crmProposals: [],
        emails: [],
      },
      api: async () => ({}),
    });
    assert.match(crmEl.innerHTML, /Ops Channel/);

    // Extract starter placeholder code from web/components/pocket-studio.js
    const studioSrc = fs.readFileSync(path.join(ROOT, 'web', 'components', 'pocket-studio.js'), 'utf8');
    const placeholderMatch = studioSrc.match(/id="made-code"[^>]*placeholder="([^"]+)"/);
    assert.ok(placeholderMatch, 'pocket-studio.js must define made-code placeholder');
    const starterCode = placeholderMatch[1];

    const chk = agency.madeKits.check(starterCode);
    assert.equal(chk.ok, true, `MadeKits.check failed on pocket-studio starter code: ${JSON.stringify(chk)}`);
    const dry = await agency.madeKits.dryRun(starterCode, { state: { count: 3 }, action: { type: 'ping' } });
    assert.equal(dry.ok, true, `MadeKits.dryRun failed: ${JSON.stringify(dry)}`);
    assert.deepEqual(dry.result.state, { count: 3 });
  } finally {
    await srv.close();
    await ctx.cleanup();
  }
});

test('CHALLENGER-05: skill-crystallizer $1,200 & "tax after % #2" refusal, compileSpec 0-call execution, and PKZIP wall.zip integrity', async () => {
  const ctx = await createTestAgency();
  const srv = await startTestServer(ctx.agency);

  try {
    const { agency } = ctx;

    // 1. skill-crystallizer boundary checks
    const skill = {
      name: 'discount_calc',
      params: { properties: { price: { type: 'number' }, pct: { type: 'number' } } },
    };
    const pos = [
      { task: '$100 is 20% off plus 5% fee', input: { price: 100, pct: 20 } },
      { task: '$80 is 15% off plus 5% fee', input: { price: 80, pct: 15 } },
      { task: '$200 is 25% off plus 5% fee', input: { price: 200, pct: 25 } },
    ];
    const neg = [{ task: '$50 is 10% off plus 5% tax' }];
    const { spec } = induce(pos, neg, skill);
    assert.ok(spec);

    // Comma-separated currency splits into 3 tokens -> shape mismatch -> refused
    assert.equal(applySpec(spec, '$1,200 is 20% off plus 5% fee'), null);

    // Novel wording check detects 'tax after % #2'
    const novel = novelWording(pos, '$50 is 10% off plus 5% tax');
    assert.ok(novel.includes('tax after % #2'), `expected 'tax after % #2' in ${JSON.stringify(novel)}`);
    assert.equal(applySpec(spec, '$50 is 10% off plus 5% tax'), null);

    // compileSpec standalone JS executes with 0 model calls
    const compiledSrc = compileSpec(spec);
    const bindFn = new Function(`${compiledSrc}; return bind;`)();
    assert.deepEqual(bindFn('$150 is 30% off plus 5% fee'), { price: 150, pct: 30 });
    assert.equal(bindFn('$1,200 is 20% off plus 5% fee'), null);
    assert.equal(bindFn('$50 is 10% off plus 5% tax'), null);

    // 2. PocketEngine /api/pocket/:code/wall.zip full PKZIP + CRC-32 verification
    const wall = agency.pocketKits.create('wall', { title: 'Challenger Wall' });
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
    agency.pocketKits.act(wall.code, {
      type: 'add_photo',
      author: 'alice',
      caption: 'Artifact 1',
      mime: 'image/png',
      dataBase64: pngBytes.toString('base64'),
    }, 'alice');
    agency.pocketKits.act(wall.code, {
      type: 'add_item',
      author: 'bob',
      text: 'Note 2',
    }, 'bob');

    const zipRes = await fetch(`${srv.baseUrl}/api/pocket/${wall.code}/wall.zip`, {
      headers: { authorization: `Bearer ${srv.token}` },
    });
    assert.equal(zipRes.status, 200);
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    const entries = parseAndVerifyStoredZip(zipBuf);
    assert.equal(entries.size, 3);
    assert.ok(entries.has('manifest.json'));
    const manifest = JSON.parse(entries.get('manifest.json').toString('utf8'));
    assert.equal(manifest.code, wall.code);
    assert.equal(manifest.count, 2);
    assert.deepEqual(entries.get(manifest.items[0].file), pngBytes);
  } finally {
    await srv.close();
    await ctx.cleanup();
  }
});

test('CHALLENGER-06: CLI status/doctor/selftest/receipt, verify-receipt tampered rejection, and routine import-sidecar CLI', async () => {
  const ctx = await createTestAgency({
    scriptedHandler: (req) => {
      if (req.role === 'plan') {
        return JSON.stringify({
          summary: 'Receipt CLI plan',
          tasks: [{ id: 't1', title: 'Answer', agent: 'lumen', instructions: 'Reply', deps: [] }],
        });
      }
      if (req.role === 'critic') {
        return JSON.stringify({ score: 0.95, pass: true, defects: [], fix: '' });
      }
      return JSON.stringify({ thought: 'ok', final: 'CLI receipt payload', confidence: 0.95 });
    },
  });
  const tmp = makeTempWorkspace('uas-challenger-cli-');

  try {
    // 1. status, doctor, selftest
    for (const cmd of ['status', 'doctor', 'selftest']) {
      const res = await runCli('bin/uas.js', [cmd, '--home', tmp.home]);
      assert.equal(res.exitCode, 0, `uas ${cmd} failed (${res.exitCode}): ${res.stderr}`);
    }

    // 2. Mission -> uas receipt -> verify-receipt (valid=0, tampered deliverable!=0, tampered receipt!=0)
    const ms = ctx.agency.missions.create('CLI Receipt Verification', { securityReview: false, maxTasks: 1 });
    const done = await ctx.agency.missions.waitFor(ms.id, 15000);
    assert.equal(done.status, 'completed');
    await ctx.agency.shutdown(); // release SQLite lock so CLI subprocess can read the same home

    const receiptFile = path.join(ctx.workspaceDir, 'cli-receipt.json');
    const delivFile = path.join(ctx.workspaceDir, 'cli-deliverable.txt');
    const badDelivFile = path.join(ctx.workspaceDir, 'cli-deliverable-tampered.txt');
    const badReceiptFile = path.join(ctx.workspaceDir, 'cli-receipt-tampered.json');
    fs.writeFileSync(delivFile, String(done.result.deliverable), 'utf8');
    fs.writeFileSync(badDelivFile, `${done.result.deliverable}\nTAMPERED`, 'utf8');

    const recCli = await runCli('bin/uas.js', ['receipt', done.id, receiptFile, '--home', ctx.home]);
    assert.equal(recCli.exitCode, 0, `uas receipt failed: ${recCli.stderr}`);
    assert.ok(fs.existsSync(receiptFile));

    const validVer = await runCli('bin/verify-receipt.js', [receiptFile, delivFile]);
    assert.equal(validVer.exitCode, 0, `verify-receipt valid failed: ${validVer.stdout} ${validVer.stderr}`);

    const badDelivVer = await runCli('bin/verify-receipt.js', [receiptFile, badDelivFile]);
    assert.notEqual(badDelivVer.exitCode, 0, 'verify-receipt must exit non-zero on tampered deliverable');

    const parsedReceipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
    parsedReceipt.statement.size += 1;
    fs.writeFileSync(badReceiptFile, JSON.stringify(parsedReceipt), 'utf8');
    const badRecVer = await runCli('bin/verify-receipt.js', [badReceiptFile, delivFile]);
    assert.notEqual(badRecVer.exitCode, 0, 'verify-receipt must exit non-zero on tampered receipt');

    // 3. uas routine import-sidecar CLI
    const sidecarFile = path.join(tmp.workspaceDir, 'sidecar.json');
    fs.writeFileSync(sidecarFile, JSON.stringify({
      builtin: 'schedule',
      restart_policy: 'always',
      display_name: 'CLI Imported Sidecar',
      enabled: true,
      args: ['CRON_TZ=America/New_York 30 9 * * *', 'agentapi', 'new-conversation', '--', 'CLI check'],
    }), 'utf8');
    const impCli = await runCli('bin/uas.js', ['routine', 'import-sidecar', sidecarFile, '--home', tmp.home]);
    assert.equal(impCli.exitCode, 0, `uas routine import-sidecar failed: ${impCli.stderr}`);
    const impOut = JSON.parse(impCli.stdout.trim());
    assert.equal(impOut.enabled ?? impOut.routine?.enabled, false);
  } finally {
    tmp.cleanup();
    await ctx.cleanup();
  }
});
