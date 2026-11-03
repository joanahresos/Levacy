# Clio Integration Configuration

Levacy Billing Intelligence reads from **Clio Manage API v4** using OAuth 2.0. The integration is **read-only**: there is no code path that writes to Clio.

Code: `server/src/clio/client.ts` (HTTP + OAuth), `server/src/clio/mapper.ts` (field mapping), `server/src/clio/sync.ts` (sync job), `server/src/jobs/scheduler.ts` (schedule).

## 1. Register a Clio developer application

1. Sign in to the Clio developer portal for your region and create an application.
2. **Redirect URI**: `<origin of APP_BASE_URL>` + `CLIO_REDIRECT_PATH`. With defaults this is
   `https://billing.example-firm.test/api/integrations/clio/callback` (replace with your host). The path default is `/api/integrations/clio/callback`.
3. Grant **read** access only to: contacts, matters, bills, activities, bank accounts/transactions, credit memos, allocations, users. Do not grant write scopes.
4. Store the Client ID and Client Secret in the secrets manager and expose them as `CLIO_CLIENT_ID` and `CLIO_CLIENT_SECRET`.

## 2. Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `CLIO_CLIENT_ID` | — | OAuth client ID. |
| `CLIO_CLIENT_SECRET` | — | OAuth client secret (secret). |
| `CLIO_BASE_URL` | `https://app.clio.com` | Region: US `https://app.clio.com`, Canada `https://ca.app.clio.com`, EU `https://eu.app.clio.com`, Australia `https://au.app.clio.com`. |
| `CLIO_REDIRECT_PATH` | `/api/integrations/clio/callback` | Appended to the `APP_BASE_URL` origin. |
| `APP_BASE_URL` | `http://localhost:5173` | Public URL of the app; must be `https://` in production. |
| `SYNC_SCHEDULE_MINUTES` | `0` (off) | Interval for scheduled incremental sync. |
| `ENCRYPTION_KEY` | — | 32-byte base64 key; encrypts stored OAuth tokens (AES-256-GCM). Required in production. |
| `CLIO_WRITEBACK_ENABLED` | `false` | Safety switch. **Setting `true` makes the server refuse to start.** |

## 3. Connecting

Settings → Clio & sync → **Connect to Clio** (Administrator; permission `integrations:manage`):

1. `GET /api/integrations/clio/connect` sets a short-lived, hashed `state` cookie and redirects to `{CLIO_BASE_URL}/oauth/authorize`.
2. Clio redirects back to the callback; the state is verified, the code is exchanged at `/oauth/token`, and tokens are encrypted into `integration_credentials`.
3. Access tokens are refreshed automatically (`grant_type=refresh_token`) one minute before expiry.
4. **Disconnect** deletes the stored tokens. Connect/disconnect events are audited.

## 4. Synchronisation

| Mode | Trigger | Behaviour |
|---|---|---|
| Historical | Settings → Clio & sync (`kind: HISTORICAL`, optional `createdSince` date) | Full pull of every resource, ignoring cursors (optionally `created_since`). |
| Incremental | Settings → Clio & sync (`INCREMENTAL`) | Uses the per-resource `updated_since` cursor in `sync_cursors`. |
| Manual refresh | Settings → Clio & sync (`MANUAL`) | Same as incremental, recorded as manual. |
| Scheduled | `SYNC_SCHEDULE_MINUTES > 0` and Clio connected | Incremental every N minutes. |

- A PostgreSQL advisory lock guarantees **one sync at a time** across instances.
- After each successful or partial sync, duplicate detection and a reconciliation run execute automatically.
- Cursors are set to the sync's *start* time, so records changed during a run are picked up next time.
- Per-record errors do not abort the run: the run ends `PARTIAL`, errors are stored on the run, and the affected matter's `sync_error` is set (shown as **Sync Error** in the UI).

### Resources and fields

Requested with explicit `fields=` and `limit=200&order=id(asc)`, following `meta.paging.next` cursors (`CLIO_RESOURCES` in `mapper.ts`):

| Resource | Fields |
|---|---|
| `bank_accounts` (loaded first, every run) | id, name, type, currency, updated_at |
| `contacts` | id, name, type, primary_email_address, updated_at |
| `matters` | id, display_number, description, status, client{id,name}, responsible_attorney{id,name}, billing_method, account_balances{id,balance,type}, updated_at |
| `bills` | id, number, issued_at, due_at, total, balance, state, type, matters{id}, client{id}, updated_at, deleted_at, voided_at |
| `line_items` | id, bill{id}, matter{id}, kind, type, total, updated_at |
| `activities` | id, type, date, quantity_in_hours, price, total, non_billable, billed, bill{id}, matter{id}, user{name}, note, updated_at |
| `bank_transactions` | id, type, transaction_type, date, amount, funds_in, funds_out, bank_account{id,type}, matter{id}, client{id}, description, source, confirmation, updated_at |
| `credit_memos` | id, date, amount, description, voided_at, contact{id}, updated_at |
| `allocations` | id, date, amount, voided_at, bill{id}, matter{id}, contact{id}, parent{id,type}, updated_at |

Sync order: contacts → matters → bills → line_items → activities → bank_transactions → credit_memos → allocations (referenced records first).

> **Verification required before production.** Field names and semantics above follow the Clio API v4 documentation as understood during development; they have not yet been validated against Levacy Legal's Clio account. All mapping is isolated in `server/src/clio/mapper.ts` and covered by a fixture test (`server/test/api.test.ts`, "Clio sync maps records read-only and is idempotent"). Run a historical sync against a Clio sandbox or a copy, compare matter-level totals with Clio's own reports, and adjust the mapper before relying on figures.

