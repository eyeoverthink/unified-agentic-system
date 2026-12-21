// Read-only Stripe sync adapter with loopback mock fixture support.
import { nowIso } from '../core/util.js';

export class StripeSync {
  constructor({ crm, mode = 'loopback', apiKey = '', apiBase = 'https://api.stripe.com/v1', mockData = null } = {}) {
    if (!crm) throw new Error('StripeSync requires crm');
    this.crm = crm;
    this.mode = mode; // 'loopback' | 'http'
    this.apiKey = apiKey;
    this.apiBase = apiBase.replace(/\/$/, '');
    this.mockData = mockData || {
      customers: [
        { id: 'cus_mock_01', name: 'Ada Lovelace', email: 'ada@analytical.org', plan: 'pro', status: 'active' },
        { id: 'cus_mock_02', name: 'Alan Turing', email: 'alan@bletchley.uk', plan: 'team', status: 'active' },
      ],
      charges: [
        { id: 'ch_mock_01', customer: 'cus_mock_01', amount: 2900, currency: 'usd', paid: true, created: 1735689600 },
        { id: 'ch_mock_02', customer: 'cus_mock_02', amount: 9900, currency: 'usd', paid: true, created: 1735776000 },
      ],
      plans: [
        { id: 'pro', nickname: 'Pro', amount: 2900, interval: 'month' },
        { id: 'team', nickname: 'Team', amount: 9900, interval: 'month' },
      ],
    };
  }

  setMockData(data) {
    this.mockData = data;
  }

  async #getJson(path) {
    if (!this.apiKey) throw new Error('Stripe API key is required in http mode');
    const res = await fetch(`${this.apiBase}${path}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${this.apiKey}` },
    });
    if (!res.ok) throw new Error(`Stripe GET ${path} failed (${res.status})`);
    return res.json();
  }

  async fetchSnapshot() {
    if (this.mode === 'loopback') {
      return this.mockData;
    }
    const [customers, charges, prices] = await Promise.all([
      this.#getJson('/customers?limit=100'),
      this.#getJson('/charges?limit=100'),
      this.#getJson('/prices?limit=100'),
    ]);
    return {
      customers: (customers.data || []).map((c) => ({
        id: c.id,
        name: c.name || c.email || c.id,
        email: c.email || null,
        plan: c.metadata?.plan || null,
        status: c.delinquent ? 'past_due' : 'active',
      })),
      charges: (charges.data || []).filter((ch) => ch.paid),
      plans: (prices.data || []).map((p) => ({
        id: p.id,
        nickname: p.nickname || p.id,
        amount: p.unit_amount || 0,
        interval: p.recurring?.interval || 'month',
      })),
    };
  }

  async syncOnce() {
    const snap = await this.fetchSnapshot();
    const stats = { plansSynced: 0, customersSynced: 0, paymentsSynced: 0, paymentsSkipped: 0, ts: nowIso() };

    for (const p of snap.plans || []) {
      this.crm.upsertPlan({
        id: p.id,
        name: p.nickname || p.name || p.id,
        priceCents: p.amount ?? p.price_cents ?? 0,
        interval: p.interval || 'month',
      });
      stats.plansSynced++;
    }

    for (const c of snap.customers || []) {
      this.crm.upsertCustomer({
        id: c.id,
        name: c.name || c.email || c.id,
        email: c.email || null,
        status: c.status || 'active',
        plan: c.plan || null,
        source: 'stripe',
      }, 'stripe_sync');
      stats.customersSynced++;
    }

    for (const ch of snap.charges || []) {
      if (ch.paid === false || !ch.customer) continue;
      const res = this.crm.recordPayment({
        customerId: ch.customer,
        amountCents: ch.amount ?? ch.amount_cents ?? 0,
        currency: (ch.currency || 'usd').toUpperCase(),
        externalId: ch.id,
        ts: ch.created ? new Date(Number(ch.created) * 1000).toISOString() : nowIso(),
      });
      if (res.deduplicated) stats.paymentsSkipped++;
      else stats.paymentsSynced++;
    }

    return { ok: true, mode: this.mode, ...stats };
  }
}
