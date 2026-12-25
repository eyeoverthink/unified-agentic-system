// Field Advisor browser layer: watches text fields across the whole IDE surface, recognizes
// content through the server-side engine, and renders inline, field-specific advice. Honest
// bounds: advice is suggestive — it never edits, never auto-applies, and stays inside this
// workbench (system-wide field watching would need the desktop bridge and does not exist).
// A HUD toggle disables it per session; nothing is sent anywhere except the local advisor route.
const state = {
  enabled: true,
  popover: null,
  activeField: null,
  debounce: null,
  lastKey: '',
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fieldContext(el) {
  const bits = [];
  for (const attr of ['data-advice', 'name', 'id', 'placeholder', 'aria-label']) {
    const v = el.getAttribute(attr);
    if (v) bits.push(v);
  }
  const label = el.closest('label');
  if (label) bits.push(label.textContent.trim().slice(0, 80));
  const section = el.closest('section');
  const head = section?.querySelector('h2, h3');
  if (head) bits.push(head.textContent.trim());
  return bits.join(' ').slice(0, 300);
}

function isAdvisableField(el) {
  if (!el || el.disabled || el.readOnly) return false;
  const tag = el.tagName;
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    return ['text', 'search', 'url', 'email', 'number', 'password', 'tel'].includes(type);
  }
  return false;
}

function kindIcon(kind) {
  return { danger: '⛔', warning: '⚠', error: '✖', hint: '💡', action: '→', note: '·', meaning: '≡' }[kind] || '·';
}

function ensurePopover() {
  if (state.popover) return state.popover;
  const el = document.createElement('div');
  el.id = 'field-advisor-popover';
  el.className = 'fa-popover';
  el.style.display = 'none';
  document.body.appendChild(el);
  state.popover = el;
  return el;
}

function hidePopover() {
  if (state.popover) {
    state.popover.style.display = 'none';
    state.popover.innerText = ''; // no stale advice — hidden means nothing is being advised
  }
  state.activeField = null;
  state.lastKey = '';
}

function positionPopover(field) {
  const pop = ensurePopover();
  const rect = field.getBoundingClientRect();
  pop.style.left = `${Math.max(8, rect.left)}px`;
  pop.style.top = `${rect.bottom + 6}px`;
  pop.style.maxWidth = `${Math.max(320, Math.min(520, rect.width + 40))}px`;
}

async function analyze(field, api) {
  if (!state.enabled) return;
  const text = field.value ?? '';
  const key = `${text.length}:${text.slice(0, 80)}`;
  if (!text.trim() || key === state.lastKey) {
    if (!text.trim()) hidePopover();
    return;
  }
  state.lastKey = key;
  let result;
  try {
    result = await api('/api/advise', { method: 'POST', body: JSON.stringify({ text, context: fieldContext(field) }) });
  } catch {
    return; // advisor failure never interrupts typing
  }
  if (state.activeField !== field) return; // user moved on
  if (!result.primary && !result.advice?.length) { hidePopover(); return; }
  const pop = ensurePopover();
  const conf = result.primary ? Math.round(result.primary.confidence * 100) : 0;
  pop.innerHTML = `
    <div class="fa-head">
      <span class="fa-type">${escapeHtml(result.primary ? `${result.primary.type} — ${result.primary.summary}` : 'no strong recognition')}</span>
      ${result.primary ? `<span class="fa-conf">${conf}%</span>` : ''}
      <button class="fa-close" title="dismiss">×</button>
    </div>
    <ul class="fa-list">
      ${(result.advice || []).slice(0, 5).map((a) => `<li class="fa-item fa-${escapeHtml(a.kind)}"><span class="fa-icon">${kindIcon(a.kind)}</span><span>${escapeHtml(a.text)}</span></li>`).join('')}
    </ul>
    <div class="fa-foot">advice only — never edits, never auto-applies, local-only${result.truncated ? ' · input truncated at 20k characters' : ''}</div>
  `;
  pop.querySelector('.fa-close')?.addEventListener('click', (ev) => { ev.stopPropagation(); hidePopover(); });
  positionPopover(field);
  pop.style.display = 'block';
}

export function mountFieldAdvisor({ api }) {
  if (document.getElementById('field-advisor-popover')) return; // already mounted

  document.addEventListener('focusin', (ev) => {
    if (!state.enabled) return;
    if (!isAdvisableField(ev.target)) return;
    state.activeField = ev.target;
    state.lastKey = '';
    clearTimeout(state.debounce);
    state.debounce = setTimeout(() => analyze(ev.target, api), 350);
  });

  document.addEventListener('input', (ev) => {
    if (!state.enabled) return;
    if (!isAdvisableField(ev.target)) return;
    if (state.activeField !== ev.target) state.activeField = ev.target;
    clearTimeout(state.debounce);
    // a cleared field withdraws its advice immediately — waiting for the debounce would
    // leave stale advice floating over content the user already deleted
    if (!(ev.target.value ?? '').trim()) { hidePopover(); state.lastKey = ''; return; }
    state.debounce = setTimeout(() => analyze(ev.target, api), 550);
  });

  document.addEventListener('focusout', (ev) => {
    // delayed so a click on the popover itself doesn't instantly close it
    setTimeout(() => {
      if (state.activeField === ev.target && document.activeElement !== state.popover && !state.popover?.contains(document.activeElement)) hidePopover();
    }, 180);
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') hidePopover();
  });

  window.addEventListener('scroll', () => { if (state.activeField) positionPopover(state.activeField); }, true);
}

export function setFieldAdvisorEnabled(enabled) {
  state.enabled = Boolean(enabled);
  if (!state.enabled) hidePopover();
}

export function fieldAdvisorEnabled() {
  return state.enabled;
}
