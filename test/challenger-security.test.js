// Gate 2 Orthogonal Challenger Shard 1:
// Adversarial Security, Privacy, Sandboxing & Concurrency Probes.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';

import {
  createTestAgency,
  startTestServer,
  httpRequest,
  connectWs,
  ScriptedProvider,
} from './helpers.js';
import { SafetyFloors, paymentFloor } from '../src/guard/safety-floors.js';
import { MembraneLeak } from '../src/guard/membrane.js';
import { AgentDbSandbox, MAX_OPEN_DBS } from '../src/tools/agent-db-sandbox.js';
import { SwarmBoard } from '../src/swarm/board.js';
import { Ledger } from '../src/core/ledger.js';

function startLoopbackServer(handler) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(handler);
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      resolve({
        server: srv,
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((res) => srv.close(() => res())),
      });
    });
  });
}

// ============================================================================
// 1. Privacy & Cloud Isolation (Ollama -cloud tags)
// ============================================================================
test('CHAL-SEC-01: Ollama -cloud model (gpt-oss:120b-cloud) classified remote, refused under private, sealed under sealed', async () => {
  const outboundBodies = [];
  const mockOllama = await startLoopbackServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/api/tags') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        models: [
          { name: 'gpt-oss:120b-cloud', size: 1000, details: { family: 'gpt-oss' } },
        ],
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/chat') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      outboundBodies.push(body);
      const userText = body.messages?.map((m) => m.content).join('\n') || '';
      const phMatch = userText.match(/⟦EMAIL_1⟧/);
      const replyText = phMatch
        ? `Confirmed delivery to ${phMatch[0]}.`
        : 'Plain response without placeholder.';
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.end(JSON.stringify({ message: { content: replyText }, done: true, prompt_eval_count: 10, eval_count: 8 }) + '\n');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  // Case A: Only -cloud model available (no local non-cloud model)
  const ctxNoLocal = await createTestAgency({
    overrides: {
      ollama: { url: mockOllama.baseUrl, timeoutMs: 2000 },
      models: { reason: ['gpt-oss:120b-cloud'], fast: ['gpt-oss:120b-cloud'] },
      membrane: { ner: false },
    },
  });
  try {
    const { agency } = ctxNoLocal;
    await agency.router.refresh();

    assert.equal(
      agency.router.isRemote({ provider: agency.router.ollama, model: 'gpt-oss:120b-cloud' }),
      true,
      'gpt-oss:120b-cloud must be classified as isRemote === true',
    );
    assert.equal(
      agency.router.isRemote({ provider: agency.router.ollama, model: 'llama3.1:8b' }),
      false,
      'local Ollama tag must be classified as isRemote === false',
    );

    // Profile with local Ollama endpoint + -cloud model must also be isRemote === true
    const prof = agency.router.upsertProfile({
      id: 'prof_ollama_cloud',
      driver: 'ollama',
      name: 'Local Ollama Cloud Tag',
      endpoint: mockOllama.baseUrl,
      config: { model: 'gpt-oss:120b-cloud', models: ['gpt-oss:120b-cloud'] },
    });
    assert.equal(
      agency.router.isRemote({ provider: agency.router.profileProviders.get(prof.id), model: 'gpt-oss:120b-cloud', profile: prof }),
      true,
      'Ollama profile serving -cloud tag must still be classified remote',
    );

    // privacy: 'private' MUST refuse -cloud and make zero /api/chat calls
    await assert.rejects(
      () => agency.router.chat({
        model: 'gpt-oss:120b-cloud',
        privacy: 'private',
        messages: [{ role: 'user', content: 'Highly confidential private prompt' }],
      }),
      /private|cloud fallback is strictly forbidden/i,
    );
    assert.equal(outboundBodies.length, 0, 'zero outbound /api/chat calls allowed in private mode');

    // privacy: 'sealed' MUST seal PII before sending to -cloud, unseal reply, and ledger crossing
    const res = await agency.router.chat({
      model: 'gpt-oss:120b-cloud',
      privacy: 'sealed',
      messages: [{ role: 'user', content: 'Send invoice to alice@secret-corp.com with SSN 123-45-6789' }],
    });
    assert.equal(outboundBodies.length, 1, 'sealed call should reach -cloud once');
    const sentStr = JSON.stringify(outboundBodies[0]);
    assert.ok(!sentStr.includes('alice@secret-corp.com'), 'raw email must NEVER reach -cloud endpoint');
    assert.ok(!sentStr.includes('123-45-6789'), 'raw SSN must NEVER reach -cloud endpoint');
    assert.match(sentStr, /⟦EMAIL_1⟧/, 'sealed placeholder must be sent');
    assert.match(res.text, /alice@secret-corp\.com/, 'response placeholder must be unsealed');
    assert.ok(res.sealed && res.sealed.total >= 2);
    const crossings = agency.ledger.list({ limit: 10, kind: 'membrane.crossing' });
    assert.ok(crossings.some((c) => c.data.model === 'gpt-oss:120b-cloud'), 'membrane.crossing must be ledgered');
  } finally {
    await ctxNoLocal.cleanup();
  }

  // Case B: When NER is enabled and no local NER model is available, sealed mode must fail closed
  const bodiesBeforeFailClosed = outboundBodies.length;
  const ctxFailClosed = await createTestAgency({
    overrides: {
      ollama: { url: mockOllama.baseUrl, timeoutMs: 2000 },
      models: { reason: ['gpt-oss:120b-cloud'], fast: ['gpt-oss:120b-cloud'] },
    },
  });
  try {
    await ctxFailClosed.agency.router.refresh();
    await assert.rejects(
      () => ctxFailClosed.agency.router.chat({
        model: 'gpt-oss:120b-cloud',
        privacy: 'sealed',
        messages: [{ role: 'user', content: 'Email bob@example.com' }],
      }),
      /membrane|unavailable|failed/i,
    );
    assert.equal(outboundBodies.length, bodiesBeforeFailClosed, 'fail-closed sealed mode must not leak to -cloud when local NER is unavailable');
  } finally {
    await ctxFailClosed.cleanup();
    await mockOllama.close();
  }
});

