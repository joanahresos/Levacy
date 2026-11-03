# Deployment and User Operations Guide

## 1. Architecture

```
Browser (React + TypeScript SPA)
   │  HTTPS, session cookie (HttpOnly, SameSite=Strict) + X-CSRF-Token header
   ▼
Node.js API (Fastify, server/)  ──►  @levacy/core (pure TypeScript engine: money, classification,
   │                                   ledger, reconciliation, reports — packages/core/)
   ├─► PostgreSQL 16 (source records, decisions, audit, discrepancies)
   ├─► Clio Manage API v4 (read-only, OAuth 2.0)
   └─► Google Sheets API (read-only) or uploaded .xlsx (legacy tracker)
```

- Balances are recomputed from source transactions on every request; nothing financial is cached as truth.
- Background work: scheduled Clio sync (`SYNC_SCHEDULE_MINUTES`) guarded by a PostgreSQL advisory lock.
- Exports: CSV, Excel (ExcelJS), PDF (PDFKit), each recorded in `report_exports` and the audit log.

## 2. Prerequisites

- Node.js ≥ 20 (developed on 22), npm ≥ 10.
- PostgreSQL 16 (Docker or managed service).
- For production: TLS-terminating reverse proxy or platform load balancer; a secrets manager.

## 3. Local development (sample data)

```bash
docker compose up -d                 # PostgreSQL 16 on localhost:5433, database "levacy"
npm install                          # .npmrc sets legacy-peer-deps (works around an npm workspace peer bug)
cp .env.example .env                 # optional; defaults work for local development
npm run db:migrate
npm run db:seed                      # SAMPLE DATA — fictional; refuses to run in production
npm run dev:server                   # API on http://127.0.0.1:4000
npm run dev:web                      # web UI (Vite dev server, default http://localhost:5173)
```

Sample sign-ins (password `Sample-Password-2026`, from `server/src/seed.ts`):

| Role | Email |
|---|---|
| Administrator | admin@sample.levacy.test |
| Billing Manager | manager@sample.levacy.test |
| Billing Staff | staff@sample.levacy.test |
| Attorney (sees matters where responsible attorney = "Sample Attorney One") | attorney@sample.levacy.test |
| Read-Only | readonly@sample.levacy.test |

The seed covers every acceptance scenario (matters 01153–01167) plus a fictional sample tracker, and runs reconciliation.

Tests:

```bash
npm run test:core                    # engine + acceptance tests (no database)
TEST_DATABASE_URL=postgres://postgres@localhost:5433/levacy_test npm run test -w @levacy/server
```

The server tests **drop and recreate** the `public` schema of the test database — never point `TEST_DATABASE_URL` at a real database.

## 4. Production deployment

### Build and run

```bash
npm ci
npm run build                        # core → server (dist/) → web (dist/)
NODE_ENV=production WEB_DIST_DIR=/srv/levacy/web/dist node server/dist/index.js
```

Migrations run automatically at start-up (`migrate()` in `server/src/index.ts`); they can also be run explicitly with `npm run db:migrate`. The server serves the built SPA from `WEB_DIST_DIR` with strict path containment, or the SPA can be served by the reverse proxy instead.

### Environment variables (`server/src/config.ts`)

| Variable | Default | Production |
|---|---|---|
| `NODE_ENV` | `development` | `production` |
| `PORT` / `HOST` | `4000` / `127.0.0.1` | Bind to localhost behind the proxy. |
| `DATABASE_URL` | `postgres://postgres@localhost:5433/levacy` | Least-privilege app role (see §6), TLS (`sslmode=require`). **Secret.** |
| `ENCRYPTION_KEY` | — | **Required.** 32 bytes base64: `openssl rand -base64 32`. **Secret.** Losing it makes stored Clio tokens unreadable (reconnect Clio). |
| `APP_BASE_URL` | `http://localhost:5173` | **Must be `https://`** (enforced). Enables Secure cookies. |
| `SESSION_TTL_HOURS` | `10` | Absolute session lifetime. |
| `SESSION_IDLE_MINUTES` | `60` | Idle timeout. |
| `CLIO_CLIENT_ID` / `CLIO_CLIENT_SECRET` | — | From the Clio developer app. Secret is **secret**. |
| `CLIO_BASE_URL` | `https://app.clio.com` | Region URL. |
| `CLIO_REDIRECT_PATH` | `/api/integrations/clio/callback` | Register `APP_BASE_URL` origin + this path in Clio. |
| `CLIO_WRITEBACK_ENABLED` | `false` | Must remain `false`; `true` refuses to start. |
| `SYNC_SCHEDULE_MINUTES` | `0` | e.g. `60` for hourly incremental sync. |
| `GOOGLE_SERVICE_ACCOUNT_JSON_B64` | — | Optional; base64 service-account JSON with Sheets read-only access to the tracker. **Secret.** |
| `TRACKER_SPREADSHEET_ID` | — | Optional default tracker spreadsheet ID. |
| `WEB_DIST_DIR` | — | Path to `web/dist` if the API serves the SPA. |
| `LOG_LEVEL` | `info` | |

