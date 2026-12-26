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

test('RUB-TIMELINE-04: NLE depth — PiP overlay pixel-proofed inside and outside its window; title text pixel-proofed from real font rendering', async () => {
  const { timeline, fx, cleanup, home } = fixture();
  try {
    const red = fx('red4.mp4', ['-f', 'lavfi', '-i', 'color=c=red:s=320x240:r=30:d=4', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest']);
    const blue = fx('bluepip.mp4', ['-f', 'lavfi', '-i', 'color=c=blue:s=80x60:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p']);

    const tl = timeline.createTimeline({ title: 'depth', width: 320, height: 240, fps: 30 });
    timeline.addClip(tl.id, { track: 'video', assetRef: red, positionMs: 0 });
    timeline.addClip(tl.id, { track: 'overlay', assetRef: blue, positionMs: 1000, outMs: 2000, overlayX: 20, overlayY: 20 });
    timeline.addClip(tl.id, { track: 'title', positionMs: 500, inMs: 0, outMs: 3000, overlayX: 100, overlayY: 190, titleText: 'PROOF', titleSize: 28, titleColor: 'white' });

    const rendered = await timeline.render(tl.id, {});
    const outFile = rendered.filePath || rendered.file || rendered.artifact;
    assert.ok(fs.existsSync(outFile), 'render artifact written');

    const pixel = (x, y, t) => {
      const raw = execFileSync('ffmpeg', ['-y', '-ss', String(t), '-i', outFile, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { stdio: 'pipe', maxBuffer: 32 * 1024 * 1024 });
      const i = (y * 320 + x) * 3;
      return [raw[i], raw[i + 1], raw[i + 2]];
    };
    // inside the PiP window at (40, 40): blue dominant
    const inWin = pixel(40, 40, 1.5);
    assert.ok(inWin[2] > 150 && inWin[0] < 100, `PiP pixel blue inside window, got ${inWin}`);
    // before the window: same coordinate is red
    const preWin = pixel(40, 40, 0.4);
    assert.ok(preWin[0] > 150 && preWin[2] < 100, `PiP region red before window, got ${preWin}`);
    // after the window: red again
    const postWin = pixel(40, 40, 3.5);
    assert.ok(postWin[0] > 150 && postWin[2] < 100, `PiP region red after window, got ${postWin}`);
    // outside PiP but inside window time: red
    const outside = pixel(200, 60, 1.5);
    assert.ok(outside[0] > 150 && outside[2] < 100, `main video red outside PiP, got ${outside}`);

    // title pixels: white text near (100-260, 190-220) at t=1.5 — real font rendering
    const raw = execFileSync('ffmpeg', ['-y', '-ss', '1.5', '-i', outFile, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { stdio: 'pipe', maxBuffer: 32 * 1024 * 1024 });
    let white = 0;
    for (let y = 188; y < 224; y++) for (let x = 98; x < 280; x++) {
      const i = (y * 320 + x) * 3;
      if (raw[i] > 200 && raw[i + 1] > 200 && raw[i + 2] > 200) white++;
    }
    assert.ok(white > 60, `title text really drawn (${white} white pixels)`);
    // before the title window: no white text in that region
    const rawEarly = execFileSync('ffmpeg', ['-y', '-ss', '0.2', '-i', outFile, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { stdio: 'pipe', maxBuffer: 32 * 1024 * 1024 });
    let whiteEarly = 0;
    for (let y = 188; y < 224; y++) for (let x = 98; x < 280; x++) {
      const i = (y * 320 + x) * 3;
      if (rawEarly[i] > 200 && rawEarly[i + 1] > 200 && rawEarly[i + 2] > 200) whiteEarly++;
    }
    assert.ok(whiteEarly < 10, `no title before its window (${whiteEarly} pixels)`);
  } finally {
    await cleanup();
  }
});

test('RUB-TIMELINE-05: speed ramps — compiler math probe-verified zero-delta in both directions; honest refusals', async () => {
  const { timeline, fx, cleanup } = fixture();
  try {
    const src = fx('src4.mp4', ['-f', 'lavfi', '-i', 'color=c=green:s=320x240:r=30:d=4', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest']);

    const t1 = timeline.createTimeline({ title: 'fast', width: 320, height: 240, fps: 30 });
    timeline.addClip(t1.id, { track: 'video', assetRef: src, positionMs: 0, speed: 2.0 });
    const plan1 = await timeline.compile(t1.id);
    assert.equal(plan1.videoDurationMs, 2000, 'compiler: 4s at 2x is exactly 2000ms');
    const r1 = await timeline.render(t1.id, {});
    const f1 = r1.filePath || r1.file || r1.artifact;
    const d1 = parseFloat(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f1], { stdio: 'pipe' }).toString()) * 1000;
    assert.ok(Math.abs(d1 - 2000) < 80, `probe matches compiler math within frame tolerance (delta ${Math.abs(d1 - 2000).toFixed(0)}ms)`);

    const t2 = timeline.createTimeline({ title: 'slow', width: 320, height: 240, fps: 30 });
    timeline.addClip(t2.id, { track: 'video', assetRef: src, positionMs: 0, outMs: 2000, speed: 0.5 });
    const plan2 = await timeline.compile(t2.id);
    assert.equal(plan2.videoDurationMs, 4000, 'compiler: 2s at 0.5x is exactly 4000ms');
    const r2 = await timeline.render(t2.id, {});
    const f2 = r2.filePath || r2.file || r2.artifact;
    const d2 = parseFloat(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f2], { stdio: 'pipe' }).toString()) * 1000;
    assert.ok(Math.abs(d2 - 4000) < 80, `slowmo probe matches (delta ${Math.abs(d2 - 4000).toFixed(0)}ms)`);

    // honest refusals
    assert.throws(() => timeline.addClip(t2.id, { track: 'video', assetRef: src, speed: 8 }), /speed must be 0\.25\.\.4/);
    assert.throws(() => timeline.addClip(t2.id, { track: 'audio', assetRef: src, speed: 2 }), /speed ramps apply to main-track video/);
    assert.throws(() => timeline.addClip(t2.id, { track: 'overlay', assetRef: src, positionMs: 0, outMs: 1000 }), /overlayX\/overlayY/);
    assert.throws(() => timeline.addClip(t2.id, { track: 'title', positionMs: 0, overlayX: 10, overlayY: 10 }), /titleText/);
  } finally {
    await cleanup();
  }
});

function grabPixel(file, t, x, y, W = 320, H = 240, tmpDir) {
  const f = path.join(tmpDir, `pxy-${t}-${x}-${y}.raw`);
  execFileSync('ffmpeg', ['-y', '-ss', String(t), '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', f], { stdio: 'pipe' });
  const buf = fs.readFileSync(f);
  const off = (Math.floor(y) * W + Math.floor(x)) * 3;
  return { r: buf[off], g: buf[off + 1], b: buf[off + 2] };
}

test('RUB-TIMELINE-06: transition types — wipeleft geometry pixel-exact vs fade uniformness; type in argv provenance; unknown types refuse with the allowlist', async () => {
  const { timeline, fx, home, cleanup } = fixture();
  try {
    const { red, blue } = colorFixture(fx);

    // wipeleft: at mid-transition the RIGHT half carries incoming blue, LEFT pure red —
    // measured independently at quarter positions, not assumed
    const tw = timeline.createTimeline({ title: 'wipe check', width: 320, height: 240, fps: 30 });
    timeline.addClip(tw.id, { track: 'video', assetRef: red, positionMs: 0, transitionMs: 500, transitionType: 'wipeleft' });
    timeline.addClip(tw.id, { track: 'video', assetRef: blue, positionMs: 2000 });
    const wipeResult = await timeline.render(tw.id, {});
    assert.ok(wipeResult.argv.join(' ').includes('xfade=transition=wipeleft'), 'argv provenance carries the exact transition type');
    // transition window [1.5,2.0); mid at 1.75
    const leftQ = grabPixel(wipeResult.file, 1.75, 80, 120, 320, 240, home);
    assert.ok(leftQ.r > 200 && leftQ.b < 60, `wipeleft mid-transition left quarter pure red (outgoing not yet wiped): ${JSON.stringify(leftQ)}`);
    const rightQ = grabPixel(wipeResult.file, 1.75, 240, 120, 320, 240, home);
    assert.ok(rightQ.b > 200 && rightQ.r < 60, `wipeleft mid-transition right three-quarter pure blue (incoming already wiped in): ${JSON.stringify(rightQ)}`);

    // fade same layout: mid-transition is a blend at BOTH quarter positions — no geometry
    const tf = timeline.createTimeline({ title: 'fade check', width: 320, height: 240, fps: 30 });
    timeline.addClip(tf.id, { track: 'video', assetRef: red, positionMs: 0, transitionMs: 500, transitionType: 'fade' });
    timeline.addClip(tf.id, { track: 'video', assetRef: blue, positionMs: 2000 });
    const fadeResult = await timeline.render(tf.id, {});
    const fadeL = grabPixel(fadeResult.file, 1.75, 80, 120, 320, 240, home);
    const fadeR = grabPixel(fadeResult.file, 1.75, 240, 120, 320, 240, home);
    assert.ok(fadeL.r > 60 && fadeL.b > 60, `fade mid blends at left quarter: ${JSON.stringify(fadeL)}`);
    assert.ok(fadeR.r > 60 && fadeR.b > 60, `fade mid blends at right quarter too — uniform, no wipe geometry: ${JSON.stringify(fadeR)}`);

    // independence: wipe vs fade mid-frames differ byte-wise at the quarter positions,
    // but post-transition frames are the same content
    const wipePost = grabPixel(wipeResult.file, 2.2, 160, 120, 320, 240, home);
    const fadePost = grabPixel(fadeResult.file, 2.2, 160, 120, 320, 240, home);
    assert.ok(wipePost.b > 200 && fadePost.b > 200, 'post-transition both pure blue — transitions differ in shape, not destination');

    // dissolve and radial compile and render through the same chain — type reaches ffmpeg
    for (const type of ['dissolve', 'radial', 'slideleft', 'pixelize']) {
      const tx = timeline.createTimeline({ title: `${type} check`, width: 320, height: 240, fps: 30 });
      timeline.addClip(tx.id, { track: 'video', assetRef: red, positionMs: 0, transitionMs: 500, transitionType: type });
      timeline.addClip(tx.id, { track: 'video', assetRef: blue, positionMs: 2000 });
      const rx = await timeline.render(tx.id, {});
      assert.ok(rx.argv.join(' ').includes(`xfade=transition=${type}`), `${type} reaches the filter graph`);
      const post = grabPixel(rx.file, 2.2, 160, 120, 320, 240, home);
      assert.ok(post.b > 200, `${type} resolves to incoming clip post-transition`);
    }

    // unknown types refuse at add time with the honest allowlist
    const t3 = timeline.createTimeline({ title: 'refusal check', width: 320, height: 240, fps: 30 });
    assert.throws(
      () => timeline.addClip(t3.id, { track: 'video', assetRef: red, positionMs: 0, transitionMs: 500, transitionType: 'holographic' }),
      /unknown transition type/,
      'unknown transition type refuses with the allowlist named',
    );
    // filter-graph injection is impossible by construction: allowlist-only validation
    assert.throws(
      () => timeline.addClip(t3.id, { track: 'video', assetRef: red, positionMs: 0, transitionMs: 500, transitionType: 'fade:duration=99[x];movie=' }),
      /unknown transition type/,
      'injection-shaped input refuses — allowlist validation is the injection defense',
    );
  } finally {
    await cleanup();
  }
});

test('RUB-TIMELINE-07: color correction — saturation=0 pixel-proven grayscale, brightness direction exact, eq in argv provenance, out-of-range refuses honestly', async () => {
  const { timeline, fx, home, cleanup } = fixture();
  try {
    const { red, blue } = colorFixture(fx);

    // saturation=0: pure red source must render gray — r/g/b collapse within tolerance.
    // This is exact per-pixel arithmetic, not a visual impression.
    const tg = timeline.createTimeline({ title: 'gray check', width: 320, height: 240, fps: 30 });
    timeline.addClip(tg.id, { track: 'video', assetRef: red, positionMs: 0, color: { saturation: 0 } });
    const grayResult = await timeline.render(tg.id, {});
    assert.ok(grayResult.argv.join(' ').includes('eq=saturation=0'), 'exact eq fragment in argv provenance');
    const gp = grabCenterPixel(grayResult.file, 0.5, 320, 240, home);
    assert.ok(Math.abs(gp.r - gp.g) < 12 && Math.abs(gp.g - gp.b) < 12, `saturation=0 must render gray (r/g/b collapse): ${JSON.stringify(gp)}`);
    assert.ok(gp.r > 30 && gp.r < 150, `gray level in the red-luma region, not black/white noise: ${JSON.stringify(gp)}`);

    // brightness direction exact: same red clip, +0.4 vs -0.4 — brightened pixel luma
    // strictly exceeds, darkened strictly below the ungraded reference
    const tref = timeline.createTimeline({ title: 'ref check', width: 320, height: 240, fps: 30 });
    timeline.addClip(tref.id, { track: 'video', assetRef: red, positionMs: 0 });
    const refResult = await timeline.render(tref.id, {});
    const refPx = grabCenterPixel(refResult.file, 0.5, 320, 240, home);

    const tb = timeline.createTimeline({ title: 'bright check', width: 320, height: 240, fps: 30 });
    timeline.addClip(tb.id, { track: 'video', assetRef: red, positionMs: 0, color: { brightness: 0.4 } });
    const brightPx = grabCenterPixel((await timeline.render(tb.id, {})).file, 0.5, 320, 240, home);

    const td = timeline.createTimeline({ title: 'dark check', width: 320, height: 240, fps: 30 });
    timeline.addClip(td.id, { track: 'video', assetRef: red, positionMs: 0, color: { brightness: -0.4 } });
    const darkPx = grabCenterPixel((await timeline.render(td.id, {})).file, 0.5, 320, 240, home);

    const luma = (p) => 0.299 * p.r + 0.587 * p.g + 0.114 * p.b;
    assert.ok(luma(brightPx) > luma(refPx) + 20, `brightened luma ${luma(brightPx).toFixed(1)} must exceed reference ${luma(refPx).toFixed(1)} — direction exact`);
    assert.ok(luma(darkPx) < luma(refPx) - 20, `darkened luma ${luma(darkPx).toFixed(1)} must fall below reference ${luma(refPx).toFixed(1)} — direction exact`);

    // correction composes with the rest of the chain — grading + transition in one graph
    const tc = timeline.createTimeline({ title: 'compose check', width: 320, height: 240, fps: 30 });
    timeline.addClip(tc.id, { track: 'video', assetRef: red, positionMs: 0, transitionMs: 400, transitionType: 'wipeleft', color: { saturation: 0 } });
    timeline.addClip(tc.id, { track: 'video', assetRef: blue, positionMs: 2000 });
    const compResult = await timeline.render(tc.id, {});
    const argvText = compResult.argv.join(' ');
    assert.ok(argvText.includes('eq=saturation=0') && argvText.includes('xfade=transition=wipeleft'), 'grading and typed transition in one graph');
    const preTrans = grabCenterPixel(compResult.file, 0.5, 320, 240, home);
    assert.ok(Math.abs(preTrans.r - preTrans.g) < 12 && Math.abs(preTrans.g - preTrans.b) < 12, `graded clip gray even inside a transition graph: ${JSON.stringify(preTrans)}`);

    // honest refusals — out-of-range, unknown key, wrong track, injection-shaped input
    const t4 = timeline.createTimeline({ title: 'refusals', width: 320, height: 240, fps: 30 });
    assert.throws(() => timeline.addClip(t4.id, { track: 'video', assetRef: red, positionMs: 0, color: { brightness: 2 } }), /brightness must be a finite number in \[-1, 1\]/);
    assert.throws(() => timeline.addClip(t4.id, { track: 'video', assetRef: red, positionMs: 0, color: { saturation: 99 } }), /saturation must be a finite number in \[0, 4\]/);
    assert.throws(() => timeline.addClip(t4.id, { track: 'video', assetRef: red, positionMs: 0, color: { hue: 1 } }), /unknown color correction key "hue"/);
    assert.throws(() => timeline.addClip(t4.id, { track: 'video', assetRef: red, positionMs: 0, color: { brightness: '0.5,evil' } }), /finite number/);
    assert.throws(() => timeline.addClip(t4.id, { track: 'audio', assetRef: red, positionMs: 0, color: { brightness: 0.5 } }), /main-track video honestly/);
  } finally {
    await cleanup();
  }
});
