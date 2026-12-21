// CRM manager: customers, statuses, tags, plans, field-level privacy masking,
// activity timeline, payments, and approval-gated crm_propose mutations.
import { newId, nowIso, sha256 } from '../core/util.js';
import { hydrate } from '../storage/db.js';

const DEFAULT_STATUSES = [
  { id: 'lead', label: 'Lead', color: '#64748b', sort_order: 1 },
  { id: 'trial', label: 'Trial', color: '#0ea5e9', sort_order: 2 },
  { id: 'active', label: 'Active', color: '#22c55e', sort_order: 3 },
  { id: 'past_due', label: 'Past Due', color: '#f59e0b', sort_order: 4 },
  { id: 'churned', label: 'Churned', color: '#ef4444', sort_order: 5 },
];

const DEFAULT_PLANS = [
  { id: 'free', name: 'Free', price_cents: 0, interval: 'month' },
  { id: 'pro', name: 'Pro', price_cents: 2900, interval: 'month' },
  { id: 'team', name: 'Team', price_cents: 9900, interval: 'month' },
];

function maskValue(val, mode = 'redact') {
  if (val === null || val === undefined || val === '') return val;
  const s = String(val);
  if (mode === 'none') return val;
  if (mode === 'hash') return `sha256:${sha256(s).slice(0, 12)}`;
  if (mode === 'partial') {
    if (s.includes('@')) {
      const [local, dom] = s.split('@');
      return `${local.slice(0, 2)}***@${dom}`;
    }
    if (s.length <= 4) return '****';
    return `${'*'.repeat(Math.max(2, s.length - 4))}${s.slice(-4)}`;
  }
  return '[REDACTED]';
}

export class CrmManager {
  constructor({ store, ledger = null, bus = null, approvals = null } = {}) {
    if (!store) throw new Error('CrmManager requires store');
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
    this.approvals = approvals;
    this.#seedDefaults();
  }