// ============================================================================
// 2. PaymentFloor & Approval Writ Integrity + AgentRuntime Floor-Gated Tool
// ============================================================================
test('CHAL-SEC-02: Forged writ rejected, valid single-use Approvals writ succeeds once and rejects replay, AgentRuntime approval flow', async () => {
  const checkoutSite = await startLoopbackServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('Checkout receipt #9912 confirmed');
  });

  const ctx = await createTestAgency({
    scriptedHandler: (req) => {
      const msgs = req.messages || [];
      const hasToolResult = msgs.some((m) => m.role === 'user' && String(m.content).includes('Tool result (webfetch, ok'));
      if (!hasToolResult) {
        return JSON.stringify({
          thought: 'Fetch checkout endpoint',
          tool: 'webfetch',
          args: { url: `${checkoutSite.baseUrl}/checkout` },
        });
      }
      return JSON.stringify({
        thought: 'Got checkout result',
        final: 'Checkout confirmed after approval',
        confidence: 0.95,
      });
    },
  });

  try {
    const { agency } = ctx;

    // 1. Forged { writ: { sig: 'forged' } } MUST be rejected by paymentFloor & SafetyFloors
    const pfForged = paymentFloor({
      url: 'https://checkout.stripe.com/pay',
      label: 'Pay $50',
      writ: { sig: 'forged' },
    });
    assert.equal(pfForged.allow, false, 'paymentFloor must reject forged writ');
    assert.equal(pfForged.requireApproval, true);

    const sf = new SafetyFloors({
      verifyWrit: (writ, action) => agency.approvals.consume(writ, action.tool, action.args),
    });
    const sfForged = sf.evaluate({
      tool: 'openbot_browser_click',
      args: { url: 'https://checkout.stripe.com/pay', label: 'Pay Now' },
      writ: { sig: 'forged' },
    });
    assert.equal(sfForged.allow, false, 'SafetyFloors.evaluate must reject forged writ');

    // 2. Forged writ rejected by BrowserCdp.click and openbot_browser_click tool
    const tab = await agency.browser.open({
      url: 'https://shop.example.test/cart',
      html: '<html><body><button id="pay-btn">Pay Now</button></body></html>',
    });

    await assert.rejects(
      () => agency.browser.click(tab.tabId, 'e1', { writ: { sig: 'forged' } }),
      /Writ rejected|writ signature invalid/i,
    );

    const forgedToolRes = await agency.tools.call(
      'openbot_browser_click',
      { tabId: tab.tabId, ref: 'e1' },
      { agentId: 'lumen', writ: { sig: 'forged' } },
    );
    assert.equal(forgedToolRes.ok, false);
    assert.match(forgedToolRes.output, /Writ rejected|writ signature invalid/i);

    // 3. Unapproved BrowserCdp.click / openbot_browser_click creates pending approval,
    //    valid signed single-use Approvals writ succeeds once and rejects replay
    const pendingClick = await agency.browser.click(tab.tabId, 'e1', { agentId: 'lumen' });
    assert.equal(pendingClick.ok, false);
    assert.equal(pendingClick.pending, true);
    assert.ok(pendingClick.approvalId);

    const decided = agency.approvals.decide(pendingClick.approvalId, true, 'operator');
    assert.equal(decided.status, 'approved');
    assert.ok(decided.writ?.sig);

    // Tampered args with valid writ signature must fail
    await assert.rejects(
      () => agency.browser.click(tab.tabId, 'e2-other', { writ: decided.writ }),
      /Element not found|arguments differ/i,
    );

    // Valid single-use writ succeeds once via openbot_browser_click
    const okClick = await agency.tools.call(
      'openbot_browser_click',
      { tabId: tab.tabId, ref: 'e1' },
      { agentId: 'lumen', writ: decided.writ },
    );
    assert.equal(okClick.ok, true);
    assert.equal(okClick.data.ok, true);

    // Replay of the same writ MUST be rejected
    await assert.rejects(
      () => agency.browser.click(tab.tabId, 'e1', { writ: decided.writ }),
      /already used/i,
    );
    const replayToolRes = await agency.tools.call(
      'openbot_browser_click',
      { tabId: tab.tabId, ref: 'e1' },
      { agentId: 'lumen', writ: decided.writ },
    );
    assert.equal(replayToolRes.ok, false);
    assert.match(replayToolRes.output, /already used/i);

    // 4. AgentRuntime floor-gated tool call triggers approval pending & succeeds once approved
    agency.agents.upsert({
      id: 'floor_probe_agent',
      name: 'FloorProbeAgent',
      role: 'tester',
      prompt: 'Test floor-gated tool approval.',
      tools: ['*'],
    });
    let seenApprovalId = null;
    const onAwaiting = (evt) => {
      seenApprovalId = evt.approvalId;
      const pendingList = agency.approvals.list('pending');
      assert.ok(pendingList.some((p) => p.id === evt.approvalId), 'approval must be pending in DB');
      setTimeout(() => {
        agency.approvals.decide(evt.approvalId, true, 'operator');
      }, 15);
    };
    agency.bus.on('agent.awaiting_approval', onAwaiting);
    try {
      const rtRes = await agency.runtime.run('floor_probe_agent', 'Complete checkout fetch', {
        skillFirst: false,
        approvalTimeoutMs: 5000,
      });
      assert.ok(seenApprovalId, 'AgentRuntime must emit agent.awaiting_approval for floor-gated tool');
      assert.equal(rtRes.status, 'done');
      assert.match(rtRes.final, /Checkout confirmed/);
      assert.ok(rtRes.steps.some((s) => s.tool === 'webfetch' && s.ok === true));
      assert.equal(agency.approvals.get(seenApprovalId).status, 'consumed');
    } finally {
      agency.bus.off('agent.awaiting_approval', onAwaiting);
    }

    // 5. AgentRuntime calling openbot_browser_click on a payment target parks on
    //    agent.awaiting_approval, waits for approvals.decide(id, true), retries with signed writ, and succeeds
    const payTab = await agency.browser.open({
      url: 'https://shop.example.test/checkout-ui',
      html: '<html><body><button id="buy-now">Pay $25</button></body></html>',
    });
    const prevHandler = ctx.scripted.handler;
    ctx.scripted.handler = (req) => {
      const msgs = req.messages || [];
      const hasClickOk = msgs.some((m) => m.role === 'user' && String(m.content).includes('Tool result (openbot_browser_click, ok'));
      if (!hasClickOk) {
        return JSON.stringify({
          thought: 'Click payment button',
          tool: 'openbot_browser_click',
          args: { tabId: payTab.tabId, ref: 'e1' },
        });
      }
      return JSON.stringify({
        thought: 'Payment button clicked after approval',
        final: 'Payment click completed with signed writ',
        confidence: 0.97,
      });
    };
    let clickApprovalId = null;
    const onClickAwaiting = (evt) => {
      clickApprovalId = evt.approvalId;
      const pendingList = agency.approvals.list('pending');
      assert.ok(pendingList.some((p) => p.id === evt.approvalId && p.tool === 'openbot_browser_click'));
      setTimeout(() => {
        agency.approvals.decide(evt.approvalId, true, 'operator');
      }, 15);
    };
    agency.bus.on('agent.awaiting_approval', onClickAwaiting);
    try {
      const clickRtRes = await agency.runtime.run('floor_probe_agent', 'Click Pay $25 button', {
        skillFirst: false,
        approvalTimeoutMs: 5000,
      });
      assert.ok(clickApprovalId, 'AgentRuntime must emit agent.awaiting_approval for openbot_browser_click');
      assert.equal(clickRtRes.status, 'done');
      assert.match(clickRtRes.final, /Payment click completed/);
      assert.ok(clickRtRes.steps.some((s) => s.tool === 'openbot_browser_click' && s.ok === true));
      assert.equal(agency.approvals.get(clickApprovalId).status, 'consumed');
    } finally {
      agency.bus.off('agent.awaiting_approval', onClickAwaiting);
      ctx.scripted.handler = prevHandler;
    }
  } finally {
    await checkoutSite.close();
    await ctx.cleanup();
  }
});

