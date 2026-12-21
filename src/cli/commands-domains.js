// Domain CLI Commands (M4 & M5): dev, pocket, crm, email, sites, life, zombie, vault,
// browser, acp, auth, migrate, forward, daemon, plugin, cloud-setup.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export async function runDomainCommand({ cmd, pos, flags, agency, out }) {
  switch (cmd) {
    case 'dev': {
      const sub = pos[1];
      if (sub === 'worktrees') {
        if (pos[2] === 'create') out(agency.dev.worktrees.create({ branch: flags.branch || null }));
        else if (pos[2] === 'remove') out({ removed: agency.dev.worktrees.remove(pos[3]) });
        else out(agency.dev.worktrees.list());
      } else if (sub === 'prepush') {
        const diff = pos[2] && fs.existsSync(pos[2]) ? fs.readFileSync(pos[2], 'utf8') : (flags.diff || '');
        out(agency.dev.prepush.scan({ diff, repoDir: flags.dir || agency.cfg.workspaceDir }));
      } else if (sub === 'review') {
        const diff = pos[2] && fs.existsSync(pos[2]) ? fs.readFileSync(pos[2], 'utf8') : (flags.diff || '');
        out(agency.dev.prReview.analyze(diff));
      } else if (sub === 'tickets') {
        if (pos[2] === 'brief') out(await agency.dev.tickets.draftBrief(pos[3]));
        else if (pos[2] === 'pickup') out(await agency.dev.tickets.pickupTicket(pos[3], { prUrl: flags.pr || null }));
        else out(await agency.dev.tickets.searchJql(pos[2] || ''));
      } else if (sub === 'stage') {
        if (pos[2] === 'start') out(agency.dev.stageEngine.start(pos[3] || 'kwant', { title: flags.title || 'Dev Task' }));
        else if (pos[2] === 'advance') out(agency.dev.stageEngine.advance(pos[3], {}));
        else out(agency.dev.stageEngine.listFrameworks());
      } else if (sub === 'map') {
        out(agency.dev.projectMap.scan(pos[2] || agency.cfg.workspaceDir));
      } else if (sub === 'sloplint') {
        const text = pos[2] && fs.existsSync(pos[2]) ? fs.readFileSync(pos[2], 'utf8') : pos.slice(2).join(' ');
        out(agency.dev.sloplint.lint(text));
      } else {
        out({ frameworks: agency.dev.stageEngine.listFrameworks(), worktrees: agency.dev.worktrees.list() });
      }
      return true;
    }

    case 'pocket': {
      const sub = pos[1];
      if (sub === 'create') out(agency.pocketKits.create(pos[2] || 'quizmaster', { title: flags.title || null, pin: flags.pin || null }));
      else if (sub === 'act') out(agency.pocketKits.act(pos[2], JSON.parse(pos[3] || '{}'), flags.actor || 'cli'));
      else if (sub === 'wall-zip') {
        const buf = agency.pocket.exportWallZip(pos[2]);
        const file = pos[3] || `wall-${pos[2]}.zip`;
        fs.writeFileSync(file, buf);
        out({ wrote: file, bytes: buf.length });
      } else out(agency.pocket.listApps());
      return true;
    }

    case 'crm': {
      const sub = pos[1];
      if (sub === 'propose') out(agency.crm.propose({ customerId: pos[2], patch: JSON.parse(pos[3] || '{}'), reason: flags.reason || 'cli' }));
      else if (sub === 'decide') out(agency.crm.decideProposal(pos[2], pos[3] !== 'false', 'cli'));
      else if (sub === 'payments') out(agency.crm.listPayments({ customerId: pos[2] || null }));
      else out(agency.crm.findCustomers({ query: pos[2] || '' }));
      return true;
    }

    case 'email': {
      const sub = pos[1];
      if (sub === 'mailboxes') out(agency.email.listMailboxes());
      else if (sub === 'send') out(await agency.email.sendEmail({ to: pos[2], subject: flags.subject || 'UAS Message', body: pos.slice(3).join(' ') || 'Hello', immediate: Boolean(flags.immediate) }));
      else out(agency.email.findEmails({ query: pos[2] || '' }));
      return true;
    }

    case 'sites': {
      const sub = pos[1];
      if (sub === 'publish') out(agency.sites.publish({ slug: pos[2], files: { 'index.html': pos[3] || '<h1>Hello</h1>' } }));
      else if (sub === 'delete') out({ deleted: agency.sites.delete(pos[2]) });
      else out(agency.sites.list());
      return true;
    }

    case 'life': {
      const sub = pos[1];
      if (sub === 'ingest') out(agency.life.ingest({ format: flags.format || 'auto', content: fs.existsSync(pos[2] || '') ? fs.readFileSync(pos[2], 'utf8') : pos.slice(2).join(' ') }));
      else if (sub === 'receipts') out(agency.life.listReceipts());
      else if (sub === 'undo') out(agency.life.undo(pos[2]));
      else if (sub === 'export-ics') out(agency.life.exportIcs());
      else out(agency.life.listMoments());
      return true;
    }

    case 'zombie': {
      const sub = pos[1];
      if (sub === 'scan') out(await agency.zombie.scan({}));
      else if (sub === 'decide') out(agency.zombie.decide(pos[2], pos[3] || 'done'));
      else out(agency.zombie.listCases());
      return true;
    }

    case 'vault': {
      const sub = pos[1];
      if (sub === 'set') out(agency.vault.set({ kind: flags.kind || 'login', label: pos[2], origin: flags.origin || null, username: flags.username || null, secret: pos[3] || '', mode: flags.passphrase ? 'kwant.sealed/1' : 'obk1', passphrase: flags.passphrase || null }));
      else if (sub === 'get') out(agency.vault.get(pos[2], { passphrase: flags.passphrase || null }));
      else if (sub === 'delete') out({ deleted: agency.vault.delete(pos[2]) });
      else out(agency.vault.list());
      return true;
    }

    case 'browser': {
      const sub = pos[1];
      if (sub === 'open') out(await agency.browser.open({ url: pos[2] || 'about:blank' }));
      else if (sub === 'navigate') out(await agency.browser.navigate(flags.tab || null, pos[2] || 'about:blank'));
      else if (sub === 'snapshot') out(await agency.browser.snapshot(pos[2] || null));
      else if (sub === 'click') out(await agency.browser.click(flags.tab || null, pos[2]));
      else if (sub === 'type') out(await agency.browser.type(flags.tab || null, pos[2], pos.slice(3).join(' ')));
      else out(agency.browser.tabs());
      return true;
    }

    case 'acp': {
      if (pos[1] === 'call') {
        const res = await agency.acp.handle({ jsonrpc: '2.0', id: 1, method: pos[2] || 'initialize', params: pos[3] ? JSON.parse(pos[3]) : {} });
        out(res);
      } else {
        out(await agency.acp.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 2 } }));
      }
      return true;
    }

    case 'auth': {
      const sub = pos[1];
      if (sub === 'token') out({ apiToken: agency.cfg.apiToken });
      else if (sub === 'connections') out(agency.store.all('SELECT id, name, spaces_json, bots_json, calls_ok, calls_refused, created FROM agent_connections'));
      else out({ status: 'ok', tokenConfigured: Boolean(agency.cfg.apiToken) });
      return true;
    }

    case 'migrate':
      out(agency.importers.importWorkspace(pos[1] || agency.cfg.workspaceDir));
      return true;

    case 'forward':
      out({ ok: true, target: pos[1] || `http://${agency.cfg.host}:${agency.cfg.port}`, mode: 'loopback-relay' });
      return true;

    case 'daemon':
      out({ running: false, pid: process.pid, home: agency.cfg.home, note: 'Use "uas serve" to run daemon HTTP/WS server' });
      return true;

    case 'plugin': {
      const catalogPath = path.join(ROOT, 'skills', 'plugin-catalog.json');
      const catalog = fs.existsSync(catalogPath) ? JSON.parse(fs.readFileSync(catalogPath, 'utf8')) : { plugins: [] };
      const list = Array.isArray(catalog) ? catalog : (catalog.plugins || catalog.items || []);
      if (pos[1] === 'search') {
        const q = String(pos[2] || '').toLowerCase();
        out(list.filter((p) => String(p.slug || p.name || '').toLowerCase().includes(q)).slice(0, 25));
      } else if (pos[1] === 'info') {
        out(list.find((p) => p.slug === pos[2] || p.name === pos[2]) || null);
      } else {
        out({ total: list.length, sample: list.slice(0, 20) });
      }
      return true;
    }

    case 'cloud-setup':
      out(agency.importers.buildCloudSetupBlueprint(pos[1] || agency.cfg.workspaceDir));
      return true;

    default:
      return false;
  }
}
