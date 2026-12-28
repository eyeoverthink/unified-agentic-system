#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Agency } from '../src/agency.js';
import { createServer } from '../src/server/server.js';
import { locateBrowser } from '../src/skydive/cdp.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BROWSER = locateBrowser();
if (!BROWSER) {
  console.error('verify-vaughn-ide: Edge/Chrome not found; browser smoke cannot run on this machine.');
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (!msg.id || !this.pending.has(msg.id)) return;
      const { resolve, reject } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else resolve(msg.result);
    });
  }
  async ready() {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

async function evaluate(cdp, expression, { awaitPromise = false } = {}) {
  const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
  if (res.exceptionDetails) throw new Error(`browser evaluation failed: ${JSON.stringify(res.exceptionDetails).slice(0, 500)}`);
  return res.result?.value;
}

// patience scales with measured event-loop lag — patience is not the proven property
let SCALE = 1;
async function measureScale() {
  const start = process.hrtime.bigint();
  await sleep(120);
  const lagMs = Number(process.hrtime.bigint() - start) / 1e6 - 120;
  SCALE = Math.min(3, Math.max(1, 1 + lagMs / 60));
}

let scaleMeasuredAt = 0;
async function waitFor(cdp, expression, timeoutMs = 10000) {
  if (Date.now() - scaleMeasuredAt > 5000) { scaleMeasuredAt = Date.now(); await measureScale(); }
  const end = Date.now() + timeoutMs * SCALE;
  while (Date.now() < end) {
    if (await evaluate(cdp, expression).catch(() => false)) return true;
    await sleep(180);
  }
  return false;
}

async function main() {
  await measureScale();
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-ide-verify-home-'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-ide-verify-edge-'));
  const agency = new Agency({ home: tmpHome, port: 0, edge: { enabled: false }, dream: { enabled: false }, autonomy: { enabled: false } });
  await agency.boot({ schedulers: false, resume: false });
  const server = createServer(agency);
  let edge = null;
  let cdp = null;
  try {
    fs.mkdirSync(path.join(agency.cfg.workspaceDir, 'personal'), { recursive: true });
    fs.writeFileSync(path.join(agency.cfg.workspaceDir, 'personal', 'vaughn-ide-notes.md'), '# Vaughn IDE smoke\n\nlocal-first edit proof\n', 'utf8');
    fs.writeFileSync(path.join(agency.cfg.workspaceDir, 'personal', 'second.js'), 'const answer = 42;\n', 'utf8');
    const windowsFile = path.join(agency.cfg.workspaceDir, 'personal', 'windows.bat');
    const longFile = path.join(agency.cfg.workspaceDir, 'personal', 'long.js');
    fs.writeFileSync(windowsFile, 'one\r\ntwo\r\n', 'utf8');
    fs.writeFileSync(longFile, `const wide = '${'x'.repeat(900)}'; // end\n${Array.from({ length: 5000 }, (_, i) => `const v${i} = ${i};\n`).join('')}`, 'utf8');

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    const uiUrl = `http://127.0.0.1:${port}/#token=${encodeURIComponent(agency.cfg.apiToken)}`;
    const debugPort = 20222 + Math.floor(Math.random() * 500);
    edge = spawn(BROWSER, [
      '--headless=new',
      `--remote-debugging-port=${debugPort}`,
      '--window-size=1440,900',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      `--user-data-dir=${tmpProfile}`,
      'about:blank',
    ], { stdio: 'ignore' });

    let target = null;
    for (let i = 0; i < 40 && !target?.webSocketDebuggerUrl; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
        target = list.find((t) => t.type === 'page');
      } catch { /* wait */ }
      await sleep(200);
    }
    if (!target?.webSocketDebuggerUrl) throw new Error('timed out waiting for browser CDP target');
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.ready();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: uiUrl });

    const connected = await waitFor(cdp, `document.getElementById('intent-status')?.textContent.includes('Connected')`, 40000);
    if (!connected) throw new Error('workbench did not authenticate/connect');

    await evaluate(cdp, `document.querySelector('.nav-btn[data-tab="ide"]')?.click()`);
    const treeReady = await waitFor(cdp, `Boolean(document.querySelector('#ide-file-tree .ide-file-row'))`);
    if (!treeReady) throw new Error('workspace tree did not load');

    await evaluate(cdp, `document.querySelector('#ide-file-tree [data-path="personal"]')?.click()`);
    const fileReady = await waitFor(cdp, `Boolean(document.querySelector('#ide-file-tree [data-path="personal/vaughn-ide-notes.md"]'))`);
    if (!fileReady) throw new Error('seeded file did not appear in workspace tree');
    await evaluate(cdp, `document.querySelector('#ide-file-tree [data-path="personal/vaughn-ide-notes.md"]')?.click()`);
    const fileOpened = await waitFor(cdp, `document.querySelector('#ide-editor-input')?.value.includes('local-first edit proof')`);
    if (!fileOpened) throw new Error('file did not open in editor');

    await evaluate(cdp, `document.querySelector('#ide-file-tree [data-path="personal/second.js"]')?.click()`);
    const secondOpened = await waitFor(cdp, `document.querySelector('#ide-editor-input')?.value.includes('const answer = 42')`);
    if (!secondOpened) {
      const debug = await evaluate(cdp, `JSON.stringify({tree: document.querySelector('#ide-file-tree')?.innerText, tabs: document.querySelector('#ide-tabs')?.innerText, path: document.querySelector('#ide-current-path')?.textContent, out: document.querySelector('#ide-output')?.textContent, editor: document.querySelector('#ide-editor-input')?.value})`);
      throw new Error(`second file did not open in editor: ${debug}`);
    }
    const twoTabs = await waitFor(cdp, `document.querySelectorAll('#ide-tabs .ide-tab').length === 2`);
    if (!twoTabs) throw new Error('editor did not open two file tabs');
    await evaluate(cdp, `const ta=document.querySelector('#ide-editor-input'); ta.value='const answer = 43;'+String.fromCharCode(10); ta.dispatchEvent(new Event('input',{bubbles:true}));`);
    await evaluate(cdp, `document.querySelector('#ide-tabs .ide-tab-open[data-path="personal/vaughn-ide-notes.md"]')?.click()`);
    const firstPreserved = await waitFor(cdp, `document.querySelector('#ide-editor-input')?.value.includes('local-first edit proof')`);
    if (!firstPreserved) throw new Error('first tab content was not preserved');
    await evaluate(cdp, `document.querySelector('#ide-tabs .ide-tab-open[data-path="personal/second.js"]')?.click()`);
    const dirtyPreserved = await waitFor(cdp, `document.querySelector('#ide-editor-input')?.value.includes('const answer = 43')`);
    if (!dirtyPreserved) throw new Error('dirty tab content was not preserved while switching');
    await evaluate(cdp, `document.querySelector('.nav-btn[data-tab="sessions"]')?.click()`);
    await sleep(150);
    await evaluate(cdp, `document.querySelector('.nav-btn[data-tab="ide"]')?.click()`);
    const dirtyAcrossTabs = await waitFor(cdp, `document.querySelector('#ide-editor-input')?.value.includes('const answer = 43') && document.querySelectorAll('#ide-tabs .ide-tab').length === 2`);
    if (!dirtyAcrossTabs) throw new Error('dirty editor state was not preserved across workbench tab switches');

    await evaluate(cdp, `window.confirm = () => true; document.querySelector('#ide-terminal-input').value='node --version'; document.querySelector('#ide-terminal-run')?.click()`);
    const terminalRan = await waitFor(cdp, `document.querySelector('#ide-terminal-output')?.textContent.includes('exitCode') && document.querySelector('#ide-terminal-output')?.textContent.includes('stdout')`, 15000);
    if (!terminalRan) throw new Error('approval-backed terminal command did not complete');

    const initialRootVisible = await waitFor(cdp, `document.querySelector('#ide-root-list .ide-root-btn.active')?.textContent.includes('sandbox')`);
    if (!initialRootVisible) throw new Error('sandbox root control did not render');
    await evaluate(cdp, `document.querySelector('#ide-mount-repo')?.click()`);
    const repoMounted = await waitFor(cdp, `document.querySelectorAll('#ide-root-list .ide-root-btn').length === 2 && document.querySelector('#ide-file-tree')?.textContent.includes('README.md')`, 12000);
    if (!repoMounted) throw new Error('project root did not mount into the workspace tree');
    await evaluate(cdp, `document.querySelector('#ide-root-list .ide-root-btn[data-root="."]')?.click()`);
    const sandboxRestored = await waitFor(cdp, `document.querySelector('#ide-file-tree')?.textContent.includes('personal')`);
    if (!sandboxRestored) throw new Error('sandbox root switching failed');

    await evaluate(cdp, `document.querySelector('.ide-panel-tab[data-panel="tools"]')?.click()`);
    const toolsVisible = await waitFor(cdp, `document.querySelector('#ide-panel-body')?.textContent.includes('Tool console')`);
    if (!toolsVisible) throw new Error('tool console did not render');
    await evaluate(cdp, `const sel=document.querySelector('#ide-tool-select'); sel.value='calc'; sel.dispatchEvent(new Event('change',{bubbles:true})); document.querySelector('#ide-tool-args').value=JSON.stringify({expression:'2+2'}); document.querySelector('#ide-tool-run')?.click()`);
    const toolRan = await waitFor(cdp, `document.querySelector('#ide-output')?.textContent.includes('2+2') && document.querySelector('#ide-output')?.textContent.includes('4')`);
    if (!toolRan) throw new Error('tool console did not execute calc');

    await evaluate(cdp, `document.querySelector('.ide-panel-tab[data-panel="mcp"]')?.click()`);
    const mcpVisible = await waitFor(cdp, `document.querySelector('#ide-panel-body')?.textContent.includes('MCP control')`);
    if (!mcpVisible) throw new Error('MCP panel did not render');

    await evaluate(cdp, `document.querySelector('.ide-panel-tab[data-panel="consent"]')?.click()`);
    const consentVisible = await waitFor(cdp, `document.querySelector('#ide-panel-body')?.textContent.includes('Approval tiers')`);
    if (!consentVisible) throw new Error('consent panel did not render');
    // operator-flow honesty: the grant must cover exactly the command being verified — type the prefix first, then grant
    await evaluate(cdp, `document.querySelector('#ide-consent-commands').value='node --version'; document.querySelector('#ide-consent-exec')?.click()`);
    const consentGranted = await waitFor(cdp, `document.querySelector('#ide-panel-body')?.textContent.includes('exec') && document.querySelector('#ide-panel-body')?.textContent.includes('active')`, 10000);
    if (!consentGranted) throw new Error('bounded exec consent grant did not appear');
    // clear the stale first-run output — otherwise this waitFor can pass on bytes the first execution produced
    await evaluate(cdp, `window.confirm = () => false; document.querySelector('#ide-terminal-output').textContent=''; document.querySelector('#ide-terminal-input').value='node --version'; document.querySelector('#ide-terminal-run')?.click()`);
    const consentTerminalRan = await waitFor(cdp, `document.querySelector('#ide-terminal-output')?.textContent.includes('exitCode') && document.querySelector('#ide-terminal-output')?.textContent.includes('stdout')`, 15000);
    if (!consentTerminalRan) throw new Error('bounded consent did not cover the repeated verification command');

    await evaluate(cdp, `document.querySelector('.ide-panel-tab[data-panel="sidecar"]')?.click()`);
    const sidecarVisible = await waitFor(cdp, `document.querySelector('#ide-sidecar-preview')?.textContent.includes('"builtin": "schedule')`);
    if (!sidecarVisible) throw new Error('sidecar preview did not render');

    // editing the way a person does: real key input into whatever has the focus
    const type = (text) => cdp.send('Input.insertText', { text });
    const editorIs = (expr) => waitFor(cdp, `(() => { const ta = document.querySelector('#ide-editor-input'); return ${expr}; })()`);
    const openInTree = async (name) => {
      const row = `document.querySelector('#ide-file-tree [data-path="personal/${name}"]')`;
      if (!await waitFor(cdp, `Boolean(${row})`, 1500)) await evaluate(cdp, `document.querySelector('#ide-file-tree [data-path="personal"]')?.click()`);
      if (!await waitFor(cdp, `Boolean(${row})`)) throw new Error(`${name} is not in the tree`);
      await evaluate(cdp, `${row}.click()`);
      if (!await waitFor(cdp, `document.querySelector('#ide-current-path')?.textContent.startsWith('personal/${name}')`)) throw new Error(`${name} did not open`);
    };
    // Save asks the workbench to draw this screen again: wait for the new editor before going on
    const save = async () => {
      await evaluate(cdp, `window.confirm = () => true; window.__oldEditor = document.querySelector('#ide-editor-input'); document.querySelector('#ide-save-file').click()`);
      if (!await editorIs('ta !== window.__oldEditor')) throw new Error('the screen was not drawn again after a save');
    };

    // the cursor stays where it was after a save, and Windows line endings survive it
    await openInTree('windows.bat');
    await evaluate(cdp, `(() => { const ta = document.querySelector('#ide-editor-input'); ta.focus(); ta.setSelectionRange(4, 4); })()`);
    await type('A');
    await save();
    await type('B');
    if (!await editorIs(`ta.value === 'one\\nABtwo\\n'`)) throw new Error('typing after a save did not go on where the cursor was');
    await save();
    if (fs.readFileSync(windowsFile, 'utf8') !== 'one\r\nABtwo\r\n') throw new Error('a save changed the Windows line endings');

    // newer work on disk: Reload shows it, and the next save keeps it
    fs.writeFileSync(windowsFile, 'newer\r\n', 'utf8');
    await evaluate(cdp, `window.confirm = () => true; document.querySelector('#ide-save-file').click()`);
    if (!await editorIs(`ta.value === 'newer\\n'`)) throw new Error('Reload after a save conflict did not show the newer work');
    await save();
    if (fs.readFileSync(windowsFile, 'utf8') !== 'newer\r\n') throw new Error('the save after a Reload lost the newer work');

    // the coloured text you see follows the editor sideways and down a long file
    await openInTree('long.js');
    const layerFollows = `Math.abs(document.querySelector('.ide-highlight-text').getBoundingClientRect().left - (ta.getBoundingClientRect().left + 12 - ta.scrollLeft)) < 1`;
    await evaluate(cdp, `document.querySelector('#ide-editor-input').scrollLeft = 3000`);
    if (!await editorIs(`ta.scrollLeft > 2000 && ${layerFollows}`)) throw new Error('the coloured text does not follow the editor sideways');
    await evaluate(cdp, `document.querySelector('#ide-editor-input').scrollTo(0, 1e6)`);
    if (!await editorIs(`document.querySelector('.ide-highlight-text').textContent.includes('v4999') && document.querySelector('.ide-highlight-text').getBoundingClientRect().bottom <= ta.getBoundingClientRect().bottom + 18`)) throw new Error('the end of a long file is not shown');

    // screens you type in must not draw themselves again while you type
    for (const tab of ['mail', 'timeline', 'music', 'tls']) {
      await evaluate(cdp, `document.querySelector('.nav-btn[data-tab="${tab}"]')?.click()`);
      const field = `[...document.querySelectorAll('#view-${tab} input')].find((i) => i.offsetParent && !i.disabled && !['checkbox', 'number', 'radio', 'range', 'file'].includes(i.type))`;
      if (!await waitFor(cdp, `Boolean(${field})`)) throw new Error(`${tab} has no text field`);
      await sleep(600);
      await evaluate(cdp, `(() => { const i = ${field}; i.focus(); i.select(); })()`);
      for (const ch of 'stays') { await type(ch); await sleep(60); }
      if (await evaluate(cdp, `${field}?.value`) !== 'stays') throw new Error(`typing in ${tab} is lost`);
    }

    // the menu opens a screen at its top
    await evaluate(cdp, `document.querySelector('.nav-btn[data-tab="scott-os"]')?.click(); window.scrollTo(0, 9999)`);
    await evaluate(cdp, `document.querySelector('.nav-btn[data-tab="sessions"]')?.click()`);
    if (!await waitFor(cdp, `window.scrollY === 0`)) throw new Error('a screen opened from the menu is not at its top');

    const result = {
      ok: true,
      surface: 'Vaughn IDE',
      verified: ['authenticated workbench', 'workspace tree', 'multi-tab file open in editor', 'dirty tab switching', 'editor session persistence', 'approval-backed terminal exec', 'project-root mount and root switching', 'universal tool console', 'MCP panel', 'bounded consent grant for repeated verification command', 'sidecar preview', 'cursor and Windows line endings kept through a save', 'reload after a save conflict', 'coloured text follows the editor in long lines and long files', 'typing stays in mail, timeline, music and TLS', 'menu opens screens at the top'],
    };
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } finally {
    if (cdp) cdp.close();
    if (edge) try { edge.kill(); } catch { /* ignore */ }
    await new Promise((r) => server.close(r));
    await agency.shutdown();
    await sleep(250);
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProfile, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`verify-vaughn-ide: ${err?.message || err}`);
  process.exit(1);
});
