// Electron Desktop Shell Wrapper with Graceful 127.0.0.1 Headless HTTP/PWA Fallback.
// Dynamic import('electron'): if Electron is absent or --headless / --dry-run is passed,
// boots Agency + loopback HTTP/WS server cleanly and exits 0 on --dry-run.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Agency } from '../src/agency.js';
import { createServer } from '../src/server/server.js';
import { IPC_NAMESPACES } from './preload.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));

export function registerIpcHandlers(ipcMain, agency) {
  if (!ipcMain || typeof ipcMain.handle !== 'function') return [];
  const registered = [];
  const reg = (channel, fn) => {
    ipcMain.handle(channel, async (_event, ...args) => fn(...args));
    registered.push(channel);
  };

  reg('app:status', () => agency.status());
  reg('app:config', () => agency.cfg);
  reg('app:selftest', () => agency.continuity.selftest());
  reg('agents:list', () => agency.agents.list());
  reg('agents:get', (id) => agency.agents.get(id));
  reg('agents:ask', (id, task, opts) => agency.ask(id, task, opts));
  reg('agents:presets', () => agency.agents.listPresets());
  reg('agents:teamPacks', () => agency.agents.listTeamPacks());
  reg('providers:status', () => agency.router.status());
  reg('providers:refresh', () => agency.router.refresh());
  reg('providers:drivers', () => agency.router.driverSpecs());
  reg('browser:tabs', () => agency.browser.tabs());
  reg('browser:open', (opts) => agency.browser.open(opts));
  reg('browser:snapshot', (tabId, opts) => agency.browser.snapshot(tabId, opts));
  reg('computerUse:sources', () => agency.cua.listCaptureSources());
  reg('computerUse:capture', (opts) => agency.cua.captureScreen(opts));
  reg('computerUse:act', (action) => agency.cua.act(action));
  reg('voice:asrModels', () => agency.voice.asr.listModels());
  reg('voice:ttsModels', () => agency.voice.tts.listModels());
  reg('skills:list', () => agency.crystallizer.list());
  reg('vault:list', (opts) => agency.vault.list(opts));
  reg('team:board', (opts) => agency.swarm.board.readMessages(opts));
  reg('team:members', () => agency.swarm.board.listMembers());
  reg('memories:list', (opts) => agency.memory.list(opts));
  reg('memories:search', (q, opts) => agency.memory.recall(q, opts));
  reg('routines:list', () => agency.automation.scheduler.list());
  reg('workflows:list', () => agency.workflows.list());
  reg('crm:find', (opts) => agency.crm.findCustomers(opts));
  reg('email:mailboxes', () => agency.email.listMailboxes());
  reg('mcpServers:list', () => agency.mcpStore.list());
  reg('mcpServers:apps', () => agency.mcpApps.listResources());
  reg('updater:status', () => agency.updater.status());
  return registered;
}

export async function launchDesktop({ headless = false, dryRun = false, port = undefined, home = undefined } = {}) {
  const overrides = {};
  if (port !== undefined) overrides.port = Number(port);
  else if (dryRun) overrides.port = 0;
  if (home) overrides.home = String(home);

  const agency = new Agency(overrides);
  await agency.boot({ schedulers: !dryRun, resume: !dryRun });
  const server = createServer(agency);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(agency.cfg.port, agency.cfg.host, resolve);
  });
  const actualPort = server.address().port;
  const url = `http://${agency.cfg.host}:${actualPort}`;

  let electronMod = null;
  if (!headless && !dryRun) {
    try {
      electronMod = await import('electron');
    } catch {
      electronMod = null;
    }
  }

  if (!electronMod?.app || headless || dryRun) {
    const info = {
      ok: true,
      mode: dryRun ? 'dry-run' : 'headless-fallback',
      url,
      namespaces: IPC_NAMESPACES.length,
      agents: agency.agents.list().length,
      tools: agency.tools.names().length,
    };
    process.stdout.write(JSON.stringify(info, null, 2) + '\n');
    if (dryRun) {
      await new Promise((r) => server.close(r));
      await agency.shutdown();
      return info;
    }
    const stop = async () => {
      server.close();
      await agency.shutdown();
      process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return { ...info, agency, server };
  }

  const { app, BrowserWindow, ipcMain } = electronMod;
  app.setAppUserModelId('com.eyeoverthink.uas');
  registerIpcHandlers(ipcMain, agency);

  await app.whenReady();
  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    title: 'Unified Agentic System — Scott OS',
    webPreferences: {
      preload: path.join(DIR, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  await win.loadURL(`${url}/#token=${encodeURIComponent(agency.cfg.apiToken)}`);

  app.on('window-all-closed', async () => {
    server.close();
    await agency.shutdown();
    app.quit();
  });

  return { ok: true, mode: 'electron', url, agency, server, win };
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntry) {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has('--dry-run');
  const headless = args.has('--headless');
  launchDesktop({ dryRun, headless }).catch((e) => {
    process.stderr.write(`desktop error: ${e?.message || e}\n`);
    process.exit(1);
  });
}
