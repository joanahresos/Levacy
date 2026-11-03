# Reconciliation Rules

The reconciliation engine (`packages/core/src/reconciliation.ts`) compares three sources:

- **Clio** — values Clio reports (invoice balance, matter trust balance) and the records themselves.
- **Ledger** — this application's figures, recomputed from Clio transactions, verified fee arrangements, classification decisions and approved adjustments.
- **Legacy tracker** — reported values from the latest active Bill Tracker import (superseded fields excluded).

Reconciliation **never changes a record**. Each discrepancy carries the source values, the calculated value, the difference (reported − calculated), an explanation, a proposed correction and a structured correction action. It runs automatically after every Clio sync, CSV import and tracker import, and on demand (Reconciliation → Run).

## Discrepancy types

Severity: HIGH (affects a balance a client or the firm relies on), MEDIUM, LOW (data quality), INFO (traceability only; not counted as an open discrepancy).

| Type | Detection rule | Source values | Severity | Proposed correction (action) |
|---|---|---|---|---|
| `PAYMENT_MISSING_FROM_TRACKER` | Tracker row reports less received than Clio net cash; or a matter with payments and no invoices is absent from the tracker | Tracker received; ledger net received | MEDIUM | Supersede tracker value (`SUPERSEDE_TRACKER_VALUE`) / review classification |
| `TRACKER_PAYMENT_NOT_IN_CLIO` | Tracker reports more received than Clio, with no refunds/reversals and not explained by a retainer double count | Tracker received; ledger net received | MEDIUM | Locate payment in Clio, else supersede |
| `DUPLICATE_PAYMENT` | (a) A cross-source copy (CSV/tracker) of a Clio payment — auto-excluded, LOW; (b) two same-precedence records with the same matter, date and amount — both still counted, HIGH | Amounts and source IDs | LOW / HIGH | Confirm exclusion / exclude after bank confirmation (`EXCLUDE_DUPLICATE`) |
| `INVOICE_MISSING_FROM_TRACKER` | Clio invoice with an outstanding ledger balance on a matter that has no tracker row (only when a tracker is imported) | Clio invoice balance; "not listed" | MEDIUM | None — confirm follow-up |
| `PAYMENT_TREATED_AS_RETAINER` | Tracker shows remaining retainer on a verified flat-fee or hourly-without-retainer matter | Tracker remaining; ledger trust | HIGH | Supersede tracker value |
| `RETAINER_TREATED_AS_INVOICE_PAYMENT` | (a) Tracker received = ledger cash + retainer consumed (retainer application counted again as new money); (b) the initial trust retainer appears in the tracker as a payment with no retainer recorded | Tracker received/payment; ledger cash, retainer consumed | MEDIUM / HIGH | Supersede tracker value |
| `INVOICE_NOT_CREDITED` | Verified advance-retainer (or hybrid with retainer) matter with trust > 0 and AR > 0 | Available retainer; outstanding AR | MEDIUM | Propose applying min(trust, AR) from trust **in Clio** after attorney authorisation (`PROPOSE_TRUST_APPLICATION`) |
| `CREDIT_APPLIED_MORE_THAN_ONCE` | Two or more identical applications/credit notes (same type, invoice, payment, amount, date) | Count and amount | HIGH | Void the duplicate in Clio (`CORRECT_IN_CLIO`) |
| `INCORRECT_OUTSTANDING_BALANCE` | Clio invoice balance ≠ ledger invoice balance; or tracker outstanding ≠ ledger AR | Clio/tracker value; ledger value | HIGH | Re-sync / correct in Clio / supersede tracker value |
| `RETAINER_BALANCE_MISMATCH` | Tracker remaining retainer ≠ ledger trust balance (not an EUR or no-retainer case) | Tracker remaining; ledger trust | HIGH | Supersede tracker value |
| `INCORRECT_MATTER_ASSOCIATION` | Allocation links a payment and invoice on different matters, or references a missing record (not posted to either ledger); tracker client name shares no name token with the Clio client; tracker matter number not found in Clio | Allocation amount / names / matter text | HIGH / MEDIUM | Correct in Clio / confirm or supersede tracker row |
| `VOIDED_INVOICE` | Every voided/deleted invoice. MEDIUM if funds remain applied to it or the tracker still reports an amount owed on the matter; otherwise INFO | Original total; applied; tracker outstanding | MEDIUM / INFO | Re-allocate funds in Clio; supersede tracker value |
| `OVERPAYMENT` | Invoice applications + credits exceed the invoice total | Total, applied, credited | MEDIUM | Refund, hold as credit or re-allocate in Clio |
| `REFUND_OR_REVERSAL` | Every refund/reversal (INFO; MEDIUM if the posting raised a warning); also tracker overstating received when refunds/reversals exist | Amount | INFO / MEDIUM | Confirm tracker reflects it / confirm treatment |
| `NEGATIVE_BALANCE` | Trust, unapplied, unclassified or earned balance below zero | Ledger balance | HIGH (trust) / MEDIUM | Find the missing deposit or mis-posted application in Clio |
| `INCORRECT_EUR_CLASSIFICATION` | On a verified EUR matter: tracker shows remaining (> 0) or outstanding with no ledger AR; time-based invoice exists; or tracker billing type conflicts with an EUR arrangement (or vice versa) | Tracker value; ledger value; arrangement | HIGH | Supersede tracker value / attorney to confirm (`VERIFY_ARRANGEMENT`) |
| `BILLING_TYPE_MISMATCH` | Tracker billing type incompatible with the verified arrangement (non-EUR case) | Tracker type; arrangement | HIGH | Supersede tracker billing type |
| `CLIO_TRUST_BALANCE_MISMATCH` | Clio-reported matter trust balance ≠ ledger trust balance | Clio trust; ledger trust | HIGH | Resolve pending classifications, then compare the Clio trust ledger |
| `UNAUTHORIZED_TRUST_APPLICATION` | Trust application not posted: `PROPOSED` (LOW) or recorded but lacking in-app approval under `REQUIRE_APP_APPROVAL` (HIGH) | Amount; authorisation | LOW / HIGH | Execute in Clio, or approve |
| `TRACKER_DATA_QUALITY` | Each tracker audit issue (see below), except unmapped columns | Issue values | MEDIUM (formula problems, conflicting tabs, EUR remainder) / LOW | Acknowledge; do not import the value |
| `LEDGER_IDENTITY_VIOLATION` | A ledger identity fails for the matter | — | HIGH | Engineering review; do not rely on the matter's figures |

