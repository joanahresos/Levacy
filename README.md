# Levacy Billing Intelligence

Clio-integrated billing, retainer management, payment reconciliation and financial reporting for **Levacy Legal** (Florida).

## The problem

Payments arrive through Clio, but the existing Google Sheets tracker does not reliably separate initial retainers, fees earned upon receipt, flat fees, payments against invoices, trust funds, credits and amounts still owed. Reports can therefore overstate revenue, understate available credits, misstate balances, or count the same money twice. (For example, an earned-upon-receipt fee can show a "remaining retainer" and an "outstanding balance" of the same $1,375.00.)

This application keeps Clio as the source of truth for recorded transactions, classifies every payment against a **verified fee arrangement**, rebuilds each matter's ledger from source records, and flags anything it cannot classify confidently for human review. It never modifies Clio.

**Success criterion:** for any client matter, Levacy Legal can see what was paid, earned, invoiced, credited, what remains available, and what the client actually owes — every figure traceable to its source transaction. Figures with unresolved items are labelled **PROVISIONAL**, never final.

## Layout

```
packages/core   @levacy/core — pure TypeScript engine (no I/O)
  money.ts            decimal-safe money (bigint cents)
  classification.ts   payment classification (Section 6)
  ledger.ts           matter ledger, retainer & credit engine (Section 5)
  duplicates.ts       duplicate payment detection
  reconciliation.ts   Clio vs ledger vs tracker (Section 9)
  portfolio.ts        dashboard metrics and drilldowns (Section 7)
  reports/            15 report builders (Section 10)
  tracker/            legacy Bill Tracker mapping and audit (Section 11)
server          @levacy/server — Fastify API, PostgreSQL, Clio sync, imports, exports, RBAC, audit
web             @levacy/web — React + TypeScript UI
docs            analysis, schema, integration, reconciliation rules, operations guide
```

## Quick start (fictional sample data)

```bash
docker compose up -d
npm install
npm run db:migrate
npm run db:seed
npm run dev:server
npm run dev:web
```

Sign in as `manager@sample.levacy.test` (or `admin@`, `staff@`, `attorney@`, `readonly@` the same domain) with password `Sample-Password-2026`. No production credentials are needed for the prototype.

> **SAMPLE DATA is fictional.** Seeded clients and matters are labelled "(SAMPLE)" and do not represent real clients. **Never commit real client data** — `.gitignore` blocks `*.xlsx` and `*.csv` (other than test fixtures) as a safeguard, and tracker exports should be kept outside the repository.

## Tests

```bash
npm run test:core                                                         # engine + acceptance tests
TEST_DATABASE_URL=postgres://postgres@localhost:5433/levacy_test npm run test -w @levacy/server   # API integration (drops the test schema)
npm run typecheck
```

### Acceptance test mapping (Section 15)

| Test | Where |
|---|---|
| 1 — $5,500 retainer, $4,125 applied → $1,375 available, $0 due | `packages/core/test/acceptance.test.ts` "Test 1…"; `server/test/api.test.ts` "matter profile: Test 1 and Test 2 figures" |
| 2 — $6,000 invoiced, $5,500 applied → $0 available, $500 due | acceptance "Test 2…"; api "matter profile…" |
| 3 — $525 flat fee paid → $0 outstanding, no duplicate revenue | acceptance "Test 3…", "Test 3b…" |
| 4 — EUR $5,500 with $4,125 time → no refundable remainder, no second receivable | acceptance "Test 4…" |
| 5 — Unclassifiable payment → review queue, balances unaffected | acceptance "Test 5…", "Test 5b…"; api "Test 5: classifies a review-queue payment…" |
| 6 — Duplicate import does not increase collections | acceptance "Test 6…"; api "Test 6…", "CSV import validates strictly, previews, and is idempotent" |
| 7 — Voided invoice → traceable reversal | acceptance "Test 7…" |
| 8 — Trust funds applied only when authorised and recorded | acceptance "Test 8…" |
| 9 — Dashboard = ledger = reports | acceptance "Test 9…"; api "Test 9…" |
| 10 — Tracker discrepancies stay visible until resolved | acceptance "Test 10…"; api "Test 10 / Section 9: discrepancy workflow…" |

## Documentation

- [Phase 1 — Data analysis, rules and open questions](docs/DATA_ANALYSIS.md)
- [Database schema](docs/SCHEMA.md)
- [Clio integration configuration and CSV templates](docs/CLIO_INTEGRATION.md)
- [Reconciliation rules and review workflow](docs/RECONCILIATION_RULES.md)
- [Deployment and user operations guide](docs/OPERATIONS_GUIDE.md)

## Safety commitments

- Read-only Clio integration; write-back is not implemented and cannot be enabled by configuration.
- No balance is stored as truth; all figures are recomputed from immutable, versioned source records.
- Financial history is append-only (database triggers); corrections are reversals or approved adjustments.
- Every classification, approval, correction, import and export is audited with user, time, reason and before/after values.
