// All 7 Pocket App Kits: quizmaster, split, gather, santa, queue, desk, wall
// Complete interactive state machines + self-contained HTML/UI renderer.
import crypto from 'node:crypto';
import { newId, nowIso } from '../core/util.js';

export const POCKET_KIT_IDS = ['quizmaster', 'split', 'gather', 'santa', 'queue', 'desk', 'wall'];

export const POCKET_KIT_META = {
  quizmaster: { id: 'quizmaster', name: 'Quizmaster', description: 'Live multiplayer trivia & leaderboard' },
  split: { id: 'split', name: 'Split', description: 'Group expense splitting & minimal debt settlement' },
  gather: { id: 'gather', name: 'Gather', description: 'Event RSVPs, headcount & potluck items' },
  santa: { id: 'santa', name: 'Secret Santa', description: 'Cryptographically shuffled gift exchange with exclusions' },
  queue: { id: 'queue', name: 'Queue', description: 'Live waitlist & numbered ticket desk' },
  desk: { id: 'desk', name: 'Desk', description: 'Lightweight guest intake & support desk' },
  wall: { id: 'wall', name: 'Wall', description: 'Collaborative photo & note wall with /wall.zip export' },
};

export function createInitialKitState(kit, config = {}) {
  switch (kit) {
    case 'quizmaster':
      return {
        phase: 'lobby', // 'lobby' | 'question' | 'finished'
        currentIndex: 0,
        questions: Array.isArray(config.questions) ? config.questions : [
          { id: 'q1', prompt: 'What is 6 * 7?', options: ['36', '42', '48'], answer: '42', points: 100 },
        ],
        players: {}, // id -> { id, name, score, answers: {} }
      };
    case 'split':
      return {
        currency: config.currency || 'USD',
        participants: Array.isArray(config.participants) ? [...config.participants] : [],
        expenses: Array.isArray(config.expenses) ? [...config.expenses] : [],
        settlements: [],
      };
    case 'gather':
      return {
        eventTitle: config.eventTitle || config.title || 'Gathering',
        when: config.when || '',
        where: config.where || '',
        description: config.description || '',
        rsvps: {}, // guestId -> { id, name, status: 'going'|'maybe'|'declined', guests: 1, updated }
        items: Array.isArray(config.items) ? config.items : [], // { id, name, claimedBy }
      };
    case 'santa':
      return {
        budget: config.budget || '',
        drawn: false,
        participants: Array.isArray(config.participants) ? config.participants : [], // { id, name, wishlist, exclude: [] }
        assignments: {}, // giverId -> receiverId
      };
    case 'queue':
      return {
        nextTicket: 1,
        nowServing: null,
        tickets: [], // { id, number, name, partySize, status: 'waiting'|'serving'|'done'|'skipped', created }
      };
    case 'desk':
      return {
        categories: config.categories || ['general', 'billing', 'bug'],
        tickets: [], // { id, subject, requester, category, priority, status, replies: [], created, updated }
      };
    case 'wall':
      return {
        allowUploads: config.allowUploads !== false,
        items: [], // { id, kind: 'note'|'photo', author, caption, mime, dataBase64, url, reactions: {}, pinned, created }
      };
    default:
      throw new Error(`Unknown Pocket kit: ${kit}`);
  }
}

function computeSplitSettlements(participants, expenses) {
  const names = new Set(participants);
  for (const e of expenses) {
    names.add(e.payer);
    for (const m of e.splitAmong || []) names.add(m);
  }
  const balances = {};
  for (const n of names) balances[n] = 0;
  for (const e of expenses) {
    const amount = Math.round(Number(e.amountCents || 0));
    const group = (e.splitAmong && e.splitAmong.length > 0) ? e.splitAmong : [...names];
    if (group.length === 0 || amount <= 0) continue;
    balances[e.payer] = (balances[e.payer] || 0) + amount;
    const share = Math.floor(amount / group.length);
    let rem = amount - share * group.length;
    for (const m of group) {
      const extra = rem > 0 ? 1 : 0;
      if (rem > 0) rem--;
      balances[m] = (balances[m] || 0) - (share + extra);
    }
  }
  const debtors = [];
  const creditors = [];
  for (const [person, bal] of Object.entries(balances)) {
    if (bal < 0) debtors.push({ person, amount: -bal });
    else if (bal > 0) creditors.push({ person, amount: bal });
  }
  debtors.sort((a, b) => b.amount - a.amount);
  creditors.sort((a, b) => b.amount - a.amount);

  const settlements = [];
  let i = 0, j = 0;
  while (i < debtors.length && j < creditors.length) {
    const d = debtors[i], c = creditors[j];
    const pay = Math.min(d.amount, c.amount);
    if (pay > 0) settlements.push({ from: d.person, to: c.person, amountCents: pay });
    d.amount -= pay;
    c.amount -= pay;
    if (d.amount === 0) i++;
    if (c.amount === 0) j++;
  }
  return { balances, settlements };
}

