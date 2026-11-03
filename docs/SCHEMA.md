# Database Schema

PostgreSQL 16. Defined in `server/src/db/migrations/001_initial.sql`, applied by `npm run db:migrate` (tracked in `schema_migrations`).

## Conventions

- **Money** is `NUMERIC(14,2)`. The `pg` driver is configured to return NUMERIC as strings (`server/src/db/pool.ts`), which `@levacy/core` parses into exact integer cents (`bigint`). Floating point is never used for calculations.
- **Business dates** are `DATE` (ISO `YYYY-MM-DD`; the firm's books are kept in Eastern Time). **Timestamps** are `TIMESTAMPTZ`, displayed in Eastern Time.
- **Source keys**: every imported record carries `(system, source_id)` — e.g. `('CLIO', '12345')` — with a unique constraint. Re-importing the same record updates it in place rather than duplicating it.
- **Balances are never stored.** Retainer available, earned fees, AR, unapplied funds etc. are recomputed from source transactions on every request by `buildMatterLedger()`. The only stored balances are values *reported by Clio* (`matters.clio_trust_balance`, `invoices.clio_balance`), kept solely for reconciliation.

## Entity overview

```mermaid
erDiagram
  clients ||--o{ matters : has
  matters ||--o{ fee_arrangements : "versioned"
  matters ||--o{ invoices : has
  matters ||--o{ payments : has
  matters ||--o{ time_entries : has
  matters ||--o{ credit_notes : has
  matters ||--o{ adjustments : has
  invoices ||--o{ allocations : "applied to"
  payments ||--o{ allocations : funds
  payments ||--o{ classification_decisions : "decided"
  invoices ||--o{ time_entries : bills
  invoices ||--o{ credit_notes : credits
  matters ||--o{ discrepancies : concerns
  discrepancies ||--o{ discrepancy_events : history
  reconciliation_runs ||--o{ discrepancies : "last detected by"
  sync_runs ||--o{ source_records : received
  tracker_imports ||--o{ tracker_rows : contains
  tracker_imports ||--o{ tracker_issues : flags
  users ||--o{ sessions : has
  users ||--o{ audit_log : performs
```

## Tables

### Users and security

**users** — application accounts.
`id` UUID PK · `email` unique · `name` · `role` (`ADMINISTRATOR`, `BILLING_MANAGER`, `BILLING_STAFF`, `ATTORNEY`, `READ_ONLY`) · `attorney_name` (ATTORNEY scope: matches `matters.responsible_attorney`) · `password_hash` (scrypt) · `active` · `failed_attempts`, `locked_until` (lockout) · `must_change_password` · `created_at`, `last_login_at`.

**sessions** — server-side sessions.
`token_hash` PK (SHA-256 of the cookie token; raw token is never stored) · `user_id` → users · `csrf_token` · `created_at`, `last_seen_at`, `expires_at` · `ip`, `user_agent`.

**audit_log** — append-only audit trail of every login, decision, import, export, setting change and Clio-side record change.
`id` BIGSERIAL PK · `at` · `user_id`, `user_email` · `action` · `entity_type`, `entity_id` · `before`, `after` (JSONB) · `reason` · `ip`. Indexed by entity and time. **Trigger: no UPDATE/DELETE.**

### Integration and provenance

**integration_credentials** — encrypted OAuth tokens.
`provider` PK (`CLIO`, `GOOGLE`) · `ciphertext` (AES-256-GCM `iv|tag|data`, base64; key = `ENCRYPTION_KEY`) · `account_label` · `updated_by`, `updated_at`.

**sync_runs** — every Clio sync, CSV import, tracker import and sample seed.
`id` · `source` (`CLIO`, `CSV_IMPORT`, `TRACKER`, `SAMPLE`) · `kind` (`FULL`, `INCREMENTAL`, `HISTORICAL`, `MANUAL`, `SCHEDULED`, `IMPORT`) · `status` (`RUNNING`, `SUCCEEDED`, `FAILED`, `PARTIAL`) · `triggered_by` · `params`, `stats` JSONB · `error` · `started_at`, `finished_at`.

**sync_cursors** — incremental sync position per Clio resource.
PK (`source`, `resource`) · `updated_since` · `last_run_id`.

**source_records** — every *version* of every source payload ever received.
`id` · `system`, `record_type`, `record_id` · `payload` JSONB (verbatim) · `payload_hash` (SHA-256 of canonical JSON) · `source_updated_at` · `sync_run_id` · `received_at`. **Unique** (`system`, `record_type`, `record_id`, `payload_hash`) — an identical payload is stored once; a changed payload is stored as a new version. **Trigger: no UPDATE/DELETE.**

### Clients, matters, arrangements

**clients** — `id` · `system`, `source_id` (unique pair) · `name` · `email` · `clio_url` · timestamps.

**matters** — `id` · `client_id` → clients · `system`, `source_id` (unique) · `matter_number` (Clio display number prefix, e.g. `01157`) · `description` · `responsible_attorney` · `status` (`OPEN`, `PENDING`, `CLOSED`) · `clio_trust_balance` (reported by Clio; reconciliation only) · `clio_billing_method` (informational) · `clio_url` · `last_synced_at` · `sync_error` · timestamps.

**fee_arrangements** — versioned billing classification per matter.
`id` · `matter_id` · `version` (unique per matter) · `classification` (`ADVANCE_RETAINER_HOURLY`, `EARNED_UPON_RECEIPT`, `FLAT_FEE`, `HOURLY_NO_RETAINER`, `HYBRID`) · `status` (`DRAFT`, `APPROVED`, `SUPERSEDED`) · `retainer_amount`, `flat_fee_amount`, `flat_fee_earned_on_receipt`, `eur_amount`, `hourly_rate` · `hybrid_rules` JSONB · `agreement_reference` · `basis` (required evidence, e.g. "signed engagement letter dated 08/04/2026") · `created_by`, `created_at`, `approved_by`, `approved_at`.
The current arrangement is the latest non-superseded version. **Triggers:** no DELETE; an APPROVED row can only change status to SUPERSEDED; SUPERSEDED rows are immutable.

### Financial source records

Current snapshot of each Clio/CSV record. Every version is also in `source_records`; changes to financial columns are written to `audit_log` as `SOURCE_RECORD_CHANGED` with before/after values. **None of these tables permit DELETE** (Clio deletions arrive as state changes).

**invoices** — `matter_id` · `system`, `source_id` · `number` · `issued_date`, `due_date` · `total` · `state` (`DRAFT`, `AWAITING_APPROVAL`, `AWAITING_PAYMENT`, `PAID`, `VOID`, `DELETED`) · `voided_date` · `clio_balance` · `line_kinds` (TEXT[]: `TIME`, `FLAT_FEE`, `EXPENSE`, `OTHER`) · `clio_url`.

**payments** — cash movements. `matter_id` (nullable: unassigned payments go to review) · `client_id` · `system`, `source_id` · `date` · `amount` (> 0; direction from `kind`) · `account` (`TRUST`, `OPERATING`, `UNKNOWN`) · `kind` (`RECEIPT`, `REFUND`, `REVERSAL`) · `reference`, `method`, `description` · `reverses_payment_id` · `duplicate_of_id`, `duplicate_reason` (duplicates never post) · `clio_url`.

**allocations** — applications of funds to invoices. `invoice_id` · `payment_id` (required for operating allocations) · `system`, `source_id` · `funding_account` (`TRUST` = retainer application, `OPERATING`) · `amount` (> 0) · `date` · `authorization_status` (`RECORDED_IN_CLIO`, `RECORDED_AND_APPROVED`, `PROPOSED`) · `authorized_by`, `authorized_at` · `voided`, `voided_date`.

**time_entries** — `matter_id` · `date` · `hours` NUMERIC(8,2) · `rate` · `amount` · `billable` · `billed` · `invoice_id` · `timekeeper` · `description`.

**credit_notes** — `matter_id` · `invoice_id` · `date` · `amount` (> 0) · `reason` · `voided`.

### Decisions and adjustments

**classification_decisions** — staff decisions on payment classification; latest per payment wins.
`id` · `payment_id` · `classification` · `status` (`APPROVED` = confirmed engine suggestion, `CORRECTED` = changed it) · `previous_classification` · `decided_by` · `decided_at` · `reason` (required). **Trigger: no UPDATE/DELETE.**

**adjustments** — ledger adjustments in this application only (never written to Clio).
`id` · `matter_id` · `date` · `description` · `effects` JSONB (`{bucket: "decimal"}`; must satisfy ledger identities) · `reason` · `discrepancy_id` · `reverses_adjustment_id` · `status` (`PENDING`, `APPROVED`, `REJECTED`) · `requested_by`, `requested_at` · `decided_by`, `decided_at`, `decision_reason`. Only APPROVED adjustments post. **Triggers:** no DELETE; only PENDING rows can change; effects/matter/date cannot be edited. Correct an approved adjustment by posting a reversing adjustment.

### Reconciliation

**reconciliation_runs** — `id` · `started_at`, `finished_at` · `triggered_by` · `stats`.

**discrepancies** — one row per distinct condition, keyed by a stable `fingerprint` (unique).
`type` · `severity` (`HIGH`, `MEDIUM`, `LOW`, `INFO`) · `matter_id`, `matter_number` · `title` · `source_values` JSONB (CLIO / LEDGER / TRACKER values) · `calculated_value` · `difference` · `explanation` · `proposed_correction` · `correction_action` JSONB · `evidence` JSONB (source refs) · `status` (`DETECTED`, `UNDER_REVIEW`, `APPROVED`, `CORRECTED`, `VERIFIED`) · `currently_detected` · `values_hash` · `assigned_to` · `first_detected_at`, `last_detected_at` · `last_run_id`.

**discrepancy_events** — workflow history: `discrepancy_id` · `at` · `user_id` · `from_status`, `to_status` · `reason` · `before`, `after`. **Trigger: no UPDATE/DELETE.**

### Legacy tracker (comparison and audit only)

**tracker_imports** — `id` · `sync_run_id` · `spreadsheet_id` · `source_name` · `file_sha256` · `imported_by`, `imported_at` · `tabs` JSONB (tab summaries) · `active` (only the latest active import is compared; older imports are kept).

**tracker_rows** — `import_id` · `tab`, `role`, `row_number`, `ref` (`Tab!Row`, unique per import) · `month_group` · `matter_number` · `client_name` · `reported_billing_type` · `mapped` · `money` (reported values, decimal strings — **not verified**) · `dates` · `original` (every cell value and formula, verbatim) · `superseded_fields` JSONB (`{field: {by, at, reason, value}}`, set by approved corrections; original values are never altered).

**tracker_issues** — `import_id` · `code` · `tab` · `ref` · `matter_number` · `message` · `values`.

### Settings and exports

**settings** — `key` PK · `value` JSONB · `updated_by`, `updated_at`. Keys in use: `ledger.trustApplicationPolicy`, `profitability.costRates`.

**report_exports** — record of every downloaded report: `report_id` · `format` · `params` · `reconciliation_status` · `file_sha256` · `generated_by`, `generated_at`. **Trigger: no UPDATE/DELETE.**

## How balances are derived

For each matter, `server/src/repo/data.ts` loads the matter, current arrangement, payments, allocations, invoices, time entries, credit notes, approved adjustments and classification decisions, and calls `buildMatterLedger()` (`packages/core/src/ledger.ts`). The ledger orders events by date (invoice → receipt → allocation → credit → refund → reversal → void → adjustment) and posts signed deltas into separate buckets:

`cashReceived`, `refunds`, `trustBalance`, `earnedFees`, `invoiced`, `paymentsApplied`, `retainerConsumed`, `creditsApplied`, `arOutstanding`, `unappliedFunds`, `unclassifiedFunds`.

Each ledger entry lists its source records, so every figure in the dashboard, matter profile and reports is traceable to Clio (or CSV/tracker) record IDs.
