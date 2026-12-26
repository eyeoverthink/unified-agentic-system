// Webview surface: the deterministic reading browser — navigate, exact back/forward
// history, scrape structured data, download artifacts. Honest boundary disclosed in the
// chrome itself: a reading view, NOT a pixel rendering engine — no CSS layout, no JS execution.
const ui = {
  state: null,
  caps: null,
  busy: false,
  output: 'Webview ready. Navigate to a URL for a deterministic reading view — exact extraction, exact history.',
  lastScrape: null,
  lastDownload: null,
  generation: 0,
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function pretty(value) {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

export function renderWebviewHub(container, { api }) {
  if (!container) return;

  function setOutput(value) {
    ui.output = typeof value === 'string' ? value : pretty(value);
    const el = container.querySelector('#wv-output');
    if (el) el.textContent = ui.output;
  }

  function setBusy(busy) {
    ui.busy = busy;
    container.querySelectorAll('[data-wv-busy]').forEach((el) => { el.disabled = busy; });
    const badge = container.querySelector('#wv-busy-badge');
    if (badge) badge.textContent = busy ? 'working…' : 'ready';
  }

  function renderChrome() {
    const s = ui.state;
    const backBtn = container.querySelector('#wv-back');
    const fwdBtn = container.querySelector('#wv-forward');
    if (backBtn) backBtn.disabled = ui.busy || !s?.canBack;
    if (fwdBtn) fwdBtn.disabled = ui.busy || !s?.canForward;
    const pos = container.querySelector('#wv-position');
    if (pos) pos.textContent = s && s.index >= 0 ? `${s.index + 1} / ${s.depth}` : '—';
    const stack = container.querySelector('#wv-stack');
    if (stack) {
      stack.innerHTML = (s?.stack || []).map((e) => (
        `<div class="wv-stack-row${e.position === s.index ? ' wv-stack-current' : ''}" data-wv-pos="${e.position}">`
        + `<span class="wv-stack-num">${e.position + 1}</span> ${escapeHtml(e.title || e.url)}</div>`
      )).join('') || '<div class="wv-dim">history empty</div>';
    }
  }

  function renderContent() {
    const cur = ui.state?.current;
    const host = container.querySelector('#wv-content');
    if (!host) return;
    if (!cur) {
      host.innerHTML = '<div class="wv-dim">No page loaded. Enter a URL above — extraction is deterministic: same bytes, same reading view, every time.</div>';
      return;
    }
    const ex = cur.extraction;
    const headings = ex.headings.map((h) => `<div class="wv-h wv-h${h.level}">${escapeHtml(h.text)}</div>`).join('');
    const meta = ex.meta.map((m) => `<span class="wv-chip" title="${escapeHtml(m.content)}">${escapeHtml(m.name)}</span>`).join('');
    const links = ex.links.map((l) => `<div class="wv-link-row"><a href="#" data-wv-link="${escapeHtml(l)}">${escapeHtml(l)}</a></div>`).join('');
    const images = ex.images.map((im) => (
      `<div class="wv-img-row" title="${escapeHtml(im.src)}">img: ${escapeHtml(im.alt || im.src.split('/').pop() || im.src)}</div>`
    )).join('');
    host.innerHTML = `
      <div class="wv-page">
        <div class="wv-title" id="wv-page-title">${escapeHtml(ex.title || '(untitled)')}</div>
        <div class="wv-url">${escapeHtml(ex.url)}</div>
        ${meta ? `<div class="wv-meta">${meta}</div>` : ''}
        <div class="wv-columns">
          <div class="wv-main">
            ${headings ? `<div class="wv-section-label">outline</div>${headings}` : ''}
            <div class="wv-section-label">text</div>
            <pre class="wv-text" id="wv-page-text">${escapeHtml(ex.text.slice(0, 20000))}</pre>
          </div>
          <div class="wv-side">
            <div class="wv-section-label">links (${ex.links.length})</div>
            <div class="wv-links">${links || '<div class="wv-dim">none</div>'}</div>
            <div class="wv-section-label">images (${ex.images.length})</div>
            <div class="wv-images">${images || '<div class="wv-dim">none</div>'}</div>
          </div>
        </div>
      </div>`;
    host.querySelectorAll('[data-wv-link]').forEach((a) => {
      a.addEventListener('click', async (ev) => {
        ev.preventDefault();
        const input = container.querySelector('#wv-address');
        if (input) input.value = a.getAttribute('data-wv-link');
        await navigate();
      });
    });
  }

  async function refresh() {
    const generationAtStart = ui.generation;
    const [caps, freshState] = await Promise.all([
      api('/api/webview/capabilities'),
      api('/api/webview/state'),
    ]);
    // caps are immutable — always safe to apply. The stale-async guard covers only the
    // volatile state: a navigation/mutation that interleaved with this fetch is newer —
    // applying the pre-mutation state would clobber it (the milestone-43 lesson class)
    ui.caps = caps;
    const honesty = container.querySelector('#wv-honesty');
    if (honesty) honesty.textContent = ui.caps.renderingHonesty;
    if (ui.generation !== generationAtStart) return;
    ui.state = freshState;
    renderChrome();
    renderContent();
  }

  async function navigate() {
    const input = container.querySelector('#wv-address');
    const url = input?.value?.trim();
    if (!url) { setOutput('enter a url first'); return; }
    setBusy(true);
    try {
      ui.generation += 1;
      ui.state = await api('/api/webview/navigate', { method: 'POST', body: JSON.stringify({ url }) });
      setOutput(`navigated: ${ui.state.current.title || ui.state.current.url} — ${ui.state.current.bytes} bytes, extraction deterministic`);
      renderChrome();
      renderContent();
    } catch (error) {
      setOutput(`navigate failed: ${error.message}`);
    } finally {
      setBusy(false);
      renderChrome();
    }
  }

  async function move(direction) {
    setBusy(true);
    try {
      ui.generation += 1;
      ui.state = await api(`/api/webview/${direction}`, { method: 'POST', body: '{}' });
      const input = container.querySelector('#wv-address');
      if (input && ui.state.current) input.value = ui.state.current.url;
      setOutput(`${direction}: ${ui.state.current?.title || ''} — position ${ui.state.index + 1} of ${ui.state.depth}`);
      renderChrome();
      renderContent();
    } catch (error) {
      setOutput(`${direction} failed: ${error.message}`);
    } finally {
      setBusy(false);
      renderChrome();
    }
  }

  async function scrape() {
    const input = container.querySelector('#wv-address');
    const url = input?.value?.trim();
    if (!url) { setOutput('enter a url first'); return; }
    setBusy(true);
    try {
      ui.lastScrape = await api('/api/webview/scrape', { method: 'POST', body: JSON.stringify({ url }) });
      setOutput(`scrape: "${ui.lastScrape.title}" — ${ui.lastScrape.headings.length} headings, ${ui.lastScrape.links.length} links, ${ui.lastScrape.images.length} images, ${ui.lastScrape.meta.length} meta, ${ui.lastScrape.bytes} bytes — deterministic, zero history side effects`);
    } catch (error) {
      setOutput(`scrape failed: ${error.message}`);
    } finally {
      setBusy(false);
    }
  }

  async function download() {
    const input = container.querySelector('#wv-address');
    const url = input?.value?.trim();
    if (!url) { setOutput('enter a url first'); return; }
    setBusy(true);
    try {
      ui.lastDownload = await api('/api/webview/download', { method: 'POST', body: JSON.stringify({ url }) });
      setOutput(`download: ${ui.lastDownload.bytes} bytes sha256 ${ui.lastDownload.sha256.slice(0, 16)}… → ${ui.lastDownload.artifactPath} — content-addressed, byte-exact`);
    } catch (error) {
      setOutput(`download failed: ${error.message}`);
    } finally {
      setBusy(false);
    }
  }

  container.innerHTML = `
    <div class="wv-root">
      <div class="wv-toolbar">
        <button id="wv-back" data-wv-busy title="back — exact history state machine">◀</button>
        <button id="wv-forward" data-wv-busy title="forward">▶</button>
        <span id="wv-position" class="wv-pos">—</span>
        <input id="wv-address" type="text" placeholder="https:// — navigate for a deterministic reading view" />
        <button id="wv-go" data-wv-busy>Go</button>
        <button id="wv-scrape" data-wv-busy title="structured extraction as data, no history side effects">Scrape</button>
        <button id="wv-download" data-wv-busy title="sha256 content-addressed artifact">Download</button>
        <span id="wv-busy-badge" class="wv-dim">ready</span>
      </div>
      <div class="wv-honesty" id="wv-honesty"></div>
      <div class="wv-body">
        <div id="wv-content" class="wv-content"></div>
        <div class="wv-history">
          <div class="wv-section-label">history — exact state machine</div>
          <div id="wv-stack"></div>
        </div>
      </div>
      <pre id="wv-output" class="wv-output"></pre>
    </div>`;

  container.querySelector('#wv-go').addEventListener('click', navigate);
  container.querySelector('#wv-address').addEventListener('keydown', async (ev) => {
    if (ev.key === 'Enter') await navigate();
  });
  container.querySelector('#wv-back').addEventListener('click', () => move('back'));
  container.querySelector('#wv-forward').addEventListener('click', () => move('forward'));
  container.querySelector('#wv-scrape').addEventListener('click', scrape);
  container.querySelector('#wv-download').addEventListener('click', download);

  setBusy(true);
  refresh().then(() => setBusy(false)).catch((e) => { setOutput(`load failed: ${e.message}`); setBusy(false); });
}
