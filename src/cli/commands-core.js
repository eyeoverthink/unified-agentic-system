// Core CLI Commands: status, doctor, setup, models, selftest, bench, preflight, token, signin-link,
// pack, mission, ask, list, run, agents, teams, channels, run-check, skills, mesh, memory, facts,
// ledger, receipt, approvals, workflow, routine, goals, autonomy, dream, export, snapshot, restore, dna, edge.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { issueReceipt } from '../core/receipt.js';
import { edgeDoctor } from '../llm/edge-doctor.js';
import { encodeDna, decodeDna, encodeCodon, decodeCodon, gcContent } from '../core/dna.js';
import { scanInjection, redactSecrets } from '../guard/sentinel.js';
import { truncate } from '../core/util.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function streamEvents(agency, out, filter) {
  agency.bus.on('*', (e) => {
    if (filter && !filter(e)) return;
    const t = new Date(e.ts).toLocaleTimeString();
    if (e.type === 'mission.plan') out(`[${t}] plan: ${e.plan.tasks.map((x) => `${x.id}->${x.agent}`).join(', ')}`);
    else if (e.type === 'task.status') out(`[${t}] task ${e.taskId.split(':').pop()} ${e.status}${e.score != null ? ` score=${e.score}` : ''}${e.error ? ` (${e.error})` : ''}`);
    else if (e.type === 'tool.result') out(`[${t}]   ${e.agentId} -> ${e.tool} ${e.ok ? 'ok' : 'FAILED'}`);
    else if (e.type === 'mission.status') out(`[${t}] mission ${e.status}`);
    else if (e.type === 'router.fallback') out(`[${t}]   fallback from ${e.from}: ${truncate(e.error, 120)}`);
    else if (e.type === 'approval.request') out(`[${t}] APPROVAL NEEDED ${e.id}: ${e.tool}`);
  });
}

export function lintPackDirectory(packDir) {
  const dir = path.resolve(packDir || '.');
  if (!fs.existsSync(dir)) throw new Error(`Pack directory not found: ${dir}`);
  const findings = [];
  const manifestPath = ['pack.json', 'method.json', 'bot.json'].map((f) => path.join(dir, f)).find((p) => fs.existsSync(p));
  const manifest = manifestPath ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : null;
  if (!manifest) findings.push({ severity: 'warn', code: 'missing_manifest', message: 'No pack.json or method.json found' });
  if (manifest?.mcpServers?.length) findings.push({ severity: 'warn', code: 'mcp_servers', message: `Pack declares ${manifest.mcpServers.length} MCP server(s)` });
  if (manifest?.devMode) findings.push({ severity: 'warn', code: 'dev_mode', message: 'Pack enables Dev Mode' });
  if (manifest?.routines?.some((r) => r.enabled)) findings.push({ severity: 'warn', code: 'active_routines', message: 'Pack enables active routines by default' });
  if (manifest?.tools?.some((t) => ['shell', 'exec', 'fs_write', 'write'].includes(t))) {
    findings.push({ severity: 'warn', code: 'unsafe_tools', message: 'Pack requests shell/write tools' });
  }

  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory() && ent.name !== 'node_modules' && ent.name !== '.git') walk(p);
      else if (ent.isFile() && /\.(json|md|js|ts|toml|txt|env)$/i.test(ent.name)) {
        const raw = fs.readFileSync(p, 'utf8');
        if (redactSecrets(raw) !== raw) {
          findings.push({ severity: 'critical', code: 'secret_leak', file: path.relative(dir, p), message: 'Potential hardcoded secret detected' });
        }
        const inj = scanInjection(raw);
        if (inj.suspicious) {
          findings.push({ severity: 'high', code: 'prompt_injection', file: path.relative(dir, p), message: `Injection pattern: ${inj.flags.join(', ')}` });
        }
      }
    }
  };
  walk(dir);
  const ok = !findings.some((f) => f.severity === 'critical' || f.severity === 'high');
  return { ok, dir, manifest: manifest?.name || null, findings };
}