### Rate limits and errors

- `429` and `5xx` responses are retried up to 5 times, honouring `Retry-After` or exponential backoff (1 s, 2 s, 4 s …).
- Error messages contain only the HTTP status and API path — never response bodies, which may contain client data.

## 5. Mapping rules

**Never invent missing data.** If Clio does not supply a value, the field is left null/`UNKNOWN`, which routes the record to manual review.

| Clio record | Becomes | Rule |
|---|---|---|
| contact | client | Name, email, Clio link. |
| matter | matter | Matter number = display number up to the first `-` or space (e.g. `01157-…` → `01157`). Status Open/Pending/Closed. Trust balance = sum of `account_balances` whose type contains "trust" (null if not provided). `billing_method` kept as information only — it is **not** a verified fee arrangement. |
| bill | invoice | Must link to exactly one matter (multi-matter bills are rejected with an error; import per matter via CSV). State mapped from `state`, `voided_at`, `deleted_at`; unknown states are treated as not issued. Clio `balance` stored for reconciliation. |
| line item | invoice `line_kinds` | Service/activity → `TIME`, flat → `FLAT_FEE`, expense → `EXPENSE`. Used to detect time-based invoices on EUR matters. |
| activity (time entry) | time entry | Expense entries are skipped. `non_billable` → billable flag; `billed`; bill link. |
| bank account | account type map | Type containing trust/IOLTA → `TRUST`; operating → `OPERATING`; else `UNKNOWN`. |
| bank transaction (money in) | payment `RECEIPT` | Account from the bank account. Transfers **into operating** (earned fees moved from trust) are not client receipts and are skipped. |
| bank transaction (money out, transfer) | — | Internal transfer funding a bill payment; represented by the trust allocation, so **not** a refund and **not** a receipt. |
| bank transaction (money out, other) | payment `REFUND` or skipped | After allocations load, a trust withdrawal matching a trust allocation on the same matter (same amount, within 3 days) is treated as the internal transfer. Otherwise it is recorded as a refund with the note "confirm refund". |
| credit memo | credit note | Matter and invoice are taken from the credit memo's allocation (the client's matter is never guessed). |
| allocation (parent = credit memo) | credit note invoice link | — |
| allocation (parent = payment) | allocation | `TRUST` funding if the parent is a trust receipt or a trust withdrawal seen in the same run; otherwise `OPERATING` with the funding receipt linked. Authorisation `RECORDED_IN_CLIO`. If the funding receipt cannot be found, the allocation is not posted and is reported as an incorrect/missing association. |
| void / delete | state change | Records are never deleted. A voided bill keeps its original charge and gets a dated reversal entry. |

### Idempotency

- Every payload is stored in `source_records` keyed by content hash — identical payloads are stored once, changed payloads as new versions.
- Normalised rows are upserted on `(system, source_id)`. Changes to financial fields are audited (`SOURCE_RECORD_CHANGED`) with before/after values.
- A cross-source copy of a Clio payment (e.g. the same payment imported from a CSV export) is marked `duplicate_of_id` and excluded from balances; Clio takes precedence.

## 6. When the API lacks fields: controlled CSV import

Settings → Imports → CSV (permission `tracker:import`). Each upload is **previewed** first; a file with any invalid row is rejected entirely. Rows that include `clio_id` are keyed to that Clio record (so they never duplicate API data); rows without it are keyed by a content hash, so re-importing the same file changes nothing. Dates accept `MM/DD/YYYY` or `YYYY-MM-DD`; amounts are positive decimals (`1,375.00` or `1375.00`).

| Type | Required columns | Optional columns |
|---|---|---|
| `matters` | matter_number, client_name | clio_id, description, responsible_attorney, status |
| `payments` | matter_number, date, amount, account (`TRUST`/`OPERATING`/`UNKNOWN`) | clio_id, kind (`RECEIPT`/`REFUND`/`REVERSAL`), reference, method, description |
| `invoices` | matter_number, number, issued_date, total, state (`DRAFT`, `AWAITING_APPROVAL`, `AWAITING_PAYMENT`, `PAID`, `VOID`, `DELETED`) | clio_id, due_date, voided_date, clio_balance |
| `allocations` | invoice_number, funding_account (`TRUST`/`OPERATING`), amount, date | clio_id, payment_clio_id, payment_reference (one is required for operating allocations) |
| `time_entries` | matter_number, date, hours (≤ 2 decimals), rate | clio_id, amount (default hours × rate), billable, billed, invoice_number, timekeeper, description |
| `credit_notes` | matter_number, date, amount | clio_id, invoice_number, reason |

Example `payments.csv`:

```csv
matter_number,date,amount,account,reference,clio_id
01157,08/04/2026,5500.00,TRUST,Initial retainer,
01153,08/01/2026,525.00,OPERATING,Flat fee consultation,
```

Every import creates a `sync_runs` row and an audit entry with the file name and SHA-256, then re-runs reconciliation.

## 7. Read-only guarantee and write-back

- `ClioClient` issues only `GET` requests, only to `/api/v4/…` on the configured Clio origin; any other URL is refused. The only `POST` is to Clio's OAuth token endpoint.
- Proposed corrections (e.g. "apply $1,237.50 from trust to invoice …") are **proposals**. They never create a Clio transaction; staff execute them in Clio and the next sync records the result.
- `CLIO_WRITEBACK_ENABLED=true` causes `loadConfig()` to throw at start-up. Write-back requires a separately designed, tested and expressly approved release (Section 16).
