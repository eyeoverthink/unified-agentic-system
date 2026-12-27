// RUB-SKY-TPLACT: template-grounded interaction — the refusal contracts are structural:
// zero matches never act, ambiguity never silently resolves, refusals never reach input,
// click point exact integer match-center. Driver-free: fake session injection + method stubs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DesktopBridge } from '../src/skydive/desktop-bridge.js';
import { encodePng } from '../src/skydive/png.js';

const tinyTemplate = encodePng({ width: 6, height: 4, bpp: 4, pixels: Buffer.alloc(6 * 4 * 4, 128) }).toString('base64');

function fakeBridge({ matches }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tplact-test-'));
  const bridge = new DesktopBridge({ home });
  const session = {
    id: 'fake-session',
    status: 'running',
    actions: [],
    interactionUsed: 0,
    interactionBudget: 10,
    consentExpiresAt: new Date(Date.now() + 60000).toISOString(),
    frames: [],
    runs: [],
    elements: new Map(),
  };
  bridge.sessions.set(session.id, session);
  const calls = { click: [] };
  bridge.findTemplate = async () => ({
    matches,
    totalMatches: matches.length,
    template: { width: 6, height: 4 },
    capture: { sha256: 'x', x: 0, y: 0 },
  });
  bridge.click = async (id, args) => {
    calls.click.push(args);
    return { ok: true };
  };
  return { bridge, session, calls, home };
}

test('RUB-SKY-TPLACT-01: zero matches refuse before input — click never invoked, refusal recorded', async () => {
  const { bridge, session, calls } = fakeBridge({ matches: [] });
  await assert.rejects(
    bridge.actOnTemplate('fake-session', { templateBase64: tinyTemplate, actor: 'test' }),
    /zero exact matches/,
  );
  assert.equal(calls.click.length, 0, 'click must never fire on zero matches');
  const refusal = session.actions.find((a) => a.action === 'act-on-template-refused');
  assert.ok(refusal, 'refusal recorded in the action log');
  assert.equal(refusal.ok, false);
});

test('RUB-SKY-TPLACT-02: ambiguity refuses without matchIndex — disclosure, never silent first-pick', async () => {
  const { bridge, calls } = fakeBridge({ matches: [{ x: 10, y: 10 }, { x: 50, y: 50 }] });
  await assert.rejects(
    bridge.actOnTemplate('fake-session', { templateBase64: tinyTemplate, actor: 'test' }),
    /ambiguity disclosed/,
  );
  assert.equal(calls.click.length, 0);
});

test('RUB-SKY-TPLACT-03: click point exact integer match-center — floor semantics for even dimensions', async () => {
  const { bridge, calls } = fakeBridge({ matches: [{ x: 101, y: 203 }] });
  const result = await bridge.actOnTemplate('fake-session', { templateBase64: tinyTemplate, actor: 'test' });
  // template 6x4: center = (101+3, 203+2) = (104,205) — floor(6/2)=3, floor(4/2)=2 exact
  assert.equal(calls.click.length, 1);
  assert.equal(calls.click[0].x, 104);
  assert.equal(calls.click[0].y, 205);
  assert.equal(result.click.x, 104);
  assert.equal(result.click.y, 205);
});

test('RUB-SKY-TPLACT-04: explicit matchIndex selects scan-order match exactly; out-of-range refuses', async () => {
  const { bridge, calls } = fakeBridge({ matches: [{ x: 10, y: 10 }, { x: 50, y: 60 }] });
  const result = await bridge.actOnTemplate('fake-session', { templateBase64: tinyTemplate, matchIndex: 1, actor: 'test' });
  assert.equal(calls.click[0].x, 53); // 50 + 3
  assert.equal(calls.click[0].y, 62); // 60 + 2
  assert.equal(result.totalMatches, 2);
  await assert.rejects(
    bridge.actOnTemplate('fake-session', { templateBase64: tinyTemplate, matchIndex: 5, actor: 'test' }),
    /out of range/,
  );
  await assert.rejects(
    bridge.actOnTemplate('fake-session', { templateBase64: tinyTemplate, matchIndex: -1, actor: 'test' }),
    /out of range/,
  );
});