export async function runCoreCommand({ cmd, pos, flags, agency, out }) {
  switch (cmd) {
    case 'token':
      out(agency.cfg.apiToken);
      return true;

    case 'signin-link': {
      const baseUrl = flags.url || `http://${agency.cfg.host}:${agency.cfg.port}`;
      const res = agency.auth
        ? agency.auth.createSigninLink({ baseUrl })
        : { token: `kl1.${agency.cfg.apiToken.slice(0, 8)}`, url: `${baseUrl}/#token=local` };
      // Generate via AuthManager directly when server is not instantiated
      const { AuthManager } = await import('../server/auth.js');
      const tmpAuth = agency.auth || new AuthManager({ store: agency.store, apiToken: agency.cfg.apiToken, ledger: agency.ledger });
      const link = tmpAuth.createSigninLink({ baseUrl });
      out(flags.bare ? link.url : link);
      return true;
    }

    case 'status':
      out(await agency.status());
      return true;

    case 'models':
      out(await agency.router.status());
      return true;

    case 'doctor': {
      const edge = edgeDoctor({ root: ROOT });
      const st = await agency.router.status();
      const ledger = agency.ledger.verify();
      const dbIntegrity = agency.store.get('PRAGMA integrity_check');
      const report = {
        ok: ledger.ok && Object.values(dbIntegrity)[0] === 'ok',
        node: process.version,
        dataDir: agency.cfg.home,
        workspaceDir: agency.cfg.workspaceDir,
        ledger,
        dbIntegrity: Object.values(dbIntegrity)[0],
        ollama: st.ollama,
        drivers: agency.router.driverSpecs().length,
        edgeDoctor: edge,
      };
      out(report);
      return true;
    }

    case 'setup': {
      const dirs = [agency.cfg.home, agency.cfg.workspaceDir, agency.cfg.keysDir, agency.cfg.exportDir];
      if (!flags['dry-run']) {
        for (const d of dirs) fs.mkdirSync(d, { recursive: true });
      }
      out({ ok: true, dryRun: Boolean(flags['dry-run']), home: agency.cfg.home, workspaceDir: agency.cfg.workspaceDir, agents: agency.agents.list().length, tools: agency.tools.names().length });
      return true;
    }

    case 'pack': {
      const result = lintPackDirectory(pos[1] || '.');
      out(result);
      if (!result.ok) process.exitCode = 2;
      return true;
    }

    case 'selftest': {
      const r = await agency.continuity.selftest();
      if (flags.json) {
        out(r);
      } else {
        for (const c of r.checks) out(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.ok ? '' : ` — ${c.error}`}`);
        out(r.verdict);
      }
      if (r.verdict !== 'ALL_CLEAR') process.exitCode = 2;
      return true;
    }

    case 'preflight': {
      const rows = [];
      const check = (name, ok, detail, blocking = true) => rows.push({ name, ok, detail, blocking });
      const st = await agency.continuity.selftest();
      check('self-test', /ALL_CLEAR/.test(st.verdict), st.verdict);
      const doc = edgeDoctor({ root: ROOT });
      check('Firebase edge config', doc.ok && doc.configured, doc.checks.filter((c) => c.level === 'error').map((c) => c.message).join(' | ') || 'ready', false);
      const v = agency.ledger.verify();
      check('signed ledger verifies', v.ok, v.ok ? `${v.count} entries` : `BROKEN at #${v.brokenAt}`);
      const ms = await agency.router.status();
      const served = ms.ollama?.served?.length ?? 0;
      check('local models served', served > 0, `${served} model(s) at ${agency.cfg.ollama.url}`, false);
      if (flags.json) out({ rows });
      else {
        for (const r of rows) out(`${r.ok ? 'GO   ' : r.blocking ? 'NO-GO' : 'NOTE '} ${r.name}: ${r.detail}`);
      }
      const blocking = rows.filter((r) => !r.ok && r.blocking).length;
      if (blocking) process.exitCode = 5;
      return true;
    }

    case 'receipt': {
      const r = issueReceipt(agency, pos[1], { includeGoal: Boolean(flags.goal) });
      const file = pos[2] || `receipt-${pos[1]}.json`;
      fs.writeFileSync(file, JSON.stringify(r, null, 1));
      out(`wrote ${file}: ${r.entries.length} signed entries, Merkle root ${r.statement.merkleRoot.slice(0, 16)}...`);
      return true;
    }

    case 'mission': {
      const goal = pos.slice(1).join(' ');
      if (!goal) throw new Error('usage: uas mission "<goal>"');
      const m = agency.missions.create(goal, { mode: flags.mode, privacy: flags.private ? 'private' : 'normal' });
      if (!flags.json) {
        out(`mission ${m.id} (${m.options.mode})`);
        streamEvents(agency, out, (e) => !e.missionId || e.missionId === m.id);
      }
      const done = await agency.missions.waitFor(m.id, 4 * 3600000);
      if (flags.json) out(done);
      else if (done.status === 'completed') out(done.result.deliverable);
      else out(`mission ${done.status}: ${done.error || ''}`);
      return true;
    }

    case 'ask':
    case 'run': {
      const [, agentId, ...rest] = pos;
      if (!agentId || !rest.length) throw new Error(`usage: uas ${cmd} <agent> "<task>"`);
      if (!flags.json) streamEvents(agency, out, (e) => e.type === 'tool.result' || e.type === 'router.fallback');
      const r = await agency.ask(agentId, rest.join(' '), { privacy: flags.private ? 'private' : 'normal' });
      out(flags.json ? r : r.final);
      return true;
    }

    case 'list': {
      out(agency.agents.list());
      return true;
    }

    case 'teams': {
      out({ packs: agency.agents.listTeamPacks(), members: agency.swarm.board.listMembers() });
      return true;
    }

    case 'channels': {
      out(agency.channels.listPlaces());
      return true;
    }

    case 'run-check': {
      const taskId = pos[1];
      if (!taskId) throw new Error('usage: uas run-check <taskId>');
      out(await agency.verifier.verifyTask(taskId));
      return true;
    }

    case 'agents': {
      const sub = pos[1];
      const known = new Set(agency.tools.names());
      if (!sub || sub === 'list') {
        const list = agency.agents.list();
        if (flags.json) out(list);
        else for (const a of list) out(`${a.id.padEnd(18)} ${a.role.padEnd(28)} ${a.modelRole.padEnd(10)} fit=${a.fitness ?? '-'}`);
      } else if (sub === 'presets') out(agency.agents.listPresets());
      else if (sub === 'packs') out(agency.agents.listTeamPacks());
      else if (sub === 'apply-pack') out(agency.agents.applyTeamPack(pos[2], known));
      else if (sub === 'forge') out(await agency.forge.create(pos.slice(2).join(' ')));
      else if (sub === 'roster') out(await agency.forge.roster({ business: pos[2], goal: pos[3], count: Number(flags.count || 4), commit: Boolean(flags.commit) }));
      else if (sub === 'import') out(agency.agents.importManifests(pos.slice(2), known));
      else if (sub === 'create') out(agency.agents.upsert({ id: pos[2], name: flags.name || pos[2], role: flags.role || 'Assistant', prompt: flags.prompt || 'Help the user.', modelRole: flags.modelRole || 'reason', tools: ['memory_search', 'memory_save'] }));
      else if (sub === 'set-model') {
        const a = agency.agents.get(pos[2]);
        if (!a) throw new Error(`agent ${pos[2]} not found`);
        out(agency.agents.upsert({ ...a, prompt: a.systemPrompt, modelRole: pos[3] || a.modelRole }));
      } else if (sub === 'instructions') {
        const a = agency.agents.get(pos[2]);
        if (!a) throw new Error(`agent ${pos[2]} not found`);
        out(pos[3] ? agency.agents.upsert({ ...a, prompt: pos.slice(3).join(' ') }) : { id: a.id, systemPrompt: a.systemPrompt });
      } else if (sub === 'new-chat') {
        out({ ok: true, agentId: pos[2], sessionId: `sess_${Date.now().toString(36)}` });
      } else if (sub === 'profile') {
        out(agency.profiles.readProfile(pos[2]));
      } else if (sub === 'exam') {
        const ids = String(pos[2] || '').split(',').map((x) => x.trim()).filter(Boolean);
        for (const id of ids) out(await agency.examiner.cycle(id, { count: Number(flags.count || 6), repeats: Number(flags.repeats || 3) }));
      } else if (sub === 'calibrate') {
        const ids = String(pos[2] || '').split(',').map((x) => x.trim()).filter(Boolean);
        for (const id of ids) out(await agency.evolution.calibrate(id, { repeats: Number(flags.repeats || 3) }));
      } else if (sub === 'evolve') {
        const ids = String(pos[2] || '').split(',').map((x) => x.trim()).filter(Boolean);
        const results = [];
        for (const id of ids) results.push(await agency.evolution.run(id, { population: Number(flags.population || 4), repeats: Number(flags.repeats || 2), generations: Number(flags.generations || 1) }));
        out(results);
      } else if (sub === 'export') {
        const o = agency.agents.exportOrganism(pos[2], agency.memory.playbook(pos[2], 10).map((p) => p.content));
        fs.writeFileSync(pos[3] || `${pos[2]}.plasmid.json`, JSON.stringify(o.plasmid));
        out({ exported: pos[2], file: pos[3] || `${pos[2]}.plasmid.json` });
      } else if (sub === 'adopt') {
        out(agency.agents.importOrganism(JSON.parse(fs.readFileSync(pos[2], 'utf8'))).agent);
      } else throw new Error(`unknown agents subcommand: ${sub}`);
      return true;
    }

    case 'skills': {
      const sub = pos[1];
      if (sub === 'crystallize') {
        const src = pos[2]?.startsWith('ms_') ? agency.crystallizer.missionSource(pos[2]) : { kind: 'text', ref: 'cli', text: pos.slice(2).join(' ') };
        out(await agency.crystallizer.crystallize(src));
      } else if (sub === 'run') out(await agency.crystallizer.invoke(pos[2], JSON.parse(pos[3] || '{}')));
      else if (sub === 'learn-binder') out(await agency.crystallizer.learnBinder(pos[2]));
      else if (sub === 'chains') out(agency.crystallizer.chains());
      else if (sub === 'compose') out(await agency.crystallizer.composeChain(pos.slice(2).join(' ')));
      else if (sub === 'export') {
        const r = agency.crystallizer.exportSkill(pos[2], agency.keyring.get('agency'), { examples: !flags['no-examples'] });
        const file = pos[3] || `${pos[2]}.skill.plasmid.json`;
        fs.writeFileSync(file, JSON.stringify(r.plasmid));
        out({ exported: pos[2], file });
      } else if (sub === 'import') {
        out(await agency.crystallizer.importSkill(JSON.parse(fs.readFileSync(pos[2], 'utf8')), { trustSigner: flags.signer || null }));
      } else if (sub === 'gaps') out(agency.crystallizer.gaps(pos[2] || null));
      else if (sub === 'learn-gap') out(await agency.crystallizer.learnGap(pos[2]));
      else if (sub === 'audit-wording') out(await agency.crystallizer.auditWording(pos[2], (t, id) => agency.crystallizer.agentAnswer(t, id)));
      else if (sub === 'foundry') out(agency.skillFoundry.listRecordings());
      else out({ stats: agency.crystallizer.stats(), skills: agency.crystallizer.list(), localSkills: agency.crystallizer.listLocalSkills() });
      return true;
    }

    case 'mesh': {
      const sub = pos[1];
      const peerOf = (x) => agency.mesh.peers().find((p) => p.id === x || p.name === x) || (() => { throw new Error(`no peer ${x}`); })();
      if (sub === 'add') out(await agency.mesh.addPeer(pos[2], pos[3]));
      else if (sub === 'trust') { agency.mesh.setTrust(peerOf(pos[2]).id, pos[3] || 'trusted'); out({ ok: true }); }
      else if (sub === 'skills') out(await agency.mesh.catalog(peerOf(pos[2]).id, { fresh: true }));
      else if (sub === 'pull') out(await agency.mesh.requestSkill(peerOf(pos[2]).id, pos[3]));
      else if (sub === 'push') out(await agency.mesh.offerSkill(peerOf(pos[2]).id, pos[3]));
      else out(agency.mesh.peers());
      return true;
    }

    case 'memory': {
      const sub = pos[1];
      const text = pos.slice(2).join(' ');
      if (sub === 'search') out(await agency.memory.recall(text, { k: 10 }));
      else if (sub === 'add') out(await agency.memory.write({ content: text, kind: flags.kind || 'fact', source: 'cli' }));
      else if (sub === 'law') out(await agency.memory.write({ content: text, kind: 'governance', importance: 1, source: 'owner' }));
      else if (sub === 'stats') out(agency.memory.stats());
      else out(agency.memory.list({ limit: 50 }));
      return true;
    }

    case 'facts': {
      const sub = pos[1];
      if (sub === 'propose') out(agency.knowledgeFacts.propose({ scope: flags.scope || 'team', scopeId: flags.scopeId || 'default', subject: pos[2], predicate: pos[3], object: pos.slice(4).join(' '), trust: flags.trust || 'person' }));
      else if (sub === 'confirm') out(agency.knowledgeFacts.confirm(pos[2]));
      else if (sub === 'reject') out(agency.knowledgeFacts.reject(pos[2]));
      else if (sub === 'disputes') out(agency.knowledgeFacts.listDisputes());
      else out(agency.knowledgeFacts.query({ subject: pos[2] || null }));
      return true;
    }

    case 'ledger': {
      if (pos[1] === 'tail') out(agency.ledger.list({ limit: Number(pos[2] || 20) }).reverse());
      else {
        const v = agency.ledger.verify();
        out(flags.json ? v : (v.ok ? `VERIFIED ${v.count} entries · merkle ${v.merkleRoot}` : `BROKEN at #${v.brokenAt}: ${v.reason}`));
        if (!v.ok) process.exitCode = 3;
      }
      return true;
    }

    case 'approvals':
      out(agency.approvals.list('pending'));
      return true;

    case 'approve':
    case 'deny':
      out(agency.approvals.decide(pos[1], cmd === 'approve', 'cli'));
      return true;

    case 'workflow': {
      if (pos[1] === 'run') out(await agency.workflows.run(pos[2], pos[3] ? JSON.parse(pos[3]) : {}));
      else if (pos[1] === 'deploy') out(agency.workflows.deploy(pos[2]));
      else if (pos[1] === 'undeploy') out({ undeployed: agency.workflows.undeploy(pos[2]) });
      else out(agency.workflows.list());
      return true;
    }

    case 'routine': {
      const sub = pos[1];
      if (sub === 'create') out(agency.automation.scheduler.create({ name: pos[2] || 'routine', cron: flags.cron || '0 * * * *', tz: flags.tz || 'UTC', agentId: flags.agent || 'lumen', prompt: flags.prompt || pos.slice(3).join(' ') || 'Check status', enabled: Boolean(flags.enabled) }));
      else if (sub === 'update') out(agency.automation.scheduler.update(pos[2], { enabled: flags.enabled !== undefined ? flags.enabled === 'true' : undefined, cron: flags.cron, prompt: flags.prompt }));
      else if (sub === 'delete') { agency.automation.scheduler.delete(pos[2]); out({ deleted: true }); }
      else if (sub === 'run') out(await agency.automation.scheduler.runRoutine(pos[2]));
      else if (sub === 'enable') out(agency.automation.scheduler.enable(pos[2]));
      else if (sub === 'disable') out(agency.automation.scheduler.disable(pos[2]));
      else if (sub === 'import-sidecar') {
        const raw = JSON.parse(fs.readFileSync(pos[2], 'utf8'));
        out(agency.automation.sidecar.importSidecar(raw, {
          scheduler: agency.automation.scheduler,
          sidecarId: flags.id || null,
          agentId: flags.agent || 'lumen',
        }));
      }
      else out(agency.automation.scheduler.list());
      return true;
    }

    case 'goals': {
      const sub = pos[1];
      if (sub === 'add') out(agency.goals.create({ goal: pos.slice(2).join(' '), everyMinutes: Number(flags.every || 15) }));
      else if (sub === 'remove') out({ deleted: agency.goals.delete(pos[2]) });
      else if (sub === 'evaluate') out(await agency.goals.evaluate(pos[2]));
      else out(agency.goals.list());
      return true;
    }

    case 'autonomy':
      agency.store.kvSet('autonomy:enabled', pos[1] === 'on');
      out({ autonomy: pos[1] === 'on' });
      return true;

    case 'dream':
      out(await agency.dreamer.cycle({ force: true }));
      return true;

    case 'bench': {
      if (!flags.json) agency.bus.on('bench.item', (r) => out(`${r.pass ? 'PASS' : 'FAIL'} ${r.id.padEnd(18)} ${r.agent.padEnd(12)} ${r.ms}ms ${r.error || ''}`));
      const r = await agency.bench.run(pos[1] || 'core', { only: flags.only ? String(flags.only).split(',') : null, repeat: Number(flags.repeat || 1) });
      out(r);
      return true;
    }

    case 'export': out(agency.continuity.brainDump()); return true;
    case 'snapshot': out(agency.continuity.snapshot()); return true;
    case 'restore': out(agency.continuity.restore(pos[1])); return true;

    case 'dna': {
      const codon = Boolean(flags.codon);
      if (pos[1] === 'encode') {
        const s = codon ? encodeCodon(pos.slice(2).join(' ')) : encodeDna(pos.slice(2).join(' '));
        out(flags.json ? { strand: s, length: s.length, gc: gcContent(s) } : s);
      } else {
        out((codon ? decodeCodon(pos[2]) : decodeDna(pos[2])).toString('utf8'));
      }
      return true;
    }

    case 'edge': {
      if (pos[1] === 'doctor') out(edgeDoctor({ root: ROOT }));
      else out(agency.ledger.list({ limit: Number(pos[2] || 20), kind: 'edge.inference' }).reverse());
      return true;
    }

    default:
      return false;
  }
}
