#!/usr/bin/env node
// Real-browser CRM smoke: create a customer through the operator UI -> pipeline card with
// deterministic score badge -> CSV import through the UI with exact counts -> export bytes
// sha256-verified server-side against the real store -> roundtrip merge dedup exact ->
// privacy masking enforced in API bytes -> follow-up list deterministic -> signed ledger
// evidence of the import. Nothing is a mock list: every number is measured from the store.
// CDP expressions avoid regex literals — nested escaping through template literals is a
// bug class; plain string operations carry the same semantics.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Agency } from '../src/agency.js';
import { createServer } from '../src/server/server.js';
import { locateBrowser } from '../src/skydive/cdp.js';

const BROWSER = locateBrowser();
if (!BROWSER) {
  console.error('verify-crm: Edge/Chrome not found; real-browser smoke cannot run on this machine.');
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

async function evaluate(cdp, expression) {
  const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true });
  if (res.exceptionDetails) throw new Error(`browser evaluation failed: ${JSON.stringify(res.exceptionDetails).slice(0, 500)}`);
  return res.result?.value;
}

// patience scales with measured event-loop lag — patience is not the proven property
let SCALE = 1;
let scaleMeasuredAt = 0;
async function measureScale() {
  const start = process.hrtime.bigint();
  await sleep(120);
  const lagMs = Number(process.hrtime.bigint() - start) / 1e6 - 120;
  SCALE = Math.min(3, Math.max(1, 1 + lagMs / 60));
}

async function waitFor(cdp, expression, timeoutMs = 15000) {
  if (Date.now() - scaleMeasuredAt > 5000) { scaleMeasuredAt = Date.now(); await measureScale(); }
  const end = Date.now() + timeoutMs * SCALE;
  while (Date.now() < end) {
    if (await evaluate(cdp, expression).catch(() => false)) return true;
    await sleep(200);
  }
  return false;
}

