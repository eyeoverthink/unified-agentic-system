// RUB-TIMELINE tests: exact compile math, byte-verified frame compositing, honest refusals.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Store } from '../src/storage/db.js';
import { Ledger } from '../src/core/ledger.js';
import { Keyring } from '../src/core/identity.js';
import { MediaAssets } from '../src/media/assets.js';
import { MediaEditing } from '../src/media/editing.js';
import { TimelineEngine } from '../src/media/timeline.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-timeline-test-'));
  const store = new Store(path.join(home, 'test.db'));
  const ledger = new Ledger(store, new Keyring(path.join(home, 'keys')), 'test');
  const assets = new MediaAssets({ home, store, ledger });
  const editing = new MediaEditing({ home, store, assets, ledger });
  const timeline = new TimelineEngine({ home, store, assets, editing, ledger });
  const fx = (name, args) => {
    const f = path.join(home, name);
    execFileSync('ffmpeg', ['-y', ...args, f], { stdio: 'pipe' });
    return f;
  };
  const cleanup = async () => {
    for (let i = 0; i < 3; i++) {
      try { fs.rmSync(home, { recursive: true, force: true }); return; } catch { await sleep(250); }
    }
  };
  return { home, store, ledger, assets, editing, timeline, fx, cleanup };
}

function colorFixture(fx) {
  return {
    red: fx('red.mp4', ['-f', 'lavfi', '-i', 'color=c=red:s=320x240:r=30:d=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest']),
    blue: fx('blue.mp4', ['-f', 'lavfi', '-i', 'color=c=blue:s=320x240:r=30:d=2', '-f', 'lavfi', '-i', 'sine=frequency=550:duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest']),
    green: fx('green.mp4', ['-f', 'lavfi', '-i', 'color=c=green:s=320x240:r=30:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p']),
    tone: fx('tone.wav', ['-f', 'lavfi', '-i', 'sine=frequency=880:duration=3']),
  };
}

function grabCenterPixel(file, t, W = 320, H = 240, tmpDir) {
  const f = path.join(tmpDir, `px-${t}.raw`);
  execFileSync('ffmpeg', ['-y', '-ss', String(t), '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', f], { stdio: 'pipe' });
  const buf = fs.readFileSync(f);
  const off = (Math.floor(H / 2) * W + Math.floor(W / 2)) * 3;
  return { r: buf[off], g: buf[off + 1], b: buf[off + 2] };
}

test('RUB-TIMELINE-01: compile math exact — xfade subtraction, gaps, offsets; render probe matches math to the frame', async () => {
  const { timeline, fx, home, cleanup } = fixture();
  try {
    const { red, blue, green, tone } = colorFixture(fx);
    const tl = timeline.createTimeline({ title: 'math check', width: 320, height: 240, fps: 30 });
    timeline.addClip(tl.id, { track: 'video', assetRef: red, positionMs: 0, transitionMs: 500 });
    timeline.addClip(tl.id, { track: 'video', assetRef: blue, positionMs: 2000 });
    timeline.addClip(tl.id, { track: 'video', assetRef: green, positionMs: 4000 });
    timeline.addClip(tl.id, { track: 'audio', assetRef: tone, positionMs: 1000, volume: 0.5 });

    const plan = await timeline.compile(tl.id);
    assert.equal(plan.videoDurationMs, 4500, '2+2+1s contiguous minus 0.5s xfade = 4.5s exactly');

    const result = await timeline.render(tl.id, {});
    assert.equal(result.durationMath.expectedMs, 4500);
    assert.ok(result.durationMath.honest, `probe ${result.probe.durationMs} within tolerance of math`);
    assert.ok(result.durationMath.deltaMs <= 80, 'delta within one frame plus slack');
    assert.equal(result.probe.video.width, 320);
    assert.equal(result.probe.video.height, 240);
    assert.ok(result.probe.audio, 'audio stream present — overlay mixed');
    assert.equal(result.probe.audio.sampleRate, '48000', 'resampled to 48k stereo');
    assert.ok(result.argv.join(' ').includes('xfade=transition=fade'), 'exact argv carries the xfade graph');
    assert.ok(result.argv.join(' ').includes('amix'), 'exact argv carries the audio mix');
  } finally {
    await cleanup();
  }
});

