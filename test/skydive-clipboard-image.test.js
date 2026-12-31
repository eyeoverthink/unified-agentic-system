// RUB-SKY-CLIP: pixel-exact clipboard images — the refusal contracts are structural:
// zero matches never copy, ambiguity never silently resolves, refusals never consume budget,
// clipboard write is a budgeted mutation, reads are observation. Driver-free: fake session
// injection + method stubs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DesktopBridge } from '../src/skydive/desktop-bridge.js';
import { encodePng } from '../src/skydive/png.js';

const tinyTemplate = encodePng({ width: 6, height: 4, bpp: 4, pixels: Buffer.alloc(6 * 4 * 4, 128) }).toString('base64');

function fakeBridge({ matches }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clipimg-test-'));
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
    driver: {
      async request(type, params) {
        if (type === 'clipboard-write-image') return { written: true, bytes: 100, width: 6, height: 4, sha256: 'abc' };
        if (type === 'clipboard-read-image') return { hasImage: false, pngExact: false, converted: false, formats: [] };
        throw new Error(`unexpected driver request ${type}`);
      },
    },
  };
  bridge.sessions.set(session.id, session);
  const calls = { write: [], capture: [] };
  bridge.findTemplate = async () => ({
    matches,
    totalMatches: matches.length,
    template: { width: 6, height: 4 },
    capture: { sha256: 'x', x: 0, y: 0 },
  });
  const originalWrite = bridge.clipboardWriteImage.bind(bridge);
  bridge.clipboardWriteImage = async (id, args) => {
    calls.write.push(args);
    return originalWrite(id, args);
  };
  bridge.capture = async () => { calls.capture.push(1); return null; };
  return { bridge, session, calls, home };
}

test('RUB-SKY-CLIP-01: zero matches refuse before any clipboard write — budget untouched', async () => {
  const { bridge, session, calls } = fakeBridge({ matches: [] });
  await assert.rejects(
    bridge.copyTemplateToClipboard('fake-session', { templateBase64: tinyTemplate, actor: 'test' }),
    /zero exact matches/,
  );
  assert.equal(calls.write.length, 0, 'clipboard write must never fire on zero matches');
  assert.equal(session.interactionUsed, 0, 'refusal consumes no interaction budget');
  const refusal = session.actions.find((a) => a.action === 'copy-template-refused');
  assert.ok(refusal, 'refusal recorded in the action log');
  assert.equal(refusal.ok, false);
});

test('RUB-SKY-CLIP-02: ambiguity refuses without matchIndex — disclosure, never silent first-pick', async () => {
  const { bridge, session, calls } = fakeBridge({ matches: [{ x: 10, y: 10 }, { x: 50, y: 50 }] });
  await assert.rejects(
    bridge.copyTemplateToClipboard('fake-session', { templateBase64: tinyTemplate, actor: 'test' }),
    /ambiguity disclosed/,
  );
  assert.equal(calls.write.length, 0, 'clipboard write must never fire on ambiguity');
  assert.equal(session.interactionUsed, 0, 'refusal consumes no interaction budget');
});

test('RUB-SKY-CLIP-03: unique match copies exactly the template bytes — the byte-exactness argument', async () => {
  const { bridge, session, calls } = fakeBridge({ matches: [{ x: 100, y: 200 }] });
  const result = await bridge.copyTemplateToClipboard('fake-session', { templateBase64: tinyTemplate, actor: 'test' });
  assert.equal(calls.write.length, 1, 'exactly one clipboard write');
  assert.equal(calls.write[0].pngBase64, tinyTemplate, 'the copied bytes are exactly the recognized template bytes');
  assert.equal(session.interactionUsed, 1, 'the write consumes exactly one budget unit');
  assert.deepEqual(result.match, { x: 100, y: 200 });
  assert.ok(result.exactness.includes('byte-exact'), 'exactness disclosed');
});

test('RUB-SKY-CLIP-04: explicit matchIndex selects in scan order; out-of-range refuses before write', async () => {
  const matches = [{ x: 1, y: 1 }, { x: 2, y: 2 }, { x: 3, y: 3 }];
  const { bridge, session, calls } = fakeBridge({ matches });
  const picked = await bridge.copyTemplateToClipboard('fake-session', { templateBase64: tinyTemplate, matchIndex: 2, actor: 'test' });
  assert.deepEqual(picked.match, { x: 3, y: 3 }, 'matchIndex 2 selects the third in scan order');
  assert.equal(calls.write.length, 1);
  const writesBefore = calls.write.length;
  await assert.rejects(
    bridge.copyTemplateToClipboard('fake-session', { templateBase64: tinyTemplate, matchIndex: 7, actor: 'test' }),
    /out of range/,
  );
  assert.equal(calls.write.length, writesBefore, 'out-of-range refusal never reaches the clipboard');
});

test('RUB-SKY-CLIP-05: clipboard write is budgeted mutation, read is unbudgeted observation', async () => {
  const { bridge, session } = fakeBridge({ matches: [] });
  const before = session.interactionUsed;
  await bridge.clipboardWriteImage('fake-session', { pngBase64: tinyTemplate, actor: 'test' });
  assert.equal(session.interactionUsed, before + 1, 'write consumes budget');
  await bridge.clipboardReadImage('fake-session', { actor: 'test' });
  assert.equal(session.interactionUsed, before + 1, 'read consumes nothing');
  const readRecord = session.actions.find((a) => a.action === 'clipboard-read');
  assert.ok(readRecord, 'every read is audit-recorded');
  assert.equal(readRecord.detail.pngBase64, undefined, 'the audit record carries hashes, never content');
});
