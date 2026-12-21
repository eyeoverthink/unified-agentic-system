// Laya Semantic Router: assigns incoming channel messages to the best bot/team.
// Features:
//   - Optional live `laya-serve` HTTP embedding/classification endpoint
//   - Deterministic TF-IDF + BM25 + cosine similarity fallback when laya-serve is offline
//   - Sticky threads (threadId -> agentId)
//   - `route_examples` user corrections stored in SQLite (`kv`) for continuous adaptation
import { tokenize, cosine, hashEmbed, nowIso } from '../core/util.js';

export class LayaRouter {
  constructor({ store = null, agents = null, layaUrl = '', bus = null } = {}) {
    this.store = store;
    this.agents = agents;
    this.layaUrl = (layaUrl || '').replace(/\/$/, '');
    this.bus = bus;
    this.sticky = new Map(); // threadId -> { agentId, updatedAt }
    this.examples = this.store?.kvGet('laya:route_examples', []) || [];
    if (this.store) {
      const savedSticky = this.store.kvGet('laya:sticky_threads', {});
      for (const [tid, rec] of Object.entries(savedSticky)) this.sticky.set(tid, rec);
    }
  }

  /** Record a user correction (route_examples) so future similar messages route to `agentId`. */
  addRouteExample({ text, agentId, threadId = null, source = 'correction' }) {
    const clean = String(text ?? '').trim();
    if (!clean || !agentId) throw new Error('route example requires text and agentId');
    const item = { text: clean, agentId, threadId, source, created: nowIso() };
    this.examples.push(item);
    if (this.examples.length > 500) this.examples = this.examples.slice(-500);
    this.store?.kvSet('laya:route_examples', this.examples);
    if (threadId) this.setSticky(threadId, agentId);
    this.bus?.publish('laya.example', { agentId, source });
    return item;
  }

  listRouteExamples() {
    return [...this.examples];
  }

  setSticky(threadId, agentId) {
    if (!threadId || !agentId) return;
    this.sticky.set(threadId, { agentId, updatedAt: Date.now() });
    if (this.store) {
      this.store.kvSet('laya:sticky_threads', Object.fromEntries(this.sticky));
    }
  }

  clearSticky(threadId) {
    this.sticky.delete(threadId);
    if (this.store) {
      this.store.kvSet('laya:sticky_threads', Object.fromEntries(this.sticky));
    }
  }

  /** Compute TF-IDF + BM25 + hash-cosine similarity score between query and a candidate document. */
  #scoreOffline(query, candidates) {
    const qTokens = tokenize(query);
    const qVec = hashEmbed(query, 384);
    const docs = candidates.map((c) => {
      const exTexts = this.examples.filter((e) => e.agentId === c.id).map((e) => e.text).join(' ');
      const docText = [c.id, c.name, c.role, c.description, ...(c.keywords || []), exTexts].filter(Boolean).join(' ');
      return { c, tokens: tokenize(docText), docText };
    });

    const N = Math.max(1, docs.length);
    const avgDl = docs.reduce((s, d) => s + d.tokens.length, 0) / N || 1;
    const df = new Map();
    for (const d of docs) {
      for (const t of new Set(d.tokens)) df.set(t, (df.get(t) || 0) + 1);
    }

    const k1 = 1.5, b = 0.75;
    const bm25Scores = docs.map((d) => {
      const tf = new Map();
      for (const t of d.tokens) tf.set(t, (tf.get(t) || 0) + 1);
      let bm25 = 0;
      let tfidf = 0;
      for (const qt of qTokens) {
        const freq = tf.get(qt) || 0;
        if (!freq) continue;
        const nq = df.get(qt) || 0;
        const idf = Math.log((N - nq + 0.5) / (nq + 0.5) + 1);
        bm25 += idf * ((freq * (k1 + 1)) / (freq + k1 * (1 - b + b * (d.tokens.length / avgDl))));
        tfidf += (freq / Math.max(1, d.tokens.length)) * Math.log(1 + N / Math.max(1, nq));
      }
      const cos = cosine(qVec, hashEmbed(d.docText, 384));
      return { c: d.c, bm25, tfidf, cos };
    });

    const maxBm25 = Math.max(1e-9, ...bm25Scores.map((s) => s.bm25));
    const maxTfidf = Math.max(1e-9, ...bm25Scores.map((s) => s.tfidf));