test('RUB-TIMELINE-02: byte-verified compositing — frame colors at exact timeline positions and the purple xfade midpoint', async () => {
  const { timeline, fx, home, cleanup } = fixture();
  try {
    const { red, blue, green, tone } = colorFixture(fx);
    const tl = timeline.createTimeline({ title: 'pixel check', width: 320, height: 240, fps: 30 });
    timeline.addClip(tl.id, { track: 'video', assetRef: red, positionMs: 0, transitionMs: 500 });
    timeline.addClip(tl.id, { track: 'video', assetRef: blue, positionMs: 2000 });
    timeline.addClip(tl.id, { track: 'video', assetRef: green, positionMs: 4000 });
    timeline.addClip(tl.id, { track: 'audio', assetRef: tone, positionMs: 500 });
    const result = await timeline.render(tl.id, {});

    // output timeline: red solid [0,1.5) blend [1.5,2.0) blue [2.0,3.5) green [3.5,4.5)
    const pre = grabCenterPixel(result.file, 1.4, 320, 240, home);
    assert.ok(pre.r > 200 && pre.b < 60, `pre-transition pure red: ${JSON.stringify(pre)}`);
    const mid = grabCenterPixel(result.file, 1.75, 320, 240, home);
    assert.ok(mid.r > 60 && mid.b > 60, `mid-xfade blend has BOTH channels — real crossfade compositing: ${JSON.stringify(mid)}`);
    assert.ok(mid.r < 200 && mid.b < 220, 'blend is attenuated, not either source at full strength');
    const post = grabCenterPixel(result.file, 2.2, 320, 240, home);
    assert.ok(post.b > 200 && post.r < 60, `post-transition pure blue: ${JSON.stringify(post)}`);
    const tail = grabCenterPixel(result.file, 4.2, 320, 240, home);
    assert.ok(tail.g > 80 && tail.r < 60 && tail.b < 60, `green hard-cut segment: ${JSON.stringify(tail)}`);

    // ledger evidence with the honest duration math
    const rows = timeline.store.all("SELECT * FROM ledger WHERE kind = 'media.timeline.render.done'");
    assert.equal(rows.length, 1);
    const payload = JSON.parse(rows[0].data || '{}');
    assert.equal(payload.honest, true, 'ledger records duration honesty verdict');
  } finally {
    await cleanup();
  }
});

test('RUB-TIMELINE-03: honest refusals — overlapping video, gap-transitions, missing assets, oversized transitions, zero-length clips', async () => {
  const { timeline, fx, cleanup } = fixture();
  try {
    const { red, blue, green } = colorFixture(fx);

    // overlapping video positions
    const tl1 = timeline.createTimeline({ title: 'overlap', width: 320, height: 240, fps: 30 });
    timeline.addClip(tl1.id, { track: 'video', assetRef: red, positionMs: 0 });
    timeline.addClip(tl1.id, { track: 'video', assetRef: blue, positionMs: 1000 });
    await assert.rejects(timeline.compile(tl1.id), /overlap/, 'overlapping video honestly refused');

    // transition across a gap
    const tl2 = timeline.createTimeline({ title: 'gap-transition', width: 320, height: 240, fps: 30 });
    timeline.addClip(tl2.id, { track: 'video', assetRef: red, positionMs: 0, transitionMs: 500 });
    timeline.addClip(tl2.id, { track: 'video', assetRef: blue, positionMs: 3000 }); // 1s gap
    await assert.rejects(timeline.compile(tl2.id), /transitions span contiguous clips/, 'gap transition refused');

    // transition at end of timeline
    const tl3 = timeline.createTimeline({ title: 'tail-transition', width: 320, height: 240, fps: 30 });
    timeline.addClip(tl3.id, { track: 'video', assetRef: red, positionMs: 0, transitionMs: 500 });
    await assert.rejects(timeline.compile(tl3.id), /nothing to transition into/, 'tail transition refused');

    // oversized transition
    const tl4 = timeline.createTimeline({ title: 'big-transition', width: 320, height: 240, fps: 30 });
    timeline.addClip(tl4.id, { track: 'video', assetRef: red, positionMs: 0, transitionMs: 1500 });
    timeline.addClip(tl4.id, { track: 'video', assetRef: green, positionMs: 2000 }); // green is 1s — shorter than the transition
    await assert.rejects(timeline.compile(tl4.id), /shorter than both/, 'oversized transition refused');

    // missing asset reference
    const tl5 = timeline.createTimeline({ title: 'missing', width: 320, height: 240, fps: 30 });
    assert.throws(() => timeline.addClip(tl5.id, { track: 'video', assetRef: 'med_doesnotexist', positionMs: 0 }), /neither a media asset nor a file/);

    // zero-length clip via in/out inversion
    assert.throws(() => timeline.addClip(tl5.id, { track: 'video', assetRef: red, inMs: 1500, outMs: 1000 }), /out-point must be after in-point/);

    // audio-only file on the video track
    const toneOnly = fx('only-tone.wav', ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1']);
    const tl6 = timeline.createTimeline({ title: 'wrong-track', width: 320, height: 240, fps: 30 });
    timeline.addClip(tl6.id, { track: 'video', assetRef: toneOnly, positionMs: 0 });
    await assert.rejects(timeline.compile(tl6.id), /no video stream/, 'audio-only file refused from video track');

    // gaps DO render — the filler is real black frames, math includes them
    const tl7 = timeline.createTimeline({ title: 'gappy', width: 320, height: 240, fps: 30 });
    timeline.addClip(tl7.id, { track: 'video', assetRef: red, positionMs: 500 });
    const plan7 = await timeline.compile(tl7.id);
    assert.equal(plan7.videoDurationMs, 2500, 'leading gap of 500ms + 2s clip = 2.5s');
    assert.equal(plan7.seq[0].kind, 'gap', 'gap filler segment synthesized');
  } finally {
    await cleanup();
  }
});
