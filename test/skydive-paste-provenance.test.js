// RUB-SKY-PASTE: provenance-gated paste — the structural consent contracts:
// no provenance never pastes, stale provenance never pastes, foreign replacement never pastes,
// refusals never consume budget, verified content pastes exactly once. Driver-free fakes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DesktopBridge } from '../src/skydive/desktop-bridge.js';
import { encodePng } from '../src/skydive/png.js';
import { sha256 } from '../src/core/util.js';

const tinyPng = encodePng({ width: 6, height: 4, bpp: 4, pixels: Buffer.alloc(6 * 4 * 4, 128) });
const tinyHash = sha256(tinyPng);
const tinyB64 = tinyPng.toString('base64');

function fakeBridge() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'paste-test-'));
  const bridge = new DesktopBridge({ home });
  const keysSent = [];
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
        if (type === 'clipboard-write-image') return { written: true, bytes: tinyPng.length, width: 6, height: 4, sha256: tinyHash };
        if (type === 'clipboard-read-image') {
          return {
            hasImage: true, pngExact: true, converted: false,
            pngBase64: tinyB64, sha256: tinyHash, bytes: tinyPng.length, formats: ['PNG'],
          };
        }
        if (type === 'key') {
          keysSent.push(params.key);
          return { key: params.key };
        }
        throw new Error(`unexpected driver request ${type}`);
      },
    },
  };
  bridge.sessions.set(session.id, session);
  return { bridge, session, keysSent, home };
}

test('RUB-SKY-PASTE-01: no provenance refuses before any injection — budget untouched', async () => {
  const { bridge, session, keysSent } = fakeBridge();
  await assert.rejects(
    bridge.pasteOwnClipboardImage('fake-session', { actor: 'test' }),
    /has not written the clipboard/,
  );
  assert.equal(keysSent.length, 0, 'ctrl+v must never fire without provenance');
  assert.equal(session.interactionUsed, 0, 'refusal consumes no budget');
  const refusal = session.actions.find((a) => a.action === 'paste-refused');
  assert.ok(refusal, 'refusal audit-recorded');
  assert.equal(refusal.detail.reason, 'no-provenance');
});

test('RUB-SKY-PASTE-02: provenance write then paste injects exactly once — content verified', async () => {
  const { bridge, session, keysSent } = fakeBridge();
  await bridge.clipboardWriteImage('fake-session', { pngBase64: tinyB64, actor: 'test' });
  const result = await bridge.pasteOwnClipboardImage('fake-session', { actor: 'test' });
  assert.deepEqual(keysSent, ['ctrl+v'], 'exactly one chord injected');
  assert.equal(result.provenance.sha256, tinyHash, 'provenance hash disclosed');
  assert.equal(session.interactionUsed, 2, 'write(1) + paste(1) = 2 budget units');
});

test('RUB-SKY-PASTE-03: foreign content replacement refuses — never pasting foreign content', async () => {
  const { bridge, session, keysSent } = fakeBridge();
  await bridge.clipboardWriteImage('fake-session', { pngBase64: tinyB64, actor: 'test' });
  // foreign replacement: clipboard now reads different content
  session.driver.request = async (type) => {
    if (type === 'clipboard-read-image') {
      return { hasImage: false, pngExact: false, converted: false, formats: ['Text'], sha256: null };
    }
    if (type === 'key') { keysSent.push('ctrl+v'); return {}; }
    return {};
  };
  await assert.rejects(
    bridge.pasteOwnClipboardImage('fake-session', { actor: 'test' }),
    /content changed since this session wrote it/,
  );
  assert.equal(keysSent.length, 0, 'no injection on foreign content');
  const refusal = session.actions.find((a) => a.action === 'paste-refused' && a.detail.reason === 'content-replaced');
  assert.ok(refusal, 'content-replaced refusal audit-recorded');
});

test('RUB-SKY-PASTE-04: stale provenance refuses within an overridden freshness window', async () => {
  const { bridge, session, keysSent } = fakeBridge();
  await bridge.clipboardWriteImage('fake-session', { pngBase64: tinyB64, actor: 'test' });
  session.clipboardProvenance.ts = Date.now() - 60000;
  await assert.rejects(
    bridge.pasteOwnClipboardImage('fake-session', { actor: 'test', freshnessMs: 30000 }),
    /freshness window/,
  );
  assert.equal(keysSent.length, 0);
  const refusal = session.actions.find((a) => a.action === 'paste-refused' && a.detail.reason === 'stale-provenance');
  assert.ok(refusal, 'stale refusal audit-recorded');
});

test('RUB-SKY-PASTE-05: provenance is only set after a completed write — never on failure', async () => {
  const { bridge, session } = fakeBridge();
  session.driver.request = async () => { throw new Error('clipboard busy after retries: mocked'); };
  await assert.rejects(
    bridge.clipboardWriteImage('fake-session', { pngBase64: tinyB64, actor: 'test' }),
    /clipboard busy/,
  );
  assert.equal(session.clipboardProvenance, undefined, 'failed write leaves no provenance');
  await assert.rejects(
    bridge.pasteOwnClipboardImage('fake-session', { actor: 'test' }),
    /has not written the clipboard/,
  );
});
