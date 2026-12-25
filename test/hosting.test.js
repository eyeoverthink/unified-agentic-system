// RUB-HOST tests: supervised service hosting against REAL child processes on REAL ports.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/storage/db.js';
import { HostEngine } from '../src/hosting/engine.js';
import { Ledger } from '../src/core/ledger.js';
import { Keyring } from '../src/core/identity.js';

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-host-test-'));
  const store = new Store(path.join(home, 'test.db'));
  const ledger = new Ledger(store, new Keyring(path.join(home, 'keys')), 'test');
  const host = new HostEngine({ store, ledger });
  const svcDir = path.join(home, 'svc');
  fs.mkdirSync(svcDir, { recursive: true });
  return { home, store, ledger, host, svcDir };
}

function writeServer(svcDir, body = 'hello', extra = '') {
  const file = path.join(svcDir, `server-${Math.random().toString(36).slice(2, 8)}.js`);
  fs.writeFileSync(file, `
const http = require('node:http');
const port = Number(process.env.SVC_PORT || 0);
http.createServer((req, res) => {
  ${extra}
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end(${JSON.stringify(body)});
}).listen(port, '127.0.0.1', () => console.log('listening'));
`);
  return file;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cleanup(host, home) {
  try { await host.shutdown(); } catch { /* ignore */ }
  for (let i = 0; i < 4; i++) {
    try { fs.rmSync(home, { recursive: true, force: true }); return; } catch { await sleep(250); }
  }
}

test('RUB-HOST-01: real child process lifecycle — register, start, serve real bytes, probe health, stop', async () => {
  const { home, host, svcDir, store } = fixture();
  try {
    const port = 31200 + Math.floor(Math.random() * 800);
    const script = writeServer(svcDir, 'hosted-bytes-proof');
    const svc = host.register({
      name: 'lifecycle-svc', command: process.execPath, args: [script],
      cwd: svcDir, env: { SVC_PORT: String(port) }, port,
    });
    assert.equal(svc.state, 'registered');

    await host.start('lifecycle-svc');
    await assert.rejects(() => host.start('lifecycle-svc'), /already running/);

    // wait for healthy probe
    let state;
    for (let i = 0; i < 30; i++) {
      state = host.get('lifecycle-svc').state;
      if (state === 'healthy') break;
      await sleep(200);
    }
    assert.equal(state, 'healthy', 'health probe observes the real listening socket');

    const body = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
    assert.equal(body, 'hosted-bytes-proof', 'real bytes served over the real network');

    const logs = host.logs('lifecycle-svc');
    assert.ok(logs.tail.includes('listening'), 'stdout captured in bounded log');
    assert.equal(logs.bounded, true, 'log boundedness honestly declared');

    host.stop('lifecycle-svc');
    for (let i = 0; i < 30 && host.get('lifecycle-svc').state !== 'stopped'; i++) await sleep(100);
    assert.equal(host.get('lifecycle-svc').state, 'stopped');
    assert.equal(host.get('lifecycle-svc').pid, null, 'pid cleared on exit');

    const kinds = new Set(store.all("SELECT kind FROM ledger WHERE kind LIKE 'host.%'").map((r) => r.kind));
    for (const k of ['host.register', 'host.start', 'host.stop', 'host.exit']) {
      assert.ok(kinds.has(k), `ledger missing ${k}`);
    }
  } finally {
    await cleanup(host, home);
  }
});

test('RUB-HOST-02: restart policy — on-failure respawns crashed services, crash-loop detection caps honestly', async () => {
  const { home, host, svcDir } = fixture();
  try {
    // a service that crashes immediately, every time
    const crasher = path.join(svcDir, 'crasher.js');
    fs.writeFileSync(crasher, 'process.exit(1)');
    host.register({
      name: 'crasher', command: process.execPath, args: [crasher],
      cwd: svcDir, restartPolicy: 'on-failure', maxRestarts: 2,
    });
    await host.start('crasher');

    let final;
    for (let i = 0; i < 120; i++) {
      final = host.get('crasher');
      if (final.state === 'failed') break;
      await sleep(250);
    }
    assert.equal(final.state, 'failed', `crash loop honestly capped as failed (state was ${final.state})`);
    assert.ok(final.restartCount > 2, `restarts were counted (got ${final.restartCount})`);

    // a service that exits cleanly is not restarted even under on-failure
    const clean = path.join(svcDir, 'clean.js');
    fs.writeFileSync(clean, 'setTimeout(() => process.exit(0), 50)');
    host.register({
      name: 'clean-exit', command: process.execPath, args: [clean],
      cwd: svcDir, restartPolicy: 'on-failure',
    });
    await host.start('clean-exit');
    let cleanState;
    for (let i = 0; i < 50; i++) {
      cleanState = host.get('clean-exit').state;
      if (cleanState === 'exited') break;
      await sleep(200);
    }
    assert.equal(cleanState, 'exited', 'clean exit is not a failure and is not restarted');
  } finally {
    await cleanup(host, home);
  }
});

test('RUB-HOST-03: honest refusals — port conflicts, validation, missing services; no sandbox claims', async () => {
  const { home, host, svcDir } = fixture();
  try {
    assert.throws(() => host.register({ name: '', command: 'x', cwd: svcDir }), /name required/);
    assert.throws(() => host.register({ name: 'x', command: '', cwd: svcDir }), /command required/);
    assert.throws(() => host.register({ name: 'BAD NAME!', command: 'x', cwd: svcDir }), /lowercase/);
    assert.throws(() => host.register({ name: 'x', command: 'x', cwd: svcDir, port: 99999 }), /port/);
    assert.throws(() => host.register({ name: 'x', command: 'x', cwd: svcDir, restartPolicy: 'always' }), /restart policy/);
    assert.equal(host.get('nope'), null, 'missing service reads as null, not a throw');
    await assert.rejects(() => host.start('nope'), /not found/);
    assert.throws(() => host.stop('nope'), /not found/);

    // port conflict: occupy a port, then honestly refuse to start
    const port = 32200 + Math.floor(Math.random() * 600);
    const script = writeServer(svcDir, 'occupier');
    host.register({
      name: 'occupier', command: process.execPath, args: [script],
      cwd: svcDir, env: { SVC_PORT: String(port) }, port,
    });
    await host.start('occupier');
    // wait until the probe confirms the socket is genuinely bound — under parallel-suite load
    // the child needs real time to start, and a conflict test against a not-yet-bound port
    // would test nothing
    for (let i = 0; i < 50 && host.get('occupier').state !== 'healthy'; i++) await sleep(200);
    assert.equal(host.get('occupier').state, 'healthy', 'occupier must be verifiably listening before the conflict test means anything');

    const script2 = writeServer(svcDir, 'pretender');
    host.register({
      name: 'pretender', command: process.execPath, args: [script2],
      cwd: svcDir, env: { SVC_PORT: String(port) }, port,
    });
    await assert.rejects(() => host.start('pretender'), /already in use/, 'port conflict honestly refuses');
    assert.equal(host.get('pretender').state, 'registered', 'refused service stays registered, not half-started');

    // honesty boundary is in the capabilities contract
    const caps = host.capabilities();
    assert.match(caps.boundary, /unsandboxed/);
    assert.match(caps.boundary, /not a security boundary/);
  } finally {
    await cleanup(host, home);
  }
});