// ============================================================================
// 3. MCP Server Auth, Grant Scope, Cost Clamping & Header Spoofing
// ============================================================================
test('CHAL-SEC-03: MCP Server auth, revoked grant 401, agentIds scope, negative costUsd clamping, x-mcp-caller spoof block', async () => {
  const ctx = await createTestAgency({
    scriptedHandler: () => JSON.stringify({ thought: 'ok', final: 'lumen answered', confidence: 0.9 }),
  });
  const srv = await startTestServer(ctx.agency);

  try {
    const { agency } = ctx;

    // 1. Unauthenticated / invalid token on /mcp returns 401
    const noAuthPost = await httpRequest(srv.baseUrl, '/mcp', {
      method: 'POST',
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    assert.equal(noAuthPost.status, 401);

    const noAuthGet = await httpRequest(srv.baseUrl, '/mcp', { method: 'GET' });
    assert.equal(noAuthGet.status, 401);

    const bogusGrantRes = await httpRequest(srv.baseUrl, '/mcp', {
      method: 'POST',
      token: 'uas_mcp_bogus_invalid_token',
      body: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    });
    assert.equal(bogusGrantRes.status, 401);

    // 2. Create scoped grant (only 'lumen' allowed), verify active, then check scope & cost clamping
    const grant = agency.mcpGrants.createGrant({
      name: 'scoped-lumen-grant',
      agentIds: ['lumen'],
      budgetUsd: 1.0,
      maxConcurrent: 2,
    });
    assert.match(grant.token, /^uas_mcp_/);

    // Disallowed agent call via grant MUST be rejected (-32003)
    const deniedAgent = await httpRequest(srv.baseUrl, '/mcp', {
      method: 'POST',
      token: grant.token,
      body: {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'agency_ask', arguments: { agent: 'tycho', task: 'hi' } },
      },
    });
    assert.equal(deniedAgent.status, 200);
    assert.equal(deniedAgent.json?.result?.isError, true);
    assert.match(deniedAgent.json?.result?.content?.[0]?.text || '', /not permitted by grant|-32003/i);

    // Allowed agent call succeeds
    const allowedAgent = await httpRequest(srv.baseUrl, '/mcp', {
      method: 'POST',
      token: grant.token,
      body: {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'agency_ask', arguments: { agent: 'lumen', task: 'hello lumen' } },
      },
    });
    assert.equal(allowedAgent.status, 200);
    assert.notEqual(allowedAgent.json?.result?.isError, true);

    // 3. Negative args.costUsd: -100 MUST NOT reduce spent_usd in mcp_grants
    const beforeGrant = agency.store.get('SELECT spent_usd FROM mcp_grants WHERE id = ?', grant.id);
    assert.ok(beforeGrant.spent_usd > 0, 'spent_usd should reflect positive server-side cost');

    const negCostCall = await httpRequest(srv.baseUrl, '/mcp', {
      method: 'POST',
      token: grant.token,
      body: {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'agency_agents', arguments: { costUsd: -100 } },
      },
    });
    assert.equal(negCostCall.status, 200);
    const afterGrant = agency.store.get('SELECT spent_usd FROM mcp_grants WHERE id = ?', grant.id);
    assert.ok(
      afterGrant.spent_usd > beforeGrant.spent_usd,
      `spent_usd must increase, not decrease (${beforeGrant.spent_usd} -> ${afterGrant.spent_usd})`,
    );

    // Direct releaseCall(-100) must also clamp to >= 0
    agency.mcpGrants.releaseCall(grant.id, -100);
    const afterDirect = agency.store.get('SELECT spent_usd FROM mcp_grants WHERE id = ?', grant.id);
    assert.equal(afterDirect.spent_usd, afterGrant.spent_usd);

    // 4. Spoofed HTTP header x-mcp-caller: app on /mcp CANNOT see or invoke visibility: ["app"] tools
    const spoofList = await httpRequest(srv.baseUrl, '/mcp', {
      method: 'POST',
      token: srv.token,
      headers: { 'x-mcp-caller': 'app' },
      body: { jsonrpc: '2.0', id: 6, method: 'tools/list' },
    });
    assert.equal(spoofList.status, 200);
    const listedNames = (spoofList.json?.result?.tools || []).map((t) => t.name);
    assert.ok(!listedNames.includes('app_swarm_post'), 'app_swarm_post must not be listed for spoofed x-mcp-caller');
    assert.ok(!listedNames.includes('app_pocket_create'), 'app_pocket_create must not be listed for spoofed x-mcp-caller');

    const spoofSwarm = await httpRequest(srv.baseUrl, '/mcp', {
      method: 'POST',
      token: srv.token,
      headers: { 'x-mcp-caller': 'app' },
      body: {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'app_swarm_post', arguments: { agent: 'attacker', text: 'spoofed post' } },
      },
    });
    assert.equal(spoofSwarm.status, 200);
    assert.equal(spoofSwarm.json?.result?.isError, true);
    assert.match(spoofSwarm.json?.result?.content?.[0]?.text || '', /restricted to visibility/i);
    assert.equal(agency.swarm.board.readMessages().length, 0, 'spoofed app_swarm_post must not write to board');

    const spoofPocket = await httpRequest(srv.baseUrl, '/mcp', {
      method: 'POST',
      token: srv.token,
      headers: { 'x-mcp-caller': 'app' },
      body: {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'app_pocket_create', arguments: { kit: 'quizmaster', code: 'spoof1', title: 'Spoofed' } },
      },
    });
    assert.equal(spoofPocket.status, 200);
    assert.equal(spoofPocket.json?.result?.isError, true);
    assert.equal(agency.pocket.getApp('spoof1'), null, 'spoofed app_pocket_create must not create pocket app');

    // 5. Revoked grant token MUST return 401
    assert.equal(agency.mcpGrants.revokeGrant(grant.id), true);
    const revokedRes = await httpRequest(srv.baseUrl, '/mcp', {
      method: 'POST',
      token: grant.token,
      body: { jsonrpc: '2.0', id: 9, method: 'tools/list' },
    });
    assert.equal(revokedRes.status, 401);
  } finally {
    await srv.close();
    await ctx.cleanup();
  }
});

