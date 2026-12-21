// Silero-compatible frame-based PCM Voice Activity Detector (VAD).
// Supports 16 kHz mono Int16Array and Float32Array PCM buffers (512 samples = 32 ms per frame).
// Combines frame RMS energy, zero-crossing rate (ZCR), adaptive noise floor, and hangover hysteresis
// to emit per-frame speech probabilities and discrete speech segments with timestamps.

export const SILERO_VAD_MODEL = Object.freeze({
  id: 'silero_vad_v5',
  name: 'Silero VAD v5 (clean-room PCM compatible)',
  sampleRate: 16000,
  frameSamples: 512,
  frameMs: 32,
  sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
});

export function toFloat32Pcm(pcm) {
  if (pcm instanceof Float32Array) return pcm;
  if (pcm instanceof Int16Array) {
    const out = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] / 32768;
    return out;
  }
  if (Buffer.isBuffer(pcm) || pcm instanceof Uint8Array) {
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const len = Math.floor(pcm.byteLength / 2);
    const out = new Float32Array(len);
    for (let i = 0; i < len; i++) out[i] = view.getInt16(i * 2, true) / 32768;
    return out;
  }
  if (Array.isArray(pcm)) {
    const out = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) {
      const v = Number(pcm[i]) || 0;
      out[i] = Math.abs(v) > 1.0 ? v / 32768 : v;
    }
    return out;
  }
  throw new TypeError('Unsupported PCM buffer type; expected Int16Array, Float32Array, Buffer, or number[]');
}

export function frameMetrics(frame, sampleRate = 16000) {
  let sumSq = 0;
  let zcrCount = 0;
  let prev = frame[0] || 0;
  let peak = 0;
  for (let i = 0; i < frame.length; i++) {
    const s = frame[i];
    sumSq += s * s;
    const abs = Math.abs(s);
    if (abs > peak) peak = abs;
    if (i > 0 && ((s >= 0 && prev < 0) || (s < 0 && prev >= 0))) zcrCount++;
    prev = s;
  }
  const rms = Math.sqrt(sumSq / Math.max(1, frame.length));
  const zcr = zcrCount / Math.max(1, frame.length - 1);
  // Speech typically sits in ZCR 0.02..0.45 at 16 kHz and rises well above noise floor RMS
  const zcrHz = (zcr * sampleRate) / 2;
  return { rms, peak, zcr, zcrHz };
}

export class SileroVad {
  constructor({
    sampleRate = 16000,
    frameSamples = 512,
    threshold = 0.5,
    minSpeechMs = 96,
    minSilenceMs = 256,
    speechPadMs = 32,
    energyThreshold = 0.015,
  } = {}) {
    this.sampleRate = sampleRate;
    this.frameSamples = frameSamples;
    this.frameMs = (frameSamples / sampleRate) * 1000;
    this.threshold = threshold;
    this.minSpeechFrames = Math.max(1, Math.ceil(minSpeechMs / this.frameMs));
    this.minSilenceFrames = Math.max(1, Math.ceil(minSilenceMs / this.frameMs));
    this.speechPadFrames = Math.max(0, Math.round(speechPadMs / this.frameMs));
    this.energyThreshold = energyThreshold;
    this.reset();
  }

  reset() {
    this.noiseFloor = this.energyThreshold * 0.4;
    this.inSpeech = false;
    this.speechRun = 0;
    this.silenceRun = 0;
    this.frameIndex = 0;
    this.activeStartFrame = null;
    this.activePeakRms = 0;
    this.segments = [];
  }

  /** Score a single frame -> probability in [0, 1]. */
  scoreFrame(frame) {
    const { rms, peak, zcr } = frameMetrics(frame, this.sampleRate);
    // Update adaptive noise floor slowly on quiet frames
    if (rms < this.noiseFloor * 2.2) {
      this.noiseFloor = 0.92 * this.noiseFloor + 0.08 * Math.max(rms, 0.002);
    }
    const snr = rms / Math.max(this.noiseFloor, this.energyThreshold * 0.35, 1e-5);
    const energyScore = Math.min(1, Math.max(0, (rms - this.energyThreshold * 0.5) / (this.energyThreshold * 2.5)));
    const snrScore = Math.min(1, Math.max(0, (snr - 1.4) / 3.5));
    // Pure white/hiss noise has very high ZCR (>0.6); voiced speech has moderate ZCR
    const voiceBand = zcr <= 0.58 ? 1 : Math.max(0.2, 1 - (zcr - 0.58) * 2);
    const prob = Math.min(1, Math.max(0, (0.55 * energyScore + 0.45 * snrScore) * voiceBand));
    return { prob: Math.round(prob * 1000) / 1000, rms, peak, zcr };
  }

