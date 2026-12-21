import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

import {
  ROOT,
  createTestAgency,
  startTestServer,
  httpRequest,
  makeTempWorkspace,
  runCli,
} from './helpers.js';
import {
  ALL_DRIVER_IDS,
  LOCAL_DRIVER_IDS,
  OPENBOT_DRIVER_IDS,
  createProviderDriver,
} from '../src/llm/providers.js';
import {
  CircuitBreaker,
  FAILOVER_CAUSES,
  classifyFailoverCause,
} from '../src/llm/router.js';
import {
  sealObk1,
  openObk1,
  sealKwant,
  openKwant,
  websiteMatchesOrigin,
} from '../src/guard/vault.js';
import {
  SafetyFloors,
  paymentFloor,
  riskKey,
  shellRisk,
  fetchRisk,
  repeatGuard,
} from '../src/guard/safety-floors.js';
import { AgentDbSandbox, MAX_OPEN_DBS } from '../src/tools/agent-db-sandbox.js';
import { OPENBOT_CARD_TYPES } from '../src/workflows/engine.js';
import { generateIcalFeed } from '../src/automation/ical.js';
import { WhatsAppAdapter } from '../src/channels/whatsapp.js';
import { TelegramAdapter } from '../src/channels/telegram.js';
import { DiscordAdapter } from '../src/channels/discord.js';
import { SlackAdapter } from '../src/channels/slack.js';
import { SmsAdapter } from '../src/channels/sms.js';
import { EmailAdapter, extractOtp, parseMime } from '../src/channels/email.js';
import { PushAdapter, generateVapidKeys } from '../src/channels/push.js';
import { BrowserIdentity, cleanUserAgent, buildSecChUa } from '../src/sandbox/browser-identity.js';
import { ComputerUse, CUA_ACTIONS } from '../src/sandbox/computer-use.js';
import { SileroVad, toFloat32Pcm } from '../src/voice/vad.js';
import { SyncHub, WatchRelay, TeamSyncService } from '../src/protocols/team-sync.js';
import { RemoteDesktop } from '../src/sandbox/remote-desktop.js';
import { SitePublisher, MAX_SITES, MAX_FILES_PER_SITE, MAX_SITE_BYTES } from '../src/sites/publisher.js';
import { NearIntents } from '../src/sites/widgets.js';
import { IPC_NAMESPACES, createPreloadBridge } from '../electron/preload.js';

test('RUB-OPENBOT-01: 18 OpenBot + local/cloud drivers, 3-failure CircuitBreaker, FAILOVER_CAUSES, budget_usd & limited_until', async () => {
  const ctx = await createTestAgency();
  try {
    const { agency } = ctx;

    // 1. All 18 OpenBot driver IDs + 6 local drivers + factory creation
    assert.equal(OPENBOT_DRIVER_IDS.length, 18);
    assert.equal(LOCAL_DRIVER_IDS.length, 6);
    assert.ok(ALL_DRIVER_IDS.length >= 24);
    for (const driverId of OPENBOT_DRIVER_IDS) {
      const spec = agency.router.driverSpecs().find((d) => d.id === driverId);
      assert.ok(spec, `missing driver spec for ${driverId}`);
      const drv = createProviderDriver(driverId, { model: 'test-model' });
      assert.ok(drv);
    }

    // 2. 3-failure CircuitBreaker opens at threshold=3 and closes on success
    const cb = new CircuitBreaker({ threshold: 3, cooldownMs: 60000 });
    assert.equal(cb.canPass(), true);
    cb.failure(new Error('429'));
    cb.failure(new Error('429'));
    assert.equal(cb.canPass(), true);
    cb.failure(new Error('429'));
    assert.equal(cb.canPass(), false);
    cb.success();
    assert.equal(cb.canPass(), true);

    // 3. All 11 FAILOVER_CAUSES classification
    assert.equal(FAILOVER_CAUSES.length, 11);
    assert.equal(classifyFailoverCause(new Error('429 rate limit exceeded')), 'rate_limit');
    assert.equal(classifyFailoverCause(new Error('401 unauthorized invalid api key')), 'authentication');
    assert.equal(classifyFailoverCause(new Error('ETIMEDOUT request timed out')), 'timeout');

    // 4. Auth profile limited_until cooldown & per-bot budget_usd enforcement
    const prof = agency.router.upsertProfile({
      id: 'prof_test_1',
      name: 'Test OpenAI Compat',
      driver: 'openai-compat',
      priority: 10,
      budgetUsd: 5.0,
    });
    assert.equal(agency.router.isProfileAvailable(agency.router.getProfile(prof.id)), true);
    agency.router.setProfileLimitedUntil(prof.id, Date.now() + 60000);
    assert.equal(agency.router.isProfileAvailable(agency.router.getProfile(prof.id)), false);

    agency.router.setBotBudget('lumen', { dailyUsd: 1.5 });
    assert.equal(agency.router.checkBotBudget('lumen').ok, true);
    agency.router.recordBudgetSpend({ agentId: 'lumen', costUsd: 2.0 });
    assert.equal(agency.router.checkBotBudget('lumen').ok, false);
  } finally {
    await ctx.cleanup();
  }
});