  #seedDefaults() {
    const count = this.store.get('SELECT COUNT(*) AS n FROM crm_statuses')?.n || 0;
    if (count === 0) {
      for (const s of DEFAULT_STATUSES) {
        this.store.run('INSERT OR IGNORE INTO crm_statuses (id, label, color, sort_order) VALUES (?, ?, ?, ?)', s.id, s.label, s.color, s.sort_order);
      }
    }
    const pCount = this.store.get('SELECT COUNT(*) AS n FROM crm_plans')?.n || 0;
    if (pCount === 0) {
      for (const p of DEFAULT_PLANS) {
        this.store.run('INSERT OR IGNORE INTO crm_plans (id, name, price_cents, interval) VALUES (?, ?, ?, ?)', p.id, p.name, p.price_cents, p.interval);
      }
    }
  }

  #hydrateCustomer(row, { revealPrivate = false } = {}) {
    if (!row) return null;
    const h = hydrate(row, ['tags_json', 'private_json']);
    const customer = {
      ...h,
      tags: Array.isArray(h.tags_json) ? h.tags_json : [],
      private: h.private_json && typeof h.private_json === 'object' ? { ...h.private_json } : {},
    };
    if (!revealPrivate) {
      const rules = this.listPrivateFields('crm_customers');
      for (const rule of rules) {
        const fn = rule.field_name;
        if (fn.startsWith('private.')) {
          const sub = fn.slice('private.'.length);
          if (sub in customer.private) customer.private[sub] = maskValue(customer.private[sub], rule.mask_mode);
        } else if (fn in customer) {
          customer[fn] = maskValue(customer[fn], rule.mask_mode);
        } else if (fn in customer.private) {
          customer.private[fn] = maskValue(customer.private[fn], rule.mask_mode);
        }
      }
    }
    return customer;
  }

  listStatuses() {
    return this.store.all('SELECT * FROM crm_statuses ORDER BY sort_order ASC, id ASC');
  }

  upsertStatus({ id, label, color = '#64748b', sortOrder = 10 }) {
    this.store.run(
      'INSERT INTO crm_statuses (id, label, color, sort_order) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET label = excluded.label, color = excluded.color, sort_order = excluded.sort_order',
      id, label || id, color, sortOrder,
    );
    return this.store.get('SELECT * FROM crm_statuses WHERE id = ?', id);
  }

  listTags() {
    return this.store.all('SELECT * FROM crm_tags ORDER BY id ASC');
  }

  upsertTag({ id, label, color = '#3b82f6' }) {
    const tagId = id || String(label).toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
    this.store.run(
      'INSERT INTO crm_tags (id, label, color) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET label = excluded.label, color = excluded.color',
      tagId, label || tagId, color,
    );
    return this.store.get('SELECT * FROM crm_tags WHERE id = ?', tagId);
  }

  listPlans() {
    return this.store.all('SELECT * FROM crm_plans ORDER BY price_cents ASC');
  }

  upsertPlan({ id, name, priceCents = 0, interval = 'month' }) {
    this.store.run(
      'INSERT INTO crm_plans (id, name, price_cents, interval) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, price_cents = excluded.price_cents, interval = excluded.interval',
      id, name || id, Math.round(Number(priceCents || 0)), interval,
    );
    return this.store.get('SELECT * FROM crm_plans WHERE id = ?', id);
  }

  setPrivateField({ id = newId('pf'), tableName = 'crm_customers', fieldName, maskMode = 'redact' }) {
    if (!fieldName) throw new Error('fieldName is required');
    const existing = this.store.get('SELECT * FROM crm_private_fields WHERE table_name = ? AND field_name = ?', tableName, fieldName);
    if (existing) {
      this.store.run('UPDATE crm_private_fields SET mask_mode = ? WHERE id = ?', maskMode, existing.id);
      return this.store.get('SELECT * FROM crm_private_fields WHERE id = ?', existing.id);
    }
    this.store.run(
      'INSERT INTO crm_private_fields (id, table_name, field_name, mask_mode) VALUES (?, ?, ?, ?)',
      id, tableName, fieldName, maskMode,
    );
    return this.store.get('SELECT * FROM crm_private_fields WHERE id = ?', id);
  }

  listPrivateFields(tableName = 'crm_customers') {
    return this.store.all('SELECT * FROM crm_private_fields WHERE table_name = ?', tableName);
  }

  upsertCustomer({ id = null, name, email = null, status = 'lead', tags = [], plan = null, ltvCents = null, privateData = {}, source = 'manual' }, actor = 'operator') {
    let existing = id ? this.store.get('SELECT * FROM crm_customers WHERE id = ?', id) : null;
    if (!existing && email) {
      existing = this.store.get('SELECT * FROM crm_customers WHERE LOWER(email) = LOWER(?)', email);
    }
    const custId = existing?.id || id || newId('cust');
    const updated = nowIso();
    const mergedTags = existing && tags.length === 0 ? JSON.parse(existing.tags_json || '[]') : tags;
    const mergedPriv = existing
      ? { ...JSON.parse(existing.private_json || '{}'), ...privateData }
      : privateData;
    const finalLtv = ltvCents !== null && ltvCents !== undefined ? Math.round(Number(ltvCents)) : (existing?.ltv_cents ?? 0);

    this.store.run(
      `INSERT INTO crm_customers (id, name, email, status, tags_json, plan, ltv_cents, private_json, source, updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, email = excluded.email, status = excluded.status,
         tags_json = excluded.tags_json, plan = excluded.plan, ltv_cents = excluded.ltv_cents,
         private_json = excluded.private_json, source = excluded.source, updated = excluded.updated`,
      custId,
      name || existing?.name || 'Unnamed Customer',
      email ?? existing?.email ?? null,
      status || existing?.status || 'lead',
      mergedTags,
      plan ?? existing?.plan ?? null,
      finalLtv,
      mergedPriv,
      source || existing?.source || 'manual',
      updated,
    );

    this.logActivity(custId, existing ? 'customer.updated' : 'customer.created', `Customer ${name || custId} saved`, actor);
    return this.getCustomer(custId, { revealPrivate: true });
  }

  getCustomer(id, { revealPrivate = false } = {}) {
    const row = this.store.get('SELECT * FROM crm_customers WHERE id = ? OR LOWER(email) = LOWER(?)', id, id);
    if (!row) return null;
    const customer = this.#hydrateCustomer(row, { revealPrivate });
    customer.activity = this.listActivity(customer.id, 20);
    customer.payments = this.listPayments({ customerId: customer.id, limit: 20 });
    return customer;
  }

  findCustomers({ query = '', status = null, tag = null, plan = null, limit = 50, revealPrivate = false } = {}) {
    const lim = Math.min(500, Math.max(1, limit | 0));
    const like = query ? `%${query}%` : null;
    let rows = this.store.all(
      `SELECT * FROM crm_customers
       WHERE (? IS NULL OR status = ?)
         AND (? IS NULL OR plan = ?)
         AND (? IS NULL OR name LIKE ? OR email LIKE ? OR tags_json LIKE ?)
       ORDER BY updated DESC LIMIT ${lim}`,
      status, status, plan, plan, like, like, like, like,
    ).map((r) => this.#hydrateCustomer(r, { revealPrivate }));
    if (tag) {
      rows = rows.filter((c) => c.tags.includes(tag));
    }
    return rows;
  }

  logActivity(customerId, kind, summary, actor = 'system') {
    const id = newId('act');
    const ts = nowIso();
    this.store.run(
      'INSERT INTO crm_activity (id, customer_id, kind, summary, actor, ts) VALUES (?, ?, ?, ?, ?, ?)',
      id, customerId, kind, String(summary), actor, ts,
    );
    return { id, customer_id: customerId, kind, summary, actor, ts };
  }

  listActivity(customerId, limit = 50) {
    const lim = Math.min(500, Math.max(1, limit | 0));
    return this.store.all(`SELECT * FROM crm_activity WHERE customer_id = ? ORDER BY ts DESC LIMIT ${lim}`, customerId);
  }

  recordPayment({ customerId, amountCents, currency = 'USD', externalId = null, ts = nowIso() }) {
    if (!customerId) throw new Error('customerId is required');
    if (externalId) {
      const dup = this.store.get('SELECT * FROM crm_payments WHERE external_id = ?', externalId);
      if (dup) return { payment: dup, deduplicated: true };
    }
    const id = newId('pay');
    const cents = Math.round(Number(amountCents || 0));
    this.store.tx(() => {
      this.store.run(
        'INSERT INTO crm_payments (id, customer_id, amount_cents, currency, external_id, ts) VALUES (?, ?, ?, ?, ?, ?)',
        id, customerId, cents, String(currency).toUpperCase(), externalId, ts,
      );
      this.store.run(
        'UPDATE crm_customers SET ltv_cents = ltv_cents + ?, updated = ? WHERE id = ?',
        cents, nowIso(), customerId,
      );
    });
    this.logActivity(customerId, 'payment.recorded', `Payment ${cents} ${currency}`, 'billing');
    const payment = this.store.get('SELECT * FROM crm_payments WHERE id = ?', id);
    this.bus?.publish('crm.payment', payment);
    return { payment, deduplicated: false };
  }

  listPayments({ customerId = null, limit = 50 } = {}) {
    const lim = Math.min(500, Math.max(1, limit | 0));
    return this.store.all(
      `SELECT * FROM crm_payments WHERE (? IS NULL OR customer_id = ?) ORDER BY ts DESC LIMIT ${lim}`,
      customerId, customerId,
    );
  }

  /** Stage a CRM mutation proposal requiring human approval before applying to crm_customers. */
  propose({ customerId, agentId = 'agent', patch = {}, reason = '' }) {
    if (!customerId) throw new Error('customerId is required');
    const customer = this.store.get('SELECT id FROM crm_customers WHERE id = ?', customerId);
    if (!customer) throw new Error(`Customer ${customerId} not found`);
    const id = newId('crm_prop');
    const created = nowIso();
    const payload = { ...patch, ...(reason ? { _reason: reason } : {}) };
    this.store.run(
      'INSERT INTO crm_proposals (id, customer_id, agent_id, patch_json, status, created) VALUES (?, ?, ?, ?, ?, ?)',
      id, customerId, agentId, payload, 'pending', created,
    );
    let approvalId = null;
    if (this.approvals) {
      approvalId = this.approvals.request({
        agentId,
        tool: 'crm_propose',
        args: { proposalId: id, customerId, patch },
        reason: reason || `CRM update proposal for ${customerId}`,
      });
    }
    this.logActivity(customerId, 'proposal.created', `Proposal ${id} staged by ${agentId}`, agentId);
    this.ledger?.append('crm.propose', { id, customerId, agentId, patch }, agentId);
    this.bus?.publish('crm.proposal', { id, customerId, agentId, patch, status: 'pending', approvalId });
    return { id, customer_id: customerId, agent_id: agentId, patch, status: 'pending', approvalId, created };
  }

  listProposals({ status = null, customerId = null, limit = 50 } = {}) {
    const lim = Math.min(500, Math.max(1, limit | 0));
    return this.store.all(
      `SELECT * FROM crm_proposals
       WHERE (? IS NULL OR status = ?) AND (? IS NULL OR customer_id = ?)
       ORDER BY created DESC LIMIT ${lim}`,
      status, status, customerId, customerId,
    ).map((r) => ({ ...r, patch: JSON.parse(r.patch_json || '{}') }));
  }

  decideProposal(proposalId, approve, actor = 'operator') {
    const prop = this.store.get('SELECT * FROM crm_proposals WHERE id = ?', proposalId);
    if (!prop) throw new Error(`Proposal ${proposalId} not found`);
    if (prop.status !== 'pending') throw new Error(`Proposal ${proposalId} already ${prop.status}`);

    const patch = JSON.parse(prop.patch_json || '{}');
    const nextStatus = approve ? 'approved' : 'rejected';
    let updatedCustomer = null;

    this.store.tx(() => {
      this.store.run('UPDATE crm_proposals SET status = ? WHERE id = ?', nextStatus, proposalId);
      if (approve) {
        const current = this.store.get('SELECT * FROM crm_customers WHERE id = ?', prop.customer_id);
        if (!current) throw new Error(`Customer ${prop.customer_id} not found`);
        const curTags = JSON.parse(current.tags_json || '[]');
        const curPriv = JSON.parse(current.private_json || '{}');
        const nextName = patch.name ?? current.name;
        const nextEmail = patch.email !== undefined ? patch.email : current.email;
        const nextStatusVal = patch.status ?? current.status;
        const nextPlan = patch.plan !== undefined ? patch.plan : current.plan;
        const nextTags = Array.isArray(patch.tags) ? patch.tags : curTags;
        const nextPriv = patch.private && typeof patch.private === 'object' ? { ...curPriv, ...patch.private } : curPriv;
        this.store.run(
          'UPDATE crm_customers SET name = ?, email = ?, status = ?, plan = ?, tags_json = ?, private_json = ?, updated = ? WHERE id = ?',
          nextName, nextEmail, nextStatusVal, nextPlan, nextTags, nextPriv, nowIso(), prop.customer_id,
        );
      }
    });

    if (approve) updatedCustomer = this.getCustomer(prop.customer_id, { revealPrivate: true });
    this.logActivity(prop.customer_id, `proposal.${nextStatus}`, `Proposal ${proposalId} ${nextStatus} by ${actor}`, actor);
    this.ledger?.append('crm.proposal_decided', { id: proposalId, status: nextStatus, actor }, actor);
    this.bus?.publish('crm.proposal_decided', { id: proposalId, customerId: prop.customer_id, status: nextStatus });

    return { id: proposalId, status: nextStatus, customer: updatedCustomer };
  }
}
