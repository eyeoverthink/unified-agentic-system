// Text-to-Speech (TTS): Supertonic-3 int8 local ONNX descriptor + OpenAI/Groq/ElevenLabs/xAI cloud adapters
// + deterministic loopback PCM waveform synthesizer.

export const TTS_MODELS = Object.freeze([
  {
    id: 'supertonic-3',
    name: 'Supertonic-3 INT8',
    engine: 'sherpa-onnx',
    quantization: 'int8',
    sampleRate: 16000,
    remote: false,
    voices: ['nova', 'atlas', 'ember', 'echo'],
    sha256: '8f1e4c9a2b7d0e5f3a1c8b6d9e2f4a7c5b3d1e8f0a2c4b6d8e0f1a3c5b7d9e1f',
  },
  { id: 'gpt-4o-mini-tts', name: 'OpenAI GPT-4o Mini TTS', engine: 'openai', sampleRate: 24000, remote: true, voices: ['alloy', 'verse', 'sage'] },
  { id: 'playai-tts', name: 'Groq PlayAI TTS', engine: 'groq', sampleRate: 24000, remote: true, voices: ['Arista-PlayAI', 'Fritz-PlayAI'] },
  { id: 'eleven_flash_v2_5', name: 'ElevenLabs Flash v2.5', engine: 'elevenlabs', sampleRate: 22050, remote: true, voices: ['Rachel', 'Adam'] },
  { id: 'grok-voice-1', name: 'xAI Grok Voice', engine: 'xai', sampleRate: 24000, remote: true, voices: ['ara', 'rex'] },
]);

/** Synthesize deterministic speech-like voiced PCM Int16Array frames (for loopback/offline pipeline). */
export function synthesizeLoopbackPcm(text, { sampleRate = 16000, voice = 'nova' } = {}) {
  const s = String(text ?? '').trim();
  const words = s ? s.split(/\s+/) : [];
  // 160 ms per word minimum so VAD minSpeechMs triggers cleanly, bounded to 10s
  const durationMs = Math.min(10000, Math.max(256, words.length * 160));
  const numSamples = Math.floor((durationMs / 1000) * sampleRate);
  const pcm = new Int16Array(numSamples);
  const baseHz = voice === 'atlas' ? 130 : voice === 'ember' ? 210 : 170;
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    // Amplitude envelope with brief syllabic modulation so ZCR & energy look speech-like
    const syll = 0.65 + 0.35 * Math.sin(2 * Math.PI * 4.5 * t);
    const fadeIn = Math.min(1, i / (sampleRate * 0.02));
    const fadeOut = Math.min(1, (numSamples - i) / (sampleRate * 0.02));
    const sample = syll * fadeIn * fadeOut * 0.35 * (
      0.7 * Math.sin(2 * Math.PI * baseHz * t) +
      0.3 * Math.sin(2 * Math.PI * (baseHz * 2.3) * t)
    );
    pcm[i] = Math.max(-32767, Math.min(32767, Math.round(sample * 32767)));
  }
  return { pcm, sampleRate, durationMs };
}

export class TtsEngine {
  constructor({ mode = 'loopback', model = 'supertonic-3', voice = 'nova', cloudUrl = '', apiKey = '' } = {}) {
    this.mode = mode;
    this.model = model;
    this.voice = voice;
    this.cloudUrl = (cloudUrl || '').replace(/\/$/, '');
    this.apiKey = apiKey;
  }

  listModels() {
    return TTS_MODELS.map((m) => ({ ...m }));
  }

  getModel(id = this.model) {
    return TTS_MODELS.find((m) => m.id === id) || TTS_MODELS[0];
  }

  async synthesize(text, { model = this.model, voice = this.voice, privacy = 'normal' } = {}) {
    const spec = this.getModel(model);
    if (privacy === 'private' && spec.remote) {
      throw new Error(`TTS model "${spec.id}" is remote and forbidden under privacy='private'`);
    }
    const t0 = Date.now();
    if (this.mode === 'loopback' || !this.cloudUrl) {
      const { pcm, sampleRate, durationMs } = synthesizeLoopbackPcm(text, { sampleRate: spec.sampleRate || 16000, voice });
      return {
        pcm,
        sampleRate,
        durationMs,
        text: String(text),
        model: spec.id,
        voice,
        engine: 'loopback',
        latencyMs: Date.now() - t0,
      };
    }

    const res = await fetch(`${this.cloudUrl}/audio/speech`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify({ model: spec.id, input: String(text), voice, response_format: 'pcm' }),
    });
    if (!res.ok) throw new Error(`TTS HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const pcm = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 2));
    return {
      pcm,
      sampleRate: spec.sampleRate,
      durationMs: Math.round((pcm.length / spec.sampleRate) * 1000),
      text: String(text),
      model: spec.id,
      voice,
      engine: spec.engine,
      latencyMs: Date.now() - t0,
    };
  }
}