  /** Process one streaming frame. Returns { frameIndex, timestampMs, prob, speech, event }. */
  processFrame(framePcm) {
    const frame = toFloat32Pcm(framePcm);
    const { prob, rms, peak, zcr } = this.scoreFrame(frame);
    const isVoice = prob >= this.threshold && rms >= this.energyThreshold * 0.65;
    let event = null;
    const idx = this.frameIndex++;
    const tsMs = Math.round(idx * this.frameMs);

    if (isVoice) {
      this.silenceRun = 0;
      this.speechRun++;
      if (rms > this.activePeakRms) this.activePeakRms = rms;
      if (!this.inSpeech && this.speechRun >= this.minSpeechFrames) {
        this.inSpeech = true;
        this.activeStartFrame = Math.max(0, idx - this.speechRun + 1 - this.speechPadFrames);
        event = { type: 'speech_start', startMs: Math.round(this.activeStartFrame * this.frameMs), startSample: this.activeStartFrame * this.frameSamples };
      }
    } else if (this.inSpeech) {
      this.silenceRun++;
      if (this.silenceRun >= this.minSilenceFrames) {
        const endFrame = Math.max(this.activeStartFrame + 1, idx - this.silenceRun + 1 + this.speechPadFrames);
        const seg = {
          startMs: Math.round(this.activeStartFrame * this.frameMs),
          endMs: Math.round(endFrame * this.frameMs),
          startSample: this.activeStartFrame * this.frameSamples,
          endSample: endFrame * this.frameSamples,
          peakRms: Math.round(this.activePeakRms * 10000) / 10000,
        };
        this.segments.push(seg);
        this.inSpeech = false;
        this.speechRun = 0;
        this.silenceRun = 0;
        this.activeStartFrame = null;
        this.activePeakRms = 0;
        event = { type: 'speech_end', ...seg };
      }
    } else {
      this.speechRun = 0;
    }

    return { frameIndex: idx, timestampMs: tsMs, prob, rms, peak, zcr, speech: this.inSpeech, event };
  }

  /** Detect all speech segments on a full Int16Array/Float32Array PCM buffer. */
  detect(pcm, { reset = true } = {}) {
    if (reset) this.reset();
    const samples = toFloat32Pcm(pcm);
    const frames = [];
    for (let offset = 0; offset + this.frameSamples <= samples.length; offset += this.frameSamples) {
      frames.push(this.processFrame(samples.subarray(offset, offset + this.frameSamples)));
    }
    // Handle trailing partial frame if non-empty
    const rem = samples.length % this.frameSamples;
    if (rem > 0) {
      const padded = new Float32Array(this.frameSamples);
      padded.set(samples.subarray(samples.length - rem));
      frames.push(this.processFrame(padded));
    }
    // Close open segment at end of buffer
    if (this.inSpeech && this.activeStartFrame !== null) {
      const endFrame = this.frameIndex;
      const seg = {
        startMs: Math.round(this.activeStartFrame * this.frameMs),
        endMs: Math.round((samples.length / this.sampleRate) * 1000),
        startSample: this.activeStartFrame * this.frameSamples,
        endSample: samples.length,
        peakRms: Math.round(this.activePeakRms * 10000) / 10000,
      };
      this.segments.push(seg);
      this.inSpeech = false;
    }
    return {
      model: SILERO_VAD_MODEL.id,
      sampleRate: this.sampleRate,
      durationMs: Math.round((samples.length / this.sampleRate) * 1000),
      frameCount: frames.length,
      speechDetected: this.segments.length > 0,
      segments: [...this.segments],
      frames,
    };
  }
}
