// Custom Dashboard Widgets Registry + NEAR Intents Transfer Approval Cards & Loopback Settlement.
import crypto from 'node:crypto';
import { newId, nowIso } from '../core/util.js';
import { paymentFloor } from '../guard/safety-floors.js';
import { hydrate } from '../storage/db.js';

export const WIDGET_KINDS = ['kpi', 'chart', 'table', 'feed', 'markdown', 'iframe', 'pocket'];

export class WidgetRegistry {
  constructor({ store, bus = null } = {}) {
    if (!store) throw new Error('WidgetRegistry requires store');
    this.store = store;
    this.bus = bus;
  }

  #hydrate(row) {
    if (!row) return null;
    const h = hydrate(row, ['layout_json']);
    return { ...h, layout: h.layout_json && typeof h.layout_json === 'object' ? h.layout_json : {} };
  }

  save({ id = newId('wgt'), title, kind = 'kpi', layout = {}, dataSource = null }) {
    if (!title) throw new Error('Widget title is required');
    if (!WIDGET_KINDS.includes(kind)) throw new Error(`Unsupported widget kind "${kind}". Allowed: ${WIDGET_KINDS.join(', ')}`);
    const normLayout = {
      x: Number(layout.x ?? 0),
      y: Number(layout.y ?? 0),
      w: Math.max(1, Number(layout.w ?? 4)),
      h: Math.max(1, Number(layout.h ?? 3)),
      ...(layout.config ? { config: layout.config } : {}),
    };
    const updated = nowIso();
    this.store.run(
      `INSERT INTO custom_widgets (id, title, kind, layout_json, data_source, updated)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET title = excluded.title, kind = excluded.kind,
         layout_json = excluded.layout_json, data_source = excluded.data_source, updated = excluded.updated`,
      id, String(title), kind, normLayout, dataSource, updated,
    );
    const widget = this.get(id);
    this.bus?.publish('widget.saved', widget);
    return widget;
  }

  get(id) {
    return this.#hydrate(this.store.get('SELECT * FROM custom_widgets WHERE id = ?', id));
  }

  list() {
    return this.store.all('SELECT * FROM custom_widgets ORDER BY updated DESC').map((r) => this.#hydrate(r));
  }

  delete(id) {
    const res = this.store.run('DELETE FROM custom_widgets WHERE id = ?', id);
    return { ok: res.changes > 0, id };
  }
}

export class NearIntents {
  constructor({ store, ledger = null, bus = null, approvals = null, mode = 'loopback', rpcUrl = 'https://rpc.mainnet.near.org' } = {}) {
    if (!store) throw new Error('NearIntents requires store');
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
    this.approvals = approvals;
    this.mode = mode; // 'loopback' | 'rpc'
    this.rpcUrl = rpcUrl;
  }

  static validateAccountId(accountId) {
    const s = String(accountId || '').trim().toLowerCase();
    if (!s || s.length < 2 || s.length > 64) return false;
    return /^(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/.test(s) || /^[0-9a-f]{64}$/.test(s);
  }

  createIntent({ recipient, amountNear, memo = '', agentId = 'agent' }) {
    if (!NearIntents.validateAccountId(recipient)) {
      throw new Error(`Invalid NEAR recipient account: ${recipient}`);
    }
    const amt = Number(amountNear);
    if (!Number.isFinite(amt) || amt <= 0) {
      throw new Error(`Invalid amountNear: ${amountNear}`);
    }

    const floor = paymentFloor({ tool: 'near_transfer', action: 'transfer_funds', amountNear: amt });
    const id = newId('near');
    const created = nowIso();
    const amtStr = String(amountNear);

    this.store.run(
      `INSERT INTO near_intents (id, recipient, amount_near, memo, status, tx_hash, created)
       VALUES (?, ?, ?, ?, 'pending', NULL, ?)`,
      id, recipient.trim().toLowerCase(), amtStr, String(memo || ''), created,
    );

    let approvalId = null;
    if (this.approvals) {
      approvalId = this.approvals.request({
        agentId,
        tool: 'near_intent_settle',
        args: { intentId: id, recipient, amountNear: amtStr, memo },
        reason: floor.reason || `NEAR transfer of ${amtStr} NEAR to ${recipient}`,
      });
    }

    const card = this.formatApprovalCard(this.getIntent(id), approvalId);
    this.ledger?.append('near.intent_created', { id, recipient, amountNear: amtStr, approvalId }, agentId);
    this.bus?.publish('near.intent', card);
    return card;
  }

  formatApprovalCard(intent, approvalId = null) {
    if (!intent) return null;
    return {
      kind: 'near_transfer_approval',
      id: intent.id,
      recipient: intent.recipient,
      amountNear: intent.amount_near,
      memo: intent.memo,
      status: intent.status,
      txHash: intent.tx_hash,
      approvalId,
      requiresHumanApproval: intent.status === 'pending',
      actions: intent.status === 'pending' ? ['approve', 'reject'] : [],
      created: intent.created,
    };
  }

  getIntent(id) {
    return this.store.get('SELECT * FROM near_intents WHERE id = ?', id) || null;
  }

  listIntents({ status = null, limit = 50 } = {}) {
    const lim = Math.min(500, Math.max(1, limit | 0));
    return this.store.all(
      `SELECT * FROM near_intents WHERE (? IS NULL OR status = ?) ORDER BY created DESC LIMIT ${lim}`,
      status, status,
    ).map((r) => this.formatApprovalCard(r));
  }

  async approveAndSettle(id, { approvedBy = 'operator', writ = null, txHash = null } = {}) {
    const intent = this.getIntent(id);
    if (!intent) throw new Error(`NEAR intent ${id} not found`);
    if (intent.status !== 'pending') throw new Error(`NEAR intent ${id} already ${intent.status}`);

    // Verify SafetyFloor / writ if a writ is provided
    if (writ && this.approvals) {
      const check = this.approvals.consume(writ, 'near_intent_settle', {
        intentId: id,
        recipient: intent.recipient,
        amountNear: intent.amount_near,
        memo: intent.memo,
      });
      if (!check.ok) throw new Error(`NEAR approval writ rejected: ${check.reason}`);
    }

    let settledHash = txHash;
    if (!settledHash) {
      if (this.mode === 'loopback') {
        settledHash = `near_loopback_${crypto.createHash('sha256').update(`${id}:${intent.recipient}:${intent.amount_near}`).digest('hex').slice(0, 32)}`;
      } else {
        throw new Error('Explicit signed txHash required when NearIntents mode is not loopback');
      }
    }

    this.store.run('UPDATE near_intents SET status = ?, tx_hash = ? WHERE id = ?', 'settled', settledHash, id);
    const card = this.formatApprovalCard(this.getIntent(id));
    this.ledger?.append('near.intent_settled', { id, txHash: settledHash, approvedBy }, approvedBy);
    this.bus?.publish('near.settled', card);
    return card;
  }

  rejectIntent(id, reason = 'rejected by operator') {
    const intent = this.getIntent(id);
    if (!intent) throw new Error(`NEAR intent ${id} not found`);
    if (intent.status !== 'pending') throw new Error(`NEAR intent ${id} already ${intent.status}`);
    this.store.run('UPDATE near_intents SET status = ? WHERE id = ?', 'rejected', id);
    const card = this.formatApprovalCard(this.getIntent(id));
    this.ledger?.append('near.intent_rejected', { id, reason }, 'operator');
    this.bus?.publish('near.rejected', card);
    return card;
  }
}