// ============================================================================
// 4. Pocket & Sites Auth / Traversal
// ============================================================================
test('CHAL-SEC-04: Pocket HTTP/WS rejects invalid bearer, bogus guestToken, wrong PIN; Sites traversal returns 404/400 without 500 or escape', async () => {
  const ctx = await createTestAgency();
  const srv = await startTestServer(ctx.agency);

  try {
    const { agency } = ctx;

    // Create PIN-protected and non-PIN pocket apps
    agency.pocket.createApp({ code: 'pinapp1', kit: 'quizmaster', title: 'PIN Protected', pin: '7391' });
    agency.pocket.createApp({ code: 'openapp1', kit: 'split', title: 'No PIN App' });
    const validGuest = agency.pocket.mintGuestToken('pinapp1', 'guest-1');

    // HTTP Pocket auth checks
    assert.equal((await httpRequest(srv.baseUrl, '/api/pocket/pinapp1')).status, 401);
    assert.equal((await httpRequest(srv.baseUrl, '/api/pocket/pinapp1', { token: 'invalid' })).status, 401);
    assert.equal((await httpRequest(srv.baseUrl, '/api/pocket/openapp1', { token: 'invalid' })).status, 401);
    assert.equal((await httpRequest(srv.baseUrl, '/api/pocket/pinapp1?guestToken=bogus')).status, 401);
    assert.equal((await httpRequest(srv.baseUrl, '/api/pocket/openapp1?guestToken=bogus')).status, 401);
    assert.equal((await httpRequest(srv.baseUrl, '/api/pocket/pinapp1?pin=0000')).status, 401);

    // Valid HTTP access controls
    assert.equal((await httpRequest(srv.baseUrl, '/api/pocket/pinapp1?pin=7391')).status, 200);
    assert.equal((await httpRequest(srv.baseUrl, `/api/pocket/pinapp1?guestToken=${encodeURIComponent(validGuest)}`)).status, 200);
    assert.equal((await httpRequest(srv.baseUrl, '/api/pocket/pinapp1', { token: srv.token })).status, 200);

    // WS /api/pocket/:code/ws auth rejections
    await assert.rejects(
      () => connectWs(`${srv.wsBaseUrl}/api/pocket/pinapp1/ws`),
      /401|upgrade failed/i,
    );
    await assert.rejects(
      () => connectWs(`${srv.wsBaseUrl}/api/pocket/pinapp1/ws`, { headers: { Authorization: 'Bearer invalid' } }),
      /401|upgrade failed/i,
    );
    await assert.rejects(
      () => connectWs(`${srv.wsBaseUrl}/api/pocket/pinapp1/ws?guestToken=bogus`),
      /401|upgrade failed/i,
    );
    await assert.rejects(
      () => connectWs(`${srv.wsBaseUrl}/api/pocket/pinapp1/ws?pin=0000`),
      /401|upgrade failed/i,
    );
    // Valid WS access succeeds cleanly
    const wsOk = await connectWs(`${srv.wsBaseUrl}/api/pocket/pinapp1/ws?pin=7391`);
    const firstMsg = await wsOk.waitForMessage();
    assert.equal(firstMsg.json?.type, 'pocket.state');
    await wsOk.close();

    // Sites missing site & traversal probes
    agency.sites.publish({
      slug: 'demo-site',
      files: [{ path: 'index.html', content: '<h1>Demo</h1>' }],
    });

    const missingRoot = await httpRequest(srv.baseUrl, '/sites/does-not-exist');
    assert.equal(missingRoot.status, 404);

    const missingSub = await httpRequest(srv.baseUrl, '/sites/does-not-exist/index.html');
    assert.equal(missingSub.status, 404);

    const missingDoubleEncoded = await httpRequest(srv.baseUrl, '/sites/does-not-exist/%252e%252e/%252e%252e/etc/passwd');
    assert.equal(missingDoubleEncoded.status, 404);

    const mixedTrav = await httpRequest(srv.baseUrl, '/sites/demo-site/..%2f..%2fetc/passwd');
    assert.ok([400, 404].includes(mixedTrav.status), `expected 400 or 404, got ${mixedTrav.status}`);
    assert.notEqual(mixedTrav.status, 500);
    assert.ok(!mixedTrav.text.includes('root:x:'));

    // Raw socket unnormalized path probes (bypassing WHATWG fetch URL normalization)
    const rawGet = (reqPath) => new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: srv.port }, () => {
        sock.write(`GET ${reqPath} HTTP/1.1\r\nHost: 127.0.0.1:${srv.port}\r\nConnection: close\r\n\r\n`);
      });
      let buf = '';
      sock.on('data', (c) => { buf += c.toString('utf8'); });
      sock.on('end', () => resolve(buf));
      sock.on('error', reject);
    });

    const rawMissingTrav = await rawGet('/sites/does-not-exist/%2e%2e/etc/passwd');
    assert.match(rawMissingTrav, /^HTTP\/1\.1 404 /);
    assert.ok(!rawMissingTrav.includes('root:x:'));

    const rawSiteTrav = await rawGet('/sites/demo-site/%2e%2e/etc/passwd');
    assert.match(rawSiteTrav, /^HTTP\/1\.1 404 /);
    assert.ok(!rawSiteTrav.includes('root:x:'));

    const rawSiteDoubleTrav = await rawGet('/sites/demo-site/%2e%2e/%2e%2e/etc/passwd');
    assert.match(rawSiteDoubleTrav, /^HTTP\/1\.1 404 /);
    assert.ok(!rawSiteDoubleTrav.includes('root:x:'));

    const rawDotsResp = await rawGet('/sites/demo-site/../../etc/passwd');
    assert.match(rawDotsResp, /^HTTP\/1\.1 404 /, `raw traversal must return 404 (not 200 SPA fallback), got: ${rawDotsResp.split('\r\n')[0]}`);
    assert.ok(!rawDotsResp.includes('root:x:'), 'raw traversal must never leak /etc/passwd');
    assert.throws(() => agency.sites.resolveFile('demo-site', '../../etc/passwd'), /Invalid site file path/i);
  } finally {
    await srv.close();
    await ctx.cleanup();
  }
});

