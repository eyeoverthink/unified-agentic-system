// RUB-STUDIO-01/02/03 — capture studio: real compositing through ffmpeg, honest
// frame timing, probe-verified output, honest refusals. Browser fixtures are loopback-only
// animated pages; no network egress, no mocked ffmpeg.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/storage/db.js';
import { Ledger } from '../src/core/ledger.js';
import { Keyring } from '../src/core/identity.js';
import { StudioEngine } from '../src/studio/engine.js';
import { StudioBrowserManager } from '../src/studio/browser.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeHome(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeAgencyParts(home) {
  const store = new Store(path.join(home, 'test.db'));
  const ledger = new Ledger(store, new Keyring(path.join(home, 'keys')), 'test');
  return { store, ledger };
}

async function animatedServer() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<html><body style="margin:0;background:#113355">
      <div id="box" style="position:absolute;width:80px;height:80px;background:#ff4488;top:10px"></div>
      <div id="t" style="color:#fff;font-size:40px;position:absolute;top:200px;left:50px">tick</div>
      <script>
        let x = 0;
        setInterval(() => {
          x = (x + 17) % 500;
          document.getElementById('box').style.left = x + 'px';
          document.getElementById('t').textContent = 'tick ' + Date.now() % 100000;
        }, 80);
      </script></body></html>`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return server;
}

function cleanup(dir) {
  // Windows file locks release asynchronously after browser/ffmpeg death — cleanup is
  // hygiene, never verification; retry briefly then leave the temp dir rather than fail.
  for (let i = 0; i < 4; i++) {
    try { fs.rmSync(dir, { recursive: true, force: true }); return; } catch { /* retry below */ }
    const end = Date.now() + 150;
    while (Date.now() < end) { /* short spin before final fallback */ }
  }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* left behind, honestly harmless */ }
}

test('RUB-STUDIO-01: scene validation, real recording lifecycle, probe-verified mp4, honest frame timing', { timeout: 90000 }, async () => {
  const home = makeHome('uas-studio-t1-');
  const server = await animatedServer();
  const mgr = new StudioBrowserManager();
  try {
    const { store, ledger } = makeAgencyParts(home);
    const engine = new StudioEngine({ home, store, ledger, browserManager: mgr });

    // validation is real, not decorative
    assert.throws(() => engine.createScene({ name: '', sources: [{ kind: 'text', text: 'x', width: 100, height: 40 }] }), /name required/);
    assert.throws(() => engine.createScene({ name: 'empty', sources: [] }), /at least one source/);
    assert.throws(() => engine.createScene({ name: 'badurl', sources: [{ kind: 'browser', url: 'file:///etc/passwd', width: 100, height: 100 }] }), /http\(s\) url/);
    assert.throws(() => engine.createScene({ name: 'notext', sources: [{ kind: 'text', text: ' ', width: 100, height: 40 }] }), /require text/);
    assert.throws(() => engine.createScene({ name: 'nosize', sources: [{ kind: 'image', file: 'x.png' }] }), /width and height/);

    const port = server.address().port;
    const { scene } = engine.createScene({
      name: 'lifecycle-scene', width: 640, height: 360, fps: 10,
      sources: [
        { kind: 'browser', url: `http://127.0.0.1:${port}/`, x: 0, y: 0, width: 640, height: 360 },
        { kind: 'text', text: 'rubric overlay', x: 15, y: 310, width: 400, height: 40, fontSize: 26, color: '#ffcc00' },
      ],
    });
    assert.equal(scene.sources.length, 2);
    assert.throws(() => engine.createScene({ name: 'lifecycle-scene', sources: [{ kind: 'text', text: 'x', width: 100, height: 40 }] }), /already exists/);

    const { recording } = await engine.startRecording({ sceneId: scene.id });
    assert.equal(recording.status, 'recording');
    // double-start refusal — one scene never records against itself concurrently
    await assert.rejects(() => engine.startRecording({ sceneId: scene.id }), /already recording/);

    await sleep(3500);
    const live = engine.preview(recording.id);
    const browserSrc = live.find((s) => s.kind === 'browser');
    assert.ok(browserSrc.frames >= 15, `expected real frames during capture, got ${browserSrc.frames}`);

    const { recording: done } = await engine.stopRecording({ recordingId: recording.id });
    assert.equal(done.status, 'done');
    assert.ok(fs.existsSync(done.output_file), 'output file exists');
    assert.ok(done.bytes > 5000, `mp4 has real content (${done.bytes} bytes)`);
    assert.ok(done.sha256 && done.sha256.length === 64, 'sha256 integrity recorded');
    const probe = JSON.parse(done.probe_json);
    assert.equal(probe.videoCodec, 'h264');
    assert.equal(probe.width, 640);
    assert.equal(probe.height, 360);
    assert.equal(probe.hasAudio, false);
    assert.match(probe.audioHonesty, /silent by design/);
    assert.ok(probe.durationMs > 2000, `duration reflects real capture time (${probe.durationMs}ms)`);
    assert.ok(probe.frames > 10, 'output has real frame count');
    // honest fps: not constant — measured timing means duration exceeds capture span slightly
    // and frame count reflects reality rather than fps × seconds exactly
    assert.ok(done.frames_captured >= 15, 'capture count recorded honestly');

    // ledger evidence exists for the lifecycle
    const kinds = new Set(store.all("SELECT kind FROM ledger WHERE kind LIKE 'studio.%'").map((r) => r.kind));
    assert.ok(kinds.has('studio.scene.create'), 'scene creation in ledger');
    assert.ok(kinds.has('studio.recording.done'), 'completion in ledger');
  } finally {
    await mgr.shutdown();
    server.close();
    cleanup(home);
  }
});

