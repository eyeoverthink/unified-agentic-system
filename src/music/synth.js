// Dependency-free PCM synthesis: oscillators, ADSR, note rendering, mixing, WAV writing.
// Everything is exact integer/float math over sample arrays — the byte output is the proof.

export const SAMPLE_RATE = 44100;

/** 12-TET frequency for a note. midi 69 = A4 = 440 Hz. */
export function midiHz(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

const NOTE_OFFSETS = { c: 0, 'c#': 1, db: 1, d: 2, 'd#': 3, eb: 3, e: 4, f: 5, 'f#': 6, gb: 6, g: 7, 'g#': 8, ab: 8, a: 9, 'a#': 10, bb: 10, b: 11 };

/** Parse "a4", "c#5", "eb3" -> midi number. Honest refusal on nonsense. */
export function parseNote(name) {
  const m = String(name || '').trim().toLowerCase().match(/^([a-g][#b]?)(-?\d)$/);
  if (!m) throw new Error(`unparseable note "${name}" — use forms like a4, c#5, eb3`);
  const [, letter, octStr] = m;
  const octave = Number.parseInt(octStr, 10);
  if (octave < 0 || octave > 9) throw new Error(`octave out of range in "${name}"`);
  return (octave + 1) * 12 + NOTE_OFFSETS[letter];
}

export const OSCILLATORS = {
  sine: (phase) => Math.sin(phase * 2 * Math.PI),
  square: (phase) => (phase % 1 < 0.5 ? 1 : -1),
  saw: (phase) => 2 * (phase % 1) - 1,
  triangle: (phase) => {
    const p = phase % 1;
    return p < 0.5 ? 4 * p - 1 : 3 - 4 * p;
  },
  noise: () => Math.random() * 2 - 1,
};

/** ADSR envelope value at time t seconds into a note of dur seconds. */
export function adsr(t, dur, { attack = 0.01, decay = 0.05, sustain = 0.8, release = 0.08 } = {}) {
  if (t < 0) return 0;
  if (t < attack) return attack === 0 ? 1 : t / attack;
  const tAfterAttack = t - attack;
  if (tAfterAttack < decay) {
    return 1 - (1 - sustain) * (decay === 0 ? 1 : tAfterAttack / decay);
  }
  const releaseStart = dur - release;
  if (t >= releaseStart) {
    if (t >= dur) return 0;
    const into = t - releaseStart;
    return sustain * Math.max(0, 1 - (release === 0 ? 1 : into / release));
  }
  return sustain;
}

/**
 * Render one note into mono float samples.
 * Returns a Float32Array of exactly round(durSec * rate) samples — exactness is the contract.
 */
export function renderNote({ hz, durSec, osc = 'sine', volume = 0.8, envelope = {}, rate = SAMPLE_RATE }) {
  const fn = OSCILLATORS[osc];
  if (!fn) throw new Error(`unknown oscillator "${osc}" — valid: ${Object.keys(OSCILLATORS).join(', ')}`);
  const n = Math.round(durSec * rate);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const phase = hz * t;
    out[i] = fn(phase) * adsr(t, durSec, envelope) * volume;
  }
  return out;
}

/**
 * Mix note events onto a mono master buffer.
 * events: [{ hz, atSec, durSec, osc, volume, envelope }]
 * Returns { samples, lengthSec } — master length is exactly round(totalSec * rate).
 */
export function mixEvents(events, totalSec, rate = SAMPLE_RATE) {
  const n = Math.round(totalSec * rate);
  const master = new Float32Array(n);
  for (const ev of events) {
    const note = renderNote({ hz: ev.hz, durSec: ev.durSec, osc: ev.osc, volume: ev.volume ?? 0.8, envelope: ev.envelope, rate });
    const start = Math.round(ev.atSec * rate);
    for (let i = 0; i < note.length && start + i < n; i++) {
      master[start + i] += note[i];
    }
  }
  return { samples: master, lengthSec: totalSec };
}

/** Peak-normalize ONLY if clipping would occur — honest scaling, never auto-loudness. */
export function clipProtect(samples) {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]));
  if (peak <= 1) return { samples, scaled: false, peak };
  const gain = 0.98 / peak;
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) out[i] = samples[i] * gain;
  return { samples: out, scaled: true, peak, gain };
}

/** Write a canonical 16-bit PCM mono WAV. Byte structure is exact and parseable. */
export function writeWav(samples, rate = SAMPLE_RATE) {
  const dataBytes = samples.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(s * 32767), 44 + i * 2);
  }
  return buf;
}

/** Parse a canonical WAV header — used by tests/verifiers to prove byte structure. */
export function parseWav(buf) {
  if (buf.length < 44) throw new Error('not a WAV — too short');
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('not a WAV — RIFF/WAVE magic missing');
  }
  return {
    channels: buf.readUInt16LE(22),
    rate: buf.readUInt32LE(24),
    bits: buf.readUInt16LE(34),
    dataBytes: buf.readUInt32LE(40),
    samples: buf.readUInt32LE(40) / 2,
    durationMs: Math.round((buf.readUInt32LE(40) / 2 / buf.readUInt32LE(24)) * 1000),
  };
}

/**
 * Measure the dominant frequency of a mono sample buffer by zero-crossing analysis —
 * good enough to prove a 440 Hz sine is really 440 Hz, honestly labeled as zero-crossing
 * measurement (exact for pure tones, approximate for complex material).
 */
export function measureHz(samples, rate = SAMPLE_RATE, { skipSec = 0.05 } = {}) {
  const start = Math.round(skipSec * rate);
  let crossings = 0;
  let first = -1;
  let last = -1;
  for (let i = start + 1; i < samples.length; i++) {
    if (samples[i - 1] <= 0 && samples[i] > 0) {
      if (first < 0) first = i;
      last = i;
      crossings++;
    }
  }
  if (crossings < 2) return { hz: 0, crossings, method: 'zero-crossing', reliable: false };
  const spanSec = (last - first) / rate;
  const cycles = crossings - 1;
  return { hz: cycles / spanSec, crossings, method: 'zero-crossing', reliable: true };
}