    return bm25Scores.map((s) => {
      const normBm25 = s.bm25 > 0 ? s.bm25 / maxBm25 : 0;
      const normTfidf = s.tfidf > 0 ? s.tfidf / maxTfidf : 0;
      const score = 0.45 * normBm25 + 0.25 * normTfidf + 0.30 * Math.max(0, s.cos);
      return {
        agentId: s.c.id,
        name: s.c.name,
        role: s.c.role,
        score: Math.round(score * 1000) / 1000,
        bm25: Math.round(s.bm25 * 1000) / 1000,
        cosine: Math.round(s.cos * 1000) / 1000,
      };
    }).sort((a, b) => b.score - a.score);
  }

  /**
   * Route an incoming message to the best agent/bot.
   * Honors explicit `@mention`, sticky threads (unless `reclassify: true`), `laya-serve` HTTP if online,
   * and deterministic TF-IDF/BM25 cosine fallback when offline.
   */
  async route(message, { threadId = null, candidates = null, reclassify = false, timeoutMs = 2500 } = {}) {
    const text = String(message ?? '').trim();
    const pool = candidates || (this.agents ? this.agents.list() : []);
    if (!pool.length) return { agentId: null, method: 'none', confidence: 0, candidates: [] };

    // 1. Explicit @mention override
    const mention = text.match(/(?:^|\s)@([a-z0-9_-]+)/i);
    if (mention) {
      const mId = mention[1].toLowerCase();
      const hit = pool.find((c) => c.id.toLowerCase() === mId || c.name.toLowerCase().replace(/\s+/g, '') === mId);
      if (hit) {
        if (threadId) this.setSticky(threadId, hit.id);
        return { agentId: hit.id, method: 'mention', confidence: 1, candidates: [{ agentId: hit.id, score: 1 }] };
      }
    }

    // 2. Sticky thread
    if (threadId && !reclassify && this.sticky.has(threadId)) {
      const rec = this.sticky.get(threadId);
      if (pool.some((c) => c.id === rec.agentId)) {
        return { agentId: rec.agentId, method: 'sticky', confidence: 0.95, candidates: [{ agentId: rec.agentId, score: 0.95 }] };
      }
    }

    // 3. Exact or high-similarity route_examples boost
    const exMatch = this.examples.find((e) => e.text.toLowerCase() === text.toLowerCase() && pool.some((c) => c.id === e.agentId));
    if (exMatch) {
      if (threadId) this.setSticky(threadId, exMatch.agentId);
      return { agentId: exMatch.agentId, method: 'route_example', confidence: 0.98, candidates: [{ agentId: exMatch.agentId, score: 0.98 }] };
    }

    // 4. Try live laya-serve endpoint if configured
    if (this.layaUrl) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
          const res = await fetch(`${this.layaUrl}/route`, {
            method: 'POST',
            signal: ctrl.signal,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              text,
              candidates: pool.map((c) => ({ id: c.id, name: c.name, role: c.role, description: c.description })),
            }),
          });
          if (res.ok) {
            const data = await res.json();
            if (data?.agentId && pool.some((c) => c.id === data.agentId)) {
              if (threadId) this.setSticky(threadId, data.agentId);
              return {
                agentId: data.agentId,
                method: 'laya-serve',
                confidence: Number(data.confidence ?? 0.85),
                candidates: data.candidates || [{ agentId: data.agentId, score: Number(data.confidence ?? 0.85) }],
              };
            }
          }
        } finally {
          clearTimeout(timer);
        }
      } catch {
        // Fall through cleanly to offline TF-IDF/BM25 cosine router
      }
    }

    // 5. Offline deterministic TF-IDF / BM25 / cosine fallback
    const ranked = this.#scoreOffline(text, pool);
    const best = ranked[0];
    if (best && threadId) this.setSticky(threadId, best.agentId);
    this.bus?.publish('laya.route', { agentId: best?.agentId || null, method: 'tfidf-bm25', score: best?.score || 0 }, { ephemeral: true });
    return {
      agentId: best?.agentId || pool[0].id,
      method: 'tfidf-bm25',
      confidence: best?.score || 0,
      candidates: ranked.slice(0, 5),
    };
  }
}
