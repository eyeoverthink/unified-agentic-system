// Voice Dictation & Loopback Pipeline: combines SileroVad, AsrEngine, TtsEngine, and PolicyEngine (AgentsVoice).
import { SileroVad, toFloat32Pcm } from './vad.js';
import { AsrEngine } from './asr.js';
import { TtsEngine } from './tts.js';

export class DictationPipeline {
  constructor({ vad = null, asr = null, tts = null, policy = null, bus = null } = {}) {
    this.vad = vad || new SileroVad();
    this.asr = asr || new AsrEngine({ vad: this.vad });
    this.tts = tts || new TtsEngine();
    this.policy = policy;
    this.bus = bus;
    this.buffer = [];
    this.active = false;
  }

  #assertVoiceAllowed() {
    if (this.policy) {
      const check = this.policy.checkFeature('AgentsVoice');
      if (!check.allow) throw new Error(check.reason);
    }
  }

  startSession() {
    this.#assertVoiceAllowed();
    this.vad.reset();
    this.buffer = [];
    this.active = true;
    this.bus?.publish('voice.dictation_start', {});
    return { active: true };
  }

  /** Push a streaming PCM frame (512 samples @ 16 kHz). */
  pushFrame(framePcm) {
    if (!this.active) this.startSession();
    const f32 = toFloat32Pcm(framePcm);
    this.buffer.push(f32);
    const res = this.vad.processFrame(f32);
    if (res.event) this.bus?.publish(`voice.${res.event.type}`, res.event, { ephemeral: true });
    return res;
  }

  async stopAndTranscribe(opts = {}) {
    this.#assertVoiceAllowed();
    this.active = false;
    const total = this.buffer.reduce((n, b) => n + b.length, 0);
    const merged = new Float32Array(total);
    let offset = 0;
    for (const chunk of this.buffer) { merged.set(chunk, offset); offset += chunk.length; }
    this.buffer = [];
    return this.transcribeBuffer(merged, opts);
  }

  /** Run VAD -> ASR on a full Int16Array/Float32Array PCM buffer. */
  async transcribeBuffer(pcm, opts = {}) {
    this.#assertVoiceAllowed();
    const vadResult = this.vad.detect(pcm);
    if (!vadResult.speechDetected && !opts.force) {
      return { text: '', speechDetected: false, vad: vadResult, asr: null };
    }
    const asrResult = await this.asr.transcribe(pcm, opts);
    this.bus?.publish('voice.transcribed', { text: asrResult.text, model: asrResult.model, segments: vadResult.segments.length });
    return { text: asrResult.text, speechDetected: vadResult.speechDetected, vad: vadResult, asr: asrResult };
  }

  /** Deterministic loopback voice roundtrip: Text -> TTS PCM -> VAD -> ASR. */
  async loopbackRoundtrip(text, opts = {}) {
    this.#assertVoiceAllowed();
    const synth = await this.tts.synthesize(text, opts);
    const transcribed = await this.transcribeBuffer(synth.pcm, { ...opts, hintText: text });
    return { inputText: text, synth, transcribed };
  }
}