// busy-cycle synchronization: the component disables [data-crm-busy] controls while a
// request is in flight — clicking a still-disabled button no-ops silently, so every
// click first waits for the control to be enabled. (Lesson of the milestone-28 TLS lane.)
async function clickWhenReady(cdp, selector, timeoutMs = 10000) {
  const ready = await waitFor(cdp, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    return !!el && !el.disabled;
  })()`, timeoutMs);
  if (!ready) throw new Error(`control never became ready: ${selector}`);
  await evaluate(cdp, `document.querySelector(${JSON.stringify(selector)})?.click()`);
}

async function main() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-crm-verify-home-'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-crm-verify-edge-'));

  const agency = new Agency({ home: tmpHome });
  await agency.boot();
  const server = createServer(agency);
  let edge = null;
  let cdp = null;
  const verified = [];
  const t0 = Date.now();

  function done(item) {
    verified.push(item);
    console.log(`  ok ${item} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  }

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();

    const debugPort = 28400 + Math.floor(Math.random() * 400);
    edge = spawn(BROWSER, [
      '--headless=new', `--remote-debugging-port=${debugPort}`, '--disable-gpu',
      '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
      `--user-data-dir=${tmpProfile}`, 'about:blank',
    ], { stdio: 'ignore' });
    for (let i = 0; i < 40; i++) {
      try { await fetch(`http://127.0.0.1:${debugPort}/json/version`); break; } catch { await sleep(200); }
    }

    const target = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(`http://127.0.0.1:${port}/#token=${encodeURIComponent(agency.cfg.apiToken)}`)}`, { method: 'PUT' })).json();
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.ready();
    const connected = await waitFor(cdp, `document.getElementById('intent-status')?.textContent.includes('Connected')`, 40000);
    if (!connected) throw new Error('operator workbench did not connect');
    done('authenticated workbench');

    await evaluate(cdp, `document.querySelector('.nav-btn[data-tab="crm-mail"]')?.click()`);
    const panelReady = await waitFor(cdp, `document.getElementById('crm-new-name') && document.body.innerText.includes('deterministic scoring')`, 8000);
    if (!panelReady) throw new Error('crm panel did not render');
    done('crm tab render');

    const boundary = await evaluate(cdp, `document.body.innerText.includes('no scraping') && document.body.innerText.includes('nothing sends itself')`);
    if (!boundary) throw new Error('honesty boundary not visible');
    done('honesty boundary visible: no scraping, nothing sends itself');

    // create a customer through the UI
    await evaluate(cdp, `(() => {
      document.getElementById('crm-new-name').value = 'Verify Vera';
      document.getElementById('crm-new-email').value = 'vera@verify.test';
      document.getElementById('crm-new-status').value = 'trial';
      document.getElementById('crm-new-tags').value = 'verifier, beta';
      return true;
    })()`);
    await clickWhenReady(cdp, `#view-crm-mail [data-action="create-customer"]`);
    const created = await waitFor(cdp, `document.getElementById('crm-output')?.textContent.includes('Verify Vera')`, 8000);
    if (!created) throw new Error('customer creation did not complete through UI');
    done('customer created through UI');

    // pipeline card appears with a numeric score badge — plain string detection, no regex literals
    const cardExpr = `(() => {
      const cards = [...document.querySelectorAll('.crm-card')];
      const card = cards.find((el) => el.textContent.includes('Verify Vera'));
      return !!card && card.innerHTML.includes('score <span') && card.textContent.includes('score');
    })()`;
    const cardAppeared = await waitFor(cdp, cardExpr, 12000);
    if (!cardAppeared) {
      const dbg = await evaluate(cdp, `JSON.stringify({ cards: document.querySelectorAll('.crm-card').length, board: (document.querySelector('.crm-board')?.innerText || '').slice(0, 200) })`).catch(() => 'evalfail');
      throw new Error(`pipeline card with score badge did not appear — dom: ${dbg}`);
    }
    // exact arithmetic cross-check server-side: trial with 1 activity (customer.created), no payments
    // score = 2 (1 act) + 30 (recency now) + 0 (payments) + 10 (trial) = 42
    const vera = agency.crm.getCustomer('vera@verify.test');
    if (!vera) throw new Error('customer missing from store');
    const serverScore = agency.crm.scoreLead(vera.id);
    if (serverScore.score !== 42) throw new Error(`score arithmetic drift: expected 42, measured ${serverScore.score}`);
    const domScore = await evaluate(cdp, `(() => {
      const card = [...document.querySelectorAll('.crm-card')].find((el) => el.textContent.includes('Verify Vera'));
      if (!card) return null;
      const txt = card.textContent;
      const at = txt.indexOf('score');
      if (at < 0) return null;
      let digits = '';
      for (const ch of txt.slice(at + 5)) {
        if (ch >= '0' && ch <= '9') digits += ch;
        else if (digits) break;
      }
      return digits ? parseInt(digits, 10) : null;
    })()`);
    if (domScore !== serverScore.score) throw new Error(`DOM score ${domScore} != server score ${serverScore.score}`);
    done(`pipeline score badge exact: ${serverScore.score} matches documented arithmetic both sides`);

    // CSV import through the UI — exact counts visible in output
    const csvPayload = 'name,email,status,tags,plan,ltv_cents\nImport Ivan,ivan@import.test,lead,vip;beta,pro,0\n"Comma, Carl",carl@import.test,trial,friend,,1500\n,badrow@test.com,lead,,,';
    await evaluate(cdp, `(() => {
      document.getElementById('crm-csv-input').value = ${JSON.stringify(csvPayload)};
      return true;
    })()`);
    await clickWhenReady(cdp, `#view-crm-mail [data-action="import-csv"]`);
    const imported = await waitFor(cdp, `document.getElementById('crm-output')?.textContent.includes('importReport')`, 8000);
    if (!imported) throw new Error('csv import did not complete through UI');
    const outText = await evaluate(cdp, `document.getElementById('crm-output')?.textContent || ''`);
    if (!outText.includes('"imported": 2') && !outText.includes('"imported":2')) throw new Error(`import count wrong in output: ${outText.slice(0, 200)}`);
    if (!outText.includes('"skipped": 1') && !outText.includes('"skipped":1')) throw new Error(`skip count wrong in output: ${outText.slice(0, 200)}`);
    done('csv import exact through UI: 2 imported, 1 skipped-with-reason');

    // server-side byte verification: the comma-quoted name survived exactly
    const carl = agency.crm.getCustomer('carl@import.test', { revealPrivate: true });
    if (!carl || carl.name !== 'Comma, Carl') throw new Error(`quoting did not roundtrip: ${carl?.name}`);
    if (carl.ltv_cents !== 1500) throw new Error(`ltv mismatch: ${carl.ltv_cents}`);
    done('RFC-4180 quoting byte-exact server-side: "Comma, Carl" with ltv 1500');

    // export through the UI — byte count and sha256 visible
    await clickWhenReady(cdp, `#view-crm-mail [data-action="export-csv"]`);
    const exported = await waitFor(cdp, `document.getElementById('crm-output')?.textContent.includes('exportSha256')`, 8000);
    if (!exported) throw new Error('csv export did not complete through UI');
    const domHash = await evaluate(cdp, `(() => {
      const txt = document.getElementById('crm-output')?.textContent || '';
      const key = '"exportSha256"';
      const at = txt.indexOf(key);
      if (at < 0) return null;
      const rest = txt.slice(at + key.length);
      const q1 = rest.indexOf(String.fromCharCode(34));
      const q2 = rest.indexOf(String.fromCharCode(34), q1 + 1);
      return q1 >= 0 && q2 > q1 ? rest.slice(q1 + 1, q2) : null;
    })()`);
    if (!domHash || domHash.length !== 64) throw new Error(`export sha256 missing from output: ${domHash}`);
    // server-side truth: the browser's sha256 must equal the hash of the server's export bytes
    const serverCsv = agency.crm.exportCsv();
    const serverHash = crypto.createHash('sha256').update(serverCsv, 'utf8').digest('hex');
    if (domHash !== serverHash) throw new Error(`export hash mismatch: dom ${domHash.slice(0, 16)}... != server ${serverHash.slice(0, 16)}...`);
    done(`export bytes sha256-verified end-to-end: ${serverHash.slice(0, 16)}... (${serverCsv.length} bytes)`);

    // roundtrip: re-importing the export merges everything — zero new rows
    const before = agency.store.get('SELECT COUNT(*) AS n FROM crm_customers').n;
    const roundtrip = agency.crm.importCsv(serverCsv, 'verifier');
    if (roundtrip.imported !== 0 || roundtrip.merged !== before) {
      throw new Error(`roundtrip inexact: imported ${roundtrip.imported}, merged ${roundtrip.merged}, customers ${before}`);
    }
    done(`roundtrip exact: re-import merges all ${before} rows, creates none`);

    // privacy masking enforced in API bytes — plaintext never leaves
    agency.crm.setPrivateField({ fieldName: 'private.phone', maskMode: 'partial' });
    agency.crm.upsertCustomer({ name: 'Masked Mary', email: 'mary@mask.test', privateData: { phone: '5551234567' } });
    const apiRes = await fetch(`http://127.0.0.1:${port}/api/crm/customers?q=mary@mask.test`, { headers: { authorization: `Bearer ${agency.cfg.apiToken}` } });
    const apiBytes = await apiRes.text();
    if (apiBytes.includes('5551234567')) throw new Error('plaintext private field leaked into API bytes');
    if (!apiBytes.includes('4567')) throw new Error('partial mask missing last-4 in API bytes');
    done('privacy masking enforced in API bytes: plaintext absent, partial mask present');

    // follow-up list through the UI — deterministic surfacing
    await evaluate(cdp, `(() => { document.getElementById('crm-attention-days').value = '14'; return true; })()`);
    await clickWhenReady(cdp, `#view-crm-mail [data-action="load-attention"]`);
    const attentionLoaded = await waitFor(cdp, `document.getElementById('crm-output')?.textContent.includes('followUpDays')`, 8000);
    if (!attentionLoaded) throw new Error('follow-up list did not load through UI');
    // exactness: everyone in this fixture has fresh activity — nobody may surface at 14 days
    const na14 = agency.crm.needsAttention({ days: 14 });
    if (na14.length !== 0) throw new Error(`fresh customers wrongly surfaced as overdue: ${na14.map((r) => r.name).join(',')}`);
    const overdueShown = await evaluate(cdp, `document.getElementById('crm-attention-list')?.textContent.includes('Nobody is overdue')`);
    if (!overdueShown) throw new Error('empty follow-up verdict not visible in UI');
    done('follow-up arithmetic exact both sides: fresh activity never surfaces as overdue');

    // signed ledger evidence of the import
    const ledgerRows = agency.store.all(`SELECT * FROM ledger WHERE kind = 'crm.import_csv' ORDER BY rowid DESC LIMIT 1`);
    if (ledgerRows.length === 0) throw new Error('no signed ledger evidence for csv import');
    done('signed ledger evidence present for crm.import_csv');

    console.log(`\nverify-crm: PASS — ${verified.length} proof points`);
    process.exitCode = 0;
  } catch (e) {
    console.error(`verify-crm: FAIL — ${e.message}`);
    process.exitCode = 1;
  } finally {
    try { cdp?.close(); } catch { /* ignore */ }
    try { edge?.kill(); } catch { /* ignore */ }
    try { server.close(); } catch { /* ignore */ }
    try { await agency.shutdown?.(); } catch { /* ignore */ }
    for (let i = 0; i < 3; i++) {
      try { fs.rmSync(tmpHome, { recursive: true, force: true }); fs.rmSync(tmpProfile, { recursive: true, force: true }); break; } catch { await sleep(300); }
    }
  }
}

main();
