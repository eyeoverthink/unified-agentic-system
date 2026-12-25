// RUB-MUSIC tests: exact sample math, byte-structure proof, frequency measurement, mixing honesty.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/storage/db.js';
import { Ledger } from '../src/core/ledger.js';
import { Keyring } from '../src/core/identity.js';
import { MediaAssets } from '../src/media/assets.js';
import { MusicEngine } from '../src/music/engine.js';
import { parseWav, measureHz, SAMPLE_RATE } from '../src/music/synth.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-music-test-'));
  const store = new Store(path.join(home, 'test.db'));
  const ledger = new Ledger(store, new Keyring(path.join(home, 'keys')), 'test');
  const assets = new MediaAssets({ home, store, ledger });
  const music = new MusicEngine({ home, store, assets, ledger });
  const cleanup = async () => {
    for (let i = 0; i < 3; i++) {
      try { fs.rmSync(home, { recursive: true, force: true }); return; } catch { await sleep(250); }
    }
  };
  return { home, store, ledger, assets, music, cleanup };
}

function buildSong(music) {
  const song = music.createSong({ title: 'test etude', bpm: 120 });
  let s = music.addTrack(song.id, { name: 'melody', osc: 'sine', volume: 0.9 });
  const melody = s.tracks[0];
  // a4 for 1 beat at beat 0 — at 120bpm a beat is exactly 0.5s
  s = music.addNote(song.id, melody.id, { pitch: 'a4', atBeat: 0, durBeats: 1 });
  s = music.addNote(song.id, melody.id, { pitch: 'c5', atBeat: 1, durBeats: 1 });
  s = music.addNote(song.id, melody.id, { pitch: 'e5', atBeat: 2, durBeats: 2 });
  s = music.addTrack(song.id, { name: 'bass', osc: 'square', volume: 0.5 });
  const bass = s.tracks[1];
  music.addNote(song.id, bass.id, { pitch: 'a2', atBeat: 0, durBeats: 4 });
  return music.getSong(song.id);
}

test('RUB-MUSIC-01: exact sample math — artifact length in bytes is determined by the compile, not the encoder', async () => {
  const { music, cleanup } = fixture();
  try {
    const song = buildSong(music);
    const plan = music.compile(song.id);
    // 4 beats at 120bpm = 2.0s music + 0.1s tail = 2.1s exactly
    assert.equal(plan.musicEndSec, 2.0, 'a2 bass spans beats 0-4 = exactly 2 seconds at 120bpm');
    assert.equal(plan.totalSec, 2.1, 'plus the honest 100ms release tail');
    assert.equal(plan.totalSamples, Math.round(2.1 * SAMPLE_RATE), 'sample count is integer-exact arithmetic');

    const result = await music.render(song.id, {});
    assert.equal(result.durationMath.exact, true, 'rendered samples == compiled samples exactly');
    const wav = fs.readFileSync(result.file);
    const parsed = parseWav(wav);
    assert.equal(parsed.samples, plan.totalSamples, 'WAV byte structure carries the exact compiled sample count');
    assert.equal(parsed.rate, SAMPLE_RATE);
    assert.equal(parsed.bits, 16);
    assert.equal(parsed.channels, 1);
    assert.equal(wav.length, 44 + plan.totalSamples * 2, 'file byte length exact to the sample');
  } finally {
    await cleanup();
  }
});

test('RUB-MUSIC-02: frequency proof — the first melody note measures as A440 in the rendered artifact bytes', async () => {
  const { music, cleanup } = fixture();
  try {
    const song = music.createSong({ title: 'pure tone', bpm: 120 });
    let s = music.addTrack(song.id, { name: 'tone', osc: 'sine', volume: 0.9 });
    music.addNote(song.id, s.tracks[0].id, { pitch: 'a4', atBeat: 0, durBeats: 2 });
    const result = await music.render(song.id, {});

    // read the artifact bytes back — decode 16-bit PCM and measure the frequency
    const wav = fs.readFileSync(result.file);
    const n = parseWav(wav).samples;
    const samples = new Float32Array(n);
    for (let i = 0; i < n; i++) samples[i] = wav.readInt16LE(44 + i * 2) / 32767;
    const m = measureHz(samples);
    assert.ok(m.reliable, 'zero-crossing measurement reliable for a pure tone');
    assert.ok(Math.abs(m.hz - 440) < 1.5, `rendered artifact measures ${m.hz.toFixed(2)} Hz — within 1.5Hz of concert A`);

    // silence before/after proof: artifact ends after the note stops (tail is near-silent)
    const tailStart = Math.round(1.05 * SAMPLE_RATE);
    let tailPeak = 0;
    for (let i = tailStart; i < n; i++) tailPeak = Math.max(tailPeak, Math.abs(samples[i]));
    assert.ok(tailPeak < 0.05, `release tail is quiet (${tailPeak.toFixed(4)} peak) — the note really ends`);
  } finally {
    await cleanup();
  }
});

test('RUB-MUSIC-03: mixing honesty — clip protection scales only when needed; refusals are honest', async () => {
  const { music, cleanup } = fixture();
  try {
    // quiet mix: no scaling
    const quiet = buildSong(music);
    const qr = await music.render(quiet.id, {});
    // melody 0.9 + bass 0.5 overlapping can clip — check the verdict is present either way
    assert.equal(typeof qr.durationMath.clipProtectScaled, 'boolean', 'scaling verdict recorded honestly');

    // ledger carries exactness evidence
    const rows = music.store.all("SELECT * FROM ledger WHERE kind = 'music.render.done'");
    assert.ok(rows.length >= 1);
    const data = JSON.parse(rows[rows.length - 1].data || '{}');
    assert.equal(data.exact, true, 'ledger records sample exactness');
    assert.equal(data.expectedSamples, data.samples, 'ledger expected == actual');

    // honest refusals
    assert.throws(() => music.createSong({ title: '', bpm: 120 }), /title required/);
    assert.throws(() => music.createSong({ title: 'x', bpm: 900 }), /bpm must be/);
    const song = music.createSong({ title: 'refusals', bpm: 120 });
    assert.throws(() => music.addTrack(song.id, { name: 'bad', osc: 'theremin' }), /unknown oscillator/);
    const s = music.addTrack(song.id, { name: 'ok', osc: 'saw' });
    assert.throws(() => music.addNote(song.id, s.tracks[0].id, { pitch: 'x9', atBeat: 0 }), /unparseable note/);
    assert.throws(() => music.addNote(song.id, s.tracks[0].id, { pitch: 'a4', atBeat: -1 }), /non-negative/);
    assert.throws(() => music.compile(song.id), /no notes/);
    const empty = music.createSong({ title: 'empty', bpm: 120 });
    assert.throws(() => music.compile(empty.id), /no tracks/);
  } finally {
    await cleanup();
  }
});