Secrets must be injected by the platform's secrets manager (e.g. AWS Secrets Manager, GCP Secret Manager, Azure Key Vault, or the host's encrypted environment store) — never committed and never placed in `.env` files on shared machines. Rotate `CLIO_CLIENT_SECRET` and database credentials at least annually and on staff departure.

### HTTPS and proxy

- Terminate TLS at the proxy (TLS 1.2+, HSTS). Forward to `127.0.0.1:4000`. `trustProxy` is enabled in production so client IPs in the audit log are correct.
- Helmet sets security headers and a strict Content-Security-Policy (`default-src 'self'`, `frame-ancestors 'none'`). API responses are `Cache-Control: no-store`.

## 5. Monitoring

| Signal | How |
|---|---|
| Liveness/readiness | `GET /api/health` (checks the database). |
| Sync failures | `sync_runs.status IN ('FAILED','PARTIAL')`; Settings → Clio & sync shows the last 25 runs and errors. Alert if no `SUCCEEDED` Clio run within 2× the schedule. |
| Matters with sync errors | `matters.sync_error IS NOT NULL` (shown as **Sync Error**). |
| Ledger integrity | Any `LEDGER_IDENTITY_VIOLATION` discrepancy — page engineering. |
| Security | `audit_log` actions `LOGIN_FAILED`, `LOGIN_LOCKED`, `USER_UPDATED`, `SETTING_CHANGED`, `CLIO_CONNECTED/DISCONNECTED`. |
| Logs | Structured JSON (pino). Request logs contain method, path (no query string) and IP only; cookies, authorization and CSRF headers are redacted. Request/response bodies are never logged. |

Wiring these signals into an alerting system is part of Phase 6 (not yet implemented).

## 6. Backup and recovery

Recommended procedure (to be confirmed with the hosting choice):

- **Continuous**: enable point-in-time recovery (WAL archiving / managed PITR) with ≥ 35 days retention.
- **Nightly**: `pg_dump --format=custom --file=levacy-$(date +%F).dump "$DATABASE_URL"`, encrypted at rest, copied off-site; retain per firm policy (see Data Analysis Q13).
- **Quarterly restore test**: restore the latest dump into a scratch database, run `npm run db:migrate`, start the API against it, and confirm dashboard totals for a sample of matters match production.
- `ENCRYPTION_KEY` must be backed up separately in the secrets manager; without it, restored Clio tokens cannot be decrypted (reconnecting Clio resolves this).
- Source data can always be re-synchronised from Clio; human decisions, adjustments, discrepancy history and the audit log exist only in this database — they are the critical backup.

Database roles (recommended): an owner role for migrations, and an application role with `SELECT/INSERT/UPDATE` on tables and `USAGE` on sequences, without `DELETE`, `TRUNCATE` or DDL. The append-only triggers are a second line of defence.

## 7. Security

### Role-based access (`server/src/auth/rbac.ts`)

| Permission | Admin | Billing Mgr | Billing Staff | Attorney | Read-Only |
|---|:-:|:-:|:-:|:-:|:-:|
| dashboard:view, reports:view | ✓ | ✓ | ✓ | ✓ | ✓ |
| matters:view | ✓ | ✓ | ✓ | ✓ (own matters) | |
| matters:view_all | ✓ | ✓ | ✓ | | |
| reconciliation:view | ✓ | ✓ | ✓ | ✓ | |
| reports:export | ✓ | ✓ | | | |
| review:classify, arrangements:edit, adjustments:request, reconciliation:review | ✓ | ✓ | ✓ | | |
| arrangements:approve, adjustments:approve, reconciliation:approve | ✓ | ✓ | | | |
| tracker:import, sync:run, audit:view | ✓ | ✓ | | | |
| integrations:manage, users:manage, settings:manage | ✓ | | | | |

Attorney visibility is limited to matters whose Clio responsible attorney equals the user's `attorney_name`.

### Authentication and sessions

- Passwords hashed with scrypt; policy: ≥ 12 characters with upper-case, lower-case and a digit. New users must change their temporary password at first sign-in.
- 5 failed attempts lock the account for 15 minutes; login is rate-limited (10/minute per client).
- Sessions: random 256-bit token in an HttpOnly, SameSite=Strict cookie (Secure over HTTPS); only its SHA-256 is stored. 10-hour absolute and 60-minute idle expiry. Changing a password, role or deactivating a user ends other sessions.
- CSRF: every state-changing request must send the per-session `X-CSRF-Token`.
- Recommended (not implemented): SSO / MFA through the firm's identity provider.

