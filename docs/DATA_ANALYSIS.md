# Phase 1 — Data Analysis

This document records the analysis of the legacy **Bill Tracker** Google Sheet, the resulting data model, fee classifications, reconciliation rules, and the questions that require Levacy Legal's approval before figures produced by the application can be treated as final.

> **Privacy.** No client names, email addresses or phone numbers from the tracker appear in this repository. Observations are described by tab and pattern only. Real tracker exports (`*.xlsx`, `*.csv`) are blocked by `.gitignore` and must never be committed.

## 1. Source and method

- Workbook: "Bill Tracker" (Google Sheets, shared drive), read **read-only** through the Google Drive connector on 11/03/2026. The sheet was not modified.
- The connector returned each tab's structure (range, headers) and a sample row, not formulas. Formula-consistency auditing therefore runs **at import time**: the `.xlsx` importer (`server/src/imports/tracker.ts`, via ExcelJS) and the Google Sheets API importer (`spreadsheets.readonly`, `effectiveValue` + `userEnteredValue.formulaValue`) both capture formulas, and `analyzeTracker()` (`packages/core/src/tracker/audit.ts`) flags inconsistent formulas, hard-coded values in calculated columns, numbers stored as text, and error values.
- Per the specification, **no spreadsheet formula or classification is assumed to be correct.** Tracker balances are stored as *reported values* for comparison only.

## 2. Tab inventory

The "Role" column is the `TabRole` assigned by `TAB_DEFINITIONS` (`packages/core/src/tracker/mapping.ts`); tab names are matched case- and dash-insensitively. "Compared" means rows are reconciled against the ledger.

| # | Tab | Range | Observed columns | Role | Compared | Treatment |
|---|-----|-------|------------------|------|----------|-----------|
| 1 | EOR DASHBOARD | A1:L23 | Merged title "Earned Upon Receipt Monitoring Dashboard — live overview from the Earned Upon Receipt Summary tab" | DASHBOARD | No | Calculated summary; catalogued only. Recomputed from the ledger. |
| 2 | Earned Upon Receipt Summary | A1:P96 | (month), Client Name, Email, Matter, Type of Billing, Rate, Total Hours for Initial Retainer, Initial Retainer, Running Unbilled, Billed, Payment Made, Discount, Retainer Remaining, Outstanding Balance, Matter Status, Assigned Attorney | EUR_SUMMARY | Yes | Per-matter EUR/retainer positions grouped by month (column A holds month separators such as "October"). |
| 3 | PAID | A1:S233 | (month), Client Name, Email, Matter, Signup Date, Type of Billing, Hours Paid Upfront, Rate, Initial Retainer, Consumed, (blank), Discount, Left, Payment, Payment Date, Outstanding Balance, Matter Status, Assigned Attorney, Notes (audit 2026-10-07) | PAID | Yes | Matters believed fully paid. Compared to ledger cash received and AR. |
| 4 | Unpaid – New Leads | A1:L61 | (date group), Client Name, Email, Matter, Type of Billing, Hours Paid Upfront, Rate, Total, Notes (audit 2026-10-07); side summary "Total quoted, unpaid (col H)" and "# leads" | NEW_LEADS | No | Quotes for unsigned prospects. **Not receivables**; excluded from AR. |
| 5 | Unpaid – Follow-Up Invoices | A1:Q46 | (month), Client Name, Email, Matter, Signup Date, Type of Billing, Hours Paid Upfront, Rate, Total, Consumed, Discount, Left, Outstanding, Notes (audit 2026-10-07); side summary "Total Outstanding (col M)", "# invoices with balance" | FOLLOW_UP_INVOICES | Yes | Follow-up invoices believed outstanding. Compared to Clio invoice balances. |
| 6 | HUB | A1:H95 | (month), Client Name, Email, Matter, Signup Date, LEA, Bills, Notes | HUB | No | Engagement-letter / bill document checklist; document status only. |
| 7 | Reporting Dashboard | A1:H9 | Title "Levacy Legal — Billing Dashboard" | DASHBOARD | No | Replaced by the application dashboard. |
| 8 | Earned Upon Receipt | A1:I991 | Client Name, Matter, Fee Type, Initial Retainer, Running Bill, What's Left, Amount Paid, Outstanding Balance, Paid / Unpaid | EUR_LIST | Yes | EUR matter list. "What's Left"/"Outstanding" flagged when derived from time on an EUR fee. |
| 9 | Flat Fee | A1:H999 | Client Name, Matter, Fee Type, Initial Retainer, Running Bill, What's Left, Amount Paid, Paid / Unpaid | FLAT_FEE_LIST | Yes | Flat-fee matter list. |
| 10 | Unpaid | A1:G45 | Client Name, Matter, Fee Type, Initial Retainer, Running Bill, What's Left, Amount Paid | UNPAID_LIST | Yes | Matters believed unpaid. Compared to Clio balances. |
| 11 | Lost Leads | A1:G138 | Client Name, Email, Phone Number, Matter Description, Engagement Letter Sent, Date Used, Days Old | LOST_LEADS | No | Prospects that did not engage; not financial. |
| 12 | Jo | A1:N24 | Free-form working notes ("For FF", "Realty Companies", "People Who Owe Us Money", follow-up dates) | WORKING | No | Personal working tab; catalogued only. |
| 13 | Bev | A1:E15 | Client Name, Initial Retainer, Running Bill, Remaining/ Outstanding Balance | WORKING | No | Personal working tab; catalogued only. Note it combines "Remaining" and "Outstanding" in one column — the core conflation this application removes. |
| 14 | Clio Verification | A1:L741 | Merged header describing a prior row-by-row reconciliation of tracker tabs against Clio exports | CLIO_VERIFICATION | No | Historical audit output; imported as reference only. |
| 15 | Lost Leads backup 10/27 | A1:G54 | Client Name, Matter, Fee Type, Initial Retainer, Running Bill, What's Left, Amount Paid | LOST_LEADS_BACKUP | No | Point-in-time copy; catalogued only. |
| 16 | Lost Leads amounts 10-27 | A1:M138 | Client Name, Matter, Fee Type, Initial Retainer, Running Bill, What's Left, Amount Paid, Bill Issue Date, Engagement Letter Sent, Days Old, Days Old Based On, Aging, Notes | LOST_LEADS_AMOUNTS | Yes | Aged unpaid bills for lost leads; compared to Clio bill state (possible write-off candidates). |

