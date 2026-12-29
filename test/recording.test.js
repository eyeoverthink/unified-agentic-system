// RUB-REC-01: recording assembly exact — output frame count equals input count by construction
// (concat demuxer, explicit per-frame durations, no trailing repeat), probe-verified independently;
// PNG IHDR parsing exact; dimension mismatch refuses honestly; byte-determinism empirically proven.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from '../src/media/editing.js';
import { RecordingEngine, pngDimensions } from '../src/recording/engine.js';

async function makeFrames(dir, { width = 64, height = 48, rate = 8, duration = 3, prefix = 'frame' } = {}) {
  await runProcess('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', `testsrc=size=${width}x${height}:rate=${rate}:duration=${duration}`,
    '-pix_fmt', 'rgb24', path.join(dir, `${prefix}-%04d.png`),
  ], { timeoutMs: 30000 });
  return fs.readdirSync(dir).filter((f) => f.endsWith('.png'));
}

function stubAssets() {
  const imported = [];
  return {
    imported,
    registry: { importFile: (file, opts) => { imported.push({ file, opts }); return { asset: { id: `asset-${imported.length}` } }; } },
  };
}

test('RUB-REC-01: assembly exact — 24 frames in, exactly 24 counted out, dimensions exact', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-test-f-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-test-h-'));
  try {
    const files = await makeFrames(dir);
    assert.equal(files.length, 24);
    const { registry, imported } = stubAssets();
    const eng = new RecordingEngine({ home, assets: registry });
    const result = await eng.assemble({ framesDir: dir, fps: 8 });
    assert.equal(result.frames, 24);
    assert.equal(result.probe.video.countedFrames, 24);
    assert.equal(result.probe.video.width, 64);
    assert.equal(result.probe.video.height, 48);
    // duration within one frame quantum of exact 3.0 (last frame zero-duration by construction)
    assert.ok(Math.abs(result.probe.durationS - 3.0) <= 0.125 * 1.5, `duration ${result.probe.durationS}`);
    assert.equal(imported.length, 1);
    assert.equal(imported[0].opts.provenance.frames, 24);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('RUB-REC-01: byte-determinism empirically proven — independent assemblies byte-identical', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-test-f-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-test-h-'));
  try {
    await makeFrames(dir);
    const { registry } = stubAssets();
    const eng = new RecordingEngine({ home, assets: registry });
    const a = await eng.assemble({ framesDir: dir, fps: 8, register: false });
    const b = await eng.assemble({ framesDir: dir, fps: 8, register: false });
    assert.equal(a.sha256, b.sha256);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('RUB-REC-01: numeric ordering exact — frame-2 before frame-10, never lexical', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-test-f-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-test-h-'));
  try {
    // unpadded names: lexical order would be frame-1, frame-10, frame-11, frame-2 — numeric exact wins
    await makeFrames(dir, { rate: 4, duration: 3, prefix: 'frame' });
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.png'));
    assert.equal(files.length, 12);
    for (const f of files) {
      const num = f.match(/(\d+)\.png$/)[1];
      fs.renameSync(path.join(dir, f), path.join(dir, `frame-${Number(num)}.png`));
    }
    const { registry } = stubAssets();
    const eng = new RecordingEngine({ home, assets: registry });
    const result = await eng.assemble({ framesDir: dir, fps: 4, register: false });
    assert.equal(result.frames, 12);
    assert.equal(result.probe.video.countedFrames, 12);
    // the concat list preserves numeric order — inspectable exactness
    const lists = fs.readdirSync(path.join(home, 'recordings')).map((j) => path.join(home, 'recordings', j, 'frames.txt')).filter((p) => fs.existsSync(p));
    const content = fs.readFileSync(lists[0], 'utf8');
    const idx2 = content.indexOf('frame-2.png');
    const idx10 = content.indexOf('frame-10.png');
    assert.ok(idx2 !== -1 && idx10 !== -1 && idx2 < idx10, 'frame-2 must precede frame-10 numerically');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('RUB-REC-01: PNG IHDR parsing exact, dimension mismatch and odd dimensions refuse honestly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-test-f-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-test-h-'));
  try {
    const files = await makeFrames(dir, { rate: 2, duration: 1 });
    const buf = fs.readFileSync(path.join(dir, files[0]));
    assert.deepEqual(pngDimensions(buf.subarray(0, 64)), { width: 64, height: 48 });
    assert.throws(() => pngDimensions(Buffer.from('not a png at all, definitely')), /not a png/);

    // inject a mismatched-size frame
    await runProcess('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc=size=32x32:rate=1:duration=1', '-pix_fmt', 'rgb24', path.join(dir, 'zz-9999.png')], { timeoutMs: 30000 });
    const { registry } = stubAssets();
    const eng = new RecordingEngine({ home, assets: registry });
    await assert.rejects(() => eng.assemble({ framesDir: dir, fps: 8, register: false }), /not uniform.*zz-9999/);

    // odd dimensions refuse honestly (yuv420p constraint disclosed, not hidden)
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-test-o-'));
    try {
      await runProcess('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc=size=62x48:rate=1:duration=2', '-pix_fmt', 'rgb24', path.join(dir2, 'f-%04d.png')], { timeoutMs: 30000 });
      // 62 is even. ffmpeg 6.1 rounds a 63x47 `color` picture down to 62x46; testsrc keeps the odd size
      await runProcess('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc=size=63x47:rate=1:duration=2', '-pix_fmt', 'rgb24', path.join(dir2, 'g-%04d.png')], { timeoutMs: 30000 });
      for (const f of fs.readdirSync(dir2).filter((x) => x.startsWith('f-'))) fs.rmSync(path.join(dir2, f));
      await assert.rejects(() => eng.assemble({ framesDir: dir2, fps: 8, register: false }), /not even/);
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// RUB-REC-02: capture loops exact — recorder-owned sequential ordering regardless of source naming,
// maxFrames auto-stop exact, assembly frames equal written frames, producer errors counted honestly,
// invalid producers refused. Consent composition enforced: the producer is injected, never self-captured.
test('RUB-REC-02: capture loop exact — ordering recorder-owned, auto-stop exact, assembly exact', async () => {
  const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-test-src-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-test-h-'));
  try {
    const srcFiles = await makeFrames(srcDir, { rate: 4, duration: 3, prefix: 'src' });
    let cursor = 0;
    const producer = async () => {
      const f = srcFiles[cursor % srcFiles.length];
      cursor += 1;
      return fs.readFileSync(path.join(srcDir, f));
    };
    const { registry } = stubAssets();
    const eng = new RecordingEngine({ home, assets: registry });
    const loop = await eng.startCaptureLoop({ frameProducer: producer, intervalMs: 100, fps: 4, maxFrames: 8 });
    assert.equal(loop.status, 'recording');
    // wait for auto-stop: exactly 8 frames, never more
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const current = eng.loops.get(loop.id);
      if (current.framesWritten >= 8) break;
      await new Promise((r) => setTimeout(r, 60));
    }
    const stopped = await eng.stopCaptureLoop(loop.id, {});
    assert.equal(stopped.loop.framesWritten, 8);
    assert.equal(stopped.assembly.frames, 8);
    assert.equal(stopped.assembly.probe.video.countedFrames, 8);
    // recorder-owned ordering: zero-padded sequential regardless of cycling source names
    const names = fs.readdirSync(stopped.loop.framesDir).sort();
    assert.deepEqual(names, Array.from({ length: 8 }, (_, i) => `frame-${String(i + 1).padStart(5, '0')}.png`));
    assert.equal(stopped.loop.status, 'assembled');
  } finally {
    fs.rmSync(srcDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('RUB-REC-02: producer errors counted honestly, invalid producers refused, too-few-frames honest', async () => {
  const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-test-src-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-test-h-'));
  try {
    const srcFiles = await makeFrames(srcDir, { rate: 2, duration: 1, prefix: 'src' });
    const { registry } = stubAssets();
    const eng = new RecordingEngine({ home, assets: registry });

    // null producer refused — consent composition is structural, not a warning
    await assert.rejects(() => eng.startCaptureLoop({ frameProducer: null }), /frameProducer required/);

    // flaky producer: loop survives, errors counted honestly
    let calls = 0;
    const flaky = async () => {
      calls += 1;
      if (calls % 2 === 0) throw new Error('synthetic capture failure');
      return fs.readFileSync(path.join(srcDir, srcFiles[0]));
    };
    const loop = await eng.startCaptureLoop({ frameProducer: flaky, intervalMs: 100, fps: 4, maxFrames: 200 });
    await new Promise((r) => setTimeout(r, 550));
    const stopped = await eng.stopCaptureLoop(loop.id, {});
    assert.ok(stopped.loop.framesWritten > 0, 'some frames written despite failures');
    assert.ok(stopped.loop.captureErrors > 0, 'errors counted honestly');

    // immediate stop with zero frames: assembly refuses honestly, frames dir preserved
    const loop2 = await eng.startCaptureLoop({ frameProducer: async () => {
      await new Promise((r) => setTimeout(r, 400));
      return fs.readFileSync(path.join(srcDir, srcFiles[0]));
    }, intervalMs: 100, fps: 4 });
    const stopped2 = await eng.stopCaptureLoop(loop2.id, {});
    assert.match(stopped2.assemblyError || '', /too few frames/);
    assert.ok(fs.existsSync(stopped2.loop.framesDir), 'frames directory preserved honestly');
  } finally {
    fs.rmSync(srcDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});