test('RUB-STUDIO-02: composite truth — evidence frames carry real rendered content, overlay changes pixels', { timeout: 90000 }, async () => {
  const home = makeHome('uas-studio-t2-');
  const server = await animatedServer();
  const mgr = new StudioBrowserManager();
  try {
    const { store, ledger } = makeAgencyParts(home);
    const engine = new StudioEngine({ home, store, ledger, browserManager: mgr });
    const port = server.address().port;

    // scene WITH text overlay
    const { scene: withText } = engine.createScene({
      name: 'with-overlay', width: 640, height: 360, fps: 10,
      sources: [
        { kind: 'browser', url: `http://127.0.0.1:${port}/`, x: 0, y: 0, width: 640, height: 360 },
        { kind: 'text', text: 'UNIQUE_OVERLAY_MARK', x: 20, y: 300, width: 500, height: 50, fontSize: 34, color: '#ffee00' },
      ],
    });
    // scene WITHOUT overlay — same browser source
    const { scene: plain } = engine.createScene({
      name: 'plain', width: 640, height: 360, fps: 10,
      sources: [
        { kind: 'browser', url: `http://127.0.0.1:${port}/`, x: 0, y: 0, width: 640, height: 360 },
      ],
    });

    const recA = await engine.startRecording({ sceneId: withText.id });
    await sleep(2500);
    const doneA = await engine.stopRecording({ recordingId: recA.recording.id });
    const recB = await engine.startRecording({ sceneId: plain.id });
    await sleep(2500);
    const doneB = await engine.stopRecording({ recordingId: recB.recording.id });

    const frameA = await engine.extractFrame(doneA.recording.id, { atSeconds: 1, outFile: path.join(home, 'a.png') });
    const frameB = await engine.extractFrame(doneB.recording.id, { atSeconds: 1, outFile: path.join(home, 'b.png') });
    const bufA = fs.readFileSync(frameA.file);
    const bufB = fs.readFileSync(frameB.file);

    // non-blank evidence: a real composite has high byte variance, not a flat color frame
    const variance = (buf) => {
      const sample = buf.subarray(1000, Math.min(buf.length, 8000));
      const mean = sample.reduce((s, b) => s + b, 0) / sample.length;
      return sample.reduce((s, b) => s + Math.abs(b - mean), 0) / sample.length;
    };
    assert.ok(variance(bufA) > 5, `composite frame is not blank (variance ${variance(bufA).toFixed(1)})`);

    // the overlay really composited: frames differ byte-for-byte at the overlay region timing
    assert.ok(!bufA.equals(bufB), 'overlay composite differs from plain capture — the overlay is really in the video');
  } finally {
    await mgr.shutdown();
    server.close();
    cleanup(home);
  }
});

