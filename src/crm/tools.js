// Agent-tool registration for the CRM lane (milestone 29).

export function registerCrmTools(registry, { crm }) {
  if (!registry || !crm) return;
  const reg = (def) => registry.register({ category: 'crm', risk: 'safe', ...def });

  reg({
    name: 'crm_import_csv',
    description: 'Import leads/customers from CSV text (header row required: name,email,status,tags,plan,ltv_cents; tags separated by ";"). Full RFC-4180 quoting supported. Dedup by case-insensitive email is exact and reported — existing rows merge, never duplicate. Returns exact counts { imported, merged, skipped, errors } — no silent drops — and appends signed ledger evidence.',
    params: {
      type: 'object',
      properties: {
        csv: { type: 'string', description: 'the CSV text to import' },
      },
      required: ['csv'],
    },
    run: (params = {}, ctx = {}) => crm.importCsv(params.csv, ctx.agentId || 'agent'),
  });

  reg({
    name: 'crm_export_csv',
    description: 'Export customers as CSV bytes. Roundtrip-exact: crm_import_csv(crm_export_csv()) merges every row back without duplication. Privacy masking is enforced — private fields never leave in plaintext.',
    params: {
      type: 'object',
      properties: { status: { type: 'string', description: 'optional status filter' } },
    },
    run: (params = {}) => ({ csv: crm.exportCsv({ status: params.status }) }),
  });

  reg({
    name: 'crm_score_lead',
    description: 'Score a lead deterministically: +2/activity in 90d (cap 40), +30/+15/+5 recency within 7/30/90d, +1/whole dollar paid (cap 25), status weight (trial +10, active +5, past_due -10, churned -20), clamped [0,100]. Reproducible arithmetic — not model inference. Returns the score AND the exact inputs it was computed from.',
    params: {
      type: 'object',
      properties: { customerId: { type: 'string', description: 'customer id or email' } },
      required: ['customerId'],
    },
    run: (params = {}) => crm.scoreLead(params.customerId),
  });

  reg({
    name: 'crm_needs_attention',
    description: 'List customers in outreach statuses (lead/trial/active) with no activity within the given number of days — deterministic date arithmetic for follow-up surfacing. Honest boundary: this surfaces, it does not itself send anything.',
    params: {
      type: 'object',
      properties: { days: { type: 'number', description: 'silence threshold in days, default 14' } },
    },
    run: (params = {}) => crm.needsAttention({ days: params.days ?? 14 }),
  });
}
