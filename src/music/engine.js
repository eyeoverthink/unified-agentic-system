// Music production engine: songs of tracks of notes, compiled to real PCM audio
// through the dependency-free synthesizer, written as canonical WAV and registered
// as media assets. Duration math is exact integer sample arithmetic — the artifact
// length in samples is provably round(totalSec * rate), never approximate.
import fs from 'node:fs';
import path from 'node:path';
import { newId, nowIso } from '../core/util.js';
import { SAMPLE_RATE, midiHz, parseNote, mixEvents, clipProtect, writeWav, OSCILLATORS } from './synth.js';

const MAX_TRACKS = 8;
const MAX_NOTES = 512;
const MAX_DURATION_SEC = 300;

export class MusicEngine {
  constructor({ home, store, assets, ledger = null, bus = null } = {}) {
    if (!store) throw new Error('MusicEngine requires a store');
    if (!assets) throw new Error('MusicEngine requires the media assets registry');
    this.home = home;
    this.store = store;
    this.assets = assets;
    this.ledger = ledger;
    this.bus = bus;
    this.workDir = path.join(home, 'music-renders');
    fs.mkdirSync(this.workDir, { recursive: true });
  }

  capabilities() {
    return {
      oscillators: Object.keys(OSCILLATORS),
      envelope: 'ADSR per note',
      mixing: 'additive with clip-protection scaling only when clipping would occur — no auto-loudness, no effects',
      caps: { maxTracks: MAX_TRACKS, maxNotes: MAX_NOTES, maxDurationSec: MAX_DURATION_SEC, sampleRate: SAMPLE_RATE },
      honesty: 'Built-in oscillators are the only instruments — no MIDI hardware, no VST/plugins, no samples library, no effects rack, no live performance capture. Playback in the UI is the rendered WAV artifact itself, not a parallel synthesis path. Multitrack arrangement exists; MIDI input does not.',
    };
  }

  // ---------- song CRUD (JSON documents in kv — songs are small structured data) ----------

  createSong({ title, bpm = 120, actor = 'operator' }) {
    title = String(title || '').trim();
    if (!title) throw new Error('title required');
    if (bpm < 20 || bpm > 300) throw new Error('bpm must be 20..300');
    const id = newId('song');
    const song = { id, title, bpm, tracks: [], created: nowIso(), actor };
    this.#save(song);
    this.ledger?.append('music.song.create', { id, title, bpm }, actor);
    return song;
  }