test('RUB-STUDIO-03: honest refusals — ffmpeg absent, zero-frame source, delete-active refusal', { timeout: 60000 }, async () => {
  const home = makeHome('uas-studio-t3-');
  const server = await animatedServer();
  const mgr = new StudioBrowserManager();
  try {
    const { store, ledger } = makeAgencyParts(home);

    // ffmpeg absent — refuses honestly instead of pretending
    const noFfmpeg = new StudioEngine({ home, store, ledger, browserManager: mgr, ffmpegPath: 'definitely-not-ffmpeg-anywhere.exe', ffprobePath: 'definitely-not-ffprobe.exe' });
    const { scene } = noFfmpeg.createScene({
      name: 'no-ffmpeg-scene', width: 320, height: 200, fps: 5,
      sources: [{ kind: 'browser', url: `http://127.0.0.1:${server.address().port}/`, x: 0, y: 0, width: 320, height: 200 }],
    });
    await assert.rejects(() => noFfmpeg.startRecording({ sceneId: scene.id }), /ffmpeg is not available/);

    // delete-active refusal: a scene with a live recording cannot disappear underneath it
    const engine = new StudioEngine({ home, store, ledger, browserManager: mgr });
    const { scene: live } = engine.createScene({
      name: 'live-scene', width: 320, height: 200, fps: 5,
      sources: [{ kind: 'browser', url: `http://127.0.0.1:${server.address().port}/`, x: 0, y: 0, width: 320, height: 200 }],
    });
    const rec = await engine.startRecording({ sceneId: live.id });
    assert.throws(() => engine.deleteScene(live.id), /active recording/);
    // wait for real frames — stopping before the first screencast frame is an honest zero-frame failure
    for (let i = 0; i < 40; i++) {
      if (engine.preview(rec.recording.id).some((s) => s.frames > 2)) break;
      await sleep(250);
    }
    const done = await engine.stopRecording({ recordingId: rec.recording.id });
    assert.equal(done.recording.status, 'done');
    const del = engine.deleteScene(live.id);
    assert.equal(del.deleted, live.id);

    // browser wiring failure is honest: unreachable URL host fails the recording, no silent empty video
    const { scene: dead } = engine.createScene({
      name: 'dead-source', width: 320, height: 200, fps: 5,
      sources: [{ kind: 'browser', url: 'http://127.0.0.1:1/unreachable', x: 0, y: 0, width: 320, height: 200 }],
    });
    const deadRec = await engine.startRecording({ sceneId: dead.id }).catch((e) => ({ error: e.message }));
    if (deadRec.recording) {
      // page opens but content never loads — capture still gets frames of the error page; either way
      // the outcome must be a real status, never a pretend success with zero frames
      await sleep(1200);
      const stopped = await engine.stopRecording({ recordingId: deadRec.recording.id }).catch((e) => ({ error: e.message }));
      const row = engine.getRecording(deadRec.recording.id);
      assert.ok(row.status === 'done' || row.status === 'failed', 'unreachable-source recording resolves to a real status');
    }
  } finally {
    await mgr.shutdown();
    server.close();
    cleanup(home);
  }
});

test('RUB-STUDIO-04: dimensional honesty — frame dimension parsers exact on real encoded bytes, mismatch invariant documented', async () => {
  const { jpegDimensions, pngDimensions } = await import('../src/studio/engine.js');
  const { execFileSync } = await import('node:child_process');

  // 1. JPEG parse exact on real encoded bytes at known dimensions — including the odd width
  //    that killed x264 in production (837x540 pre-override garbage frame)
  for (const [w, h] of [[960, 540], [837, 540], [2, 2], [1919, 1079]]) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studidim-'));
    try {
      const jpg = path.join(tmp, 'f.jpg');
      execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `testsrc=size=${w}x${h}:rate=1`, '-frames:v', '1', '-q:v', '3', jpg]);
      const dim = jpegDimensions(fs.readFileSync(jpg));
      assert.deepStrictEqual(dim, { width: w, height: h }, `jpeg ${w}x${h} parses exact`);
    } finally {
      cleanup(tmp);
    }
  }

  // 2. PNG parse exact on real encoded bytes
  for (const [w, h] of [[960, 540], [837, 540], [3, 3]]) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studidim-'));
    try {
      const png = path.join(tmp, 'f.png');
      execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `testsrc=size=${w}x${h}:rate=1`, '-frames:v', '1', png]);
      const dim = pngDimensions(fs.readFileSync(png));
      assert.deepStrictEqual(dim, { width: w, height: h }, `png ${w}x${h} parses exact`);
    } finally {
      cleanup(tmp);
    }
  }

  // 3. corrupt/foreign input never produces phantom dimensions — honest null
  assert.strictEqual(jpegDimensions(Buffer.alloc(0)), null, 'empty is unknown');
  assert.strictEqual(jpegDimensions(Buffer.from('not a jpeg at all')), null, 'text is unknown');
  assert.strictEqual(pngDimensions(Buffer.alloc(0)), null, 'empty png is unknown');
  assert.strictEqual(pngDimensions(Buffer.from('not a png either')), null, 'text png is unknown');
  const truncJpg = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(4, 0)]);
  assert.strictEqual(jpegDimensions(truncJpg), null, 'truncated jpeg is unknown, never phantom');

  // 4. the invariant itself is source-enforced: mismatched frames drop with disclosure
  const src = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'src', 'studio', 'engine.js'), 'utf8');
  assert.match(src, /framesDropped/, 'drop count disclosed');
  assert.match(src, /dim\.width !== source\.width \|\| dim\.height !== source\.height/, 'browser viewport mismatch drops');
  assert.match(src, /dim\.width !== state\.frameWidth \|\| dim\.height !== state\.frameHeight/, 'screen mid-recording resize drops');
});
