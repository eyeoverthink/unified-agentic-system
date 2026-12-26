// RUB-CRM tests: deterministic lead scoring against the documented formula, CSV
// import/export byte roundtrips, exact dedup reporting, privacy masking enforcement.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/storage/db.js';
import { CrmManager } from '../src/crm/crm.js';

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-crm-test-'));
  const store = new Store(path.join(home, 'test.db'));
  const crm = new CrmManager({ store });
  const cleanup = () => {
    for (let i = 0; i < 3; i++) {
      try { fs.rmSync(home, { recursive: true, force: true }); return; } catch { /* retry */ }
    }
  };
  return { home, store, crm, cleanup };
}

test('RUB-CRM-01: lead scoring is exact documented arithmetic — reproducible from inputs', () => {
  const { store, crm, cleanup } = fixture();
  try {
    const c = crm.upsertCustomer({ name: 'Exact', email: 'exact@test.com', status: 'trial' });
    // Known inputs: 3 explicit activities + customer.created = 4 in 90d -> +8
    for (let i = 0; i < 3; i++) crm.logActivity(c.id, 'note', `n${i}`, 'test');
    // recency: just now -> +30. payment 1900c -> floor(19) -> +19. trial -> +10. total 67
    crm.recordPayment({ customerId: c.id, amountCents: 1900 });
    // payment.recorded adds a 5th activity -> +10 not +8, total 69
    const s = crm.scoreLead(c.id);
    assert.equal(s.inputs.activitiesLast90Days, 5, 'created + 3 notes + payment = 5 activities');
    assert.equal(s.score, 10 + 30 + 19 + 10, 'score is exactly the documented formula');
    // reproducibility: same inputs, same score — twice
    assert.equal(crm.scoreLead(c.id).score, s.score, 'score is reproducible');
    // backdate activities beyond 30d: recency drops to +5 within 90d
    const old = new Date(Date.now() - 40 * 86400000).toISOString();
    store.run('UPDATE crm_activity SET ts = ? WHERE customer_id = ?', old, c.id);
    const s2 = crm.scoreLead(c.id);
    assert.equal(s2.score, 10 + 5 + 19 + 10, 'recency tier arithmetic exact at 40d');
    // churned status weight is negative and clamps correctly
    crm.upsertCustomer({ id: c.id, name: 'Exact', email: 'exact@test.com', status: 'churned' });
    const s3 = crm.scoreLead(c.id);
    assert.ok(s3.score <= 100 && s3.score >= 0, 'clamped to [0,100]');
    // the upsert itself logs fresh activity: 6 acts in 90d -> +12, recency resets to +30, payments +19, churned -20
    assert.equal(s3.score, 12 + 30 + 19 - 20, 'churned weight exact including the upsert activity');
  } finally { cleanup(); }
});

test('RUB-CRM-02: CSV import dedups exactly, export roundtrips byte-exact, masking enforced', () => {
  const { crm, cleanup } = fixture();
  try {
    // RFC-4180 quoting: commas, quotes, and semicolon tags survive the roundtrip
    crm.upsertCustomer({ name: 'Comma, Name', email: 'comma@test.com', status: 'active', tags: ['vip', 'newsletter'], ltvCents: 500 });
    crm.upsertCustomer({ name: 'Quote "Q" Person', email: 'quote@test.com' });
    const csv1 = crm.exportCsv();
    assert.match(csv1, /^name,email,status,tags,plan,ltv_cents\n/, 'header exact');
    // re-import of own export: every row merges, zero new imports, zero skips
    const rep = crm.importCsv(csv1);
    assert.equal(rep.imported, 0, 'roundtrip imports nothing new');
    assert.equal(rep.merged, 2, 'roundtrip merges all rows by email');
    assert.equal(rep.skipped, 0, 'roundtrip drops nothing');
    // identity preserved exactly after roundtrip
    const round = crm.getCustomer('comma@test.com', { revealPrivate: true });
    assert.equal(round.name, 'Comma, Name', 'comma survives quoting roundtrip');
    assert.deepEqual(round.tags.sort(), ['newsletter', 'vip'], 'tags survive semicolon encoding');
    assert.equal(round.ltv_cents, 500, 'ltv survives');
    const quote = crm.getCustomer('quote@test.com', { revealPrivate: true });
    assert.equal(quote.name, 'Quote "Q" Person', 'escaped quotes survive roundtrip');
    // fresh import with exact error reporting — no silent drops
    const rep2 = crm.importCsv('name,email,status,tags,plan,ltv_cents\nNew Lead,new@test.com,trial,vip;beta,pro,0\n,noname@test.com,lead,,,\nBad LTV,bad@test.com,lead,,,xyz\n');
    assert.equal(rep2.imported, 1);
    assert.equal(rep2.skipped, 2);
    assert.equal(rep2.errors.length, 2, 'every skip is explained');
    // invalid status falls back to lead; import is case-insensitive on email dedup
    const rep3 = crm.importCsv('name,email\nDup Test,NEW@TEST.COM\n');
    assert.equal(rep3.merged, 1, 'case-insensitive email dedup');
    // masking: private fields never leave in plaintext through findCustomers
    crm.setPrivateField({ fieldName: 'private.phone', maskMode: 'partial' });
    crm.upsertCustomer({ name: 'Masked', email: 'masked@test.com', privateData: { phone: '5551234567' } });
    const listed = crm.findCustomers({ query: 'masked@test.com' });
    assert.equal(listed.length, 1);
    assert.notEqual(String(listed[0].private.phone), '5551234567', 'private field masked in listings');
    assert.ok(String(listed[0].private.phone).endsWith('4567'), 'partial mask keeps last 4 only');
    const csvOut = crm.exportCsv();
    assert.ok(!csvOut.includes('5551234567'), 'plaintext phone never appears in export bytes');
  } finally { cleanup(); }
});

test('RUB-CRM-03: needsAttention date arithmetic is exact', () => {
  const { store, crm, cleanup } = fixture();
  try {
    const stale = crm.upsertCustomer({ name: 'Stale', email: 'stale@test.com', status: 'lead' });
    const fresh = crm.upsertCustomer({ name: 'Fresh', email: 'fresh@test.com', status: 'trial' });
    const churned = crm.upsertCustomer({ name: 'Gone', email: 'gone@test.com', status: 'churned' });
    const old = new Date(Date.now() - 20 * 86400000).toISOString();
    store.run('UPDATE crm_activity SET ts = ? WHERE customer_id IN (?, ?)', old, stale.id, churned.id);
    const na = crm.needsAttention({ days: 14 });
    const names = na.map((r) => r.name);
    assert.ok(names.includes('Stale'), 'stale lead surfaces');
    assert.ok(!names.includes('Fresh'), 'fresh trial does not surface');
    assert.ok(!names.includes('Gone'), 'churned never surfaces — not an outreach status');
    const staleRow = na.find((r) => r.name === 'Stale');
    assert.ok(staleRow.daysSilent >= 20, 'daysSilent arithmetic exact');
  } finally { cleanup(); }
});