test('RUB-OPENBOT-02: Vault (obk1 & kwant.sealed/1 + submit_secret origin match) & SafetyFloors (paymentFloor, riskKey)', async () => {
  const ctx = await createTestAgency();
  try {
    const { agency } = ctx;

    // 1. obk1 & kwant.sealed/1 authenticated envelope round-trip + tamper detection
    const key32 = crypto.randomBytes(32);
    const wrongKey32 = crypto.randomBytes(32);
    const envObk = sealObk1(Buffer.from('super-secret-token'), key32);
    assert.equal(envObk.version, 'obk1');
    assert.equal(openObk1(envObk, key32).toString('utf8'), 'super-secret-token');
    assert.throws(() => openObk1(envObk, wrongKey32));

    const pass = 'test-passphrase-123';
    const envKwant = sealKwant(JSON.stringify({ apiKey: 'kw-secret-999' }), pass);
    assert.equal(envKwant.version, 'kwant.sealed/1');
    assert.deepEqual(JSON.parse(openKwant(envKwant, pass)), { apiKey: 'kw-secret-999' });
    assert.throws(() => openKwant(envKwant, 'wrong-pass'));

    // 2. Vault origin matching + submit_secret refusal on origin mismatch
    assert.equal(websiteMatchesOrigin('https://app.example.com/login', 'https://app.example.com/form'), true);
    assert.equal(websiteMatchesOrigin('https://app.example.com', 'https://evil.example'), false);

    const saved = agency.vault.set({
      kind: 'login',
      label: 'gh_pat',
      origin: 'https://api.example.com',
      username: 'bot',
      secret: 'pat_live_123456',
    });
    assert.ok(saved.id);
    const okSub = agency.vault.submitSecretPayload(saved.id, 'https://api.example.com/submit');
    assert.equal(okSub.ok, true);
    assert.equal(okSub.secret, 'pat_live_123456');

    const badSub = agency.vault.submitSecretPayload(saved.id, 'https://phishing.evil/submit');
    assert.equal(badSub.ok, false);
    assert.match(badSub.reason, /origin mismatch/i);

    // 3. SafetyFloors: paymentFloor, riskKey, shellRisk, fetchRisk, repeatGuard
    assert.equal(paymentFloor({ url: 'https://checkout.stripe.com/pay', label: 'Pay $10' }).allow, false);
    const unsignedWrit = paymentFloor({ url: 'https://checkout.stripe.com/pay', label: 'Pay $10', writ: { sig: 'ed25519-writ-sig' } });
    assert.equal(unsignedWrit.allow, false);
    assert.equal(unsignedWrit.requireApproval, true);
    assert.equal(paymentFloor({ url: 'https://checkout.stripe.com/pay', label: 'Pay $10', writVerified: true }).allow, true);
    assert.equal(shellRisk('cat ~/.ssh/id_rsa').allow, false);
    assert.equal(fetchRisk('http://169.254.169.254/latest/meta-data/').allow, false);
    assert.equal(riskKey('~/.aws/credentials').allow, false);

    const sf = new SafetyFloors();
    const rgOk = repeatGuard([], 'exec', { command: 'echo 1' });
    assert.equal(rgOk.allow, true);
    const repeatedFails = [
      { tool: 'exec', args: { command: 'echo 1' }, ok: false },
      { tool: 'exec', args: { command: 'echo 1' }, ok: false },
      { tool: 'exec', args: { command: 'echo 1' }, ok: false },
    ];
    const rgHalted = repeatGuard(repeatedFails, 'exec', { command: 'echo 1' });
    assert.equal(rgHalted.allow, false);
    const evalBlocked = sf.evaluate({ tool: 'exec', args: { command: 'cat ~/.ssh/id_rsa' } });
    assert.equal(evalBlocked.allow, false);
  } finally {
    await ctx.cleanup();
  }
});