  #save(song) {
    this.store.kvSet(`song:${song.id}`, song);
  }

  getSong(id) {
    return this.store.kvGet(`song:${id}`, null);
  }

  listSongs() {
    return this.store.all("SELECT key FROM kv WHERE key LIKE 'song:%' ORDER BY key")
      .map((r) => this.store.kvGet(r.key, null))
      .filter(Boolean)
      .sort((a, b) => (b.created || '').localeCompare(a.created || ''));
  }

  deleteSong(id, actor = 'operator') {
    const song = this.getSong(id);
    if (!song) throw new Error('song not found');
    this.store.run('DELETE FROM kv WHERE key = ?', `song:${id}`);
    this.ledger?.append('music.song.delete', { id, title: song.title }, actor);
    return { deleted: song.title };
  }

  addTrack(songId, { name, osc = 'sine', volume = 0.8, envelope = {} }) {
    const song = this.getSong(songId);
    if (!song) throw new Error('song not found');
    if (song.tracks.length >= MAX_TRACKS) throw new Error(`songs are capped at ${MAX_TRACKS} tracks`);
    if (!OSCILLATORS[osc]) throw new Error(`unknown oscillator "${osc}" — valid: ${Object.keys(OSCILLATORS).join(', ')}`);
    if (volume <= 0 || volume > 1) throw new Error('track volume must be (0, 1]');
    const track = { id: newId('trk'), name: String(name || `track ${song.tracks.length + 1}`), osc, volume, envelope, notes: [] };
    song.tracks.push(track);
    this.#save(song);
    return song;
  }

  removeTrack(songId, trackId) {
    const song = this.getSong(songId);
    if (!song) throw new Error('song not found');
    song.tracks = song.tracks.filter((t) => t.id !== trackId);
    this.#save(song);
    return song;
  }

  /**
   * Add a note. pitch is a note name ("a4", "c#5") or raw midi number.
   * atBeat/durBeats are in the song's BPM grid — the engine converts to seconds exactly.
   */
  addNote(songId, trackId, { pitch, atBeat, durBeats = 1, volume = null }) {
    const song = this.getSong(songId);
    if (!song) throw new Error('song not found');
    const track = song.tracks.find((t) => t.id === trackId);
    if (!track) throw new Error('track not found');
    const totalNotes = song.tracks.reduce((n, t) => n + t.notes.length, 0);
    if (totalNotes >= MAX_NOTES) throw new Error(`songs are capped at ${MAX_NOTES} notes`);
    const midi = typeof pitch === 'number' ? pitch : parseNote(pitch);
    if (midi < 12 || midi > 108) throw new Error('pitch outside the honest audible-instrument range (C0..C8)');
    if (!Number.isFinite(atBeat) || atBeat < 0) throw new Error('atBeat must be non-negative');
    if (!Number.isFinite(durBeats) || durBeats <= 0) throw new Error('durBeats must be positive');
    track.notes.push({ midi, atBeat, durBeats, volume });
    track.notes.sort((a, b) => a.atBeat - b.atBeat);
    this.#save(song);
    return song;
  }

  removeNote(songId, trackId, index) {
    const song = this.getSong(songId);
    if (!song) throw new Error('song not found');
    const track = song.tracks.find((t) => t.id === trackId);
    if (!track) throw new Error('track not found');
    track.notes.splice(index, 1);
    this.#save(song);
    return song;
  }

  // ---------- compilation ----------

  beatSec(song) {
    return 60 / song.bpm;
  }

  /** Exact compile: events in seconds, total duration, per-track accounting. No audio yet. */
  compile(songId) {
    const song = this.getSong(songId);
    if (!song) throw new Error('song not found');
    if (!song.tracks.length) throw new Error('song has no tracks');
    if (!song.tracks.some((t) => t.notes.length)) throw new Error('song has no notes');
    const bs = this.beatSec(song);
    const tracks = song.tracks.map((track) => {
      const events = track.notes.map((n) => ({
        midi: n.midi,
        hz: midiHz(n.midi),
        atSec: n.atBeat * bs,
        durSec: n.durBeats * bs,
        osc: track.osc,
        volume: (n.volume ?? 1) * track.volume,
        envelope: track.envelope,
      }));
      const endSec = events.length ? Math.max(...events.map((e) => e.atSec + e.durSec)) : 0;
      return { track: { id: track.id, name: track.name, osc: track.osc }, events, endSec };
    });
    const totalSec = Math.max(...tracks.map((t) => t.endSec));
    if (totalSec > MAX_DURATION_SEC) throw new Error(`song compiles to ${totalSec.toFixed(1)}s — cap is ${MAX_DURATION_SEC}s`);
    // exact sample accounting: the artifact length is determined NOW, not after encoding
    const totalSamples = Math.round((totalSec + 0.1) * SAMPLE_RATE); // 100ms tail for release honesty
    return { song, tracks, totalSec: totalSec + 0.1, musicEndSec: totalSec, totalSamples, beatSec: bs };
  }

  /**
   * Render the song to a canonical WAV, registered as a media asset with the compile
   * math in provenance. The sample count is exact — verified byte-for-byte in tests.
   */
  async render(songId, { actor = 'operator', title = null } = {}) {
    const plan = this.compile(songId);
    const events = plan.tracks.flatMap((t) => t.events);
    const { samples } = mixEvents(events, plan.totalSec, SAMPLE_RATE);
    const protected_ = clipProtect(samples);
    const wav = writeWav(protected_.samples, SAMPLE_RATE);

    const outFile = path.join(this.workDir, `${songId}-${Date.now()}.wav`);
    fs.writeFileSync(outFile, wav);

    const stat = fs.statSync(outFile);
    const reg = this.assets.importFile(outFile, {
      title: title || `${plan.song.title} — render`,
      provenance: {
        operation: 'music-render',
        song: songId,
        bpm: plan.song.bpm,
        tracks: plan.tracks.map((t) => ({ name: t.track.name, osc: t.track.osc, notes: t.events.length })),
        durationMath: {
          totalSec: plan.totalSec,
          expectedSamples: plan.totalSamples,
          actualSamples: protected_.samples.length,
          exact: protected_.samples.length === plan.totalSamples,
          clipProtectScaled: protected_.scaled,
        },
      },
      meta: { operation: 'music-render', bpm: plan.song.bpm, sampleRate: SAMPLE_RATE },
      actor,
    });

    this.ledger?.append('music.render.done', {
      song: songId, outputAsset: reg.asset.id,
      samples: protected_.samples.length, expectedSamples: plan.totalSamples,
      exact: protected_.samples.length === plan.totalSamples,
      clipProtectScaled: protected_.scaled, bytes: stat.size,
    }, actor);
    this.bus?.publish('music.render', { song: songId });

    return {
      outputAsset: reg.asset,
      file: outFile,
      durationMath: {
        totalSec: plan.totalSec,
        expectedSamples: plan.totalSamples,
        actualSamples: protected_.samples.length,
        exact: protected_.samples.length === plan.totalSamples,
        clipProtectScaled: protected_.scaled,
      },
      compile: { tracks: plan.tracks.map((t) => ({ name: t.track.name, osc: t.track.osc, notes: t.events.length, endSec: t.endSec })), musicEndSec: plan.musicEndSec },
    };
  }
}
