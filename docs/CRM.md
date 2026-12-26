# CRM — pipeline, deterministic scoring, prospecting automation

The CRM lane is the in-house answer to "Sales Navigator-styled and CRM capable": customers,
pipeline statuses, plans, privacy masking, payments, approval-gated mutations — deepened in
milestone 29 with a full pipeline surface, reproducible lead scoring, byte-exact CSV
import/export, and follow-up surfacing.

> **Honest scope, visible in the UI: no scraping, nothing sends itself.**
> There is no LinkedIn automation, no engagement scraping, no fake AI scoring — a score is
> documented arithmetic, reproducible from the same inputs every time. The follow-up list
> surfaces silent customers; it does not email them. Mail sending is the mail lane's job,
> and it does not fire on its own either.

## The pipeline surface (Channels, CRM & Mail tab)

- **Board**: statuses as columns in funnel order (lead → trial → active → past_due → churned),
  customer cards with masked email, LTV, and the deterministic score badge.
- **Customer detail**: activity timeline, payments, score with its exact inputs displayed
  (`from N activities/90d, $X paid, status Y`) — the arithmetic is never hidden.
- **Create/import/export/follow-up** all run through the real API; mutation results refresh
  the lane's own data slice immediately rather than waiting on the full shell cycle.

## Deterministic lead scoring

Exactly documented, byte-reproducible — test-enforced against hand-computed values:

| input | contribution |
| --- | --- |
| activities in last 90 days | +2 each, capped at +40 |
| last activity ≤ 7d / ≤ 30d / ≤ 90d | +30 / +15 / +5 |
| lifetime payments | +1 per whole dollar, capped at +25 |
| status | trial +10, active +5, lead 0, past_due −10, churned −20 |

Final clamped to [0, 100]. The verifier cross-checks the DOM badge against the server's
arithmetic for the same customer — both sides must agree exactly.

## CSV import/export

- **RFC-4180 quoting both directions**: commas, escaped quotes, and newlines inside quoted
  fields roundtrip exactly. Tags encode semicolon-separated inside one column.
- **Exact dedup** by case-insensitive email: re-importing the export merges every row and
  creates none — verifier-enforced.
- **No silent drops**: every skipped row carries a reason in the report; counts are exact.
- Export bytes are sha256-reported in the UI; the verifier proves the browser-computed hash
  equals the hash of the server's export bytes.
- Import appends signed ledger evidence (`crm.import_csv`).

## Privacy masking — enforced, not cosmetic

Private fields are masked per `crm_private_fields` rules (`redact` / `partial` / `hash` /
`none`). Milestone 29 fixed a real leak the verifier caught: the raw `private_json` storage
column shipped alongside the masked `private` object in API responses, so masking was
cosmetic. The raw columns now never leave the manager — test-enforced (plaintext absent
from API bytes, partial mask present).

## Agent tools

`crm_import_csv`, `crm_export_csv`, `crm_score_lead`, `crm_needs_attention` — category `crm`,
risk `safe`, all documented with the same honesty boundary.

## Verification

`npm run verify:crm` — 12 browser proof points: UI creation, exact score arithmetic on both
sides of the wire, import counts, quoting roundtrip, export sha256 equality, merge-exact
roundtrip, masking enforcement in API bytes, deterministic follow-up surfacing, ledger
evidence. Lane in the full matrix: `npm run verify:all`.