test('RUB-OPENBOT-03: AgentDbSandbox authorizer + 8-DB cap, 12-node Workflow + /hooks/:id 401/200 + /routines/:token.ics', async () => {
  const ctx = await createTestAgency();
  const srv = await startTestServer(ctx.agency);
  try {
    const { agency, workspaceDir } = ctx;

    // 1. AgentDbSandbox authorizer + MAX_OPEN_DBS = 8 LRU eviction cap
    assert.equal(MAX_OPEN_DBS, 8);
    const dbSandbox = new AgentDbSandbox({ home: ctx.home, cfg: agency.cfg, ledger: agency.ledger });
    dbSandbox.executeData('metrics', 'CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT)', [], { agentId: 'tycho' });
    dbSandbox.executeData('metrics', 'INSERT INTO items (val) VALUES (?)', ['alpha'], { agentId: 'tycho' });
    const rows = dbSandbox.queryData('metrics', 'SELECT val FROM items', [], { agentId: 'tycho' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].val, 'alpha');

    // Authorizer blocks ATTACH DATABASE & PRAGMA
    assert.throws(
      () => dbSandbox.executeData('metrics', "ATTACH DATABASE ':memory:' AS extra", [], { agentId: 'tycho' }),
      /authoriz|blocked|forbidden|not authorized/i,
    );

    // 8-DB open cap check (metrics already holds 1 handle, so capdb_1..capdb_7 reach 8)
    for (let i = 1; i <= 7; i++) {
      dbSandbox.executeData(`capdb_${i}`, 'CREATE TABLE IF NOT EXISTS t (x INT)', [], { agentId: 'tycho' });
    }
    assert.equal(dbSandbox.listDbs().length, MAX_OPEN_DBS);
    assert.throws(
      () => dbSandbox.executeData('capdb_8', 'CREATE TABLE IF NOT EXISTS t (x INT)', [], { agentId: 'tycho' }),
      /MAX_OPEN_DBS.*8/i,
    );
    dbSandbox.closeDb('capdb_1');
    dbSandbox.executeData('capdb_8', 'CREATE TABLE IF NOT EXISTS t (x INT)', [], { agentId: 'tycho' });
    dbSandbox.closeAll();

    // 2. 12-node Workflow + /hooks/:id 401/200 via real HTTP server
    assert.equal(Object.keys(OPENBOT_CARD_TYPES).length, 12);
    const savedWf = agency.workflows.save({
      name: 'Echo Webhook Flow',
      def: {
        nodes: [
          { id: 'n1', type: 'trigger', config: {} },
          { id: 'n2', type: 'output', config: { template: '{{input.msg}}' } },
        ],
        edges: [{ from: 'n1', to: 'n2' }],
      },
    });
    const deployed = agency.workflows.deploy(savedWf.id);
    assert.ok(deployed.key);

    const unauthHook = await httpRequest(srv.baseUrl, `/hooks/${savedWf.id}`, {
      method: 'POST',
      body: { msg: 'nope' },
    });
    assert.equal(unauthHook.status, 401);

    const okHook = await httpRequest(srv.baseUrl, `/hooks/${savedWf.id}`, {
      method: 'POST',
      headers: { 'x-agency-key': deployed.key },
      body: { msg: 'hello-hook' },
    });
    assert.equal(okHook.status, 200);
    assert.equal(okHook.json.status, 'completed');

    // 3. /routines/:token.ics feed generation & HTTP endpoint
    agency.automation.scheduler.create({
      name: 'Daily Digest',
      cron: '0 9 * * *',
      tz: 'UTC',
      prompt: 'agentapi new-conversation -- Run daily check',
      enabled: true,
    });
    const secret = agency.store.kvGet('ical:feed_secret') || agency.cfg.apiToken;
    const feedToken = agency.automation.ical.createFeedToken(secret);
    const badIcs = await httpRequest(srv.baseUrl, '/routines/invalid-token-xyz.ics');
    assert.equal(badIcs.status, 401);
    const icsRes = await httpRequest(srv.baseUrl, `/routines/${feedToken}.ics`);
    assert.equal(icsRes.status, 200);
    assert.match(icsRes.text, /BEGIN:VCALENDAR/);
    assert.match(icsRes.text, /Daily Digest/);
  } finally {
    await srv.close();
    await ctx.cleanup();
  }
});