Tracker audit codes (`analyzeTracker()`): `HEADER_NOT_FOUND`, `UNMAPPED_COLUMN`, `NO_MATTER_NUMBER`, `DUPLICATE_IN_TAB`, `CONFLICTING_TABS` (matter on both PAID and an unpaid tab), `ZERO_PAYMENT_WITH_DATE`, `PAID_WITH_OUTSTANDING`, `EUR_REMAINDER_REPORTED`, `INCONSISTENT_ROW` ("Left" ≠ retainer − bill, bill − paid, or retainer − paid), `NUMBER_STORED_AS_TEXT`, `FORMULA_INCONSISTENT` (formula differs from the column's predominant relative formula), `HARDCODED_IN_FORMULA_COLUMN`, `FORMULA_ERROR`, `QUOTE_TOTAL_NOT_RECEIVABLE`.

## Workflow

```
Detected → Under Review → Approved → Corrected → Verified
```

Every transition requires a reason and records the user, timestamp, from/to status, and before/after values in `discrepancy_events` and `audit_log`.

| From | To | Permission | Notes |
|---|---|---|---|
| Detected | Under Review | `reconciliation:review` (Billing Staff, Billing Manager, Administrator) | |
| Detected | Verified | `reconciliation:approve` | Only for INFO items (acknowledgement). |
| Under Review | Approved | `reconciliation:approve` (Billing Manager, Administrator) | Approves the proposed correction. |
| Under Review | Detected | `reconciliation:review` | Reopen. |
| Approved | Corrected | `reconciliation:approve` | Applies the correction action (below). |
| Approved | Under Review | `reconciliation:approve` | |
| Corrected | Verified | `reconciliation:approve` | Requires the condition to be **no longer detected** after a reconciliation re-run, and a **different user** from the one who recorded the correction. |
| Corrected / Verified | Under Review | `reconciliation:approve` | Reopen. |

### What "Corrected" does

| Correction action | Effect |
|---|---|
| `SUPERSEDE_TRACKER_VALUE` | Marks the tracker field superseded on the active import (`tracker_rows.superseded_fields`: by, at, reason, value). The original value is preserved and **the Google Sheet is never modified.** Superseding `received` hides Initial Retainer and Payment; `outstanding` hides Outstanding and What's Left; `matterNumber` removes the row from comparison. |
| `EXCLUDE_DUPLICATE` | Sets `payments.duplicate_of_id` (audited). The payment stops posting to balances. |
| `PROPOSE_TRUST_APPLICATION`, `CORRECT_IN_CLIO` | Attestation only — the correction must be made in Clio. No transaction is created here; the next sync must confirm it before verification is possible. |
| `RECLASSIFY_PAYMENT`, `VERIFY_ARRANGEMENT`, `ADJUSTMENT`, `NONE` | Recorded; the actual change is made through the Review Queue (classification), Matter → Fee arrangement, or an adjustment request, each with its own approval. |

### Re-detection

- Discrepancies are keyed by a stable fingerprint (type + record reference). Re-running reconciliation updates values but **never closes** a discrepancy.
- When a condition is no longer detected, `currently_detected` becomes false and an event is logged; the item stays open until verified.
- A **Verified** discrepancy whose condition returns with different values is reopened to **Detected**.
- Historical tracker discrepancies therefore remain visible until independently resolved (Acceptance Test 10).

## Separation of duties

- Fee arrangements: the drafter cannot approve.
- Adjustments: the requester cannot approve; adjustments must satisfy the ledger identities.
- Discrepancies: the user who recorded the correction cannot verify it.
- Reports covering any open discrepancy, pending classification or unverified arrangement are labelled **PROVISIONAL — NOT FINAL**.
