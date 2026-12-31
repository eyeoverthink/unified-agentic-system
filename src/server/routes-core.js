// Core HTTP Routes: Public, Auth/Connections, Status/Models/Policy, Agents/Evolution/Skills/Foundry,
// Missions/Verifier/Auditor/FlightSchool/Goals/Scenarios, Swarm/Workflows/Routines, Memory/Facts/Ledger/DNA/Membrane.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { issueReceipt } from '../core/receipt.js';
import { verifyReceipt } from '../core/receipt-verify.js';
import { encodeDna, decodeDna, encodeCodon, decodeCodon, gcContent, dnaHypervector } from '../core/dna.js';
import { edgeDoctor } from '../llm/edge-doctor.js';
import { NODE_TYPES } from '../workflows/engine.js';
import { dispatchDeepLink, parseDeepLink } from './deep-links.js';
import { newId } from '../core/util.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function registerCoreRoutes({ add, agency, auth, HttpError, need, found, hookLimit, meshLimit }) {
  const a = agency;

  // ---------- Public ----------
  add('GET', '/health', () => ({ ok: true, name: a.cfg.name, version: '1.0.0' }), { public: true });

  add('GET', '/.well-known/agent.json', () => ({
    name: a.cfg.name,
    description: 'Sovereign Unified Agentic System (EyeOverThink Agency + Devin + OpenBot + Kwant).',
    version: '1.0.0',
    protocol: 'eyeoverthink-mesh/1',
    identity: a.mesh.identity(),
    skills: a.agents.list().map((x) => ({ id: x.id, name: x.name, description: x.description })),
    endpoints: {
      mesh: '/mesh/inbox',
      identity: '/mesh/identity',
      hooks: '/hooks/{workflowId}',
      mcp: '/mcp',
      acp: '/api/acp',
      routinesIcs: '/routines/{token}.ics',
    },
  }), { public: true });

  add('GET', '/mesh/identity', () => a.mesh.identity(), { public: true });
  add('POST', '/mesh/inbox', async ({ body }) => a.mesh.receive(body), { public: true, limit: meshLimit });

  add('POST', '/hooks/:id', async ({ params, body, req }) => {
    if (!a.workflows.checkKey(params.id, req.headers['x-agency-key'])) {
      throw new HttpError(401, 'invalid workflow key');
    }
    return a.workflows.run(params.id, body || {});
  }, { public: true, limit: hookLimit });

  add('GET', '/routines/:token.ics', ({ params, res }) => {
    const token = String(params.token || '');
    const secret = a.store.kvGet('ical:feed_secret') || a.cfg.apiToken;
    const verified = a.automation.ical.verifyFeedToken(token, secret);
    if (!verified && token !== 'default') throw new HttpError(401, 'invalid iCal feed token');
    const routines = a.automation.scheduler.list();
    const ics = a.automation.ical.generateIcalFeed(routines, { calendarName: `${a.cfg.name} Routines` });
    res.writeHead(200, { 'content-type': 'text/calendar; charset=utf-8' });
    res.end(ics);
  }, { public: true });

  // ---------- Auth & One-Time kl1.* Signin ----------
  add('GET', '/api/auth/status', ({ req, url }) => auth.authenticateRequest(req, url), { public: true });

  add('POST', '/api/auth/signin', ({ body, res }) => {
    const token = need(body.token, 'token required');
    const result = auth.redeemSigninToken(token);
    if (!result.ok) throw new HttpError(401, result.reason);
    res.setHeader('set-cookie', result.cookie);
    return { ok: true, sessionId: result.sessionId, expiresAt: result.expiresAt };
  }, { public: true });

  add('POST', '/api/auth/device', ({ body }) => auth.createDeviceRequest({ label: body.label || 'browser' }), { public: true });

  add('POST', '/api/auth/signin-link', ({ body, req }) => {
    const host = req.headers.host || `${a.cfg.host}:${a.cfg.port}`;
    return auth.createSigninLink({ baseUrl: body.baseUrl || `http://${host}`, ttlMs: body.ttlMs, label: body.label });
  });

  add('GET', '/api/signin/requests', () => auth.listSigninRequests());
  add('POST', '/api/signin/requests/:id/approve', ({ params }) => found(auth.decideSigninRequest(params.id, true), 'signin request'));
  add('POST', '/api/signin/requests/:id/deny', ({ params }) => found(auth.decideSigninRequest(params.id, false), 'signin request'));
  add('GET', '/api/signin/sessions', () => auth.listSessions());
  add('DELETE', '/api/signin/sessions/:id', ({ params }) => ({ revoked: auth.revokeSession(params.id) }));

  // External Agent Connections (`agent_connections`)
  add('GET', '/api/agent-connections', () => auth.listAgentConnections());
  add('POST', '/api/agent-connections', ({ body }) => auth.createAgentConnection({
    name: need(body.name, 'name required'),
    spaces: body.spaces || ['default'],
    bots: body.bots || ['*'],
  }));
  add('DELETE', '/api/agent-connections/:id', ({ params }) => ({ deleted: auth.deleteAgentConnection(params.id) }));
  add('GET', '/api/agent-connections/calls', ({ url }) => auth.listAgentConnectionCalls(url.searchParams.get('connectionId'), +url.searchParams.get('limit') || 100));
  add('POST', '/api/v1/connect', ({ body, req }) => {
    const hdr = req.headers.authorization || '';
    const tok = hdr.startsWith('Bearer ') ? hdr.slice(7).trim() : body.token;
    const chk = auth.authenticateAgentConnection(tok, {
      spaceId: body.spaceId || 'default',
      botId: body.botId || null,
      method: body.method || 'connect',
    });
    if (!chk.ok) throw new HttpError(403, chk.reason);
    return chk;
  }, { public: true });

  // Deep Links
  add('POST', '/api/deep-link/parse', ({ body }) => parseDeepLink(need(body.uri, 'uri required')));
  add('POST', '/api/deep-link/dispatch', async ({ body }) => dispatchDeepLink(a, need(body.uri, 'uri required')));

  // ---------- Core Status, Models, Laya, Policy, Updater ----------
  add('GET', '/api/status', () => a.status());
  add('GET', '/api/models', () => a.router.status());
  add('POST', '/api/models/refresh', async () => { await a.router.refresh(); return a.router.status(); });
  add('GET', '/api/models/drivers', () => a.router.driverSpecs());
  add('GET', '/api/models/profiles', ({ url }) => a.router.listProfiles({ enabledOnly: url.searchParams.get('enabled') === '1' }));
  add('POST', '/api/models/profiles', ({ body }) => a.router.registerDriver(need(body.driver, 'driver required'), body));
  add('GET', '/api/models/profiles/:id/usage', ({ params }) => found(a.router.getProfile(params.id), 'profile'));
  add('POST', '/api/models/profiles/:id/limit', ({ params, body }) => {
    a.router.setProfileLimitedUntil(params.id, Date.now() + (Number(body.ms) || 60000));
    return a.router.getProfile(params.id);
  });
  add('POST', '/api/laya/route', ({ body }) => a.laya.route(need(body.message, 'message required'), { threadId: body.threadId || null }));
  add('POST', '/api/laya/correct', ({ body }) => a.laya.addRouteExample({
    text: need(body.text, 'text required'),
    agentId: need(body.agentId, 'agentId required'),
    threadId: body.threadId || null,
  }));

  add('GET', '/api/tools', () => a.tools.catalog());
  add('POST', '/api/tools/:name/call', async ({ params, body }) => a.tools.call(params.name, body.args || {}, { agentId: body.agentId || 'operator', privacy: body.privacy || 'normal', writ: body.writ || null }));
  add('GET', '/api/config', () => ({
    name: a.cfg.name,
    host: a.cfg.host,
    port: a.cfg.port,
    models: a.cfg.models,
    limits: a.cfg.limits,
    security: a.cfg.security,
    dream: a.cfg.dream,
    edge: a.cfg.edge,
    home: a.cfg.home,
    workspace: a.cfg.workspaceDir,
    projectRoot: ROOT,
  }));

  add('GET', '/api/policy', () => a.policy.getPolicy());
  add('POST', '/api/policy', ({ body }) => a.policy.updatePolicy(body, { persist: Boolean(body.persist) }));
  add('POST', '/api/policy/mode', ({ body }) => ({ permissionMode: a.policy.setPermissionMode(need(body.mode, 'mode required')) }));
  add('GET', '/api/policy/audit', ({ url }) => a.policy.auditLog(+url.searchParams.get('limit') || 100));

  add('GET', '/api/updater/status', () => a.updater.status());
  add('POST', '/api/updater/check', async ({ body }) => a.updater.checkForUpdates(body || {}));

  // ---------- Agents, Presets, Team Packs, Profiles, Importers, Evolution, Exams, Forge ----------
  add('GET', '/api/agents', ({ url }) => a.agents.list({ includeDisabled: url.searchParams.get('all') === '1' }));
  add('GET', '/api/agents/presets', () => a.agents.listPresets());
  add('GET', '/api/agents/team-packs', () => a.agents.listTeamPacks());
  add('POST', '/api/agents/team-packs/:id/apply', ({ params }) => a.agents.applyTeamPack(params.id, new Set(a.tools.names())));
  add('GET', '/api/agents/profiles', () => a.profiles.listProfiles());
  add('POST', '/api/agents/profiles', ({ body }) => a.profiles.writeProfile(need(body.name, 'name required'), body));
  add('POST', '/api/agents/import-workspace', ({ body }) => a.importers.importWorkspace(body.workspaceDir || a.cfg.workspaceDir, body));
  add('POST', '/api/spaces/export-move', ({ body }) => a.importers.exportSpaceMove(body || {}));
  add('POST', '/api/spaces/import-move', ({ body }) => a.importers.importSpaceMove(need(body.bundle, 'bundle required'), body));
  add('POST', '/api/cloud-setup/blueprint', ({ body }) => a.importers.buildCloudSetupBlueprint(body.workspaceDir || a.cfg.workspaceDir, body));

  add('GET', '/api/agents/pick', ({ url }) => a.pickAnswerer(need(url.searchParams.get('task'), 'task required')));
  add('GET', '/api/agents/:id', ({ params }) => found(a.agents.get(params.id), 'agent'));
  add('POST', '/api/agents', ({ body }) => a.agents.upsert({ ...body, source: 'custom' }));
  add('POST', '/api/agents/:id/enabled', ({ params, body }) => a.agents.setEnabled(params.id, Boolean(body.enabled)));
  add('DELETE', '/api/agents/:id', ({ params }) => ({ removed: a.agents.remove(params.id) }));
  add('POST', '/api/agents/:id/ask', async ({ params, body }) => a.ask(params.id, need(body.task, 'task required'), { privacy: body.privacy, sessionId: body.sessionId }));
  add('POST', '/api/agents/:id/btw', async ({ params, body }) => a.runtime.btw(body.sessionId || body.context || '', need(body.question, 'question required'), { agentId: params.id, privacy: body.privacy || 'normal' }));

  const evoOpts = (body) => ({
    population: body.population || 4,
    repeats: body.repeats || 2,
    generations: body.generations || 1,
    confirm: body.confirm !== false,
    patience: body.patience ?? 2,
    adaptive: body.adaptive !== false,
    holdout: body.holdout !== false,
    holdoutRepeats: body.holdoutRepeats || 3,
    alpha: body.alpha ?? 0.1,
    maxConfirmRounds: body.maxConfirmRounds || 3,
  });
  add('POST', '/api/agents/:id/evolve', ({ params, body }) => a.evolution.start(params.id, evoOpts(body)));
  add('POST', '/api/evolution/fleet', ({ body }) => a.evolution.start(need(Array.isArray(body.agents) && body.agents.length ? body.agents : null, 'agents[] required'), evoOpts(body)));
  add('POST', '/api/evolution/calibrate', ({ body }) => a.evolution.start(need(Array.isArray(body.agents) && body.agents.length ? body.agents : null, 'agents[] required'), { kind: 'calibrate', repeats: body.repeats || 3 }));
  add('POST', '/api/exams', ({ body }) => a.evolution.start(need(Array.isArray(body.agents) && body.agents.length ? body.agents : null, 'agents[] required'), { kind: 'exam', count: body.count || 6, repeats: body.repeats || 3 }));
  add('GET', '/api/agents/:id/exams', ({ params }) => a.examiner.list(params.id).map(({ program, ...r }) => ({ ...r, hasProgram: Boolean(program) })));
  add('GET', '/api/agents/:id/calibration', ({ params }) => a.evolution.calibration(params.id));
  add('GET', '/api/evolution/jobs', () => a.evolution.listJobs());
  add('GET', '/api/evolution/active', () => (a.evolution.active ? a.evolution.job(a.evolution.active) : null));
  add('GET', '/api/agents/:id/lineage', ({ params }) => a.evolution.lineage(params.id));
  add('GET', '/api/evolution/jobs/:id', ({ params }) => found(a.evolution.job(params.id), 'evolution job'));
  add('POST', '/api/evolution/jobs/:id/cancel', ({ params }) => ({ cancelled: a.evolution.cancel(params.id) }));
  add('GET', '/api/agents/:id/evolution', ({ params }) => a.evolution.history(params.id));
  add('GET', '/api/agents/:id/organism', ({ params }) => a.agents.exportOrganism(params.id, a.memory.playbook(params.id, 10).map((p) => p.content)));
  add('POST', '/api/organisms/import', ({ body }) => a.agents.importOrganism(need(body.plasmid, 'plasmid required')));
  add('POST', '/api/agents/import-manifests', ({ body }) => a.agents.importManifests(need(body.dirs, 'dirs required'), new Set(a.tools.names())));
  add('POST', '/api/forge', async ({ body }) => a.forge.create(need(body.description, 'description required')));
  add('POST', '/api/forge/roster', async ({ body }) => a.forge.roster({ business: need(body.business, 'business required'), model: body.model, goal: need(body.goal, 'goal required'), count: body.count, commit: Boolean(body.commit) }));

  // ---------- Agent Spawning / Lifecycle Management ----------
  add('GET', '/api/agent-manager/agents', ({ url }) => a.agentManager.list({ includeRetired: url.searchParams.get('all') !== '0' }));
  add('GET', '/api/agent-manager/stats', () => ({ stats: a.agentManager.stats(), capabilities: a.agentManager.capabilities() }));
  add('GET', '/api/agent-manager/agents/:id/lineage', ({ params }) => ({
    tree: a.agentManager.tree(params.id),
    lifecycle: a.agentManager.lifecycle(params.id),
    events: a.agentManager.spawnEvents(params.id),
  }));
  add('POST', '/api/agent-manager/spawn', async ({ body }) => {
    const hasSpec = body.name && body.role && body.prompt;
    const out = await a.agentManager.spawn({
      parentId: body.parentId || null,
      spec: hasSpec ? {
        name: body.name, role: body.role, prompt: body.prompt,
        description: body.description, modelRole: body.modelRole, tools: body.tools, id: body.id,
      } : null,
      description: body.description,
      purpose: body.purpose,
      actor: 'operator',
      canSpawn: Boolean(body.canSpawn),
      maxChildren: body.maxChildren,
    });
    return { agent: out.agent, lifecycle: out.lifecycle, designModel: out.designModel };
  });
  add('POST', '/api/agent-manager/agents/:id/assign', async ({ params, body }) =>
    a.agentManager.assign(params.id, need(body.task, 'task required'), { actor: 'operator', privacy: body.privacy || 'private' }));
  add('POST', '/api/agent-manager/agents/:id/pause', ({ params, body }) => a.agentManager.pause(params.id, { actor: 'operator', reason: body.reason || '' }));
  add('POST', '/api/agent-manager/agents/:id/resume', ({ params }) => a.agentManager.resume(params.id, { actor: 'operator' }));
  add('POST', '/api/agent-manager/agents/:id/retire', ({ params, body }) => a.agentManager.retire(params.id, { actor: 'operator', reason: need(body.reason, 'retirement reason required') }));

  // ---------- User-Centric Teaching Loop ----------
  add('GET', '/api/teaching/teachings', ({ url }) => a.teaching.list({
    status: url.searchParams.get('status') || null,
    agentId: url.searchParams.get('agentId') || null,
  }));
  add('GET', '/api/teaching/stats', () => ({ stats: a.teaching.stats(), capabilities: a.teaching.capabilities() }));
  add('GET', '/api/teaching/teachings/:id', ({ params }) => {
    const t = a.teaching.get(params.id);
    if (!t) throw Object.assign(new Error('teaching not found'), { status: 404 });
    return { teaching: t, events: a.teaching.events(params.id), evals: a.teaching.evals(params.id) };
  });
  add('POST', '/api/teaching/teach', async ({ body }) => a.teaching.teach({ ...body, statement: need(body.statement, 'statement required'), actor: 'operator' }));
  add('POST', '/api/teaching/correct', async ({ body }) => a.teaching.captureCorrection({
    agentId: body.agentId, task: need(body.task, 'task required'), wrong: body.wrong,
    correction: need(body.correction, 'correction required'), statement: body.statement, actor: 'operator',
  }));
  add('POST', '/api/teaching/teachings/:id/confirm', async ({ params }) => a.teaching.confirm(params.id, { actor: 'operator' }));
  add('POST', '/api/teaching/teachings/:id/reject', ({ params, body }) => a.teaching.reject(params.id, { actor: 'operator', reason: body.reason || '' }));
  add('POST', '/api/teaching/teachings/:id/retire', ({ params, body }) => a.teaching.retire(params.id, { actor: 'operator', reason: body.reason || '' }));
  add('POST', '/api/teaching/teachings/:id/feedback', ({ params, body }) => a.teaching.feedback(params.id, Boolean(body.positive), { actor: 'operator', note: body.note || '' }));
  add('POST', '/api/teaching/teachings/:id/evaluate', async ({ params, body }) => a.teaching.evaluate(params.id, { ...body, task: need(body.task, 'task required'), actor: 'operator' }));
  add('POST', '/api/teaching/teachings/:id/exam', ({ params, body }) => a.teaching.createExam(params.id, {
    agentId: need(body.agentId, 'agentId required'), task: need(body.task, 'task required'),
    answer: need(body.answer, 'answer required'), match: body.match, split: body.split, actor: 'operator',
  }));

  // ---------- Media Creation Hub ----------
  add('GET', '/api/media/capabilities', () => ({
    media: a.media.capabilities(),
    comfyui: a.comfyui.capabilities(),
    assets: a.mediaAssets.stats(),
  }));
  add('GET', '/api/media/assets', ({ url }) => a.mediaAssets.list({
    kind: url.searchParams.get('kind') || null,
    source: url.searchParams.get('source') || null,
    q: url.searchParams.get('q') || null,
    limit: +url.searchParams.get('limit') || 60,
  }));
  add('GET', '/api/media/assets/:id', ({ params }) => {
    const asset = a.mediaAssets.get(params.id);
    if (!asset) throw Object.assign(new Error('media asset not found'), { status: 404 });
    return asset;
  });
  add('GET', '/api/media/assets/:id/artifact', ({ params, res }) => {
    const { asset, buf } = a.mediaAssets.readArtifact(params.id);
    res.writeHead(200, {
      'content-type': asset.mime,
      'content-length': buf.length,
      'content-disposition': `inline; filename="${(asset.title || asset.id).replace(/[^\w. -]/g, '_')}"`,
      'x-sha256': asset.sha256,
    });
    res.end(buf);
    return null;
  });
  add('POST', '/api/media/import', ({ body }) => a.mediaAssets.importFile(need(body.path, 'path required'), {
    title: body.title, tags: body.tags, actor: 'operator',
  }));
  add('POST', '/api/media/assets/:id/retitle', ({ params, body }) => a.mediaAssets.retitle(params.id, need(body.title, 'title required'), { actor: 'operator' }));

  add('GET', '/api/media/graphs', () => a.media.listGraphs({}));
  add('GET', '/api/media/graphs/:id', ({ params }) => {
    const g = a.media.graphWithSource(params.id);
    if (!g) throw Object.assign(new Error('media graph not found'), { status: 404 });
    return g;
  });
  add('POST', '/api/media/graphs', ({ body }) => a.media.saveGraph({
    name: need(body.name, 'name required'), graph: need(body.graph, 'graph required'),
    parentId: body.parentId || null, notes: body.notes || '', actor: 'operator',
  }));
  add('POST', '/api/media/graphs/validate', ({ body }) => a.media.validateGraphSource(need(body.graph, 'graph required')));
  add('POST', '/api/media/generate-image', ({ body }) => a.media.generateImage({
    prompt: need(body.prompt, 'prompt required — generation without intent is meaningless'),
    negative: body.negative, checkpoint: need(body.checkpoint, 'checkpoint required — inventory names come from /api/media/nodes; never substituted'),
    width: body.width, height: body.height, steps: body.steps, cfg: body.cfg, seed: body.seed,
    sampler: body.sampler, scheduler: body.scheduler, actor: 'operator',
  }));
  add('POST', '/api/media/generate-inpaint', ({ body }) => a.media.generateInpaint({
    assetId: need(body.assetId, 'assetId required — inpainting repairs an existing asset, never creates from nothing'),
    maskAssetId: need(body.maskAssetId, 'maskAssetId required — inpainting without a mask is img2img, honestly a different lane'),
    prompt: need(body.prompt, 'prompt required — generation without intent is meaningless'),
    negative: body.negative, checkpoint: need(body.checkpoint, 'checkpoint required — inventory names come from /api/media/nodes; never substituted'),
    noiseMask: body.noiseMask, denoise: body.denoise, steps: body.steps, cfg: body.cfg, seed: body.seed,
    sampler: body.sampler, scheduler: body.scheduler, actor: 'operator',
  }));
  add('POST', '/api/media/generate-img2img', ({ body }) => a.media.generateImg2Img({
    assetId: need(body.assetId, 'assetId required — img2img creates from an existing asset, never from nothing'),
    prompt: need(body.prompt, 'prompt required — generation without intent is meaningless'),
    negative: body.negative, checkpoint: need(body.checkpoint, 'checkpoint required — inventory names come from /api/media/nodes; never substituted'),
    denoise: body.denoise, steps: body.steps, cfg: body.cfg, seed: body.seed,
    sampler: body.sampler, scheduler: body.scheduler, actor: 'operator',
  }));
  add('POST', '/api/media/generate-music', ({ body }) => a.media.generateMusic({
    tags: need(body.tags, 'tags required — music without intent is meaningless'),
    lyrics: body.lyrics, unet: body.unet, clip1: body.clip1, clip2: body.clip2, vae: body.vae,
    seconds: body.seconds, bpm: body.bpm, keyscale: body.keyscale, timesignature: body.timesignature,
    language: body.language, seed: body.seed, steps: body.steps, actor: 'operator',
  }));
  add('POST', '/api/media/generate-video', ({ body }) => a.media.generateVideo({
    prompt: need(body.prompt, 'prompt required — generation without intent is meaningless'),
    negative: body.negative, unet: body.unet, clip: body.clip, vae: body.vae,
    width: body.width, height: body.height, frames: body.frames, fps: body.fps,
    steps: body.steps, cfg: body.cfg, seed: body.seed, audioAssetId: body.audioAssetId, actor: 'operator',
  }));
  add('POST', '/api/media/generate-model3d', ({ body }) => a.media.generateModel3D({
    assetId: need(body.assetId, 'assetId required — image-to-3D creates from an existing asset, never from nothing'),
    checkpoint: body.checkpoint, resolution: body.resolution, octreeResolution: body.octreeResolution,
    numChunks: body.numChunks, steps: body.steps, cfg: body.cfg, seed: body.seed, threshold: body.threshold, actor: 'operator',
  }));
  add('POST', '/api/media/generate-img2video', ({ body }) => a.media.generateImg2Video({
    assetId: need(body.assetId, 'assetId required — image-to-video creates from an existing asset, never from nothing'),
    prompt: need(body.prompt, 'prompt required — generation without intent is meaningless'),
    negative: body.negative, unet: body.unet, clip: body.clip, vae: body.vae,
    width: body.width, height: body.height, frames: body.frames, fps: body.fps,
    steps: body.steps, cfg: body.cfg, seed: body.seed, audioAssetId: body.audioAssetId, actor: 'operator',
  }));
  add('POST', '/api/media/generate-flf-video', ({ body }) => a.media.generateFlfVideo({
    startAssetId: need(body.startAssetId, 'startAssetId required — first-last-frame video composes two keyframes, never none'),
    endAssetId: need(body.endAssetId, 'endAssetId required — first-last-frame video composes two keyframes, never one'),
    prompt: need(body.prompt, 'prompt required — generation without intent is meaningless'),
    negative: body.negative, unet: body.unet, clip: body.clip, vae: body.vae,
    width: body.width, height: body.height, frames: body.frames, fps: body.fps,
    steps: body.steps, cfg: body.cfg, seed: body.seed, audioAssetId: body.audioAssetId, actor: 'operator',
  }));

  add('GET', '/api/media/jobs', () => a.media.listJobs({}));
  add('GET', '/api/media/jobs/:id', ({ params }) => {
    const j = a.media.job(params.id);
    if (!j) throw Object.assign(new Error('media job not found'), { status: 404 });
    return j;
  });
  add('POST', '/api/media/generate', async ({ body }) => a.media.generate({
    graphId: body.graphId || null, graph: body.graph || null, actor: 'operator',
  }));
  add('POST', '/api/media/jobs/:id/collect', async ({ params }) => a.media.collect(params.id, { actor: 'operator' }));
  add('GET', '/api/media/comfyui/status', async () => a.media.status());
  add('GET', '/api/media/comfyui/nodes', async () => a.media.nodeInventory());

  // ---------- Weights & Training ----------
  add('GET', '/api/weights/capabilities', () => ({
    inventory: a.weightInventory.stats(),
    boundary: 'orchestration-only: the IDE scans, inventories, downloads with integrity proofs, builds datasets from real teachings, and runs the operator\'s own trainer command as a managed subprocess. No training math, GPU management, or weight merging happens inside the IDE.',
    trainerConfigured: Boolean(a.training.trainerCommand),
    caps: { scanDepth: 7, downloadMaxGB: 50, activeTrainingJobs: 3, datasetExamplesMax: 50000 },
  }));
  add('GET', '/api/weights', ({ url }) => a.weightInventory.list({
    format: url.searchParams.get('format') || null, source: url.searchParams.get('source') || null,
    present: url.searchParams.has('present') ? url.searchParams.get('present') !== '0' : null,
    limit: Number(url.searchParams.get('limit')) || 200,
  }));
  add('POST', '/api/weights/scan', async ({ body }) => {
    const dirs = Array.isArray(body.dirs) ? body.dirs.slice(0, 8) : null;
    if (!dirs?.length) throw Object.assign(new Error('dirs array required'), { status: 400 });
    return a.weightInventory.scanDirectories(dirs, { actor: 'operator' });
  });
  add('POST', '/api/weights/scan-ollama', async () => a.weightInventory.scanOllama({ actor: 'operator' }));
  add('POST', '/api/weights/:id/hash', async ({ params }) => a.weightInventory.hashWeight(params.id, { actor: 'operator' }));

  add('GET', '/api/weights/downloads', () => a.downloads.list({}));
  add('POST', '/api/weights/downloads', async ({ body }) => a.downloads.start({
    url: need(body.url, 'url required'), destPath: body.destPath || null, sha256: body.sha256 || null, actor: 'operator',
  }));
  add('POST', '/api/weights/downloads/:id/cancel', ({ params }) => a.downloads.cancel(params.id, { actor: 'operator' }));

  add('GET', '/api/training/datasets', () => a.training.listDatasets({}));
  add('POST', '/api/training/datasets', ({ body }) => a.training.buildDataset({
    name: need(body.name, 'name required'), kinds: body.kinds || null, minConfidence: body.minConfidence, actor: 'operator',
  }));
  add('POST', '/api/training/validate', ({ body }) => a.training.validate(body.spec || {}));
  add('GET', '/api/training/jobs', () => a.training.listJobs({}));
  add('GET', '/api/training/jobs/:id', ({ params }) => {
    const j = a.training.getJob(params.id);
    if (!j) throw Object.assign(new Error('training job not found'), { status: 404 });
    return j;
  });
  add('GET', '/api/training/jobs/:id/log', ({ params, url }) => a.training.logTail(params.id, { bytes: Number(url.searchParams.get('bytes')) || 8192 }));
  add('POST', '/api/training/jobs', async ({ body }) => a.training.submit({
    name: need(body.name, 'name required'), spec: body.spec || {}, datasetId: need(body.datasetId, 'datasetId required'), actor: 'operator',
  }));
  add('POST', '/api/training/jobs/:id/cancel', ({ params }) => a.training.cancel(params.id, { actor: 'operator' }));

  // ---------- Model Command Center ----------
  add('GET', '/api/model-center/capabilities', async () => a.modelCenter.capabilities());
  add('GET', '/api/model-center/status', () => a.modelCenter.status());
  add('GET', '/api/model-center/tailscale', () => a.modelCenter.tailscaleStatus());
  add('POST', '/api/model-center/tailscale/probe', ({ body }) => a.modelCenter.probeTailscaleServices({ host: need(body.host, 'host required'), ports: body.ports, actor: 'operator' }));

  add('GET', '/api/model-center/runtimes', () => a.llamaRuntimes.list({}));
  add('POST', '/api/model-center/runtimes', async ({ body }) => a.llamaRuntimes.start({
    weightId: body.weightId || null,
    modelPath: body.modelPath || null,
    alias: body.alias || null,
    host: body.host || '127.0.0.1',
    port: Number(body.port) || 0,
    ctxSize: body.ctxSize,
    gpuLayers: body.gpuLayers,
    device: body.device || null,
    threads: body.threads,
    exposeTailnet: Boolean(body.exposeTailnet),
    startupTimeoutMs: body.startupTimeoutMs,
    actor: 'operator',
  }));
  add('POST', '/api/model-center/runtimes/:id/stop', async ({ params }) => a.llamaRuntimes.stop(params.id, { actor: 'operator' }));
  add('POST', '/api/model-center/runtimes/:id/smoke', async ({ params, body }) => a.llamaRuntimes.smoke(params.id, { prompt: body.prompt }));
  add('GET', '/api/model-center/runtimes/:id/log', ({ params, url }) => a.llamaRuntimes.logTail(params.id, { bytes: Number(url.searchParams.get('bytes')) || 8192 }));

  add('GET', '/api/model-center/endpoints', () => a.modelCenter.listEndpoints({}));
  add('POST', '/api/model-center/endpoints', async ({ body }) => a.modelCenter.registerEndpoint({ ...body, actor: 'operator' }));
  add('POST', '/api/model-center/endpoints/:id/probe', async ({ params }) => a.modelCenter.probeEndpoint(params.id, { actor: 'operator' }));
  add('POST', '/api/model-center/endpoints/:id/enabled', ({ params, body }) => a.modelCenter.setEndpointEnabled(params.id, Boolean(body.enabled), { actor: 'operator' }));
  add('POST', '/api/model-center/endpoints/:id/model', ({ params, body }) => a.modelCenter.setEndpointModel(params.id, need(body.model, 'model required'), { actor: 'operator' }));
  add('DELETE', '/api/model-center/endpoints/:id', ({ params }) => a.modelCenter.deleteEndpoint(params.id, { actor: 'operator' }));

  add('GET', '/api/model-center/hf/search', async ({ url }) => a.modelCenter.searchHf({
    query: need(url.searchParams.get('query'), 'query required'),
    format: url.searchParams.get('format') || 'gguf',
    limit: Number(url.searchParams.get('limit')) || 12,
    tokenVaultId: url.searchParams.get('tokenVaultId') || null,
  }));
  add('GET', '/api/model-center/hf/files', async ({ url }) => a.modelCenter.hfFiles({
    repo: need(url.searchParams.get('repo'), 'repo required'),
    revision: url.searchParams.get('revision') || 'main',
    tokenVaultId: url.searchParams.get('tokenVaultId') || null,
  }));
  add('POST', '/api/model-center/hf/download', async ({ body }) => a.modelCenter.downloadHf({
    repo: need(body.repo, 'repo required'),
    file: need(body.file, 'file required'),
    revision: body.revision || 'main',
    tokenVaultId: body.tokenVaultId || null,
    actor: 'operator',
  }));

  add('GET', '/api/model-center/agents', () => a.modelCenter.listBoundAgents({}));
  add('POST', '/api/model-center/agents', ({ body }) => a.modelCenter.createAgent({ ...body, actor: 'operator' }));
  add('POST', '/api/model-center/crew', ({ body }) => a.modelCenter.createCrew({ ...body, actor: 'operator' }));

  // ---------- Feeds ----------
  add('GET', '/api/feeds/capabilities', () => ({
    ...a.feeds.stats(),
    boundary: 'public feeds only — no login scraping, no posting, no recommendation inference; feed XML is parsed as data and never rendered as executable HTML',
    caps: { feedMaxMB: 4, itemsPerPoll: 200, redirects: 4 },
  }));
  add('GET', '/api/feeds', () => a.feeds.listFeeds());
  add('POST', '/api/feeds', async ({ body }) => a.feeds.subscribe({ url: need(body.url, 'url required'), actor: 'operator' }));
  add('POST', '/api/feeds/youtube', async ({ body }) => {
    const { youtubeFeedUrl } = await import('../feeds/engine.js');
    const url = youtubeFeedUrl({ channelId: body.channelId || null, playlistId: body.playlistId || null, user: body.user || null });
    return a.feeds.subscribe({ url, actor: 'operator' });
  });
  add('POST', '/api/feeds/poll', async ({ body }) => a.feeds.poll({ feedId: body.feedId || null, actor: 'operator' }));
  add('POST', '/api/feeds/:id/unsubscribe', ({ params }) => a.feeds.unsubscribe(params.id, { actor: 'operator' }));
  add('POST', '/api/feeds/:id/read-all', ({ params }) => a.feeds.markAllRead(params.id, { actor: 'operator' }));
  add('GET', '/api/feeds/items', ({ url }) => a.feeds.items({
    feedId: url.searchParams.get('feedId') || null,
    read: url.searchParams.has('read') ? url.searchParams.get('read') === '1' : null,
    flagged: url.searchParams.has('flagged') ? url.searchParams.get('flagged') === '1' : null,
    limit: Number(url.searchParams.get('limit')) || 60,
    offset: Number(url.searchParams.get('offset')) || 0,
  }));
  add('POST', '/api/feeds/items/:id/mark', ({ params, body }) => a.feeds.markItem(params.id, {
    read: body.read ?? null, flagged: body.flagged ?? null, actor: 'operator',
  }));

  // ---------- Creations, Snapshots & Export ----------
  add('GET', '/api/creations/capabilities', () => ({
    ...a.creations.stats(),
    boundary: 'catalogs, hashes, snapshots, and exports real files — it does not slice, print, simulate, render, or sync continuously',
    caps: { scanFileMaxMB: 64, snapshotFileMaxMB: 64 },
  }));
  add('GET', '/api/creations', ({ url }) => a.creations.list({
    kind: url.searchParams.get('kind') || null,
    project: url.searchParams.get('project') || null,
    limit: Number(url.searchParams.get('limit')) || 200,
  }));
  add('POST', '/api/creations/register', ({ body }) => a.creations.register({
    filePath: need(body.filePath, 'filePath required'), title: body.title || null, project: body.project || null,
    source: 'operator', actor: 'operator',
  }));
  add('POST', '/api/creations/scan', ({ body }) => a.creations.scan({ dir: body.dir || '', actor: 'operator' }));
  add('GET', '/api/creations/:id/verify', ({ params }) => a.creations.verify(params.id));
  add('POST', '/api/creations/export', ({ body }) => a.snapshots.exportCreations({
    registry: a.creations, kind: body.kind || null, project: body.project || null, actor: 'operator',
  }));
  add('GET', '/api/snapshots', () => a.snapshots.list());
  add('POST', '/api/snapshots', ({ body }) => a.snapshots.capture({ label: body.label || '', dir: body.dir || '', actor: 'operator' }));
  add('GET', '/api/snapshots/diff', ({ url }) => a.snapshots.diff(need(url.searchParams.get('a'), 'a required'), need(url.searchParams.get('b'), 'b required')));
  add('GET', '/api/snapshots/:id/verify', ({ params }) => a.snapshots.verify(params.id));
  add('POST', '/api/snapshots/:id/export', ({ params }) => a.snapshots.exportSnapshot({ id: params.id, actor: 'operator' }));
  add('GET', '/api/exports/:file', ({ params, res }) => {
    const file = path.basename(params.file); // no traversal
    const full = path.join(a.cfg.exportDir, file);
    if (!fs.existsSync(full)) throw Object.assign(new Error('export not found'), { status: 404 });
    const buf = fs.readFileSync(full); // buffered like media artifacts — the router finalizes non-ended responses
    res.writeHead(200, { 'content-type': 'application/gzip', 'content-disposition': `attachment; filename="${file}"`, 'content-length': buf.length });
    res.end(buf);
    return null;
  });

  // ---------- Ouroboros measured-change loop ----------
  add('GET', '/api/ouroboros', () => ({
    projects: a.ouroboros.listProjects(),
    stats: a.ouroboros.stats(),
    boundary: 'the loop judges mutations by before/after measurement with the project verification command — it does not invent improvements, and regressed changes are rolled back byte-for-byte',
  }));
  add('POST', '/api/ouroboros/projects', ({ body }) => a.ouroboros.registerProject({
    path: need(body.path, 'path required'), name: body.name || null, verifyCommand: need(body.verifyCommand, 'verifyCommand required'),
    passPattern: body.passPattern || null, failPattern: body.failPattern || null, actor: 'operator',
  }));
  add('POST', '/api/ouroboros/projects/:id/unregister', ({ params }) => a.ouroboros.unregisterProject(params.id, { actor: 'operator' }));
  add('GET', '/api/ouroboros/cycles', ({ url }) => a.ouroboros.cycles({ projectId: url.searchParams.get('projectId') || null }));
  add('POST', '/api/ouroboros/cycle', async ({ body }) => a.ouroboros.cycle({
    projectId: need(body.projectId, 'projectId required'),
    mutation: body.mutation || null, mutationLabel: body.label || '', actor: 'operator',
  }));

  // ---------- Field advisor ----------
  add('POST', '/api/advise', async ({ body }) => {
    const { advise } = await import('../advisor/engine.js');
    return advise({ text: typeof body.text === 'string' ? body.text : '', context: typeof body.context === 'string' ? body.context : '' });
  });

  // ---------- Continuous deployment ----------
  add('GET', '/api/deploy', () => ({
    targets: a.deploy.listTargets(),
    stats: a.deploy.stats(),
    boundary: 'deployment applies the update source, verifies with the target\'s own command, and rolls back on failure — restart is never automatic, and this is not a remote-server deployer',
  }));
  add('POST', '/api/deploy/targets', ({ body }) => a.deploy.registerTarget({
    path: need(body.path, 'path required'), name: body.name || null,
    verifyCommand: need(body.verifyCommand, 'verifyCommand required'),
    sourceKind: need(body.sourceKind, 'sourceKind required'), sourceRef: body.sourceRef || '',
    restartCommand: body.restartCommand || null, passPattern: body.passPattern || null, failPattern: body.failPattern || null,
    actor: 'operator',
  }));
  add('POST', '/api/deploy/targets/:id/unregister', ({ params }) => a.deploy.unregisterTarget(params.id, { actor: 'operator' }));
  add('POST', '/api/deploy/transport/start', async () => await a.deployTransport.start());
  add('POST', '/api/deploy/transport/stop', async () => { await a.deployTransport.stop(); return { stopped: true }; });
  add('GET', '/api/deploy/transport', () => a.deployTransport.status());
  add('POST', '/api/deploy/transport/push', async ({ body }) => await a.deployClient.deploy({ ...body, host: body.host || '127.0.0.1' }));
  add('POST', '/api/deploy/transport/rollback', () => a.deployTransport.rollback({ actor: 'operator' }));
  add('GET', '/api/deploy/cycles', ({ url }) => a.deploy.cycles({ targetId: url.searchParams.get('targetId') || null }));
  add('POST', '/api/deploy/cycle', async ({ body }) => a.deploy.deploy({
    targetId: need(body.targetId, 'targetId required'), actor: 'operator',
  }));

  // ---------- Media editing ----------
  add('GET', '/api/editing', () => ({
    jobs: a.editing.listJobs({ limit: 30 }),
    capabilities: a.editing.capabilities(),
    boundary: 'one-shot clip transforms through real ffmpeg — not a timeline editor: no tracks, no transitions, no effects stack, no preview rendering; the exact ffmpeg argv is stored per job',
  }));
  add('POST', '/api/editing/run', async ({ body }) => a.editing.run({
    operation: need(body.operation, 'operation required'),
    inputs: Array.isArray(body.inputs) ? body.inputs : [],
    params: body.params && typeof body.params === 'object' ? body.params : {},
    actor: 'operator',
  }));
  add('POST', '/api/editing/probe', async ({ body }) => {
    const out = await a.editing.run({ operation: 'probe', inputs: [need(body.input, 'input required')], actor: 'operator' });
    return out.job;
  });

  // ---------- Timeline editing ----------
  add('GET', '/api/timelines', () => ({
    timelines: a.timeline.listTimelines(),
    capabilities: a.timeline.capabilities(),
  }));
  add('POST', '/api/timelines', ({ body }) => a.timeline.createTimeline({ ...body, actor: 'operator' }));
  add('POST', '/api/timelines/:id/delete', ({ params }) => a.timeline.deleteTimeline(params.id, 'operator'));
  add('POST', '/api/timelines/:id/clips', ({ params, body }) => a.timeline.addClip(params.id, { ...body, actor: 'operator' }));
  add('POST', '/api/timelines/:id/clips/:clipId/remove', ({ params }) => a.timeline.removeClip(params.id, params.clipId));
  add('POST', '/api/timelines/:id/compile', async ({ params }) => {
    const plan = await a.timeline.compile(params.id);
    return {
      videoDurationMs: plan.videoDurationMs,
      segments: plan.seq.map((s) => (s.kind === 'gap' ? { kind: 'gap', durMs: s.durMs } : {
        kind: 'clip', title: s.src.title, durMs: s.durMs, positionMs: s.positionMs, transitionMs: s.transitionMs,
      })),
      audioOverlays: plan.audioSegs.map((x) => ({ title: x.src.title, durMs: x.durMs, positionMs: x.positionMs, volume: x.volume })),
    };
  });
  add('POST', '/api/timelines/:id/render', async ({ params, body }) => {
    const result = await a.timeline.render(params.id, { title: body?.title, actor: 'operator' });
    return {
      outputAsset: result.outputAsset,
      probe: result.probe,
      durationMath: result.durationMath,
      argv: result.argv,
    };
  });

  // ---------- Music production ----------
  add('GET', '/api/music', () => ({ songs: a.music.listSongs(), capabilities: a.music.capabilities() }));
  add('POST', '/api/music/songs', ({ body }) => a.music.createSong({ ...body, actor: 'operator' }));
  add('POST', '/api/music/songs/:id/delete', ({ params }) => a.music.deleteSong(params.id, 'operator'));
  add('POST', '/api/music/songs/:id/tracks', ({ params, body }) => a.music.addTrack(params.id, body || {}));
  add('POST', '/api/music/songs/:id/tracks/:trackId/remove', ({ params }) => a.music.removeTrack(params.id, params.trackId));
  add('POST', '/api/music/songs/:id/tracks/:trackId/notes', ({ params, body }) => a.music.addNote(params.id, params.trackId, body || {}));
  add('POST', '/api/music/songs/:id/compile', ({ params }) => {
    const plan = a.music.compile(params.id);
    return {
      totalSec: plan.totalSec, musicEndSec: plan.musicEndSec, totalSamples: plan.totalSamples,
      tracks: plan.tracks.map((t) => ({ name: t.track.name, osc: t.track.osc, notes: t.events.length, endSec: t.endSec })),
    };
  });
  add('POST', '/api/music/songs/:id/render', async ({ params, body }) => {
    const result = await a.music.render(params.id, { title: body?.title, actor: 'operator' });
    return { outputAsset: result.outputAsset, durationMath: result.durationMath, compile: result.compile };
  });

  // ---------- TLS termination ----------
  add('GET', '/api/tls', () => ({
    ca: a.localCA.exists() ? a.localCA.inspect(a.localCA.caPaths().cert) : null,
    certs: a.localCA.list(),
    proxies: a.tlsProxy.list(),
    capabilities: a.tlsProxy.capabilities(),
  }));
  add('GET', '/api/tls/ca.pem', ({ res }) => {
    if (!a.localCA.exists()) throw new Error('no CA yet');
    res.writeHead(200, { 'content-type': 'application/x-pem-file' });
    res.end(fs.readFileSync(a.localCA.caPaths().cert));
  });
  add('POST', '/api/tls/ca', ({ body }) => {
    const res2 = a.localCA.create({ ...body, actor: 'operator' });
    return { fingerprint: res2.info.fingerprint, subject: res2.info.subject, notAfter: res2.info.notAfter };
  });
  add('POST', '/api/tls/certs', ({ body }) => {
    const res2 = a.localCA.issue({ ...body, actor: 'operator' });
    return { name: res2.name, fingerprint: res2.info.fingerprint, issuer: res2.info.issuer, notAfter: res2.info.notAfter };
  });
  add('POST', '/api/tls/proxies', async ({ body }) => a.tlsProxy.start({ ...body, actor: 'operator' }));
  add('POST', '/api/tls/proxies/:id/stop', async ({ params }) => a.tlsProxy.stop(params.id, 'operator'));

  // ---------- Fabrication workbench ----------
  add('GET', '/api/fabrication', () => ({ capabilities: a.fabrication.capabilities() }));
  add('POST', '/api/fabrication/generate', async ({ body }) => {
    const out = await a.fabrication.generate({ spec: body.spec, title: body.title, actor: 'operator' });
    return out;
  });
  add('POST', '/api/fabrication/analyze', async ({ body }) => a.fabrication.analyze({
    filePath: need(body.filePath, 'filePath required'), actor: 'operator',
  }));
  add('POST', '/api/fabrication/slice', ({ body }) => a.fabrication.slice({ ...body, actor: 'operator' }));
  add('POST', '/api/fabrication/preview', async ({ body }) => a.fabrication.preview({
    filePath: need(body.filePath, 'filePath required'),
  }));

  // ---------- Simulation lane ----------
  add('GET', '/api/simulation', () => ({ capabilities: a.simulation.capabilities() }));
  add('POST', '/api/simulation/worlds', ({ body }) => a.simulation.createWorld({
    gravity: body.gravity, restitution: body.restitution ?? 0.8, groundPlane: body.groundPlane ?? null, actor: 'operator',
  }));
  add('POST', '/api/simulation/bodies', ({ body }) => a.simulation.addBody({ ...body, actor: 'operator' }));
  add('POST', '/api/simulation/step', ({ body }) => a.simulation.step({
    worldId: need(body.worldId, 'worldId required'), dt: need(body.dt, 'dt required'), steps: body.steps, actor: 'operator',
  }));
  add('POST', '/api/simulation/state', ({ body }) => a.simulation.state({ worldId: need(body.worldId, 'worldId required') }));
  add('POST', '/api/simulation/render', ({ body }) => a.simulation.renderState({ worldId: need(body.worldId, 'worldId required') }));
  add('POST', '/api/simulation/export', ({ body }) => a.simulation.exportTrajectory({
    worldId: need(body.worldId, 'worldId required'), dt: need(body.dt, 'dt required'), steps: need(body.steps, 'steps required'), actor: 'operator',
  }));

  // ---------- Circuit design ----------
  add('GET', '/api/circuit', () => ({ capabilities: a.circuit.capabilities() }));
  add('POST', '/api/circuit/solve', ({ body }) => a.circuit.solve({
    netlist: need(body.netlist, 'netlist required'), title: body.title, actor: 'operator',
  }));
  add('POST', '/api/circuit/analyze', ({ body }) => a.circuit.analyze({
    netlist: need(body.netlist, 'netlist required'),
  }));
  add('POST', '/api/circuit/solve-ac', ({ body }) => a.circuit.solveAc({
    netlist: need(body.netlist, 'netlist required'),
    frequencies: need(body.frequencies, 'frequencies required'),
    title: body.title, actor: 'operator',
  }));
  add('POST', '/api/circuit/solve-transient', ({ body }) => a.circuit.solveTransient({
    netlist: need(body.netlist, 'netlist required'),
    dt: need(body.dt, 'dt required'),
    steps: need(body.steps, 'steps required'),
    title: body.title, actor: 'operator',
  }));
  add('POST', '/api/circuit/analyze-ac', ({ body }) => a.circuit.analyzeAc({
    netlist: need(body.netlist, 'netlist required'),
    frequencies: need(body.frequencies, 'frequencies required'),
  }));
  add('POST', '/api/circuit/layout-schematic', ({ body }) => a.circuit.layoutSchematic({
    schematic: need(body.schematic, 'schematic required'),
  }));
  add('POST', '/api/circuit/solve-schematic', ({ body }) => a.circuit.solveSchematic({
    schematic: body.schematic, analysis: body.analysis || 'dc', frequencies: body.frequencies,
    dt: body.dt, steps: body.steps, title: body.title, actor: 'operator',
  }));
  add('POST', '/api/circuit/solve-ssac', ({ body }) => a.circuit.solveSmallSignalAc({
    netlist: need(body.netlist, 'netlist required'),
    frequencies: need(body.frequencies, 'frequencies required'),
    title: body.title, actor: 'operator',
  }));
  add('POST', '/api/circuit/analyze-ssac', ({ body }) => a.circuit.analyzeSmallSignalAc({
    netlist: need(body.netlist, 'netlist required'),
    frequencies: need(body.frequencies, 'frequencies required'),
  }));

  // ---------- Service hosting ----------
  add('GET', '/api/hosting', () => ({
    services: a.hosting.list(),
    capabilities: a.hosting.capabilities(),
  }));
  add('POST', '/api/hosting/register', ({ body }) => a.hosting.register({
    name: need(body.name, 'name required'),
    command: need(body.command, 'command required'),
    args: Array.isArray(body.args) ? body.args : [],
    cwd: need(body.cwd, 'cwd required'),
    env: body.env && typeof body.env === 'object' ? body.env : {},
    port: body.port ?? null,
    healthPath: body.healthPath || '/',
    restartPolicy: body.restartPolicy || 'never',
    maxRestarts: body.maxRestarts ?? 5,
    actor: 'operator',
  }));
  add('POST', '/api/hosting/:id/start', ({ params }) => a.hosting.start(params.id, 'operator'));
  add('POST', '/api/hosting/:id/stop', ({ params }) => a.hosting.stop(params.id, 'operator'));
  add('POST', '/api/hosting/:id/restart', async ({ params }) => a.hosting.restart(params.id, 'operator'));
  add('POST', '/api/hosting/:id/unregister', ({ params }) => a.hosting.unregister(params.id, 'operator'));
  add('GET', '/api/hosting/:id/logs', ({ params }) => a.hosting.logs(params.id));

  // ---------- Mail hosting ----------
  add('GET', '/api/mail', () => a.mail.status());
  add('POST', '/api/mail/start', async ({ body }) => a.mail.start(body || {}));
  add('POST', '/api/mail/stop', async () => a.mail.stop());
  add('POST', '/api/mail/mailboxes', ({ body }) => a.mail.mailStore.createMailbox({ ...body, actor: 'operator' }));
  add('POST', '/api/mail/mailboxes/:id/delete', ({ params }) => a.mail.mailStore.deleteMailbox(params.id, 'operator'));
  add('GET', '/api/mail/mailboxes/:id/messages', ({ params }) => {
    const mb = a.mail.mailStore.getMailbox(params.id);
    if (!mb) throw Object.assign(new Error('mailbox not found'), { status: 404 });
    return { mailbox: mb.address, messages: a.mail.mailStore.listMessages(mb.id) };
  });
  add('GET', '/api/mail/mailboxes/:id/messages/:uid', ({ params }) => {
    const mb = a.mail.mailStore.getMailbox(params.id);
    if (!mb) throw Object.assign(new Error('mailbox not found'), { status: 404 });
    const msg = a.mail.mailStore.fetchByUid(mb.id, 'INBOX', Number(params.uid));
    if (!msg) throw Object.assign(new Error('message not found'), { status: 404 });
    return msg;
  });

  // ---------- Capture studio ----------
  add('GET', '/api/studio', async () => ({
    scenes: a.studio.listScenes(),
    recordings: a.studio.listRecordings({ limit: 30 }),
    active: [...a.studio.active.keys()],
    ffmpeg: await a.studio.ffmpegAvailable(),
    capabilities: a.studio.capabilities(),
    boundary: 'encoding is post-capture, not live; no streaming output, no audio; frame timing uses measured per-frame durations; screen sources need a consented desktop-control session',
  }));
  add('POST', '/api/studio/scenes', ({ body }) => a.studio.createScene({ ...body, actor: 'operator' }));
  add('POST', '/api/studio/scenes/:id/delete', ({ params }) => a.studio.deleteScene(params.id, { actor: 'operator' }));
  add('POST', '/api/studio/record', async ({ body }) => a.studio.startRecording({ sceneId: need(body.sceneId, 'sceneId required'), actor: 'operator' }));
  add('POST', '/api/studio/stop', async ({ body }) => a.studio.stopRecording({ recordingId: need(body.recordingId, 'recordingId required'), actor: 'operator' }));
  add('GET', '/api/studio/preview/:id', ({ params }) => ({ sources: a.studio.preview(params.id) }));
  add('GET', '/api/studio/preview-frame/:id/:index', ({ params, res }) => {
    const frame = a.studio.previewFrame(params.id, Number.parseInt(params.index, 10));
    if (!frame) return { missing: true };
    res.writeHead(200, { 'content-type': frame.mime, 'cache-control': 'no-store' });
    res.end(frame.buf);
    return null;
  });
  add('GET', '/api/studio/recording-file/:id', ({ params, res }) => {
    const rec = a.studio.getRecording(params.id);
    if (!rec || rec.status !== 'done' || !rec.output_file || !fs.existsSync(rec.output_file)) return { missing: true };
    const buf = fs.readFileSync(rec.output_file);
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': buf.length, 'cache-control': 'no-store' });
    res.end(buf);
    return null;
  });

  // ---------- Companion (phone/tablet) management — loopback operator control only ----------
  add('GET', '/api/companion', () => ({
    running: Boolean(a.companionServer.server),
    port: a.companionServer.port,
    enabledInConfig: Boolean(a.cfg.companion?.enabled),
    urls: a.companionServer.server ? a.companionServer.urls() : [],
    sessions: a.companionPairing.sessions(),
    boundary: 'companion surface is scoped to status/approvals/agent-chat; operator tokens are rejected there; no terminal, no files, no weights; pairing codes are one-time and expire in 5 minutes',
  }));
  add('POST', '/api/companion/start', async () => {
    if (a.companionServer.server) return { running: true, port: a.companionServer.port, already: true };
    await a.companionServer.start();
    a.ledger.append('companion.started', { port: a.companionServer.port, host: a.companionServer.host }, 'operator');
    return { running: true, port: a.companionServer.port, urls: a.companionServer.urls() };
  });
  add('POST', '/api/companion/stop', async () => {
    await a.companionServer.stop();
    a.ledger.append('companion.stopped', {}, 'operator');
    return { running: false };
  });
  add('POST', '/api/companion/invite', () => a.companionPairing.invite({ actor: 'operator' }));
  add('POST', '/api/companion/sessions/:id/revoke', ({ params }) => a.companionPairing.revoke(params.id, { actor: 'operator' }));

  // ---------- Crystallized Skills & Show-Once Foundry ----------
  add('GET', '/api/skills', () => ({
    stats: a.crystallizer.stats(),
    skills: a.crystallizer.list().map((s) => ({ ...s, code: undefined, codeLines: s.code.split('\n').length })),
    localSkills: a.crystallizer.listLocalSkills(),
    binders: a.crystallizer.binders().map((b) => ({ ...b, verification: { ...b.verification, rows: undefined } })),
    gaps: a.crystallizer.gaps(),
    chains: a.crystallizer.chains().slice(-30),
    recordings: a.skillFoundry.listRecordings(),
  }));
  add('GET', '/api/skills/lineage', () => a.crystallizer.lineage());
  add('GET', '/api/skills/:name/plasmid', ({ params }) => a.crystallizer.exportSkill(params.name, a.keyring.get('agency')));
  add('POST', '/api/skills/import', async ({ body }) => a.crystallizer.importSkill(need(body.plasmid, 'plasmid required'), { trustSigner: body.trustSigner || null }));
  add('POST', '/api/skills/compose', async ({ body }) => a.crystallizer.composeChain(need(body.signature, 'signature required')));
  add('POST', '/api/skills/:name/learn-gap', async ({ params }) => a.crystallizer.learnGap(params.name));
  add('POST', '/api/skills/:name/learn-binder', async ({ params }) => a.crystallizer.learnBinder(params.name));
  add('POST', '/api/skills/:name/audit-wording', async ({ params }) => ({ rows: await a.crystallizer.auditWording(params.name, (t, id) => a.crystallizer.agentAnswer(t, id)) }));
  add('POST', '/api/skills/:name/retire-binder', ({ params }) => ({ retired: a.crystallizer.retireBinder(params.name) }));
  add('GET', '/api/skills/:name', ({ params }) => found(a.crystallizer.list().find((s) => s.name === params.name) || a.crystallizer.readLocalSkill(params.name), 'skill'));
  add('POST', '/api/skills/crystallize', async ({ body }) => a.crystallizer.crystallize(body.missionId ? a.crystallizer.missionSource(body.missionId) : { kind: 'text', ref: 'operator', text: need(body.text, 'missionId or text required') }));
  add('POST', '/api/skills/:name/invoke', async ({ params, body }) => ({ result: await a.crystallizer.invoke(params.name, body.input ?? {}) }));
  add('POST', '/api/skills/:name/retire', ({ params }) => ({ retired: a.crystallizer.retire(params.name) }));

  add('GET', '/api/foundry/recordings', () => a.skillFoundry.listRecordings());
  add('POST', '/api/foundry/recordings', ({ body }) => a.skillFoundry.startRecording({ name: need(body.name, 'name required'), description: body.description, agentId: body.agentId }));
  add('POST', '/api/foundry/recordings/:id/step', ({ params, body }) => a.skillFoundry.recordStep(params.id, body));
  add('POST', '/api/foundry/recordings/:id/compile', async ({ params, body }) => a.skillFoundry.compileRecording(params.id, body || {}));

  // ---------- Missions, Verifier, Auditor, AutoFix, Flight School, Goals, Parallel Scenarios ----------
  add('GET', '/api/missions', ({ url }) => a.missions.list({ limit: +url.searchParams.get('limit') || 50, status: url.searchParams.get('status') }));
  add('POST', '/api/missions', ({ body }) => a.missions.create(need(body.goal, 'goal required'), body));
  add('GET', '/api/missions/:id/receipt', ({ params, url }) => issueReceipt(a, params.id, { includeGoal: url.searchParams.get('goal') === '1' }));
  add('POST', '/api/receipts/verify', async ({ body }) => verifyReceipt(need(body.receipt, 'receipt required'), { deliverable: body.deliverable ?? null }));
  add('GET', '/api/missions/:id', ({ params }) => found(a.missions.get(params.id), 'mission'));
  add('POST', '/api/missions/:id/cancel', ({ params }) => a.missions.cancel(params.id));
  add('GET', '/api/missions/:id/trace', ({ params }) => a.tracer.trace(params.id));
  add('GET', '/api/traces/:id', ({ params }) => a.tracer.trace(params.id));

  add('GET', '/api/tasks/:id/contract', ({ params }) => a.verifier.getContract(params.id));
  add('POST', '/api/tasks/:id/contract', ({ params, body }) => a.verifier.setContract(params.id, body || {}));
  add('POST', '/api/tasks/:id/verify', async ({ params, body }) => a.verifier.verifyTask(params.id, body || {}));
  add('GET', '/api/tasks/:id/verdicts', ({ params }) => a.verifier.listVerdicts(params.id));
  add('GET', '/api/tasks/:id/checks', ({ params }) => a.verifier.listChecks(params.id));
  add('GET', '/api/tasks/:id/checkpoints', ({ params }) => a.missions.getTaskCheckpoints(params.id));
  add('POST', '/api/tasks/:id/checkpoints', ({ params, body }) => a.missions.saveTaskCheckpoint(params.id, body.label || 'checkpoint', body.snapshot || {}, body.gitRef || null));
  add('GET', '/api/tasks/:id/autofix', ({ params }) => a.autofix.attempts(params.id));

  add('GET', '/api/audits', ({ url }) => a.auditor.list({ taskId: url.searchParams.get('taskId'), missionId: url.searchParams.get('missionId'), status: url.searchParams.get('status') }));
  add('POST', '/api/audits/:id/rebuttal', ({ params, body }) => a.auditor.submitRebuttal(params.id, need(body.rebuttal, 'rebuttal required'), body));
  add('POST', '/api/audits/:id/resolve', ({ params, body }) => a.auditor.resolve(params.id, body || {}));

  add('GET', '/api/flight-school/policies', ({ url }) => a.flightSchool.listPolicies(url.searchParams.get('agentId')));
  add('POST', '/api/flight-school/tier', ({ body }) => a.flightSchool.setTier(need(body.agentId, 'agentId required'), body.taskClass || 'general', need(body.tier, 'tier required'), body.reason || 'api'));
  add('GET', '/api/flight-school/proposals', ({ url }) => a.flightSchool.listProposals(url.searchParams.get('status')));
  add('POST', '/api/flight-school/proposals/:id', ({ params, body }) => a.flightSchool.decideProposal(params.id, Boolean(body.approve), body.by || 'operator'));
  add('GET', '/api/flight-school/events', ({ url }) => a.flightSchool.listEvents(url.searchParams.get('agentId')));

  add('GET', '/api/goals', () => a.goals.list());
  add('POST', '/api/goals', ({ body }) => a.goals.create(body));
  add('POST', '/api/goals/:id/evaluate', async ({ params, body }) => a.goals.evaluate(params.id, body || {}));
  add('DELETE', '/api/goals/:id', ({ params }) => ({ deleted: a.goals.delete(params.id) }));

  add('GET', '/api/parallel-scenarios', () => a.parallelScenarios.listScenarios());
  add('POST', '/api/parallel-scenarios', ({ body }) => a.parallelScenarios.createScenario(body));
  add('POST', '/api/parallel-scenarios/:id/run', async ({ params, body }) => a.parallelScenarios.runScenario(params.id, body || {}));
  add('GET', '/api/parallel-scenarios/:id/runs', ({ params }) => a.parallelScenarios.listRuns(params.id));

  // ---------- Swarm Board, Narrator, Worktrees ----------
  add('GET', '/api/swarm/board', ({ url }) => a.swarm.board.readMessages({ channel: url.searchParams.get('channel'), sinceSeq: +url.searchParams.get('sinceSeq') || 0, limit: +url.searchParams.get('limit') || 200 }));
  add('POST', '/api/swarm/board', ({ body }) => a.swarm.board.post(body));
  add('GET', '/api/swarm/members', () => a.swarm.board.listMembers());
  add('POST', '/api/swarm/members', ({ body }) => a.swarm.board.registerMember(need(body.name, 'name required'), body));
  add('GET', '/api/swarm/channels', () => a.swarm.board.channels());
  add('POST', '/api/swarm/channels', ({ body }) => a.swarm.board.createChannel(need(body.name, 'name required'), body));
  add('GET', '/api/swarm/hires', () => a.swarm.board.listHireProposals());
  add('POST', '/api/swarm/hires', ({ body }) => a.swarm.board.proposeHire(body));
  add('POST', '/api/swarm/hires/:id', ({ params, body }) => a.swarm.board.decideHire(params.id, Boolean(body.approve), body));
  add('POST', '/api/swarm/narrator/view', ({ body }) => a.swarm.narrator.writeView(body));
  add('GET', '/api/swarm/worktrees', async () => a.swarm.worktrees.list());
  add('POST', '/api/swarm/worktrees', async ({ body }) => a.swarm.worktrees.create(body.name || '', body));
  add('DELETE', '/api/swarm/worktrees/:id', async ({ params }) => a.swarm.worktrees.remove(params.id));

  // ---------- Workflows, Routines, Discovery ----------
  add('GET', '/api/workflow-node-types', () => NODE_TYPES);
  add('GET', '/api/workflows', () => a.workflows.list());
  add('POST', '/api/workflows', ({ body }) => a.workflows.save({ id: body.id, name: need(body.name, 'name required'), description: body.description, def: need(body.def, 'def required') }));
  add('GET', '/api/workflows/:id', ({ params }) => found(a.workflows.get(params.id), 'workflow'));
  add('DELETE', '/api/workflows/:id', ({ params }) => { a.workflows.remove(params.id); return { removed: params.id }; });
  add('POST', '/api/workflows/:id/run', async ({ params, body }) => a.workflows.run(params.id, body.input || {}));
  add('POST', '/api/workflows/:id/deploy', ({ params }) => a.workflows.deploy(params.id));
  add('POST', '/api/workflows/:id/undeploy', ({ params }) => { a.workflows.undeploy(params.id); return { undeployed: params.id }; });
  add('GET', '/api/workflows/:id/runs', ({ params }) => a.workflows.runs(params.id));
  add('GET', '/api/workflow-runs/:id', ({ params }) => found(a.workflows.getRun(params.id), 'run'));
  add('POST', '/api/workflow-runs/:id/answer', ({ params, body }) => a.workflows.answerRun(params.id, body.answer, { approved: body.approved !== false, by: body.by || 'operator' }));

  add('GET', '/api/routines', () => a.automation.scheduler.list());
  add('POST', '/api/routines', ({ body }) => a.automation.scheduler.create(body));
  add('GET', '/api/routines/feed-url', () => {
    const secret = a.store.kvGet('ical:feed_secret') || a.cfg.apiToken;
    const token = a.automation.ical.createFeedToken(secret);
    return { token, path: `/routines/${token}.ics` };
  });
  add('POST', '/api/routines/import-sidecar', ({ body }) => a.automation.sidecar.importSidecar(
    need(body.sidecar, 'sidecar required'),
    { scheduler: a.automation.scheduler, sidecarId: body.sidecarId || null, agentId: body.agentId || 'lumen' },
  ));
  add('GET', '/api/routines/:id', ({ params }) => found(a.automation.scheduler.get(params.id), 'routine'));
  add('PATCH', '/api/routines/:id', ({ params, body }) => a.automation.scheduler.update(params.id, body));
  add('DELETE', '/api/routines/:id', ({ params }) => { a.automation.scheduler.delete(params.id); return { deleted: true }; });
  add('POST', '/api/routines/:id/run', async ({ params, body }) => a.automation.scheduler.runRoutine(params.id, body || {}));
  add('GET', '/api/routines/:id/runs', ({ params }) => a.automation.scheduler.runs(params.id));
  add('GET', '/api/automation/suggestions', () => a.automation.discovery.listSuggestions());
  add('POST', '/api/automation/discover', () => a.automation.discovery.discover());

  // ---------- Approvals, Memory, Facts, Watchdog, Ledger, Intelligence, Membrane, DNA ----------
  add('GET', '/api/approvals', ({ url }) => a.approvals.list(url.searchParams.get('status') || 'pending'));
  add('POST', '/api/approvals/:id', ({ params, body }) => a.approvals.decide(params.id, Boolean(body.approve), 'dashboard'));
  add('GET', '/api/consent-grants', ({ url }) => a.approvals.listGrants({ includeInactive: url.searchParams.get('includeInactive') === '1', limit: +url.searchParams.get('limit') || 100 }));
  add('POST', '/api/consent-grants', ({ body }) => a.approvals.createGrant({
    scope: need(body.scope, 'scope required'),
    tool: body.tool || null,
    category: body.category || null,
    constraints: body.constraints || {},
    maxUses: body.maxUses,
    ttlMinutes: body.ttlMinutes,
    reason: body.reason || '',
    createdBy: 'dashboard',
  }));
  add('POST', '/api/consent-grants/:id/revoke', ({ params }) => a.approvals.revokeGrant(params.id, 'dashboard'));

  add('GET', '/api/memory', ({ url }) => a.memory.list({ kind: url.searchParams.get('kind'), q: url.searchParams.get('q'), limit: +url.searchParams.get('limit') || 50, offset: +url.searchParams.get('offset') || 0 }));
  add('POST', '/api/memory', async ({ body }) => a.memory.write({ content: need(body.content, 'content required'), kind: body.kind || 'fact', tags: body.tags, importance: body.importance, source: 'dashboard' }));
  add('GET', '/api/memory/search', async ({ url }) => a.memory.recall(need(url.searchParams.get('q'), 'q required'), { k: +url.searchParams.get('k') || 8 }));
  add('GET', '/api/memory/graph', ({ url }) => a.memory.graph(+url.searchParams.get('limit') || 300));
  add('GET', '/api/memory/stats', () => a.memory.stats());
  add('GET', '/api/memory/:id/verify', ({ params }) => a.memory.verify(params.id));
  add('POST', '/api/memory/:id/archive', ({ params }) => { a.memory.archive(params.id); return { archived: params.id }; });

  add('GET', '/api/facts', ({ url }) => a.knowledgeFacts.query({ scope: url.searchParams.get('scope'), subject: url.searchParams.get('subject'), status: url.searchParams.get('status') }));
  add('POST', '/api/facts', ({ body }) => a.knowledgeFacts.propose(body));
  add('POST', '/api/facts/:id/confirm', ({ params }) => a.knowledgeFacts.confirm(params.id));
  add('POST', '/api/facts/:id/reject', ({ params }) => a.knowledgeFacts.reject(params.id));
  add('GET', '/api/facts/disputes', ({ url }) => a.knowledgeFacts.listDisputes(url.searchParams.get('status') || 'open'));
  add('POST', '/api/facts/disputes/:id/resolve', ({ params, body }) => a.knowledgeFacts.resolveDispute(params.id, body));

  add('GET', '/api/watchdog/findings', ({ url }) => a.sentinel.list({ acknowledged: url.searchParams.has('ack') ? url.searchParams.get('ack') === '1' : null }));
  add('POST', '/api/watchdog/evaluate', ({ body }) => a.sentinel.evaluate(body));
  add('POST', '/api/watchdog/findings/:id/ack', ({ params }) => ({ ok: a.sentinel.acknowledge(params.id) }));

  add('GET', '/api/ledger', ({ url }) => a.ledger.list({ limit: +url.searchParams.get('limit') || 100, before: url.searchParams.get('before') ? +url.searchParams.get('before') : null, kind: url.searchParams.get('kind') }));
  add('GET', '/api/ledger/verify', () => a.ledger.verify());
  add('GET', '/api/ledger/proof/:seq', ({ params }) => a.ledger.proof(+params.seq));

  add('GET', '/api/dreams', () => a.dreamer.list());
  add('POST', '/api/dreams/run', async ({ body }) => a.dreamer.cycle({ force: body.force !== false }));
  add('GET', '/api/bench', () => a.bench.history());
  add('POST', '/api/bench', async ({ body }) => a.bench.run(body.suite || 'core', { only: body.only }));
  add('GET', '/api/telemetry/stats', () => a.tracer.stats());
  add('GET', '/api/attribution/summary', ({ url }) => a.attribution.summary({ commitSha: url.searchParams.get('commitSha') }));
  add('POST', '/api/selftest', async () => a.continuity.selftest());
  add('POST', '/api/continuity/export', () => a.continuity.brainDump());
  add('POST', '/api/continuity/snapshot', () => a.continuity.snapshot());

  add('GET', '/api/autonomy', () => ({ enabled: a.store.kvGet('autonomy:enabled', a.cfg.autonomy.enabled), goals: a.goalsLegacy() }));
  add('POST', '/api/autonomy', ({ body }) => { a.store.kvSet('autonomy:enabled', Boolean(body.enabled)); a.ledger.append('autonomy.toggle', { enabled: Boolean(body.enabled) }, 'operator'); return { enabled: Boolean(body.enabled) }; });
  add('POST', '/api/autonomy/goals', ({ body }) => a.addGoal(need(body.goal, 'goal required'), body.everyHours));
  add('DELETE', '/api/autonomy/goals/:id', ({ params }) => { a.removeGoal(params.id); return { removed: params.id }; });
  add('POST', '/api/autonomy/tick', async () => ({ mission: await a.autonomyTick() }));

  add('GET', '/api/mesh/peers', () => a.mesh.peers());
  add('POST', '/api/mesh/peers', async ({ body }) => a.mesh.addPeer(need(body.url, 'url required'), body.name));
  add('GET', '/api/mesh/peers/:id/skills', async ({ params }) => ({ skills: await a.mesh.catalog(params.id, { fresh: true }) }));
  add('POST', '/api/mesh/peers/:id/skills/request', async ({ params, body }) => a.mesh.requestSkill(params.id, need(body.name, 'name required')));
  add('POST', '/api/mesh/peers/:id/skills/offer', async ({ params, body }) => a.mesh.offerSkill(params.id, need(body.name, 'name required')));
  add('POST', '/api/mesh/peers/:id/trust', ({ params, body }) => { a.mesh.setTrust(params.id, body.trust); return { ok: true }; });
  add('GET', '/api/mesh/inbox', () => a.mesh.inbox());

  add('POST', '/api/dna/encode', ({ body }) => {
    const text = String(need(body.text, 'text required'));
    const strand = body.format === 'codon' ? encodeCodon(text) : encodeDna(text);
    return { format: body.format || 'dna', strand, length: strand.length, gc: gcContent(strand), hypervector: dnaHypervector(strand).slice(0, 64) };
  });
  add('POST', '/api/dna/decode', ({ body }) => ({ text: (body.format === 'codon' ? decodeCodon(body.strand) : decodeDna(body.strand)).toString('utf8') }));

  add('GET', '/api/edge', () => a.edge.snapshot());
  add('POST', '/api/edge/register', ({ body }) => a.edge.register(body));
  add('POST', '/api/edge/heartbeat', ({ body }) => ({ ok: a.edge.heartbeat(body.id, body) }));
  add('GET', '/api/edge/claim', async ({ url }) => a.edge.claim(url.searchParams.get('worker'), 25000));
  add('POST', '/api/edge/result', ({ body }) => ({ ok: a.edge.complete(body.worker, body.job, body) }));
  add('POST', '/api/edge/attest', ({ body }) => ({ entry: a.edge.attest({ ...body, origin: 'playground', job: null, missionId: null, worker: null }) }));
  add('GET', '/api/edge/doctor', () => edgeDoctor({ root: ROOT }));

  const sealSessions = new Map();
  const sweep = () => { const cut = Date.now() - 15 * 60 * 1000; for (const [k, v] of sealSessions) if (v.at < cut) sealSessions.delete(k); };
  const mask = (v) => (v.length <= 4 ? '•'.repeat(v.length) : `${v.slice(0, 2)}${'•'.repeat(Math.min(8, v.length - 4))}${v.slice(-2)}`);
  const sealView = (s) => ({ ner: s.ner, withheld: { ...s.session.counts }, total: s.session.size, items: s.session.values().map((v) => ({ type: v.type, placeholder: s.session.placeholder(v.type, v.value), preview: mask(v.value), tag: a.membrane.tag(v.value) })) });
  add('POST', '/api/membrane/preview', async ({ body }) => {
    const r = await a.membrane.sealMessages([{ role: 'user', content: need(body.text, 'text required') }], { useNer: body.ner !== false, strict: false });
    return { sealed: r.messages.at(-1).content, ...sealView(r) };
  });
  add('POST', '/api/membrane/seal', async ({ body }) => {
    sweep();
    const r = await a.membrane.sealMessages(Array.isArray(body.messages) ? body.messages : [{ role: 'user', content: need(body.text, 'text or messages required') }], { useNer: body.ner !== false });
    const id = newId('seal');
    sealSessions.set(id, { ...r, at: Date.now() });
    return { sessionId: id, messages: r.messages, ...sealView(r) };
  });
  add('POST', '/api/membrane/unseal', ({ body }) => {
    const s = found(sealSessions.get(body.sessionId), 'seal session');
    sealSessions.delete(body.sessionId);
    a.membrane.record({ session: s.session, payload: s.payload, provider: String(body.provider || 'firebase-ai-logic').slice(0, 40), model: String(body.model || '').slice(0, 60), origin: 'playground' });
    return { text: s.session.unseal(String(body.text ?? '')) };
  });
  add('GET', '/api/membrane/terms', () => a.membrane.terms());
  add('POST', '/api/membrane/terms', ({ body }) => a.membrane.setTerms(Array.isArray(body.terms) ? body.terms : []));
  add('GET', '/api/membrane/crossings', ({ url }) => a.ledger.list({ limit: Math.min(100, +url.searchParams.get('limit') || 30), kind: 'membrane.crossing' }));
  add('GET', '/api/sovereignty', () => {
    const count = (kind) => a.store.get('SELECT COUNT(*) AS n FROM ledger WHERE kind = ?', kind).n;
    const fire = a.store.all("SELECT data FROM ledger WHERE kind = 'edge.inference'").map((r) => JSON.parse(r.data));
    const cross = a.store.all("SELECT data FROM ledger WHERE kind = 'membrane.crossing'").map((r) => JSON.parse(r.data));
    const withheld = {};
    for (const c of cross) for (const [k, v] of Object.entries(c.withheld || {})) withheld[k] = (withheld[k] || 0) + v;
    const byModel = a.router.usage.byModel;
    const local = Object.entries(byModel).filter(([k]) => k.startsWith('ollama:') && !k.endsWith('-cloud')).reduce((s, [, v]) => s + v.calls, 0);
    return {
      ledger: a.store.get('SELECT COUNT(*) AS n FROM ledger').n,
      agents: a.agents.list().map((x) => ({ id: x.id, name: x.name, genome: x.genome, modelRole: x.modelRole })),
      firebase: { total: fire.length, inCloud: fire.filter((f) => f.inferenceSource === 'IN_CLOUD').length, onDevice: fire.filter((f) => f.inferenceSource === 'ON_DEVICE').length, overflow: fire.filter((f) => f.origin === 'agency-job').length },
      membrane: { crossings: cross.length, withheld, valuesWithheld: cross.reduce((s, c) => s + (c.total || 0), 0), egressBlocked: count('membrane.egress_blocked') },
      session: { localCalls: local, overflow: a.router.usage.edgeOverflow || 0, calls: a.router.usage.calls },
      gpu: { active: a.router.gpu.active, queued: a.router.gpu.queue.length },
      edgeWorkers: a.edge.liveWorkers().length,
      receipts: count('receipt.issue'),
    };
  });
}