test('RUB-OPENBOT-04: Loopback WhatsApp/Telegram/Discord/Slack/SMS/Email + mail_wait_code + crm_propose approval', async () => {
  const ctx = await createTestAgency();
  const mockServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, result: { id: 1, username: 'testbot', message_id: 42 }, ts: '1700000.1', id: 'msg_1' }));
  });
  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const mockUrl = `http://127.0.0.1:${mockServer.address().port}`;

  try {
    const { agency } = ctx;

    // 1. WhatsApp loopback webhook + pairing
    const wa = new WhatsAppAdapter({ baseUrl: mockUrl });
    const pair = wa.startPairing();
    assert.match(pair.qr, /^wa-pair:\/\//);
    wa.completePairing();
    let waGot = null;
    wa.onMessage((m) => { waGot = m; });
    await wa.receiveWebhook({
      entry: [{
        changes: [{
          value: {
            messages: [{ id: 'w1', from: '+15550002222', type: 'text', text: { body: 'hi wa' } }],
          },
        }],
      }],
    });
    assert.ok(waGot);

    // 2. Telegram loopback getMe + sendMessage + update
    const tg = new TelegramAdapter({ apiBase: mockUrl, token: 'tg_test' });
    const me = await tg.getMe();
    assert.equal(me.ok, true);
    let tgGot = null;
    tg.onMessage((m) => { tgGot = m; });
    await tg.handleUpdate({ update_id: 1, message: { chat: { id: 10 }, text: 'hi tg' } });
    assert.match(JSON.stringify(tgGot), /hi tg/);

    // 3. Discord loopback sendMessage + gateway event
    const dc = new DiscordAdapter({ apiBase: mockUrl, token: 'dc_test' });
    const dcRes = await dc.sendMessage('chan-1', 'hello discord');
    assert.ok(dcRes);
    let dcGot = null;
    dc.onEvent((e) => { dcGot = e; });
    await dc.handleGatewayEvent({ t: 'MESSAGE_CREATE', d: { channel_id: 'chan-1', content: 'hi dc' } });
    assert.equal(dcGot?.eventType, 'MESSAGE_CREATE');

    // 4. Slack HMAC signing + verification + loopback postMessage
    const sl = new SlackAdapter({ apiBase: mockUrl, signingSecret: 'slack_secret_123', botToken: 'xoxb-test' });
    const rawBody = JSON.stringify({ type: 'url_verification', challenge: 'xyz' });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = sl.signRequest(ts, rawBody);
    assert.equal(sl.verifySignature(ts, rawBody, sig), true);
    const slPost = await sl.postMessage('C123', 'hello slack');
    assert.equal(slPost.ok, true);

    // 5. SMS loopback webhook + sendSms
    const sms = new SmsAdapter({ apiBase: mockUrl });
    let smsGot = null;
    sms.onMessage((m) => { smsGot = m; });
    await sms.receiveWebhook({ From: '+15550003333', Body: 'hi sms' });
    assert.ok(smsGot);

    // 6. Email MIME parse + OTP extraction + mail_wait_code
    const email = new EmailAdapter(agency.store);
    const mb = email.createMailbox({ email: 'bot@local.test' });
    const mime = parseMime('From: auth@service.test\r\nSubject: Your code\r\n\r\nYour verification code is 849201.');
    assert.equal(mime.headers.subject, 'Your code');
    assert.equal(extractOtp(mime.body), '849201');

    const waiter = email.waitCode({ mailboxId: mb.id, senderPattern: 'service\\.test', timeoutMs: 3000 });
    await email.receiveEmail({
      mailboxId: mb.id,
      sender: 'auth@service.test',
      recipient: 'bot@local.test',
      subject: 'Login OTP',
      body: 'Use code 849201 to verify.',
    });
    const codeRes = await waiter;
    assert.equal(codeRes.code, '849201');

    // 7. CRM customer + propose + approval flow
    const cust = agency.crm.upsertCustomer({ name: 'Acme Corp', email: 'acme@example.com' });
    const prop = agency.crm.propose({
      customerId: cust.id,
      agentId: 'tycho',
      patch: { stage: 'paid' },
      reason: 'Upgrade Acme to Paid',
    });
    assert.equal(prop.status, 'pending');
    const approved = agency.crm.decideProposal(prop.id, { decision: 'approve', decidedBy: 'operator' });
    assert.equal(approved.status, 'approved');
  } finally {
    await new Promise((resolve) => mockServer.close(resolve));
    await ctx.cleanup();
  }
});