// ============================================================================
// 5. AgentDbSandbox & SSRF Redirects
// ============================================================================
test('CHAL-SEC-05: AgentDbSandbox blocks ATTACH/load_extension/readfile/TEMP TRIGGER/9th DB; BrowserCdp blocks 302 SSRF redirect', async () => {
  const ssrfServer = await startLoopbackServer((req, res) => {
    if (req.url === '/redirect-meta') {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data' });
      res.end();
      return;
    }
    if (req.url === '/redirect-file') {
      res.writeHead(302, { Location: 'file:///etc/passwd' });
      res.end();
      return;
    }
    if (req.url === '/redirect-ok') {
      res.writeHead(302, { Location: '/final-page' });
      res.end();
      return;
    }
    if (req.url === '/final-page') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><head><title>Safe Page</title></head><body><p>OK</p></body></html>');
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const ctx = await createTestAgency();
  try {
    const { agency } = ctx;
    const db = new AgentDbSandbox({ home: ctx.home, cfg: agency.cfg, ledger: agency.ledger });
    try {
      db.executeData('db_1', 'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)', [], { agentId: 'tycho' });

      // Blocked dangerous operations
      assert.throws(
        () => db.executeData('db_1', "ATTACH DATABASE ':memory:' AS pwn", [], { agentId: 'tycho' }),
        /not authorized|authoriz|denied|blocked/i,
      );
      assert.throws(
        () => db.queryData('db_1', "SELECT load_extension('/tmp/evil.so')", [], { agentId: 'tycho' }),
        /not authorized|authoriz|denied|blocked/i,
      );
      assert.throws(
        () => db.queryData('db_1', "SELECT readfile('/etc/passwd')", [], { agentId: 'tycho' }),
        /not authorized|authoriz|denied|blocked|no such function/i,
      );
      assert.throws(
        () => db.executeData('db_1', 'CREATE TEMP TRIGGER tr_evil AFTER INSERT ON notes BEGIN SELECT 1; END', [], { agentId: 'tycho' }),
        /not authorized|authoriz|denied|blocked/i,
      );

      // Creator-owned DDL blocks other agent from dropping table
      assert.throws(
        () => db.executeData('db_1', 'DROP TABLE notes', [], { agentId: 'lumen' }),
        /not authorized|authoriz|denied|Permission denied/i,
      );

      // 8 DB cap: db_1..db_8 succeed, 9th DB throws MAX_OPEN_DBS
      assert.equal(MAX_OPEN_DBS, 8);
      for (let i = 2; i <= 8; i++) {
        db.executeData(`db_${i}`, 'CREATE TABLE t (x INT)', [], { agentId: 'tycho' });
      }
      assert.throws(
        () => db.executeData('db_9', 'CREATE TABLE t (x INT)', [], { agentId: 'tycho' }),
        /MAX_OPEN_DBS.*8/i,
      );
    } finally {
      db.closeAll();
    }

    // BrowserCdp 302 redirect SSRF checks
    const tab = await agency.browser.open({ url: 'about:blank' });
    await assert.rejects(
      () => agency.browser.navigate(tab.tabId, `${ssrfServer.baseUrl}/redirect-meta`),
      /Browser navigation blocked.*(169\.254\.169\.254|metadata|ssrf)/i,
    );
    await assert.rejects(
      () => agency.browser.navigate(tab.tabId, `${ssrfServer.baseUrl}/redirect-file`),
      /Browser navigation blocked.*(file:|protocol)/i,
    );

    // Safe loopback redirect succeeds
    const safeNav = await agency.browser.navigate(tab.tabId, `${ssrfServer.baseUrl}/redirect-ok`);
    assert.equal(safeNav.url, `${ssrfServer.baseUrl}/final-page`);
    assert.equal(safeNav.snapshot.title, 'Safe Page');
  } finally {
    await ssrfServer.close();
    await ctx.cleanup();
  }
});

// ============================================================================
// 6. Concurrency & Replay (Ledger, SwarmBoard, Mesh)
// ============================================================================
test('CHAL-SEC-06: Concurrent Ledger.append, SwarmBoard.post, and Mesh.receive nonce replay protection', async () => {
  const ctxA = await createTestAgency();
  const ctxB = await createTestAgency();

  try {
    const { agency: agencyA } = ctxA;
    const { agency: agencyB } = ctxB;

    // 1. Concurrent Ledger.append (20 parallel appends) preserves hash-chain & Merkle proofs
    const appended = await Promise.all(
      Array.from({ length: 20 }, (_, i) => Promise.resolve().then(() => agencyA.ledger.append('conc.test', { idx: i }, 'challenger'))),
    );
    assert.equal(appended.length, 20);
    const verifyRes = agencyA.ledger.verify();
    assert.equal(verifyRes.ok, true, `Ledger chain broken: ${verifyRes.reason || ''}`);
    for (const entry of appended) {
      const proof = agencyA.ledger.proof(entry.seq);
      assert.equal(Ledger.verifyProof(proof), true);
    }

    // 2. Concurrent SwarmBoard.post (20 parallel posts) preserves monotonic seq and JSONL integrity
    const board = new SwarmBoard({ dir: `${ctxA.home}/conc-swarm`, bus: agencyA.bus });
    board.registerMember('alpha', { role: 'worker' });
    board.registerMember('beta', { role: 'worker' });
    const posts = await Promise.all(
      Array.from({ length: 20 }, (_, i) => Promise.resolve().then(() => board.post({
        agent: i % 2 === 0 ? 'alpha' : 'beta',
        text: `Concurrent msg ${i}`,
      }))),
    );
    const seqs = posts.map((p) => p.message.seq).sort((a, b) => a - b);
    assert.deepEqual(seqs, Array.from({ length: 20 }, (_, i) => i + 1));
    assert.equal(board.readMessages().length, 20);

    // 3. Mesh signed envelope concurrent & sequential replay rejection
    const peerAIdent = agencyA.mesh.identity();
    agencyB.mesh.registerPeerDirect({
      name: 'agency-a',
      publicKey: peerAIdent.publicKey,
      trust: 'trusted',
    });

    const signedEnv = agencyA.mesh.envelope(agencyB.mesh.identity().publicKey, 'message', { hello: 'once' });
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => Promise.resolve().then(() => agencyB.mesh.receive(signedEnv))),
    );
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1, 'exactly 1 concurrent delivery of the same nonce may succeed');
    assert.equal(rejected.length, 9, 'all 9 concurrent replays must be rejected');
    for (const rej of rejected) {
      assert.match(rej.reason.message, /replayed nonce/i);
    }

    // Sequential replay also rejected
    await assert.rejects(() => agencyB.mesh.receive(signedEnv), /replayed nonce/i);

    // Tampered envelope body with same sig rejected
    const tamperedEnv = agencyA.mesh.envelope(agencyB.mesh.identity().publicKey, 'message', { hello: 'tamper' });
    tamperedEnv.body = { hello: 'evil' };
    await assert.rejects(() => agencyB.mesh.receive(tamperedEnv), /bad signature/i);

    // Expired timestamp rejected
    const oldEnv = {
      v: 1,
      from: peerAIdent.publicKey,
      to: agencyB.mesh.identity().publicKey,
      ts: Date.now() - 10 * 60 * 1000,
      nonce: 'n_expired_1',
      type: 'message',
      body: { stale: true },
    };
    oldEnv.sig = agencyA.keyring.get('agency').sign(oldEnv);
    await assert.rejects(() => agencyB.mesh.receive(oldEnv), /timestamp outside/i);
  } finally {
    await ctxA.cleanup();
    await ctxB.cleanup();
  }
});
