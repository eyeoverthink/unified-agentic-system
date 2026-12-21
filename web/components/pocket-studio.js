// Pocket Apps Studio Component: 7 Pocket Kits + Made Kits Builder/Linter + QR Join.
export const POCKET_KITS = ['quizmaster', 'split', 'gather', 'santa', 'queue', 'desk', 'wall'];

function escHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function renderPocketStudio(container, { state, api, onRefresh }) {
  const apps = state.pocketApps || [];
  const made = state.madeKits || [];

  container.innerHTML = `
    <div class="grid-2">
      <div class="card">
        <h3>7 Built-in Pocket Apps</h3>
        <div style="display:flex;gap:6px;margin-bottom:8px;flex-wrap:wrap">
          <select id="pocket-kit-select">
            ${POCKET_KITS.map((k) => `<option value="${escHtml(k)}">${escHtml(k)}</option>`).join('')}
          </select>
          <input id="pocket-title" placeholder="Title (optional)" style="flex:1">
          <input id="pocket-pin" placeholder="PIN (optional)" style="width:90px">
          <button id="pocket-create-btn" class="btn-primary">Launch</button>
        </div>
        <div style="display:flex;flex-direction:column;gap:6px">
          ${apps.map((a) => `
            <div class="event-item" style="display:flex;justify-content:space-between;align-items:center">
              <div><strong>${escHtml(a.title)}</strong> (${escHtml(a.kit)}) · code <code>${escHtml(a.code)}</code> · v${escHtml(a.version)}</div>
              ${a.kit === 'wall' ? `<a class="badge" href="/api/pocket/${encodeURIComponent(a.code)}/wall.zip">wall.zip</a>` : `<span class="badge">${a.hasPin ? 'PIN' : 'open'}</span>`}
            </div>
          `).join('') || '<div class="event-item">No Pocket Apps active.</div>'}
        </div>
      </div>

      <div class="card">
        <h3>Made Kits (AI Micro-App Linter &amp; Sandbox)</h3>
        <input id="made-name" placeholder="Kit name" style="width:100%;margin-bottom:6px">
        <textarea id="made-code" rows="4" style="width:100%" placeholder="export function reduce(state, action) { return state; }"></textarea>
        <div style="display:flex;gap:8px;margin-top:6px">
          <button id="made-lint-btn" class="btn-secondary">Lint</button>
          <button id="made-save-btn" class="btn-primary">Create Made Kit</button>
        </div>
        <div style="margin-top:8px">
          ${made.map((m) => `<div class="event-item">${escHtml(m.name)} v${escHtml(m.version)}</div>`).join('')}
        </div>
      </div>
    </div>
  `;

  container.querySelector('#pocket-create-btn')?.addEventListener('click', async () => {
    const kit = container.querySelector('#pocket-kit-select').value;
    const title = container.querySelector('#pocket-title').value.trim() || undefined;
    const pin = container.querySelector('#pocket-pin').value.trim() || undefined;
    await api('/api/pocket', { method: 'POST', body: JSON.stringify({ kit, title, pin }) });
    onRefresh?.();
  });
  container.querySelector('#made-lint-btn')?.addEventListener('click', async () => {
    const code = container.querySelector('#made-code').value;
    const res = await api('/api/pocket/made/lint', { method: 'POST', body: JSON.stringify({ code }) });
    state.lastOutput = res;
    onRefresh?.();
  });
  container.querySelector('#made-save-btn')?.addEventListener('click', async () => {
    const name = container.querySelector('#made-name').value.trim() || 'custom-kit';
    const code = container.querySelector('#made-code').value;
    await api('/api/pocket/made', { method: 'POST', body: JSON.stringify({ name, code }) });
    onRefresh?.();
  });
}
