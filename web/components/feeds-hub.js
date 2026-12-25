// Feeds surface: public RSS/Atom/YouTube subscriptions with real previews,
// read/flag state, and honest public-only boundaries.
const ui = {
  caps: null,
  feeds: [],
  items: [],
  activeFeed: null,
  unreadOnly: false,
  output: 'Feeds ready. Subscribe to a public RSS/Atom feed or a YouTube channel/playlist. Public feeds only — no login scraping, no posting.',
  busy: false,
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function pretty(value) {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

export function renderFeedsHub(container, { state, api, onRefresh }) {
  if (!container) return;

  function setOutput(value) {
    ui.output = typeof value === 'string' ? value : pretty(value);
    const el = container.querySelector('#fh-output');
    if (el) el.textContent = ui.output;
  }

  function setBusy(busy) {
    ui.busy = busy;
    container.querySelectorAll('[data-fh-busy]').forEach((el) => { el.disabled = busy; });
    const badge = container.querySelector('#fh-busy-badge');
    if (badge) badge.textContent = busy ? 'working…' : 'ready';
  }

  async function refresh() {
    const [caps, feeds] = await Promise.all([
      api('/api/feeds/capabilities'),
      api('/api/feeds'),
    ]);
    ui.caps = caps;
    ui.feeds = Array.isArray(feeds) ? feeds : [];
    const params = new URLSearchParams();
    if (ui.activeFeed) params.set('feedId', ui.activeFeed);
    if (ui.unreadOnly) params.set('read', '0');
    params.set('limit', '60');
    ui.items = await api(`/api/feeds/items?${params}`);
    renderCaps();
    renderFeeds();
    renderItems();
  }

  function renderCaps() {
    const el = container.querySelector('#fh-caps');
    if (!el) return;
    el.innerHTML = `
      <span class="sky-pill ok">${ui.caps?.feeds ?? 0} feeds · ${ui.caps?.items ?? 0} items</span>
      <span class="sky-pill warn">${ui.caps?.unread ?? 0} unread</span>
      ${ui.caps?.flagged ? `<span class="sky-pill ok">${ui.caps.flagged} flagged</span>` : ''}
      <span class="sky-pill">public feeds only — no login scraping, no posting</span>
    `;
  }

  function renderFeeds() {
    const el = container.querySelector('#fh-feed-rows');
    if (!el) return;
    if (!ui.feeds.length) {
      el.innerHTML = '<div class="at-empty">No subscriptions yet.</div>';
      return;
    }
    el.innerHTML = `
      <div class="at-row ${ui.activeFeed === null ? 'fh-active' : ''}" data-feed-filter="">
        <div class="at-row-main"><strong>All feeds</strong></div>
      </div>
    ` + ui.feeds.map((f) => `
      <div class="at-row ${ui.activeFeed === f.id ? 'fh-active' : ''}" data-feed-filter="${escapeHtml(f.id)}">
        <div class="at-row-main">
          <strong>${escapeHtml(f.title)}</strong>
          <span class="sky-pill">${escapeHtml(f.kind)}</span>
          <span class="at-meta">${f.item_count} items${f.last_polled ? ` · polled ${escapeHtml(f.last_polled.slice(0, 16).replace('T', ' '))}` : ''}</span>
          ${f.last_error ? `<div class="at-purpose">error: ${escapeHtml(f.last_error)}</div>` : ''}
        </div>
        <div class="at-row-actions">
          <button data-fh-busy data-poll-one="${escapeHtml(f.id)}" title="poll now">Poll</button>
          <button data-fh-busy data-read-all="${escapeHtml(f.id)}" title="mark all read">Read all</button>
          <button data-fh-busy data-unsub="${escapeHtml(f.id)}" title="unsubscribe (items stay)">Unsub</button>
        </div>
      </div>
    `).join('');
    el.querySelectorAll('[data-feed-filter]').forEach((row) => row.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      ui.activeFeed = row.dataset.feedFilter || null;
      refresh();
    }));
    el.querySelectorAll('[data-poll-one]').forEach((btn) => btn.addEventListener('click', async () => {
      setBusy(true);
      try {
        const res = await api('/api/feeds/poll', { method: 'POST', body: JSON.stringify({ feedId: btn.dataset.pollOne }) });
        setOutput(res[0]?.ok ? { added: res[0].added, items: res[0].items } : { error: res[0]?.error });
      } catch (e) { setOutput(`Poll failed: ${e.message}`); }
      setBusy(false);
      refresh();
    }));
    el.querySelectorAll('[data-read-all]').forEach((btn) => btn.addEventListener('click', async () => {
      setBusy(true);
      try {
        const res = await api(`/api/feeds/${encodeURIComponent(btn.dataset.readAll)}/read-all`, { method: 'POST', body: '{}' });
        setOutput({ markedRead: res.marked });
      } catch (e) { setOutput(`Mark-all failed: ${e.message}`); }
      setBusy(false);
      refresh();
    }));
    el.querySelectorAll('[data-unsub]').forEach((btn) => btn.addEventListener('click', async () => {
      const ok = globalThis.confirm ? globalThis.confirm('Unsubscribe? Items already collected stay in the registry.') : false;
      if (!ok) return;
      setBusy(true);
      try {
        await api(`/api/feeds/${encodeURIComponent(btn.dataset.unsub)}/unsubscribe`, { method: 'POST', body: '{}' });
        if (ui.activeFeed === btn.dataset.unsub) ui.activeFeed = null;
        setOutput({ unsubscribed: btn.dataset.unsub });
      } catch (e) { setOutput(`Unsubscribe failed: ${e.message}`); }
      setBusy(false);
      refresh();
    }));
  }

  function renderItems() {
    const el = container.querySelector('#fh-item-rows');
    if (!el) return;
    if (!ui.items.length) {
      el.innerHTML = '<div class="at-empty">No items to show.</div>';
      return;
    }
    el.innerHTML = ui.items.map((it) => `
      <div class="fh-item ${it.read ? 'fh-read' : ''}">
        ${it.thumbnail ? `<img class="fh-thumb" src="${escapeHtml(it.thumbnail)}" alt="" loading="lazy" onerror="this.style.display='none'">` : ''}
        <div class="fh-item-body">
          <a class="fh-title" href="${escapeHtml(it.link || '#')}" target="_blank" rel="noopener noreferrer">${escapeHtml(it.title || '(untitled)')}</a>
          <span class="at-meta">${escapeHtml(it.author || '')}${it.published ? ` · ${escapeHtml(String(it.published).slice(0, 16).replace('T', ' '))}` : ''}${it.media_kind ? ` · ${escapeHtml(it.media_kind)}` : ''}</span>
          ${it.summary ? `<p class="fh-summary">${escapeHtml(it.summary)}</p>` : ''}
        </div>
        <div class="at-row-actions">
          <button data-fh-busy data-mark-read="${escapeHtml(it.id)}" data-read-state="${it.read ? '1' : '0'}">${it.read ? 'Unread' : 'Read'}</button>
          <button data-fh-busy data-mark-flag="${escapeHtml(it.id)}" data-flag-state="${it.flagged ? '1' : '0'}">${it.flagged ? '★' : '☆'}</button>
        </div>
      </div>
    `).join('');
    el.querySelectorAll('[data-mark-read]').forEach((btn) => btn.addEventListener('click', async () => {
      try {
        await api(`/api/feeds/items/${encodeURIComponent(btn.dataset.markRead)}/mark`, { method: 'POST', body: JSON.stringify({ read: btn.dataset.readState !== '1' }) });
      } catch (e) { setOutput(`Mark failed: ${e.message}`); }
      refresh();
    }));
    el.querySelectorAll('[data-mark-flag]').forEach((btn) => btn.addEventListener('click', async () => {
      try {
        await api(`/api/feeds/items/${encodeURIComponent(btn.dataset.markFlag)}/mark`, { method: 'POST', body: JSON.stringify({ flagged: btn.dataset.flagState !== '1' }) });
      } catch (e) { setOutput(`Flag failed: ${e.message}`); }
      refresh();
    }));
  }

  async function subscribe() {
    const url = container.querySelector('#fh-sub-url')?.value?.trim();
    if (!url) { setOutput('enter a feed url'); return; }
    setBusy(true);
    try {
      const res = await api('/api/feeds', { method: 'POST', body: JSON.stringify({ url }) });
      setOutput({ subscribed: res.id, title: res.title, kind: res.kind, initialItems: res.initialItems });
    } catch (e) { setOutput(`Subscribe failed: ${e.message}`); }
    setBusy(false);
    refresh();
  }

  async function subscribeYouTube() {
    const channelId = container.querySelector('#fh-yt-channel')?.value?.trim();
    const playlistId = container.querySelector('#fh-yt-playlist')?.value?.trim();
    if (!channelId && !playlistId) { setOutput('enter a UC… channel id or a playlist id'); return; }
    setBusy(true);
    try {
      const res = await api('/api/feeds/youtube', { method: 'POST', body: JSON.stringify({ channelId: channelId || null, playlistId: playlistId || null }) });
      setOutput({ subscribed: res.id, title: res.title, initialItems: res.initialItems, note: 'public uploads feed — no login, no private data' });
    } catch (e) { setOutput(`YouTube subscribe failed: ${e.message}`); }
    setBusy(false);
    refresh();
  }

  async function pollAll() {
    setBusy(true);
    try {
      const res = await api('/api/feeds/poll', { method: 'POST', body: '{}' });
      setOutput(res.map((r) => r.ok ? { feed: r.id, added: r.added } : { feed: r.id, error: r.error }));
    } catch (e) { setOutput(`Poll failed: ${e.message}`); }
    setBusy(false);
    refresh();
  }

  function renderShell() {
    container.innerHTML = `
      <div class="fh-shell">
        <header class="sky-head">
          <div>
            <h2>Feeds</h2>
            <p>Public RSS/Atom/YouTube subscriptions with real previews. Public feeds only — no login scraping, no posting, no recommendation inference. Feed XML is parsed as data, never rendered as executable HTML.</p>
          </div>
          <span id="fh-busy-badge" class="sky-pill">ready</span>
        </header>
        <div id="fh-caps" class="sky-caps"></div>

        <div class="at-grid">
          <section class="sky-panel">
            <h3>Subscribe</h3>
            <label>Feed URL <input id="fh-sub-url" data-fh-busy placeholder="https://example.com/rss.xml or https://www.youtube.com/feeds/videos.xml?channel_id=UC…"></label>
            <button data-fh-busy id="fh-sub-btn">Subscribe</button>
            <h3 style="margin-top:12px">YouTube channel / playlist</h3>
            <label>Channel id (UC…) <input id="fh-yt-channel" data-fh-busy placeholder="UCxxxxxxxxxxxxxxxxxxxxxx"></label>
            <label>or Playlist id <input id="fh-yt-playlist" data-fh-busy placeholder="PL…"></label>
            <button data-fh-busy id="fh-yt-btn">Subscribe to YouTube feed</button>
            <p class="at-note">YouTube's public <code>feeds/videos.xml</code> gives uploads with thumbnails — no login, no API key, no quota. Channel IDs (UC…) are required; finding a channel's ID is on the operator for now.</p>
            <div class="at-row-actions" style="margin-top:8px">
              <button data-fh-busy id="fh-poll-all-btn">Poll all feeds now</button>
              <label style="flex-direction:row;align-items:center;gap:5px;margin:0"><input type="checkbox" id="fh-unread-toggle" data-fh-busy> unread only</label>
            </div>
          </section>

          <section class="sky-panel">
            <h3>Subscriptions</h3>
            <div id="fh-feed-rows"></div>
          </section>
        </div>

        <section class="sky-panel">
          <h3>Items</h3>
          <div id="fh-item-rows"></div>
        </section>

        <section class="sky-panel">
          <h3>Output</h3>
          <pre id="fh-output" class="at-output"></pre>
        </section>
      </div>
    `;
    container.querySelector('#fh-sub-btn')?.addEventListener('click', subscribe);
    container.querySelector('#fh-yt-btn')?.addEventListener('click', subscribeYouTube);
    container.querySelector('#fh-poll-all-btn')?.addEventListener('click', pollAll);
    container.querySelector('#fh-unread-toggle')?.addEventListener('change', (e) => {
      ui.unreadOnly = e.target.checked;
      refresh();
    });
    setOutput(ui.output);
  }

  renderShell();
  refresh().catch((e) => setOutput(`refresh failed: ${e.message}`));
}