test('RUB-OPENBOT-05: BrowserIdentity UA/Sec-CH-UA, ComputerUse actions, and SileroVad speech detection', async () => {
  const ctx = await createTestAgency();
  try {
    // 1. BrowserIdentity UA cleaning + Sec-CH-UA generation + Accept-CH caching
    const cleaned = cleanUserAgent('Mozilla/5.0 Electron/31.0.0 OpenBot/2.1 Chrome/130.0.0.0 Safari/537.36', 'https://example.com');
    assert.ok(!cleaned.includes('Electron/'));
    assert.ok(!cleaned.includes('OpenBot/'));
    const googleUa = cleanUserAgent('Mozilla/5.0 Electron/31.0 OpenBot/2.1 Chrome/130.0.0.0', 'https://accounts.google.com/signin');
    assert.ok(googleUa.includes('OpenBot/'));

    const secCh = buildSecChUa(cleaned);
    assert.match(secCh['Sec-CH-UA'], /Chromium/i);

    const bi = new BrowserIdentity();
    bi.recordResponseHeaders('https://example.com', { 'accept-ch': 'Sec-CH-UA-Platform' });
    const hdrs = bi.headersForRequest('https://example.com/app');
    assert.ok(hdrs['User-Agent'] || hdrs['user-agent']);

    // 2. ComputerUse CUA actions + capture + guard behavior
    assert.equal(CUA_ACTIONS.length, 9);
    const cua = new ComputerUse({ platform: 'mock' });
    const sources = await cua.listCaptureSources();
    assert.ok(sources.length >= 1);
    const shot = await cua.captureScreen();
    assert.ok(shot.width > 0 && shot.height > 0);
    const moved = await cua.act({ action: 'move', x: 100, y: 200 });
    assert.equal(moved.ok, true);

    // 3. SileroVad silence vs speech PCM detection
    const vad = new SileroVad();
    const silence = new Int16Array(512).fill(0);
    const tone = new Int16Array(2048);
    for (let i = 0; i < tone.length; i++) {
      tone[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / 16000) * 18000);
    }
    const silentRes = vad.processFrame(toFloat32Pcm(silence));
    assert.equal(silentRes.speech, false);
    const speechDetect = vad.detect(Buffer.from(tone.buffer));
    assert.equal(speechDetect.speechDetected, true);
    assert.ok(speechDetect.segments.length >= 1);
  } finally {
    await ctx.cleanup();
  }
});

