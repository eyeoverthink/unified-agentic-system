// Voice Dock Component: Silero VAD v5 + Local/Cloud ASR & Supertonic-3 TTS loopback controls.
export function renderVoiceDock(container, { api, onTranscript }) {
  container.innerHTML = `
    <div class="card" style="padding:8px 10px">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
        <span style="font-size:12px;font-weight:600">Voice · Silero VAD</span>
        <button id="voice-ptt-btn" class="btn-secondary" style="padding:4px 8px">Test Loopback</button>
      </div>
      <div id="voice-status" style="font-size:11px;color:var(--color-muted);margin-top:4px">Idle · 16kHz PCM ready</div>
    </div>
  `;

  container.querySelector('#voice-ptt-btn')?.addEventListener('click', async () => {
    const status = container.querySelector('#voice-status');
    status.textContent = 'Running loopback TTS -> VAD -> ASR...';
    try {
      const res = await api('/api/voice/roundtrip', {
        method: 'POST',
        body: JSON.stringify({ text: 'Run sovereignty status check' }),
      });
      status.textContent = `Heard: "${res.transcript || res.text || 'ok'}"`;
      onTranscript?.(res.transcript || res.text || '');
    } catch (e) {
      status.textContent = `Voice error: ${e.message}`;
    }
  });
}
