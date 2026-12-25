// Agent-tool registration for music production.

export function registerMusicTools(registry, { music }) {
  if (!registry || !music) return;
  const reg = (def) => registry.register({ category: 'music', risk: 'safe', ...def });

  reg({
    name: 'music_song_create',
    description: 'Create a song (title, bpm). Add tracks with music_track_add, notes with music_note_add, render with music_render. Instruments are built-in oscillators only — no MIDI, no VST, no samples.',
    params: { type: 'object', properties: { title: { type: 'string' }, bpm: { type: 'number' } }, required: ['title'] },
    run: (params = {}, ctx = {}) => music.createSong({ ...params, actor: ctx.agentId || 'agent' }),
  });

  reg({
    name: 'music_track_add',
    description: 'Add a track to a song. osc: sine/square/saw/triangle/noise; volume 0-1; optional ADSR envelope {attack,decay,sustain,release} in seconds.',
    params: {
      type: 'object',
      properties: {
        song: { type: 'string' }, name: { type: 'string' },
        osc: { type: 'string', enum: ['sine', 'square', 'saw', 'triangle', 'noise'] },
        volume: { type: 'number' }, envelope: { type: 'object' },
      },
      required: ['song', 'name'],
    },
    run: (params = {}) => music.addTrack(params.song, params),
  });

  reg({
    name: 'music_note_add',
    description: 'Add a note to a track. pitch as note name ("a4", "c#5", "eb3") or midi number; atBeat/durBeats in the song BPM grid; optional per-note volume multiplier.',
    params: {
      type: 'object',
      properties: {
        song: { type: 'string' }, track: { type: 'string' },
        pitch: {}, atBeat: { type: 'number' }, durBeats: { type: 'number' }, volume: { type: 'number' },
      },
      required: ['song', 'track', 'pitch', 'atBeat'],
    },
    run: (params = {}) => music.addNote(params.song, params.track, params),
  });

  reg({
    name: 'music_render',
    description: 'Render a song to a canonical 16-bit 44.1kHz mono WAV through the dependency-free synthesizer. Sample count is exact integer arithmetic verified against the compile; registered as a media asset. Synchronous.',
    params: { type: 'object', properties: { song: { type: 'string' }, title: { type: 'string' } }, required: ['song'] },
    run: async (params = {}, ctx = {}) => {
      const result = await music.render(params.song, { title: params.title, actor: ctx.agentId || 'agent' });
      return { outputAsset: result.outputAsset, durationMath: result.durationMath, compile: result.compile };
    },
  });

  reg({
    name: 'music_songs',
    description: 'List songs with tracks and note counts, or fetch one in full. Includes the honest capability boundary.',
    params: { type: 'object', properties: { song: { type: 'string' } } },
    run: (params = {}) => (params.song ? music.getSong(params.song) : { songs: music.listSongs(), capabilities: music.capabilities() }),
  });

  reg({
    name: 'music_compile',
    description: 'Dry-run the music compiler: exact total seconds and sample count, per-track event accounting — without rendering.',
    params: { type: 'object', properties: { song: { type: 'string' } }, required: ['song'] },
    run: (params = {}) => {
      const plan = music.compile(params.song);
      return {
        totalSec: plan.totalSec, musicEndSec: plan.musicEndSec, totalSamples: plan.totalSamples,
        tracks: plan.tracks.map((t) => ({ name: t.track.name, osc: t.track.osc, notes: t.events.length, endSec: t.endSec })),
      };
    },
  });
}