test('RUB-OPENBOT-06: TeamSync + WatchRelay E2EE + RemoteDesktop + Push VAPID + 267 plugins + Sites 10/20/2MB + NearIntents + Electron', async () => {
  const ctx = await createTestAgency();
  try {
    const { agency } = ctx;

    // 1. SyncHub + TeamSyncService + E2EE WatchRelay
    const hub = new SyncHub();
    hub.applyDelta('missions', [{ id: 'm1', op: 'upsert', data: { status: 'done' } }]);
    assert.equal(hub.snapshot('missions').items[0].data.status, 'done');
    const diff = hub.diffSince(0);
    assert.ok(diff.length >= 1);

    const watch = new WatchRelay();
    const paired = watch.pairDevice('Pixel Watch');
    assert.ok(paired.id && paired.keyHex);
    const sealedNotif = watch.sealNotification(paired.id, { title: 'Alert', body: 'Deploy ready' });
    const openedNotif = watch.openNotification(sealedNotif);
    assert.deepEqual(openedNotif, { title: 'Alert', body: 'Deploy ready' });

    const teamSvc = new TeamSyncService({ keyring: agency.keyring, ledger: agency.ledger });
    const bundle = teamSvc.exportInstance({ name: 'test-node', count: 1 }, 'sync-pass-123');
    assert.ok(bundle);

    // 2. RemoteDesktop signaling + frames + shutdown
    const rd = new RemoteDesktop();
    const rSess = rd.createSession({ label: 'workstation' });
    rd.setOffer(rSess.id, { type: 'offer', sdp: 'v=0...' });
    const frame = rd.emitFrame(rSess.id);
    assert.equal(frame.seq, 1);
    assert.ok(frame.sha256);
    rd.shutdown();

    // 3. Push VAPID keygen + JWT formatting
    const vapid = generateVapidKeys();
    assert.ok(vapid.publicKey && vapid.privateKeyJwk);
    const push = new PushAdapter({
      subject: 'mailto:admin@local.test',
      publicKey: vapid.publicKey,
      privateKeyJwk: vapid.privateKeyJwk,
    });
    const req = push.formatPushRequest({
      subscription: { endpoint: 'https://push.local/sub/1', keys: { p256dh: 'k1', auth: 'k2' } },
      payload: { title: 'Ping' },
    });
    assert.match(req.headers.Authorization || req.headers.authorization, /^vapid /i);

    // 4. 267-plugin catalog check
    const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'skills', 'plugin-catalog.json'), 'utf8'));
    const pluginList = Array.isArray(catalog) ? catalog : catalog.plugins;
    assert.equal(pluginList.length, 267);

    // 5. SitePublisher 10-site / 20-file / 2MB caps
    assert.equal(MAX_SITES, 10);
    assert.equal(MAX_FILES_PER_SITE, 20);
    assert.equal(MAX_SITE_BYTES, 2 * 1024 * 1024);
    const publisher = new SitePublisher({ store: agency.store, rootDir: path.join(ctx.home, 'sites') });
    assert.throws(
      () => publisher.publish({
        slug: 'too-many-files',
        files: Array.from({ length: 21 }, (_, i) => ({ path: `f${i}.txt`, content: 'x' })),
      }),
      /20|file|limit|max/i,
    );
    for (let i = 0; i < 10; i++) {
      publisher.publish({ slug: `site-${i}`, files: [{ path: 'index.html', content: `<h1>Site ${i}</h1>` }] });
    }
    assert.throws(
      () => publisher.publish({ slug: 'site-overflow', files: [{ path: 'index.html', content: 'x' }] }),
      /10|site|limit|max/i,
    );

    // 6. NearIntents approval + settle
    const near = new NearIntents({ store: agency.store, ledger: agency.ledger, bus: agency.bus });
    const intent = near.createIntent({ recipient: 'alice.near', amountNear: 1.5, memo: 'Bounty' });
    const card = near.formatApprovalCard(intent);
    assert.equal(card.recipient, 'alice.near');
    assert.equal(card.requiresHumanApproval, true);
    const settled = await near.approveAndSettle(intent.id, { approvedBy: 'operator' });
    assert.equal(settled.status, 'settled');

    // 7. Electron preload IPC bridge + dry-run launch
    assert.equal(IPC_NAMESPACES.length, 66);
    const invoked = [];
    const bridge = createPreloadBridge(
      (channel, ...args) => { invoked.push({ channel, args }); return Promise.resolve({ ok: true }); },
      () => () => {},
    );
    assert.ok(bridge);
    await bridge.status?.();
    const dryRunHome = makeTempWorkspace('uas-electron-');
    try {
      const dry = await runCli('electron/main.js', ['--dry-run', '--home', dryRunHome.home]);
      assert.equal(dry.exitCode, 0, `electron dry-run failed: ${dry.stderr}`);
      const parsedDry = JSON.parse(dry.stdout.trim());
      assert.equal(parsedDry.ok, true);
      assert.equal(parsedDry.mode, 'dry-run');
    } finally {
      dryRunHome.cleanup();
    }
  } finally {
    await ctx.cleanup();
  }
});