### Data protection

- Clio and Google credentials are encrypted at rest with AES-256-GCM.
- Exports include a confidentiality notice; CSV cells are protected against formula injection; client email/phone from the tracker are never exported.
- Every decision, import, export, setting change and sign-in is in the immutable `audit_log`.
- Known advisories: `npm audit` reports moderate advisories in transitive dependencies of `exceljs` (archiver/minimatch/uuid) with no upstream fix at the time of writing. They concern archive/glob utilities, not request handling; re-check on each release.
- Phase 6 requires an independent penetration test before production use.

### Write-back is disabled

No feature of this application creates, modifies or deletes Clio records, trust transfers, payments, credits or invoices. Proposed trust applications and corrections are instructions for staff to carry out in Clio. Enabling write-back requires a separately designed, tested and expressly approved release; the configuration switch refuses to start the server if set.

## 8. User procedures

### Daily (Billing Staff)
1. **Dashboard** — check the last sync time and that no Sync Error is shown. Totals marked provisional include unresolved items.
2. **Review Queue** — work through *Payments needing classification*: read the reasons and evidence, choose the correct classification, and record the reason (e.g. "per engagement letter dated 08/04/2026"). Classifications incompatible with the recorded account are rejected; correct the account in Clio first.
3. Draft fee arrangements for new matters from the signed engagement letter (Matter → Fee arrangement), including the basis.

### Billing Manager
1. Approve fee arrangements drafted by staff (you cannot approve your own).
2. Approve or reject adjustment requests (never your own).
3. Reconciliation: review → approve → correct → (after re-run, a different user) verify.
4. Run historical sync / imports, and export reports.

### Attorney
- View financial profiles for your matters; confirm EUR vs advance-retainer treatment when asked; authorise trust applications in Clio.

### Administrator
- Manage users and roles; connect Clio; set the trust-application policy and profitability cost rates (Settings).

### Reconciliation
1. Reconciliation → filter by status/type. Each item shows Clio, ledger and tracker values, the difference and the proposed correction.
2. Move to **Under Review**, investigate, then **Approve** the correction.
3. **Corrected**: for tracker items this supersedes the tracker value in the app only; for Clio items make the change in Clio first.
4. Re-run reconciliation (or wait for the next sync). When the item shows "no longer detected", a second user marks it **Verified**.

### Reports
- Reports → choose a report and period (daily, weekly, monthly, quarterly, year-to-date, all, or custom) and filters; preview, then download CSV, Excel or PDF.
- Every report states its accounting basis, period, source-record counts, generation time (Eastern Time) and reconciliation status.
- **PROVISIONAL** means at least one open discrepancy, payment pending classification, or unverified fee arrangement is in scope: figures are calculated from recorded transactions but are **not final** and must not be presented as final financial results. File names and PDFs are marked accordingly.
- The Client Financial Statement requires a client or matter filter.

### Importing the legacy tracker
1. In Google Sheets: File → Download → Microsoft Excel (.xlsx). (Or configure the Sheets API service account and use "Import from Google".)
2. Settings → Imports → "Legacy Bill Tracker import" → upload the .xlsx. The Google Sheet itself is never modified.
3. The previous import is kept for audit and deactivated; reconciliation re-runs against the new import.
4. Do not save the .xlsx inside the project folder (it contains client data; `.gitignore` blocks it as a safeguard).

## 9. Phase status

| Phase | Status | Remaining |
|---|---|---|
| 1 — Data analysis | Done: tracker analysed, mapping, data model, rules, questions ([DATA_ANALYSIS.md](DATA_ANALYSIS.md)) | Firm answers to the approval questions. |
| 2 — Functional prototype | Done: dashboard, matter profiles, ledger, retainer engine, reports, using fictional sample data | Usability review with billing staff. |
| 3 — Clio integration | Implemented: OAuth, read-only sync (historical/incremental/scheduled), classification, CSV fallback; tested with mocked Clio responses | Validate field mapping against the firm's Clio account/sandbox with real credentials; confirm trust-transfer and allocation semantics. |
| 4 — Reconciliation | Implemented: Clio vs ledger vs tracker, workflow, approval queue | Import the real tracker and triage initial discrepancies. |
| 5 — Reporting and validation | Implemented: 15 reports in CSV/Excel/PDF; acceptance tests 1–10 pass | Test calculations against real, independently reconciled sample matters. |
| 6 — Production deployment | Partially: RBAC, audit, encryption, health check, backup guidance | Hosting choice, TLS/proxy, secrets manager, monitoring/alerting wiring, backup automation and restore test, SSO/MFA (recommended), penetration test, firm sign-off. Write-back stays disabled. |