(The Drive listing reported 16 distinct sheet names; the specification counts the workbook as 17 tabs including hidden/unnamed ranges. Any unrecognised tab encountered at import is catalogued with role `UNKNOWN` and flagged for review.)

### Matter matching

Tracker "Matter" text usually begins with the Clio display number, e.g. `01157-<Surname> – <description>`. `parseMatterNumber()` extracts the leading 4–6 digits as the matching key. Rows whose matter text does not start with a number (e.g. "Legal Consultation", street addresses) cannot be matched reliably and raise `NO_MATTER_NUMBER`.

## 3. Column → field → database mapping

Headers are normalised (lower-case, dashes/apostrophes/slashes removed) and matched by `HEADER_SYNONYMS`. Every original cell value and formula is preserved verbatim in `tracker_rows.original`; canonical fields are stored in `tracker_rows.mapped`, parsed money in `tracker_rows.money` (decimal strings), parsed dates in `tracker_rows.dates`.

| Tracker header(s) | Canonical field | Stored in | Use |
|---|---|---|---|
| Client Name | clientName | `client_name` | Matching aid; never overrides the Clio client. |
| Email | email | `mapped.email` | Matching aid only. PII — not exported. |
| Phone / Phone Number | phone | `mapped.phone` | Not used for finance. PII — not exported. |
| Matter / Matter Description | matterText | `mapped.matterText`, `matter_number` | Matter number parsed from leading digits; primary key for matching. |
| Signup Date | signupDate | `mapped.signupDate`, `dates.signupDate` | Compared to fee-agreement date. |
| Type of Billing / Fee Type | billingType | `reported_billing_type` | Compared to the verified fee arrangement. |
| Rate | rate | `mapped.rate`, `money.rate` | Compared to arrangement hourly rate. |
| Hours Paid Upfront / Total Hours for Initial Retainer | hoursUpfront | `mapped.hoursUpfront` | Informational. |
| Initial Retainer | initialRetainer | `money.initialRetainer` | Compared to initial payment classified in the ledger. |
| Running Unbilled | runningUnbilled | `money.runningUnbilled` | Compared to unbilled time. |
| Billed | billed | `money.billed` | Compared to issued invoices. |
| Running Bill | runningBill | `money.runningBill` | Compared to invoiced (hourly/flat) or time utilisation (EUR). |
| Consumed | consumed | `money.consumed` | Compared to retainer consumed / payments applied. |
| Payment / Payment Made / Amount Paid | paymentMade | `money.paymentMade` | Compared to ledger cash received. |
| Discount | discount | `money.discount` | Compared to credit notes. |
| Left / What's Left / Retainer Remaining | remaining | `money.remaining` | Compared to available retainer. **Not imported as a balance.** |
| Outstanding / Outstanding Balance | outstanding | `money.outstanding` | Compared to ledger AR. **Not imported as a balance.** |
| Paid / Unpaid | paidStatus | `mapped.paidStatus` | Compared to invoice status. |
| Matter Status | matterStatus | `mapped.matterStatus` | Compared to Clio matter status. |
| Assigned Attorney | attorney | `mapped.attorney` | Compared to Clio responsible attorney. |
| Payment Date | paymentDate | `dates.paymentDate` | Compared to last payment date. |
| Total (New Leads) | quotedTotal | `money.quotedTotal` | Quote only — never a receivable. |
| Notes… | notes | `mapped.notes` | Preserved verbatim as audit history. |
| Bill Issue Date | billIssueDate | `dates.billIssueDate` | Compared to Clio bill issue date. |
| Engagement Letter Sent | engagementLetterSent | `mapped.engagementLetterSent` | Document status. |
| Days Old / Aging | daysOld / aging | `mapped.*` | Ignored; AR aging is recomputed. |
| LEA / Bills | leaDocument / billsDocument | `mapped.*` | Document status. |