function solveSantaDerangement(participants) {
  const n = participants.length;
  if (n < 2) throw new Error('Secret Santa requires at least 2 participants');
  const ids = participants.map((p) => p.id);
  const excl = new Map(participants.map((p) => [p.id, new Set([p.id, ...(p.exclude || [])])]));

  // Try cryptographically random shuffles first, fallback to backtracking
  for (let attempt = 0; attempt < 64; attempt++) {
    const pool = [...ids];
    for (let i = pool.length - 1; i > 0; i--) {
      const j = crypto.randomInt(0, i + 1);
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    let ok = true;
    for (let i = 0; i < n; i++) {
      if (excl.get(ids[i]).has(pool[i])) { ok = false; break; }
    }
    if (ok) {
      const out = {};
      for (let i = 0; i < n; i++) out[ids[i]] = pool[i];
      return out;
    }
  }

  // Deterministic backtracking fallback
  const used = new Set();
  const out = {};
  const dfs = (idx) => {
    if (idx === n) return true;
    const giver = ids[idx];
    const candidates = ids.filter((r) => !used.has(r) && !excl.get(giver).has(r));
    for (const r of candidates) {
      used.add(r);
      out[giver] = r;
      if (dfs(idx + 1)) return true;
      used.delete(r);
      delete out[giver];
    }
    return false;
  };
  if (!dfs(0)) throw new Error('No valid Secret Santa assignment satisfies exclusions');
  return out;
}

/** Pure state transition function for all 7 Pocket Kits. */
export function applyKitAction(kit, prevState, action = {}, actor = 'guest') {
  const s = structuredClone(prevState || createInitialKitState(kit));
  const type = action.type;

  if (kit === 'quizmaster') {
    if (type === 'add_question') {
      s.questions.push({
        id: action.id || newId('q'),
        prompt: String(action.prompt || ''),
        options: Array.isArray(action.options) ? action.options : [],
        answer: String(action.answer ?? ''),
        points: Number(action.points || 100),
      });
    } else if (type === 'join') {
      const pid = action.playerId || actor;
      s.players[pid] = s.players[pid] || { id: pid, name: action.name || pid, score: 0, answers: {} };
    } else if (type === 'start') {
      s.phase = 'question';
      s.currentIndex = 0;
    } else if (type === 'answer') {
      const pid = action.playerId || actor;
      const q = s.questions[s.currentIndex];
      if (!q) throw new Error('No active question');
      const player = s.players[pid] || (s.players[pid] = { id: pid, name: action.name || pid, score: 0, answers: {} });
      if (!(q.id in player.answers)) {
        const correct = String(action.answer ?? '').trim().toLowerCase() === String(q.answer).trim().toLowerCase();
        player.answers[q.id] = { choice: action.answer, correct };
        if (correct) player.score += Number(q.points || 100);
      }
    } else if (type === 'next') {
      if (s.currentIndex + 1 < s.questions.length) s.currentIndex += 1;
      else s.phase = 'finished';
    } else if (type === 'finish') {
      s.phase = 'finished';
    } else {
      throw new Error(`Unknown quizmaster action: ${type}`);
    }
    return { state: s, delta: { type, actor } };
  }

  if (kit === 'split') {
    if (type === 'add_participant') {
      const name = String(action.name || '').trim();
      if (name && !s.participants.includes(name)) s.participants.push(name);
    } else if (type === 'add_expense') {
      const payer = String(action.payer || actor);
      const amountCents = Math.round(Number(action.amountCents ?? Math.round(Number(action.amount || 0) * 100)));
      if (amountCents <= 0) throw new Error('Expense amountCents must be > 0');
      const splitAmong = Array.isArray(action.splitAmong) && action.splitAmong.length > 0
        ? action.splitAmong
        : s.participants;
      if (!s.participants.includes(payer)) s.participants.push(payer);
      s.expenses.push({
        id: newId('exp'),
        description: String(action.description || 'Expense'),
        payer,
        amountCents,
        splitAmong,
        ts: nowIso(),
      });
    } else if (type === 'remove_expense') {
      s.expenses = s.expenses.filter((e) => e.id !== action.expenseId);
    } else if (type === 'settle') {
      // recompute below
    } else {
      throw new Error(`Unknown split action: ${type}`);
    }
    const { balances, settlements } = computeSplitSettlements(s.participants, s.expenses);
    s.balances = balances;
    s.settlements = settlements;
    return { state: s, delta: { type, settlements: s.settlements } };
  }

  if (kit === 'gather') {
    if (type === 'rsvp') {
      const gid = action.guestId || actor;
      const status = ['going', 'maybe', 'declined'].includes(action.status) ? action.status : 'going';
      s.rsvps[gid] = {
        id: gid,
        name: action.name || gid,
        status,
        guests: Math.max(1, Number(action.guests || 1)),
        note: action.note || '',
        updated: nowIso(),
      };
    } else if (type === 'add_item') {
      s.items.push({ id: newId('itm'), name: String(action.name || 'Item'), claimedBy: action.claimedBy || null });
    } else if (type === 'claim_item') {
      const item = s.items.find((i) => i.id === action.itemId);
      if (!item) throw new Error(`Item ${action.itemId} not found`);
      item.claimedBy = action.name || actor;
    } else if (type === 'update_event') {
      if (action.eventTitle !== undefined) s.eventTitle = action.eventTitle;
      if (action.when !== undefined) s.when = action.when;
      if (action.where !== undefined) s.where = action.where;
      if (action.description !== undefined) s.description = action.description;
    } else {
      throw new Error(`Unknown gather action: ${type}`);
    }
    return { state: s, delta: { type, actor } };
  }

  if (kit === 'santa') {
    if (type === 'add_participant') {
      const id = action.id || String(action.name || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '_') || newId('p');
      if (!s.participants.some((p) => p.id === id)) {
        s.participants.push({
          id,
          name: action.name || id,
          wishlist: action.wishlist || '',
          exclude: Array.isArray(action.exclude) ? action.exclude : [],
        });
      }
      s.drawn = false;
      s.assignments = {};
    } else if (type === 'set_wishlist') {
      const p = s.participants.find((x) => x.id === (action.participantId || actor));
      if (!p) throw new Error('Participant not found');
      p.wishlist = String(action.wishlist || '');
    } else if (type === 'draw') {
      s.assignments = solveSantaDerangement(s.participants);
      s.drawn = true;
    } else if (type === 'reset') {
      s.drawn = false;
      s.assignments = {};
    } else {
      throw new Error(`Unknown santa action: ${type}`);
    }
    return { state: s, delta: { type, drawn: s.drawn } };
  }

  if (kit === 'queue') {
    if (type === 'enqueue') {
      const ticket = {
        id: newId('qt'),
        number: s.nextTicket++,
        name: String(action.name || actor || `Guest #${s.nextTicket - 1}`),
        partySize: Math.max(1, Number(action.partySize || 1)),
        status: 'waiting',
        created: nowIso(),
      };
      s.tickets.push(ticket);
    } else if (type === 'call_next') {
      if (s.nowServing) {
        const prev = s.tickets.find((t) => t.id === s.nowServing);
        if (prev && prev.status === 'serving') prev.status = 'done';
      }
      const next = s.tickets.find((t) => t.status === 'waiting');
      if (next) {
        next.status = 'serving';
        next.calledAt = nowIso();
        s.nowServing = next.id;
      } else {
        s.nowServing = null;
      }
    } else if (type === 'complete' || type === 'skip') {
      const t = s.tickets.find((x) => x.id === action.ticketId);
      if (!t) throw new Error(`Queue ticket ${action.ticketId} not found`);
      t.status = type === 'complete' ? 'done' : 'skipped';
      if (s.nowServing === t.id) s.nowServing = null;
    } else {
      throw new Error(`Unknown queue action: ${type}`);
    }
    return { state: s, delta: { type, nowServing: s.nowServing } };
  }

  if (kit === 'desk') {
    if (type === 'create_ticket') {
      s.tickets.push({
        id: newId('dt'),
        subject: String(action.subject || 'Support Request'),
        description: String(action.description || ''),
        requester: String(action.requester || actor),
        category: String(action.category || 'general'),
        priority: String(action.priority || 'normal'),
        status: 'open',
        assignee: null,
        replies: [],
        created: nowIso(),
        updated: nowIso(),
      });
    } else if (type === 'reply') {
      const t = s.tickets.find((x) => x.id === action.ticketId);
      if (!t) throw new Error(`Desk ticket ${action.ticketId} not found`);
      t.replies.push({ id: newId('dr'), author: action.author || actor, body: String(action.body || ''), ts: nowIso() });
      t.updated = nowIso();
    } else if (type === 'update_status') {
      const t = s.tickets.find((x) => x.id === action.ticketId);
      if (!t) throw new Error(`Desk ticket ${action.ticketId} not found`);
      if (action.status) t.status = action.status;
      if (action.assignee !== undefined) t.assignee = action.assignee;
      t.updated = nowIso();
    } else {
      throw new Error(`Unknown desk action: ${type}`);
    }
    return { state: s, delta: { type, count: s.tickets.length } };
  }

  if (kit === 'wall') {
    if (type === 'add_item' || type === 'add_photo') {
      s.items.push({
        id: newId('wi'),
        kind: type === 'add_photo' || action.dataBase64 || action.url ? 'photo' : 'note',
        author: String(action.author || actor),
        caption: String(action.caption || action.text || ''),
        mime: action.mime || (action.dataBase64 ? 'image/png' : 'text/plain'),
        dataBase64: action.dataBase64 || null,
        url: action.url || null,
        reactions: {},
        pinned: Boolean(action.pinned),
        created: nowIso(),
      });
    } else if (type === 'react') {
      const item = s.items.find((x) => x.id === action.itemId);
      if (!item) throw new Error(`Wall item ${action.itemId} not found`);
      const emoji = String(action.emoji || '👍');
      item.reactions[emoji] = (item.reactions[emoji] || 0) + 1;
    } else if (type === 'pin') {
      const item = s.items.find((x) => x.id === action.itemId);
      if (!item) throw new Error(`Wall item ${action.itemId} not found`);
      item.pinned = action.pinned !== undefined ? Boolean(action.pinned) : !item.pinned;
    } else if (type === 'remove_item') {
      s.items = s.items.filter((x) => x.id !== action.itemId);
    } else {
      throw new Error(`Unknown wall action: ${type}`);
    }
    return { state: s, delta: { type, count: s.items.length } };
  }

  throw new Error(`Unknown Pocket kit: ${kit}`);
}

export class PocketKitService {
  constructor({ engine }) {
    if (!engine) throw new Error('PocketKitService requires PocketEngine');
    this.engine = engine;
  }

  create(kit, { code = null, title = null, pin = null, config = {} } = {}) {
    const initialState = createInitialKitState(kit, config);
    return this.engine.createApp({ code, kit, title: title || `${POCKET_KIT_META[kit]?.name || kit}`, pin, initialState });
  }

  act(code, action = {}, actor = 'guest') {
    const app = this.engine.getApp(code);
    if (!app) throw new Error(`Pocket app ${code} not found`);
    const { state, delta } = applyKitAction(app.kit, app.state, action, actor);
    return this.engine.updateState(code, state, delta);
  }

  renderHtml(code, { wsPath = null, guestToken = '' } = {}) {
    const app = this.engine.getApp(code);
    if (!app) throw new Error(`Pocket app ${code} not found`);
    return renderPocketHtml(app, { wsPath: wsPath || `/api/pocket/${encodeURIComponent(code)}/ws`, guestToken });
  }
}

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function renderPocketHtml(app, { wsPath = '', guestToken = '' } = {}) {
  const safeJson = JSON.stringify(app).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${esc(app.title)} (${esc(app.kit)})</title>
<style>
  body { font-family: system-ui, sans-serif; background:#0f172a; color:#f8fafc; margin:0; padding:1.5rem; }
  .card { max-width:760px; margin:0 auto; background:#1e293b; border:1px solid #334155; border-radius:12px; padding:1.25rem; }
  .badge { display:inline-block; font-size:12px; background:#0284c7; padding:2px 8px; border-radius:999px; }
  pre { background:#020617; padding:12px; border-radius:8px; overflow:auto; font-size:13px; }
</style>
</head>
<body>
  <div class="card" data-pocket-kit="${esc(app.kit)}" data-pocket-code="${esc(app.code)}">
    <span class="badge">${esc(app.kit)}</span>
    <h1>${esc(app.title)}</h1>
    <p>Code: <strong>${esc(app.code)}</strong> &middot; Version: <span id="pk-ver">${app.version}</span></p>
    <pre id="pk-state">${esc(JSON.stringify(app.state, null, 2))}</pre>
  </div>
  <script>
    window.__POCKET_APP__ = ${safeJson};
    (function(){
      var wsPath = ${JSON.stringify(wsPath)};
      var token = ${JSON.stringify(guestToken)};
      if (!wsPath || typeof WebSocket === 'undefined') return;
      var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      var url = proto + '//' + location.host + wsPath + (token ? '?token=' + encodeURIComponent(token) : '');
      try {
        var ws = new WebSocket(url);
        ws.onmessage = function(ev){
          try {
            var msg = JSON.parse(ev.data);
            if (msg.state) document.getElementById('pk-state').textContent = JSON.stringify(msg.state, null, 2);
            if (msg.version) document.getElementById('pk-ver').textContent = msg.version;
          } catch (_) {}
        };
      } catch (_) {}
    })();
  </script>
</body>
</html>`;
}
