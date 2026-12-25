# Music production

Songs are structured data — tracks of notes on a BPM grid — compiled to real PCM audio by a dependency-free synthesizer and rendered to canonical WAV files registered as media assets. The endgame proof is in the bytes: the artifact's sample count matches the compile exactly, and a concert-A note measures 440 Hz when the artifact bytes are decoded and analyzed.

## What it is

- **Songs**: title + BPM (20–300). A beat's duration in seconds is exactly `60 / bpm`.
- **Tracks**: up to 8 per song, each one oscillator (`sine`, `square`, `saw`, `triangle`, `noise`), volume 0–1, optional ADSR envelope in seconds.
- **Notes**: pitch as a name (`a4`, `c#5`, `eb3`) or MIDI number, positioned at a beat with a duration in beats. Up to 512 notes per song.
- **Compile**: exact integer arithmetic — total seconds determine total samples before any audio exists. A 100 ms tail is added honestly for release envelopes.
- **Render**: every note is synthesized sample-by-sample (phase-accurate oscillators, ADSR per note), tracks mix additively, clip-protection scaling engages **only** when clipping would occur and says so in provenance. Output is canonical 16-bit 44.1 kHz mono WAV, written by hand — no codec, no encoder, no ffmpeg.
- **Playback**: the UI's audio element serves the rendered artifact bytes themselves — never a parallel WebAudio synthesis that could diverge from what was verified.

## What it honestly is not

Built-in oscillators are the only instruments. There is no MIDI hardware input, no VST/plugin hosting, no sample library, no effects rack (no reverb/delay/filters), no live recording, no pitch correction, no mastering chain. Mixing is additive with honestly-labeled clip protection — there is no compressor, and loudness is what you wrote. The note grid is a data display, not a piano-roll editor with drag interaction.

## Verification

`npm run verify:music` — real-browser smoke: builds a song through the operator UI, adds tracks and notes through the UI, then proves server-side from the artifact bytes:

1. WAV byte structure is canonical (RIFF/WAVE/fmt/data, correct rates).
2. Sample count matches the compile to the sample — exactness is arithmetic, not codec behavior.
3. The first melody note measures within 1.5 Hz of concert A440 when the artifact's PCM bytes are decoded and zero-crossing-analyzed.
4. The artifact endpoint serves byte-count-identical bytes.
5. The signed ledger records the render with `exact: true`.

`node --test test/music.test.js` — RUB-MUSIC-01/02/03: exact sample math, frequency proof, mixing honesty and refusals.

## Agent tools

`music_song_create`, `music_track_add`, `music_note_add`, `music_compile` (dry-run exact math), `music_render`, `music_songs` (includes the honest capability boundary).
