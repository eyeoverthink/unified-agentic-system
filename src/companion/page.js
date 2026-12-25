// The companion web app — a single dependency-free HTML document.
// Mobile-first: big touch targets, approvals front and center (watch + approve from the phone),
// agent chat, and honest scope statements. Token lives in localStorage on the device only.
export const COMPANION_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Vaughn IDE — Companion</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; margin: 0; }
  body {
    background: #070b14; color: #d8e2f0; font-family: system-ui, -apple-system, sans-serif;
    min-height: 100vh; padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
  }
  header { padding: 14px 16px 8px; border-bottom: 1px solid #1c2740; }
  h1 { font-size: 17px; font-weight: 700; color: #7dc4ff; }
  .sub { font-size: 11px; color: #6b7a94; margin-top: 3px; }
  main { padding: 12px 14px 80px; max-width: 640px; margin: 0 auto; }
  .card { background: #0d1524; border: 1px solid #1c2740; border-radius: 12px; padding: 14px; margin-bottom: 12px; }
  .card h2 { font-size: 13px; color: #9fb4d4; margin-bottom: 8px; text-transform: uppercase; letter-spacing: .06em; }
  button {
    font-size: 16px; padding: 13px 18px; border-radius: 10px; border: 1px solid #2a3a5c;
    background: #16223a; color: #d8e2f0; cursor: pointer; min-height: 48px; touch-action: manipulation;
  }
  button:active { transform: scale(.98); }
  button.primary { background: #1d5fa8; border-color: #2f7fd4; font-weight: 600; }
  button.approve { background: #14532d; border-color: #22c55e; font-weight: 600; }
  button.deny { background: #5f1d1d; border-color: #ef4444; }
  input, textarea {
    width: 100%; font-size: 16px; padding: 12px; border-radius: 10px; border: 1px solid #2a3a5c;
    background: #0a1220; color: #d8e2f0; margin-bottom: 10px;
  }
  .approval { border-left: 3px solid #f0b429; }
  .approval .tool { font-weight: 700; color: #f0b429; font-size: 15px; word-break: break-all; }
  .approval .reason { font-size: 13px; color: #9fb4d4; margin: 6px 0; }
  .approval pre { font-size: 11px; background: #070c16; padding: 8px; border-radius: 8px; overflow-x: auto; max-height: 140px; overflow-y: auto; white-space: pre-wrap; word-break: break-all; }
  .row { display: flex; gap: 10px; margin-top: 10px; }
  .row button { flex: 1; }
  .stat { display: flex; justify-content: space-between; font-size: 14px; padding: 5px 0; }
  .stat b { color: #7dc4ff; }
  .chatlog { max-height: 300px; overflow-y: auto; display: flex; flex-direction: column; gap: 8px; margin-bottom: 10px; }
  .msg { padding: 10px 12px; border-radius: 12px; font-size: 14px; line-height: 1.45; white-space: pre-wrap; word-break: break-word; }
  .msg.me { background: #1d5fa8; align-self: flex-end; max-width: 85%; }
  .msg.agent { background: #16223a; align-self: flex-start; max-width: 85%; }
  .empty { color: #55627c; font-size: 13px; text-align: center; padding: 16px 0; }
  .badge { display: inline-block; font-size: 10px; padding: 3px 8px; border-radius: 20px; border: 1px solid #2a3a5c; color: #6b7a94; margin-top: 6px; }
  #err { color: #ff8a8a; font-size: 13px; margin: 8px 0; min-height: 18px; }
  .spin { opacity: .5; pointer-events: none; }
</style>
</head>
<body>
<header>
  <h1>Vaughn IDE — Companion</h1>
  <div class="sub">Scott OS · eyeoverthink — paired device surface. Scoped: status, approvals, agent chat. No terminal, no files, no operator power.</div>
</header>
<main>
  <div id="pair-view">
    <div class="card">
      <h2>Pair this device</h2>
      <p style="font-size:13px;color:#9fb4d4;margin-bottom:10px">Open pairing on the workbench (Companion tab), then enter the 6-character code here. One-time code, five-minute window.</p>
      <input id="pair-code" placeholder="PAIRING CODE" maxlength="6" autocapitalize="characters" autocomplete="off" style="text-transform:uppercase;letter-spacing:.3em;text-align:center;font-size:22px">
      <input id="pair-label" placeholder="device name (e.g. Galaxy S8+)" autocomplete="off">
      <div id="err"></div>
      <button class="primary" style="width:100%" onclick="pair()">Pair</button>
    </div>
  </div>

  <div id="main-view" style="display:none">
    <div class="card">
      <h2>System</h2>
      <div class="stat"><span>Agents</span><b id="st-agents">—</b></div>
      <div class="stat"><span>Tools</span><b id="st-tools">—</b></div>
      <div class="stat"><span>Active missions</span><b id="st-missions">—</b></div>
      <div class="stat"><span>Pending approvals</span><b id="st-pending">—</b></div>
      <div class="badge" id="st-model"></div>
    </div>

    <div class="card">
      <h2>Approvals <button style="float:right;font-size:11px;min-height:0;padding:4px 10px" onclick="refresh()">refresh</button></h2>
      <div id="approvals"></div>
    </div>

    <div class="card">
      <h2>Ask an agent</h2>
      <div class="chatlog" id="chatlog"></div>
      <textarea id="ask-text" rows="2" placeholder="ask anything — runs on the host's local models"></textarea>
      <button class="primary" style="width:100%" onclick="ask()">Send</button>
    </div>

    <div class="card" style="text-align:center">
      <button class="deny" style="width:100%" onclick="unpair()">Unpair this device</button>
    </div>
  </div>
</main>
<script>
const $ = (id) => document.getElementById(id);
let token = localStorage.getItem('companion-token') || null;

function err(msg) { $('err').textContent = msg || ''; }

async function capi(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || 'GET',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + (token || '') },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}

async function pair() {
  err('');
  const code = $('pair-code').value.trim().toUpperCase();
  const label = $('pair-label').value.trim() || 'companion';
  if (code.length !== 6) { err('the code is 6 characters'); return; }
  try {
    const res = await fetch('/capi/pair', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, label }),
    });
    const data = await res.json();
    if (!res.ok) { err(data.error || 'pairing failed'); return; }
    token = data.token;
    localStorage.setItem('companion-token', token);
    show();
  } catch (e) { err(e.message); }
}

function unpair() {
  localStorage.removeItem('companion-token');
  token = null;
  location.reload();
}

async function refresh() {
  try {
    const st = await capi('/capi/status');
    $('st-agents').textContent = st.agents;
    $('st-tools').textContent = st.tools;
    $('st-missions').textContent = st.missionsActive;
    $('st-pending').textContent = st.pendingApprovals;
    $('st-model').textContent = (st.model ? 'model: ' + st.model + ' · ' : '') + st.session.label;
    const ap = await capi('/capi/approvals');
    renderApprovals(ap.approvals || []);
  } catch (e) {
    if (/unknown|revoked|token/.test(e.message)) { unpair(); return; }
    $('approvals').innerHTML = '<div class="empty">' + e.message + '</div>';
  }
}

function renderApprovals(list) {
  const el = $('approvals');
  if (!list.length) { el.innerHTML = '<div class="empty">no pending approvals — the agents are behaving</div>'; return; }
  el.innerHTML = '';
  for (const ap of list) {
    const div = document.createElement('div');
    div.className = 'card approval';
    const tool = document.createElement('div'); tool.className = 'tool'; tool.textContent = ap.tool;
    const reason = document.createElement('div'); reason.className = 'reason';
    reason.textContent = (ap.reason || 'no reason given') + (ap.agentId ? ' — agent ' + ap.agentId : '');
    const pre = document.createElement('pre'); pre.textContent = JSON.stringify(ap.args, null, 1).slice(0, 2000);
    const row = document.createElement('div'); row.className = 'row';
    const yes = document.createElement('button'); yes.className = 'approve'; yes.textContent = 'Approve';
    yes.onclick = () => decide(ap.id, true, div);
    const no = document.createElement('button'); no.className = 'deny'; no.textContent = 'Deny';
    no.onclick = () => decide(ap.id, false, div);
    row.append(yes, no);
    div.append(tool, reason, pre, row);
    el.append(div);
  }
}

async function decide(id, approve, div) {
  div.classList.add('spin');
  try {
    await capi('/capi/approvals/' + encodeURIComponent(id) + '/decide', { method: 'POST', body: { approve } });
    div.style.opacity = .35;
    div.querySelector('.row').innerHTML = '<div style="text-align:center;padding:8px;color:#6b7a94">' + (approve ? 'approved' : 'denied') + ' from this device</div>';
  } catch (e) {
    div.classList.remove('spin');
    alert(e.message);
  }
  refresh();
}

async function ask() {
  const text = $('ask-text').value.trim();
  if (!text) return;
  $('ask-text').value = '';
  addMsg(text, 'me');
  const thinking = addMsg('thinking on the host…', 'agent');
  try {
    const res = await capi('/capi/ask', { method: 'POST', body: { text } });
    thinking.textContent = res.reply || '(empty reply)';
  } catch (e) {
    thinking.textContent = 'failed: ' + e.message;
  }
}

function addMsg(text, who) {
  const div = document.createElement('div');
  div.className = 'msg ' + who;
  div.textContent = text;
  $('chatlog').append(div);
  $('chatlog').scrollTop = $('chatlog').scrollHeight;
  return div;
}

function show() {
  $('pair-view').style.display = token ? 'none' : 'block';
  $('main-view').style.display = token ? 'block' : 'none';
  if (token) { refresh(); }
}

show();
setInterval(() => { if (token) refresh(); }, 8000);
</script>
</body>
</html>`;
