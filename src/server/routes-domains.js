// Domain HTTP Routes (M4 & M5): MCP/OAuth/ACP/Apps/Composio, Sandbox/Browser/CUA/RemoteDesktop/AgentDB,
// Dev Mode (Worktrees/Prepush/PR/Map/Tickets/Stages/Sloplint), TeamSync, Vault, Voice,
// Channels, Email, CRM, Pocket Apps (incl. /wall.zip), Life, Zombie, Hosted Sites (/sites/:slug/*), Widgets, NEAR.
import fs from 'node:fs';
import path from 'node:path';

const SITE_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
};

export function registerDomainRoutes({ add, agency, auth, HttpError, need, found }) {
  const a = agency;

  const handleMcpWithAuth = async ({ req, res, url }) => {
    const hdr = req.headers.authorization || '';
    const tok = hdr.startsWith('Bearer ') ? hdr.slice(7).trim() : '';
    const adminOk = auth.authenticateRequest(req, url).ok;
    const grant = tok ? a.mcpGrants.authenticate(tok) : null;
    const grantOk = Boolean(grant && !grant.revoked);
    if (!adminOk && !grantOk) {
      throw new HttpError(401, 'unauthorized: valid API token or active MCP grant required');
    }
    return a.mcpServer.handleHttp(req, res);
  };

  // ---------- MCP Server, Grants, OAuth2+PKCE, ACP, Composio, MCP Apps ----------
  add('GET', '/mcp', handleMcpWithAuth, { public: true });
  add('POST', '/mcp', handleMcpWithAuth, { public: true });
  add('DELETE', '/mcp', handleMcpWithAuth, { public: true });
  add('POST', '/api/mcp/self', handleMcpWithAuth, { public: true });
  add('POST', '/api/mcp/gateway', handleMcpWithAuth, { public: true });

  add('GET', '/api/mcp/servers', () => a.mcpStore.list());
  add('POST', '/api/mcp/servers', ({ body }) => a.mcpStore.save(body));
  add('POST', '/api/mcp/servers/:name/enabled', ({ params, body }) => a.mcpStore.setEnabled(params.name, Boolean(body.enabled)));
  add('DELETE', '/api/mcp/servers/:name', ({ params }) => ({ removed: a.mcpStore.remove(params.name) }));

  add('GET', '/api/mcp/grants', () => a.mcpGrants.listGrants());
  add('POST', '/api/mcp/grants', ({ body }) => a.mcpGrants.createGrant({
    name: need(body.name, 'name required'),
    agentIds: body.agentIds || ['*'],
    budgetUsd: body.budgetUsd ?? null,
    maxConcurrent: body.maxConcurrent ?? 4,
  }));
  add('POST', '/api/mcp/grants/:id/revoke', ({ params }) => ({ revoked: a.mcpGrants.revokeGrant(params.id) }));

  add('GET', '/api/mcp/oauth/client.json', () => a.oauthRelay.clientMetadata(), { public: true });
  add('POST', '/api/mcp/oauth/start', ({ body }) => a.oauthRelay.startAuthorization(body));
  add('GET', '/api/mcp/oauth/callback', async ({ url }) => {
    const state = need(url.searchParams.get('state'), 'state required');
    const code = need(url.searchParams.get('code'), 'code required');
    const token = await a.oauthRelay.handleCallback({ state, code });
    return { ok: true, serverName: token.serverName, scope: token.scope };
  }, { public: true });

  // ---------- Provider sign-in frame ----------
  // The callback is browser-facing by design: the redirect arrives as a navigation, and the
  // operator SEES the outcome — an HTML result page, never a raw json dump. It is public
  // because the browser carries no api token on a redirect; the state parameter is the
  // unguessable capability that binds the callback to the pending session exactly.
  add('GET', '/api/providers', () => ({ providers: a.providers.listProviders() }));
  add('POST', '/api/providers/:id/configure', ({ params, body }) => a.providers.configureClientId(params.id, need(body.clientId, 'clientId required — paste the exact value from the provider console')));
  add('POST', '/api/providers/:id/signin', async ({ params, body }) => {
    const accountSetup = body.username && body.passphrase ? { username: body.username, passphrase: body.passphrase } : null;
    return a.providers.startSignIn(params.id, { accountSetup });
  });
  add('GET', '/api/providers/:id/status', ({ params }) => ({ providerId: params.id, ...a.providers.status(params.id) }));
  add('POST', '/api/providers/:id/signout', async ({ params }) => a.providers.signOut(params.id));
  add('GET', '/api/providers/callback', async ({ url, res }) => {
    const state = url.searchParams.get('state') || '';
    const code = url.searchParams.get('code') || '';
    const error = url.searchParams.get('error');
    const page = (title, detail, ok) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>body{font-family:system-ui;max-width:480px;margin:80px auto;padding:0 16px;color:#1a1a1a}h1{font-size:22px}.ok{color:#0a7a3d}.bad{color:#b3261e}p{line-height:1.5}</style></head><body>
      <h1 class="${ok ? 'ok' : 'bad'}">${title}</h1><p>${detail}</p>
      <p style="color:#666;font-size:13px">you can close this tab and return to the workbench — the connection surface reflects the outcome exactly.</p>
    </body></html>`;
    try {
      if (!state) throw new Error('state missing — the callback is malformed or stale');
      if (error) throw new Error(`the provider returned an error: ${error}`);
      if (!code) throw new Error('code missing — the callback is malformed');
      const result = await a.providers.handleCallback({ state, code, error });
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(page(`Connected to ${result.providerId}`, `signed in as <strong>${String(result.username || 'unknown').replace(/[<>&]/g, '')}</strong> — the token is vault-sealed (AES-256-GCM), scope ${String(result.scope || '').replace(/[<>&]/g, '')}, ${result.refreshable ? 'refreshable' : 'not refreshable'}.`, true));
    } catch (e) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(page('Sign-in did not complete', String(e.message).replace(/[<>&]/g, ''), false));
    }
  }, { public: true });

  add('GET', '/api/mcp/apps', () => ({
    resources: a.mcpApps.listResources(),
    tools: a.mcpApps.listTools({ caller: 'model' }),
  }));
  add('GET', '/api/mcp/apps/resource', ({ url }) => a.mcpApps.readResource(need(url.searchParams.get('uri'), 'uri required')));
  add('POST', '/api/mcp/apps/call', async ({ body }) => a.mcpApps.callTool(
    need(body.name, 'name required'),
    body.args || {},
    { caller: body.caller === 'app' ? 'app' : 'model', agency: a },
  ));

  add('GET', '/api/mcp/composio/connectors', ({ url }) => a.composio.listConnectors({ category: url.searchParams.get('category') }));
  add('GET', '/api/mcp/composio/actions', ({ url }) => a.composio.searchActions(url.searchParams.get('q') || ''));
  add('POST', '/api/mcp/composio/execute', async ({ body }) => a.composio.executeAction(need(body.action, 'action required'), body.params || {}));

  add('POST', '/api/acp', async ({ body }) => a.acp.handle(body));

  // ---------- Sandbox, Browser, CUA, Remote Desktop, AgentDB ----------
  add('GET', '/api/sandbox/roots', () => a.sandbox.getWorkspaceRoots());
  add('POST', '/api/sandbox/exec', async ({ body }) => a.sandbox.exec(need(body.command, 'command required'), body));
  add('GET', '/api/browser/tabs', () => a.browser.tabs());
  add('POST', '/api/browser/open', async ({ body }) => a.browser.open(body || {}));
  add('POST', '/api/browser/navigate', async ({ body }) => a.browser.navigate(body.tabId || null, need(body.url, 'url required'), body));
  add('GET', '/api/browser/snapshot', async ({ url }) => a.browser.snapshot(url.searchParams.get('tabId') || null, { diff: url.searchParams.get('diff') === '1' }));
  add('POST', '/api/browser/click', async ({ body }) => a.browser.click(body.tabId || null, need(body.ref, 'ref required'), body));
  add('POST', '/api/browser/type', async ({ body }) => a.browser.type(body.tabId || null, need(body.ref, 'ref required'), String(body.text ?? '')));
  add('POST', '/api/browser/submit-secret', async ({ body }) => a.browser.submitSecret(body.tabId || null, body));
  add('GET', '/api/cua/sources', () => a.cua.listCaptureSources());
  add('POST', '/api/cua/act', async ({ body }) => a.cua.act(body));

  // ---------- Skydive Visual Operator (real Chromium/Edge CDP pixels + input) ----------
  add('GET', '/api/skydive/capabilities', () => a.skydive.capabilities());
  add('GET', '/api/skydive/sessions', () => a.skydive.list());
  add('GET', '/api/skydive/sessions/:id', ({ params }) => found(a.skydive.get(params.id), 'skydive session'));
  add('POST', '/api/skydive/sessions/:id/navigate', async ({ params, body }) => a.skydive.navigate(params.id, need(body.url, 'url required'), { actor: 'operator' }));
  add('POST', '/api/skydive/sessions/:id/screenshot', async ({ params }) => a.skydive.screenshot(params.id, { actor: 'operator' }));
  add('POST', '/api/skydive/sessions/:id/extract', async ({ params }) => a.skydive.extract(params.id, { actor: 'operator' }));
  add('POST', '/api/skydive/sessions/:id/click', async ({ params, body }) => a.skydive.click(params.id, { ...body, actor: 'operator' }));
  add('POST', '/api/skydive/sessions/:id/type', async ({ params, body }) => a.skydive.type(params.id, { ...body, actor: 'operator' }));
  add('POST', '/api/skydive/sessions/:id/key', async ({ params, body }) => a.skydive.key(params.id, { ...body, actor: 'operator' }));
  add('POST', '/api/skydive/sessions/:id/scroll', async ({ params, body }) => a.skydive.scroll(params.id, { ...body, actor: 'operator' }));
  add('POST', '/api/skydive/sessions/:id/run', async ({ params, body }) => a.skydive.runTask(params.id, body || {}));
  add('POST', '/api/skydive/sessions/:id/human-steps/:stepId/resolve', ({ params, body }) => a.skydive.resolveHumanStep(params.id, params.stepId, body.resolution || 'completed'));
  add('POST', '/api/skydive/sessions/:id/renew-consent', ({ params, body }) => a.skydive.renewConsent(params.id, body || {}));
  add('GET', '/api/skydive/sessions/:id/export', async ({ params }) => a.skydive.exportSession(params.id));
  add('POST', '/api/skydive/sessions/:id/stop', async ({ params }) => a.skydive.stop(params.id, { actor: 'operator' }));

  // ---------- Real OS Desktop Visual Operator (Windows v1; explicit bounded consent) ----------
  add('GET', '/api/desktop/capabilities', () => a.desktopBridge.capabilities());
  add('GET', '/api/desktop/sessions', () => a.desktopBridge.list());
  add('GET', '/api/desktop/sessions/:id', ({ params }) => found(a.desktopBridge.get(params.id), 'desktop session'));
  add('POST', '/api/desktop/sessions/:id/capture', async ({ params, body }) => a.desktopBridge.capture(params.id, { actor: 'operator', clip: body.clip || null }));
  add('POST', '/api/desktop/sessions/:id/inspect', async ({ params, body }) => a.desktopBridge.inspect(params.id, { actor: 'operator', clip: body.clip || null }));
  add('POST', '/api/desktop/sessions/:id/find-template', async ({ params, body }) => a.desktopBridge.findTemplate(params.id, { ...body, actor: 'operator' }));
  add('POST', '/api/desktop/sessions/:id/crop-capture', async ({ params, body }) => a.desktopBridge.cropCapture(params.id, { ...body, actor: 'operator' }));
  add('POST', '/api/desktop/sessions/:id/act-on-template', async ({ params, body }) => a.desktopBridge.actOnTemplate(params.id, { ...body, actor: 'operator' }));
  add('POST', '/api/desktop/sessions/:id/clipboard-write-image', async ({ params, body }) => a.desktopBridge.clipboardWriteImage(params.id, { ...body, actor: 'operator' }));
  add('POST', '/api/desktop/sessions/:id/clipboard-read-image', async ({ params }) => a.desktopBridge.clipboardReadImage(params.id, { actor: 'operator' }));
  add('POST', '/api/desktop/sessions/:id/copy-template-to-clipboard', async ({ params, body }) => a.desktopBridge.copyTemplateToClipboard(params.id, { ...body, actor: 'operator' }));
  add('POST', '/api/desktop/sessions/:id/paste-own-clipboard-image', async ({ params, body }) => a.desktopBridge.pasteOwnClipboardImage(params.id, { ...(body || {}), actor: 'operator' }));
  add('POST', '/api/desktop/sessions/:id/move', async ({ params, body }) => a.desktopBridge.move(params.id, { ...body, actor: 'operator' }));
  add('POST', '/api/desktop/sessions/:id/click', async ({ params, body }) => a.desktopBridge.click(params.id, { ...body, actor: 'operator' }));
  add('POST', '/api/desktop/sessions/:id/type', async ({ params, body }) => a.desktopBridge.type(params.id, { ...body, actor: 'operator' }));
  add('POST', '/api/desktop/sessions/:id/key', async ({ params, body }) => a.desktopBridge.key(params.id, { ...body, actor: 'operator' }));
  add('POST', '/api/desktop/sessions/:id/scroll', async ({ params, body }) => a.desktopBridge.scroll(params.id, { ...body, actor: 'operator' }));
  add('POST', '/api/desktop/sessions/:id/run', async ({ params, body }) => a.desktopBridge.runTask(params.id, body || {}));
  add('POST', '/api/desktop/sessions/:id/renew-consent', ({ params, body }) => a.desktopBridge.renewConsent(params.id, body || {}));
  add('GET', '/api/desktop/sessions/:id/export', async ({ params }) => a.desktopBridge.exportSession(params.id));
  add('POST', '/api/desktop/sessions/:id/stop', async ({ params }) => a.desktopBridge.stop(params.id, { actor: 'operator' }));

  // ---------- Absorb: bounded web capture, downloader, crawler, provenance-first knowledge ----------
  add('GET', '/api/absorb/capabilities', async () => await a.absorb.capabilities());
  add('GET', '/api/absorb/documents', ({ url }) => a.absorb.listDocuments({ limit: Number(url.searchParams.get('limit')) || 50 }));
  add('GET', '/api/absorb/documents/:id/artifact', ({ params, res }) => {
    const doc = found(a.absorb.getDocument(params.id), 'absorb document');
    const root = path.resolve(a.cfg.home, 'absorb', 'artifacts');
    const full = path.resolve(a.cfg.home, doc.artifact_path || '');
    if (!full.startsWith(root + path.sep) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
      throw new HttpError(404, 'absorb artifact not found');
    }
    const bytes = fs.readFileSync(full);
    const ext = path.extname(full) || '.bin';
    res.writeHead(200, {
      'content-type': doc.mime || 'application/octet-stream',
      'content-length': bytes.length,
      'content-disposition': `attachment; filename="${doc.sha256.slice(0, 16)}${ext}"`,
      'x-sha256': doc.sha256,
    });
    res.end(bytes);
  });
  add('GET', '/api/absorb/jobs', ({ url }) => a.absorb.listJobs({ limit: Number(url.searchParams.get('limit')) || 50 }));
  add('POST', '/api/absorb/fetch', async ({ body }) => {
    const result = await a.absorb.fetchPage(need(body.url, 'url required'), { actor: 'operator' });
    return { document: result.document, textPreview: result.text.slice(0, 8000), links: result.links };
  });
  add('POST', '/api/absorb/download', async ({ body }) => a.absorb.download(need(body.url, 'url required'), { actor: 'operator' }));
  add('POST', '/api/absorb/crawl', async ({ body }) => a.absorb.crawl(need(body.url, 'url required'), { actor: 'operator', maxPages: body.maxPages || 3 }));
  add('POST', '/api/webview/navigate', async ({ body }) => a.webview.navigate(need(body.url, 'url required'), { actor: 'operator' }));
  add('POST', '/api/webview/back', async () => a.webview.back());
  add('POST', '/api/webview/forward', async () => a.webview.forward());
  add('GET', '/api/webview/state', () => a.webview.state());
  add('POST', '/api/webview/scrape', async ({ body }) => a.webview.scrape(need(body.url, 'url required'), { actor: 'operator' }));
  add('POST', '/api/webview/download', async ({ body }) => a.webview.download(need(body.url, 'url required'), { actor: 'operator' }));
  add('GET', '/api/webview/capabilities', () => a.webview.capabilities());
  add('POST', '/api/recording/assemble', async ({ body }) => a.recording.assemble({
    framesDir: need(body.framesDir, 'framesDir required'),
    fps: body.fps || 10,
    title: body.title || null,
    actor: 'operator',
  }));
  add('GET', '/api/recording/capabilities', () => a.recording.capabilities());
  add('GET', '/api/recording/loops', () => a.recording.listLoops());
  add('POST', '/api/recording/loops/start', async ({ body }) => {
    const sessionId = need(body.sessionId, 'sessionId required — recording harvests an already-consented desktop session');
    const session = a.desktopBridge.get(sessionId);
    if (!session) throw new HttpError(404, 'desktop session not found — start one first (consent discipline)');
    if (session.status !== 'running') throw new HttpError(409, `desktop session ${sessionId} is ${session.status}, not running`);
    const producer = async () => {
      const capture = await a.desktopBridge.capture(sessionId, { actor: 'operator' });
      return Buffer.from(capture.dataBase64, 'base64');
    };
    return await a.recording.startCaptureLoop({
      frameProducer: producer,
      intervalMs: body.intervalMs || 500,
      fps: body.fps || 2,
      maxFrames: body.maxFrames || 1200,
      title: body.title || null,
      actor: 'operator',
    });
  });
  add('POST', '/api/recording/loops/:id/stop', async ({ params }) => a.recording.stopCaptureLoop(params.id, { actor: 'operator' }));
  add('POST', '/api/absorb/knowledge', async ({ body }) => a.absorb.absorb(need(body.url, 'url required'), {
    actor: 'operator',
    extractFacts: body.extractFacts !== false,
    maxFacts: body.maxFacts || 6,
    model: body.model || null,
    allowRemote: body.allowRemote === true,
  }));
  add('GET', '/api/remote-desktop/sessions', () => a.remoteDesktop.listSessions());
  add('POST', '/api/remote-desktop/sessions', ({ body }) => a.remoteDesktop.createSession(body || {}));
  add('GET', '/api/agent-db/dbs', () => a.agentDb.listDbs());
  add('GET', '/api/agent-db/:db/tables', ({ params }) => a.agentDb.listTables(params.db));
  add('POST', '/api/agent-db/:db/query', ({ params, body }) => a.agentDb.queryData(params.db, need(body.sql, 'sql required'), body.params || [], { agentId: body.agentId || 'operator' }));
  add('POST', '/api/agent-db/:db/execute', ({ params, body }) => a.agentDb.executeData(params.db, need(body.sql, 'sql required'), body.params || [], { agentId: body.agentId || 'operator' }));

  // ---------- Dev Mode ----------
  add('GET', '/api/dev/worktrees', () => a.dev.worktrees.list());
  add('POST', '/api/dev/worktrees', ({ body }) => a.dev.worktrees.create(body || {}));
  add('DELETE', '/api/dev/worktrees/:id', ({ params }) => ({ removed: a.dev.worktrees.remove(params.id) }));
  add('POST', '/api/dev/prepush', ({ body }) => a.dev.prepush.scan(body || {}));
  add('POST', '/api/dev/pr-review', ({ body }) => a.dev.prReview.analyze(need(body.diff, 'diff required'), body));
  add('POST', '/api/dev/project-map', ({ body }) => a.dev.projectMap.scan(body.repoDir || a.cfg.workspaceDir, body));
  add('GET', '/api/dev/tickets', async ({ url }) => a.dev.tickets.searchJql(url.searchParams.get('jql') || ''));
  add('POST', '/api/dev/tickets/:key/brief', async ({ params }) => a.dev.tickets.draftBrief(params.key));
  add('POST', '/api/dev/tickets/:key/pickup', async ({ params, body }) => a.dev.tickets.pickupTicket(params.key, body || {}));
  add('GET', '/api/dev/stages', () => a.dev.stageEngine.listFrameworks());
  add('POST', '/api/dev/stages/start', ({ body }) => a.dev.stageEngine.start(need(body.framework, 'framework required'), body));
  add('POST', '/api/dev/stages/:runId/advance', ({ params, body }) => a.dev.stageEngine.advance(params.runId, body.artifacts || {}));
  add('POST', '/api/dev/sloplint', ({ body }) => a.dev.sloplint.lint(need(body.text, 'text required'), body));

  // ---------- Team Sync, Watch Relay, Instance Transfer ----------
  add('GET', '/api/team/snapshot/:collection', ({ params }) => a.teamSync.syncHub.snapshot(params.collection));
  add('POST', '/api/team/delta', ({ body }) => a.teamSync.syncHub.applyDelta(need(body.collection, 'collection required'), body.deltas || []));
  add('POST', '/api/team/export-instance', ({ body }) => a.teamSync.exportInstance(need(body.payload, 'payload required'), need(body.passphrase, 'passphrase required')));
  add('POST', '/api/team/import-instance', ({ body }) => a.teamSync.importInstance(need(body.bundle, 'bundle required'), need(body.passphrase, 'passphrase required')));
  add('POST', '/api/team/watch/pair', ({ body }) => a.teamSync.watchRelay.pairDevice(body.label || 'watch'));

  // ---------- Vault ----------
  add('GET', '/api/vault', ({ url }) => a.vault.list({ source: url.searchParams.get('source'), kind: url.searchParams.get('kind') }));
  add('POST', '/api/vault', ({ body }) => a.vault.set(body));
  add('DELETE', '/api/vault/:id', ({ params }) => ({ deleted: a.vault.delete(params.id) }));
  add('POST', '/api/vault/submit-secret', ({ body }) => a.vault.submitSecretPayload(need(body.idOrOrigin, 'idOrOrigin required'), need(body.targetUrl, 'targetUrl required'), body));

  // ---------- Voice ----------
  add('GET', '/api/voice/asr/models', () => a.voice.asr.listModels());
  add('GET', '/api/voice/tts/models', () => a.voice.tts.listModels());
  add('POST', '/api/voice/tts', async ({ body }) => a.voice.tts.synthesize(need(body.text, 'text required'), body));
  add('POST', '/api/voice/roundtrip', async ({ body }) => a.voice.dictation.loopbackRoundtrip(need(body.text, 'text required'), body));

  // ---------- Channels & Email ----------
  add('GET', '/api/channels', ({ url }) => a.channels.listPlaces({ kind: url.searchParams.get('kind') }));
  add('GET', '/api/channels/:id/history', ({ params, url }) => a.channels.channelHistory(params.id, { limit: +url.searchParams.get('limit') || 50 }));
  add('POST', '/api/channels/post', async ({ body }) => a.channels.post(body));
  add('POST', '/api/channels/assign', async ({ body }) => a.channels.channelAssign(body));
  add('POST', '/api/channels/reply', ({ body }) => a.channels.channelReply(body));

  add('GET', '/api/email/mailboxes', () => a.email.listMailboxes());
  add('GET', '/api/email/messages', ({ url }) => a.email.findEmails({ mailboxId: url.searchParams.get('mailboxId'), folder: url.searchParams.get('folder'), query: url.searchParams.get('q') || '' }));
  add('POST', '/api/email/send', async ({ body }) => a.email.sendEmail(body));

  // ---------- CRM ----------
  add('GET', '/api/crm/customers', ({ url }) => a.crm.findCustomers({ query: url.searchParams.get('q') || '', status: url.searchParams.get('status'), limit: +url.searchParams.get('limit') || 50 }));
  add('POST', '/api/crm/customers', ({ body }) => a.crm.upsertCustomer(body));
  add('GET', '/api/crm/customers/:id', ({ params }) => found(a.crm.getCustomer(params.id), 'customer'));
  add('GET', '/api/crm/payments', ({ url }) => a.crm.listPayments({ customerId: url.searchParams.get('customerId') }));
  add('GET', '/api/crm/proposals', ({ url }) => a.crm.listProposals({ status: url.searchParams.get('status') }));
  add('POST', '/api/crm/proposals', ({ body }) => a.crm.propose(body));
  add('POST', '/api/crm/proposals/:id', ({ params, body }) => a.crm.decideProposal(params.id, Boolean(body.approve), body.actor || 'operator'));
  add('POST', '/api/crm/stripe-sync', async () => a.stripeSync.syncOnce());
  add('POST', '/api/crm/import', ({ body }) => a.crm.importCsv(need(body.csv, 'csv required'), 'operator'));
  add('GET', '/api/crm/export', ({ url }) => ({ csv: a.crm.exportCsv({ status: url.searchParams.get('status') || null }) }));
  add('GET', '/api/crm/score/:id', ({ params }) => found(a.crm.scoreLead(params.id), 'score'));
  add('GET', '/api/crm/needs-attention', ({ url }) => a.crm.needsAttention({ days: +(url.searchParams.get('days') || 14) }));

  // ---------- Pocket Apps & Made Kits ----------
  add('GET', '/api/pocket', () => a.pocket.listApps());
  add('POST', '/api/pocket', ({ body }) => a.pocketKits.create(need(body.kit, 'kit required'), body));
  add('GET', '/api/pocket/made', () => a.madeKits.list());
  add('POST', '/api/pocket/made', ({ body }) => a.madeKits.create(body));
  add('POST', '/api/pocket/made/lint', ({ body }) => a.madeKits.lint(need(body.code, 'code required')));
  add('GET', '/api/pocket/:code', ({ params, req, url }) => {
    const app = found(a.pocket.getApp(params.code), 'pocket app');
    const hasAuthHeader = Boolean(req.headers.authorization);
    const guestToken = url.searchParams.get('guestToken');
    const adminOk = auth.authenticateRequest(req, url).ok;
    const guestOk = guestToken ? a.pocket.verifyGuestToken(params.code, guestToken).ok : false;
    if (hasAuthHeader && !adminOk) throw new HttpError(401, 'invalid authorization token');
    if (guestToken !== null && !guestOk) throw new HttpError(401, 'invalid guest token');
    const pinParam = url.searchParams.get('pin');
    const pinOk = pinParam !== null && a.pocket.verifyPin(params.code, pinParam);
    const authed = adminOk || guestOk || (app.hasPin ? pinOk : true);
    if (!authed) throw new HttpError(401, 'Pocket PIN required');
    return app;
  }, { public: true });
  add('POST', '/api/pocket/:code/act', ({ params, body }) => a.pocketKits.act(params.code, need(body.action, 'action required'), body.actor || 'guest'));
  add('GET', '/api/pocket/:code/qr.svg', ({ params, req, res }) => {
    const host = req.headers.host || `${a.cfg.host}:${a.cfg.port}`;
    const svg = a.pocket.qrSvg(params.code, `http://${host}`);
    res.writeHead(200, { 'content-type': 'image/svg+xml' });
    res.end(svg);
  });
  add('GET', '/api/pocket/:code/wall.zip', ({ params, res }) => {
    const zip = a.pocket.exportWallZip(params.code);
    res.writeHead(200, {
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename="wall-${params.code}.zip"`,
      'content-length': zip.length,
    });
    res.end(zip);
  });

  // ---------- Life, Zombie, Hosted Sites, Widgets, NEAR Intents ----------
  add('GET', '/api/life/moments', ({ url }) => a.life.listMoments({ kind: url.searchParams.get('kind'), status: url.searchParams.get('status') || 'active' }));
  add('POST', '/api/life/ingest', ({ body }) => a.life.ingest(body));
  add('GET', '/api/life/receipts', () => a.life.listReceipts());
  add('POST', '/api/life/undo/:id', ({ params }) => a.life.undo(params.id));

  add('GET', '/api/zombie/cases', ({ url }) => a.zombie.listCases({ status: url.searchParams.get('status') }));
  add('POST', '/api/zombie/scan', async ({ body }) => a.zombie.scan(body || {}));
  add('POST', '/api/zombie/cases/:id/decide', ({ params, body }) => a.zombie.decide(params.id, need(body.action, 'action required'), body));

  add('GET', '/api/sites', ({ url }) => a.sites.list({ includeExpired: url.searchParams.get('all') === '1' }));
  add('POST', '/api/sites', ({ body }) => a.sites.publish(body));
  add('DELETE', '/api/sites/:slug', ({ params }) => ({ deleted: a.sites.delete(params.slug) }));
  add('GET', '/sites/:slug/*', ({ params, url, res }) => {
    const prefix = `/sites/${encodeURIComponent(params.slug)}/`;
    const rel = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : 'index.html';
    const file = a.sites.resolveFile(params.slug, rel || 'index.html');
    if (!file || !file.ok) throw new HttpError(file?.status || 404, file?.error || 'site or file not found');
    res.writeHead(200, { 'content-type': file.contentType || SITE_MIME[path.extname(rel || 'index.html').toLowerCase()] || 'text/plain; charset=utf-8' });
    res.end(file.body);
  }, { public: true });
  add('GET', '/sites/:slug', ({ params, res }) => {
    const file = a.sites.resolveFile(params.slug, 'index.html');
    if (!file || !file.ok) throw new HttpError(file?.status || 404, file?.error || 'site not found');
    res.writeHead(200, { 'content-type': file.contentType || 'text/html; charset=utf-8' });
    res.end(file.body);
  }, { public: true });

  add('GET', '/api/widgets', () => a.widgets.list());
  add('POST', '/api/widgets', ({ body }) => a.widgets.save(body));
  add('GET', '/api/near/intents', () => a.nearIntents.listIntents());
  add('POST', '/api/near/intents', ({ body }) => a.nearIntents.createIntent(body));
  add('POST', '/api/near/intents/:id/approve', ({ params, body }) => a.nearIntents.approveAndSettle(params.id, body || {}));
}