How each tab's fields are interpreted for comparison (`trackerReceived`, `trackerOutstanding`, `trackerRemainingRetainer` in `packages/core/src/reconciliation.ts`):

| Role | "Received" | "Outstanding" | "Remaining retainer" |
|---|---|---|---|
| EUR_SUMMARY, PAID | Initial Retainer + Payment | Outstanding | Left / Retainer Remaining |
| EUR_LIST | Amount Paid, else Initial Retainer | Outstanding Balance | What's Left |
| FLAT_FEE_LIST, UNPAID_LIST, LOST_LEADS_AMOUNTS | Amount Paid, else Initial Retainer | Outstanding, else What's Left | — |
| FOLLOW_UP_INVOICES | — | Outstanding | — |

## 4. Observed reconciliation problems

Each pattern below was seen in the sample data and is now detected automatically.

1. **EUR fee reported as both a refundable remainder and a receivable.** An EUR-list row shows Initial Retainer $5,500.00, Running Bill $4,125.00, What's Left $1,375.00, Outstanding Balance $1,375.00 — and is marked "Paid". Under an earned-upon-receipt arrangement the $5,500.00 is earned on receipt; time recorded measures work against scope. The $1,375.00 is neither a refundable retainer nor an amount owed. Detected as `INCORRECT_EUR_CLASSIFICATION` (tracker issue `EUR_REMAINDER_REPORTED`, `PAID_WITH_OUTSTANDING`).
2. **Internally contradictory row.** A row in the Unpaid tab reports Initial Retainer = Running Bill = What's Left = Amount Paid = $12,017.50. These cannot all be true (if paid, nothing is left; if left, it is not paid). Detected as `INCONSISTENT_ROW`, and the compared values raise ledger discrepancies.
3. **Payment date with zero payment.** A PAID-tab row shows Payment $0.00 with a payment date entered (already noted by the tracker's own 10/07/2026 audit column). Detected as `ZERO_PAYMENT_WITH_DATE`.
4. **Quotes summed as if they were unpaid amounts.** The New Leads tab totals $187,723.78 "quoted, unpaid". Quotes for unsigned clients are not receivables. Flagged `QUOTE_TOTAL_NOT_RECEIVABLE`; the tab is excluded from AR.
5. **Spreadsheet-calculated outstanding total.** The Follow-Up tab's formula total is $152,689.79 across 43 invoices. This figure is not imported; each row is compared to Clio invoice balances instead.
6. **Prior manual verification shows large gaps.** The Clio Verification tab header reports 737 discrepancy rows, 243 Clio unpaid bills missing from the tracker ($583,428.81), 8 tracker bills not found in Clio, and 2 void/deleted matches. The application reproduces these categories as `INVOICE_MISSING_FROM_TRACKER`, `INCORRECT_MATTER_ASSOCIATION` (tracker matter not in Clio) and `VOIDED_INVOICE`.
7. **Numbers stored as text.** In Lost Leads backup 10/27, "What's Left" appears as a plain number string (e.g. `15814.73`) beside currency-formatted cells, so sheet totals may skip it. Detected as `NUMBER_STORED_AS_TEXT` when types are available (xlsx / Sheets API).
8. **Retainer and remaining combined.** The Bev tab uses a single "Remaining/ Outstanding Balance" column — the exact conflation of trust funds and receivables the specification prohibits.
9. **Retainer applications double-counted.** Where a PAID-style row records both the initial retainer and the application of that retainer to an invoice as "Payment", total received is overstated by the application. Detected as `RETAINER_TREATED_AS_INVOICE_PAYMENT`.

## 5. Data model summary

Full schema: [SCHEMA.md](SCHEMA.md). Core concepts (`packages/core/src/types.ts`):

- **Matter** (Clio matter) with a **FeeArrangement** (versioned; only `APPROVED` arrangements drive automatic classification).
- **Payment** — a cash movement recorded in Clio: `RECEIPT`, `REFUND` or `REVERSAL`, with account `TRUST`, `OPERATING` or `UNKNOWN`. A payment *collected* is distinct from a payment *applied*.
- **Allocation** — an application of funds to an invoice, funded from `TRUST` (a retainer application) or `OPERATING` (a receipt). Authorisation: `RECORDED_IN_CLIO`, `RECORDED_AND_APPROVED`, or `PROPOSED` (never affects balances).
- **Invoice**, **TimeEntry**, **CreditNote** from Clio; **ClassificationDecision** and **Adjustment** from staff (append-only).
- **SourceRef** on every record: system, record type, original ID and Clio link.

## 6. Fee classifications

| Code | Label | Treatment |
|---|---|---|
| `ADVANCE_RETAINER_HOURLY` | Advance Retainer / Hourly | Trust deposits are client liabilities. Invoices create AR. Recorded, authorised trust applications reduce trust and AR and recognise earned fees. Unbilled time is WIP. |
| `EARNED_UPON_RECEIPT` | Earned Upon Receipt | Operating receipts within the agreed fee are earned on receipt. Time is tracked as **scope utilisation** (fee, time value, scope value remaining — informational only); it creates no receivable and no refundable balance. |
| `FLAT_FEE` | Flat Fee | Earned when the flat-fee invoice is paid, or on receipt if the arrangement records `flatFeeEarnedOnReceipt`. Time does not become additional charges. |
| `HOURLY_NO_RETAINER` | Hourly (No Retainer) | Invoices → AR; allocated operating payments → earned. Unallocated payments are held for review. |
| `HYBRID` | Hybrid / Custom | Requires an approved rule configuration (`retainerAmount`, `flatFeeAmount` + `flatFeeEarnedOnReceipt`, `earnedUponReceiptAmount`, `hourlyBilling`). Without it every payment needs review. |

## 7. Payment classification rules

Implemented in `classifyPayment()` (`packages/core/src/classification.ts`). Classes: Initial retainer, Retainer replenishment, Flat-fee payment, Payment toward invoice, Trust deposit, Earned-upon-receipt payment, Refund/reversal, Unidentified/unallocated.

In order:

1. Duplicates are excluded from all balances.
2. Refunds/reversals: `AUTO` when tied to a matter, a known account, and (for reversals) an original receipt of the same amount; otherwise `NEEDS_REVIEW`.
3. No matter → `NEEDS_REVIEW`.
4. Allocations exceeding the payment, or a trust receipt recorded as directly allocated to an invoice → `NEEDS_REVIEW` (trust funds reach invoices only through recorded trust applications).
5. Operating receipt fully allocated to invoices → `INVOICE_PAYMENT` (`AUTO`, high confidence).
6. Unknown account, no arrangement, or unverified arrangement → `NEEDS_REVIEW` (with a suggested class).
7. By verified arrangement:
   - Advance retainer: first trust deposit is `INITIAL_RETAINER` only if it matches the agreed retainer amount **or** its reference identifies it as a retainer. **The earliest payment is never assumed to be the retainer.** Later trust deposits are replenishments. Unallocated operating receipts need review.
   - EUR / flat fee: operating receipts within the agreed amount are `AUTO`; cumulative receipts above the agreed amount, or deposits to trust, need review.
   - Hourly without retainer: unallocated or partially allocated receipts and trust deposits need review.
   - Hybrid: per approved rules.
8. Staff decisions (`APPROVED` = confirmed the suggestion, `CORRECTED` = chose another class) override the engine; `validateDecision()` rejects choices incompatible with the recorded account (e.g. a retainer class on an operating deposit).

A `NEEDS_REVIEW` receipt is recorded as cash received but held in **Funds pending classification** — it is never treated as retainer, earned fee, applied payment, or client credit until reviewed.

## 8. Ledger identities and accounting basis

The ledger (`buildMatterLedger()`) recomputes every balance from source records and checks after every entry:

1. `cash received − refunds = trust balance + unapplied funds + unclassified funds + earned fees`
2. `AR outstanding = invoiced − payments applied − credits applied`

Any violation is reported as `LEDGER_IDENTITY_VIOLATION` and the matter's figures must not be relied on. Adjustments are rejected unless their deltas satisfy both identities.

**Accounting basis (as implemented — subject to firm approval, see Q1):** modified cash basis. Cash receipts are recorded when received. Fees are earned only when (a) trust funds are applied to an issued invoice by a recorded, authorised transaction, (b) an operating receipt is applied to an issued invoice, or (c) a receipt is classified as earned upon receipt / flat fee earned on receipt under a verified arrangement. Trust balances are liabilities. Receivables are issued invoices less applications and credits. Draft and awaiting-approval invoices are not charges. Voided/deleted invoices are reversed by a dated entry; history is kept.

## 9. Questions requiring Levacy Legal approval

1. **Accounting basis.** Confirm the modified cash basis above for "fees earned", or specify accrual (earned when invoiced) for management reporting.
2. **01157-type matters.** The specification's example treats matter 01157 as an advance retainer applied against hourly fees; the tracker labels the same matter "Earned Upon Receipt". The two treatments produce different results ($1,375.00 available retainer vs. $0.00). Which is correct per the engagement letter? The same question applies to every matter whose tracker type conflicts with its agreement.
3. **Trust-application authorisation policy.** Default is `CLIO_RECORD_IS_AUTHORIZATION` (a trust application recorded in Clio counts as authorised). Should the firm require an additional in-app approval (`REQUIRE_APP_APPROVAL`) before applications affect balances?
4. **Flat fees.** Are flat fees earned on receipt under the standard engagement letter, or only when the flat-fee invoice is paid? Is this uniform or per matter?
5. **EUR payments deposited to trust.** How should earned-upon-receipt fees found in trust be handled (transfer to operating, or reclassify as advance retainer)? The engine flags these for attorney review.
6. **EUR scope.** When time on an EUR matter exceeds the agreed fee, may the firm invoice additional work, and under what written authority? Time-based invoices on EUR matters are currently flagged.
7. **Aged lost-lead bills.** Write-off policy for unpaid bills to prospects who never engaged (Lost Leads amounts tab, 90+ days).
8. **Multi-matter Clio bills.** Does the firm issue Clio bills covering more than one matter? The sync rejects them (they must be split or imported per matter by CSV).
9. **Replenishment and refund practice.** Is there an evergreen retainer requirement? Who authorises refunds of unused retainers?
10. **Profitability cost rates.** Provide timekeeper cost rates (Settings → Ledger policy → Profitability cost rates) if the Matter Profitability report should show margins.
11. **Approval authority.** Confirm who may approve adjustments, fee arrangements and discrepancy corrections (default: Billing Manager and Administrator, never the requester).
12. **Professional review.** The classification and trust rules should be reviewed by the firm's responsible attorney and CPA against Rule 5-1.1 of the Rules Regulating The Florida Bar and Chapter 5 trust-accounting procedures before production use.
13. **Retention.** Retention period for audit logs, source-record versions, report exports and backups.
14. **Tracker retirement.** After reconciliation, will the Google Sheet be frozen (read-only archive), or must the application keep comparing against it?
15. **Write-back.** Confirm that Clio write-back remains disabled; any future write-back requires a separately tested and expressly approved release.

## 10. Missing data

- **Fee arrangement type and amounts.** Clio does not expose a reliable fee-arrangement field (its `billing_method` is informational only). Every matter's arrangement must be entered and verified from the engagement letter in the application.
- **Engagement-letter amounts** (agreed retainer, flat fee, EUR fee) and dates.
- **Per-matter trust ledger.** Matter trust balances are read from Clio `account_balances` where available; deposit/withdrawal detail depends on `bank_transactions` field availability for the firm's account.
- **Payment → bank account linkage for allocations.** Needed to tell trust applications from operating payments; where Clio does not provide it, allocations are flagged rather than guessed.
- **Matter numbers on tracker rows** that use addresses or generic descriptions.
- **Void/delete dates** on some Clio bills (reversal is then dated at the issue date, with a warning).
- **Timekeeper cost data** for profitability.
- **Historical refunds and reversals** recorded outside Clio.
