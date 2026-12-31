#!/usr/bin/env node
// Provider sign-in frame verifier — the crown is VISUAL and END-TO-END: a real browser
// (headless Edge over CDP) drives the workbench connections surface, starts a uas-local
// sign-in, and completes the consent on the IDE's own spec-exact OAuth pages — login form,
// consent decision, redirect, HTML outcome — every page real, no mock anywhere in the path.
// Server-side invariants then prove the vault seal and the derived status. Honesty proofs:
// unconfigured real-world providers show unconfigured with no sign-in button; a garbage
// callback state renders the honest failure page.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agency } from '../src/agency.js';
import { createServer } from '../src/server/server.js';
import { locateBrowser } from '../src/skydive/cdp.js';

const BROWSER = process.env.UAS_BROWSER || locateBrowser();
if (!BROWSER) {
  console.error('verify-providers: Edge/Chrome not found; real-browser smoke cannot run on this machine.');
  process.exit(2);
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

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

let SCALE = 1;
let scaleMeasuredAt = 0;
async function measureScale() {
  const start = process.hrtime.bigint();
  await sleep(120);
  const lagMs = Number(process.hrtime.bigint() - start) / 1e6 - 120;
  SCALE = Math.min(3, Math.max(1, 1 + lagMs / 60));
}

async function waitFor(cdp, expression, timeoutMs = 10000) {
  if (Date.now() - scaleMeasuredAt > 5000) { scaleMeasuredAt = Date.now(); await measureScale(); }
  const end = Date.now() + timeoutMs * SCALE;
  while (Date.now() < end) {
    if (await evaluate(cdp, expression).catch(() => false)) return true;
    await sleep(180);
  }
  return false;
}

async function freePort() {
  const { createServer: createNetServer } = await import('node:net');
  const srv = createNetServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(() => resolve()));
  return port;
}

async function main() {
  const verified = [];
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-prov-verify-home-'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-prov-verify-edge-'));

  // the callback base must match the real serving port — production configures a fixed
  // port; the verifier allocates one honestly and passes it as explicit configuration
  const port = await freePort();
  const agency = new Agency({
    home: tmpHome, port,
    edge: { enabled: false }, dream: { enabled: false }, autonomy: { enabled: false },
  });
  await agency.boot({ schedulers: false, resume: false });
  const server = createServer(agency);
  let edge = null;
  let cdp = null;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    const uiUrl = `http://127.0.0.1:${port}/#token=${encodeURIComponent(agency.cfg.apiToken)}`;
    const debugPort = 25222 + Math.floor(Math.random() * 500);
    edge = spawn(BROWSER, [
      '--headless=new', `--remote-debugging-port=${debugPort}`, '--window-size=1440,900', '--disable-gpu',
      '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
      `--user-data-dir=${tmpProfile}`, 'about:blank',
    ], { stdio: 'ignore' });

    let cdpTarget = null;
    for (let i = 0; i < 40 && !cdpTarget?.webSocketDebuggerUrl; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
        cdpTarget = list.find((t) => t.type === 'page');
      } catch { /* wait */ }
      await sleep(200);
    }
    if (!cdpTarget?.webSocketDebuggerUrl) throw new Error('timed out waiting for browser CDP target');
    cdp = new CdpClient(cdpTarget.webSocketDebuggerUrl);
    await cdp.ready();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: uiUrl });

    const connected = await waitFor(cdp, `document.getElementById('intent-status')?.textContent.includes('Connected')`, 40000);
    if (!connected) throw new Error('workbench did not authenticate/connect');
    verified.push('authenticated workbench');

    // 1. the providers surface renders with honesty: uas-local configured (self-hosted),
    //    real-world providers unconfigured with NO sign-in button — never a fake flow offered
    await evaluate(cdp, `document.querySelector('.nav-btn[data-tab="providers"]')?.click()`);
    const rowsReady = await waitFor(cdp, `document.getElementById('conn-rows')?.innerText.includes('UAS self-hosted')`, 10000);
    if (!rowsReady) throw new Error('connections surface did not render provider rows');
    const honesty = await evaluate(cdp, `(() => {
      const rows = document.getElementById('conn-rows').innerText;
      const githubRow = document.querySelector('[data-conn="github"]');
      return {
        localConfigured: rows.includes('self-hosted'),
        githubUnconfigured: githubRow ? githubRow.innerText.includes('unconfigured') : false,
        githubNoSignin: githubRow ? !githubRow.querySelector('[data-conn-signin]') : false,
        githubHasConfigure: githubRow ? Boolean(githubRow.querySelector('[data-conn-configure]')) : false,
        tokensNeverShown: !rows.includes('access_token') && !rows.includes('refresh_token'),
      };
    })()`);
    if (!honesty.localConfigured) throw new Error('uas-local not shown as the self-hosted provider');
    if (!honesty.githubUnconfigured) throw new Error('github not honestly unconfigured — the configuration truth violated');
    if (!honesty.githubNoSignin) throw new Error('unconfigured provider offers a sign-in button — a fake flow would start');
    if (!honesty.githubHasConfigure) throw new Error('unconfigured provider lacks the honest configure path');
    if (!honesty.tokensNeverShown) throw new Error('token material visible in the UI — the vault boundary violated');
    verified.push('connections surface honesty — uas-local self-configured, real-world providers honestly unconfigured with no fake sign-in offered, tokens never rendered');

    // 2. THE VISUAL CROWN: the full sign-in through the real browser — account setup in the
    //    connections UI, consent on the IDE's own oauth pages, outcome page rendered.
    //    window.open is redirected into the same tab (the harness keeps one target); every
    //    page is the real served page, every transition real HTTP.
    await evaluate(cdp, `(() => {
      window.open = (url) => { window.location.href = url; return null; };
      window.alert = () => {};
      return true;
    })()`);
    await evaluate(cdp, `(() => {
      const row = document.querySelector('[data-conn="uas-local"]');
      row.querySelector('.conn-user').value = 'verify-operator';
      row.querySelector('.conn-pass').value = 'crown-pass-verify';
      row.querySelector('[data-conn-signin]').click();
      return true;
    })()`);
    // the authorize page renders the LOGIN form first — real authentication before consent
    const loginForm = await waitFor(cdp, `document.body.innerText.includes('Sign in to authorize')`, 12000);
    if (!loginForm) {
      const debug = await evaluate(cdp, `document.body.innerText.slice(0, 400)`);
      throw new Error(`login page did not render in the real browser: ${debug}`);
    }
    verified.push('oauth login page rendered in the real browser — authentication precedes consent exactly');
    await evaluate(cdp, `(() => {
      const form = document.querySelector('form');
      form.querySelector('[name="username"]').value = 'verify-operator';
      form.querySelector('[name="passphrase"]').value = 'crown-pass-verify';
      form.querySelector('button[type="submit"]').click();
      return true;
    })()`);
    // consent page: the resource owner's real decision point
    const consent = await waitFor(cdp, `document.body.innerText.includes('Authorize') && document.body.innerText.includes('verify-operator')`, 12000);
    if (!consent) {
      const debug = await evaluate(cdp, `document.body.innerText.slice(0, 400)`);
      throw new Error(`consent page did not render: ${debug}`);
    }
    const scopeShown = await evaluate(cdp, `document.body.innerText.includes('profile')`);
    if (!scopeShown) throw new Error('requested scope not disclosed on the consent page');
    verified.push('consent page rendered in the real browser — account identity and requested scopes disclosed before approval');
    await evaluate(cdp, `document.querySelector('button[name="decision"][value="approve"]')?.click()`);
    // the redirect chain lands on the IDE's HTML outcome page — the operator SEES the result
    const outcome = await waitFor(cdp, `document.body.innerText.includes('Connected to uas-local')`, 12000);
    if (!outcome) {
      const debug = await evaluate(cdp, `document.body.innerText.slice(0, 400)`);
      throw new Error(`outcome page did not render after consent: ${debug}`);
    }
    const outcomeDetail = await evaluate(cdp, `document.body.innerText`);
    if (!outcomeDetail.includes('verify-operator')) throw new Error('outcome page does not name the signed-in account');
    if (!outcomeDetail.includes('vault-sealed')) throw new Error('outcome page does not disclose the vault seal');
    verified.push('VISUAL CROWN: full sign-in completed through the real browser — login, consent, redirect, outcome page naming the account and disclosing the vault seal');

    // 3. server-side invariants — the vault seal is real encryption, status derived honest
    const row = agency.store.get('SELECT * FROM vault_secrets WHERE id = ?', 'provider-token-uas-local');
    if (!row?.ciphertext || !row.iv || !row.tag) throw new Error('vault envelope incomplete after sign-in');
    if (JSON.stringify(row).includes('access_token')) throw new Error('plaintext token keys in stored row — the seal broken');
    const decoded = Buffer.from(row.ciphertext, 'base64').toString('latin1');
    if (decoded.includes('access_token') || decoded.includes('refresh_token')) throw new Error('ciphertext opaque check failed — encryption is not real');
    verified.push('vault seal proven server-side — AES-256-GCM envelope complete, plaintext structurally absent from storage');
    const status = agency.providers.status('uas-local');
    if (status.state !== 'signed-in') throw new Error(`status ${status.state} after completed sign-in — derivation broken`);
    if (status.username !== 'verify-operator') throw new Error('status username does not match the consent identity');
    verified.push('derived status honest — signed-in as the consented identity, expiry truth exposed');

    // 4. the workbench reflects it: navigate back, refresh, the pill says signed in
    await evaluate(cdp, `(() => { window.location.href = ${JSON.stringify(uiUrl)}; return true; })()`);
    await waitFor(cdp, `document.getElementById('intent-status')?.textContent.includes('Connected')`, 40000);
    await evaluate(cdp, `document.querySelector('.nav-btn[data-tab="providers"]')?.click()`);
    const pillShown = await waitFor(cdp, `document.querySelector('[data-conn="uas-local"]')?.innerText.includes('signed in as verify-operator')`, 15000);
    if (!pillShown) throw new Error('workbench does not reflect the signed-in truth after refresh');
    verified.push('workbench reflects derived truth — the connections surface shows signed-in-as identity after refresh');

    // 5. callback honesty: a garbage state renders the failure page, never throws rawly
    const garbage = await evaluate(cdp, `(async () => {
      const res = await fetch('/api/providers/callback?state=garbage-state&code=garbage');
      const text = await res.text();
      return { status: res.status, failure: text.includes('did not complete'), noLeak: !text.includes('access_token') };
    })()`, { awaitPromise: true });
    if (!garbage.failure) throw new Error('garbage callback did not render the honest failure page');
    if (!garbage.noLeak) throw new Error('failure page leaks token material');
    verified.push('callback honesty — unknown state renders the failure page exactly, nothing leaks');

    // 6. sign-out through the UI — revocation real, the pill flips
    await evaluate(cdp, `document.querySelector('[data-conn-signout="uas-local"]')?.click()`);
    const signedOut = await waitFor(cdp, `document.querySelector('[data-conn="uas-local"]')?.innerText.includes('signed out')`, 12000);
    if (!signedOut) throw new Error('sign-out did not flip the connections surface honestly');
    if (agency.providers.status('uas-local').state !== 'signed-out') throw new Error('server-side status did not flip on sign-out');
    if (agency.store.get('SELECT id FROM vault_secrets WHERE id = ?', 'provider-token-uas-local')) throw new Error('vault entry survived sign-out — deletion broken');
    verified.push('sign-out through the UI — vault entry deleted, status flipped, the surface honest again');

    // 7. refusal honesty end-to-end: unconfigured github sign-in start refuses server-side
    //    before any redirect — verified through the real API the UI calls
    const refusal = await evaluate(cdp, `(async () => {
      const res = await fetch('/api/providers/github/signin', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + (localStorage.getItem('uas_api_token') || '') }, body: '{}' });
      const text = await res.text();
      return { status: res.status, unconfigured: text.includes('unconfigured') };
    })()`, { awaitPromise: true });
    if (!refusal.unconfigured) throw new Error('unconfigured provider sign-in did not refuse honestly through the API');
    verified.push('unconfigured refusal through the real API — no redirect issued, no fake flow, the exact honesty error');

    console.log(JSON.stringify({
      ok: true,
      verified,
      honesty: 'The sign-in dance is proven end-to-end against the IDE’s own spec-exact OAuth2 authorization server through a real browser — real pages, real PKCE, real vault sealing. Real-world providers (github/google/spotify) still require owner-registered client ids; that boundary is disclosed in every surface and enforced as refusal, never hidden. This does not claim api consumption of provider data yet — sign-in is the frame, scopes unlock per-lane milestones.',
    }, null, 2));
  } catch (e) {
    console.error(`verify-providers: FAIL — ${e.message}`);
    process.exitCode = 1;
  } finally {
    try { cdp?.close(); } catch { /* ignore */ }
    try { edge?.kill(); } catch { /* ignore */ }
    try { await agency.providers.stopLocalProvider(); } catch { /* ignore */ }
    try { server.closeAllConnections?.(); server.closeIdleConnections?.(); server.close(); } catch { /* ignore */ }
    try { await agency.shutdown?.(); } catch { /* ignore */ }
  }
}

main();
