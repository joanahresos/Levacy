/**
 * Legacy Google Sheets "Bill Tracker" mapping (Section 11).
 *
 * The tracker is imported for COMPARISON, MIGRATION and AUDIT only. Spreadsheet
 * balances (What's Left, Outstanding, Retainer Remaining, …) are stored as
 * reported values and are never treated as verified financial truth.
 */
import { tryCents, type Cents } from '../money.js';

export type TabRole =
  | 'EUR_SUMMARY'
  | 'PAID'
  | 'NEW_LEADS'
  | 'FOLLOW_UP_INVOICES'
  | 'HUB'
  | 'EUR_LIST'
  | 'FLAT_FEE_LIST'
  | 'UNPAID_LIST'
  | 'LOST_LEADS'
  | 'LOST_LEADS_AMOUNTS'
  | 'LOST_LEADS_BACKUP'
  | 'CLIO_VERIFICATION'
  | 'DASHBOARD'
  | 'WORKING'
  | 'UNKNOWN';

export interface TabDefinition {
  role: TabRole;
  /** How rows from this tab are used. */
  treatment: string;
  /** Whether rows represent financial positions to compare against the ledger. */
  compare: boolean;
}

/** Known tabs in the Bill Tracker (as of the 11/2026 analysis). Matched case/dash-insensitively. */
export const TAB_DEFINITIONS: Array<{ match: RegExp; def: TabDefinition }> = [
  { match: /^eor dashboard$/, def: { role: 'DASHBOARD', compare: false, treatment: 'Calculated summary of the EUR Summary tab. Catalogued only; recomputed from the ledger.' } },
  { match: /^reporting dashboard$/, def: { role: 'DASHBOARD', compare: false, treatment: 'Calculated dashboard. Catalogued only; replaced by the application dashboard.' } },
  { match: /^earned upon receipt summary$/, def: { role: 'EUR_SUMMARY', compare: true, treatment: 'Per-matter EUR/retainer positions grouped by month. Compared to ledger; balances not imported as truth.' } },
  { match: /^paid$/, def: { role: 'PAID', compare: true, treatment: 'Matters believed fully paid. Compared to ledger cash received and AR.' } },
  { match: /^unpaid.*new leads$/, def: { role: 'NEW_LEADS', compare: false, treatment: 'Quoted fees for prospective clients. Quotes are NOT receivables and are excluded from AR.' } },
  { match: /^unpaid.*follow.?up invoices$/, def: { role: 'FOLLOW_UP_INVOICES', compare: true, treatment: 'Follow-up invoices believed outstanding. Compared to Clio invoice balances.' } },
  { match: /^hub$/, def: { role: 'HUB', compare: false, treatment: 'Engagement-letter / bill document checklist. Imported as document status metadata only.' } },
  { match: /^earned upon receipt$/, def: { role: 'EUR_LIST', compare: true, treatment: 'EUR matter list. Compared to ledger; "What\'s Left" and "Outstanding" are flagged when derived from time on an EUR fee.' } },
  { match: /^flat fee$/, def: { role: 'FLAT_FEE_LIST', compare: true, treatment: 'Flat-fee matter list. Compared to ledger.' } },
  { match: /^unpaid$/, def: { role: 'UNPAID_LIST', compare: true, treatment: 'Matters believed unpaid. Compared to Clio invoice balances.' } },
  { match: /^lost leads$/, def: { role: 'LOST_LEADS', compare: false, treatment: 'Prospects that did not engage. Catalogued; not financial.' } },
  { match: /^lost leads amounts/, def: { role: 'LOST_LEADS_AMOUNTS', compare: true, treatment: 'Aged unpaid bills for lost leads. Compared to Clio bill state (may be write-off candidates).' } },
  { match: /^lost leads backup/, def: { role: 'LOST_LEADS_BACKUP', compare: false, treatment: 'Point-in-time backup copy. Catalogued only; used to detect drift.' } },
  { match: /^clio verification$/, def: { role: 'CLIO_VERIFICATION', compare: false, treatment: 'Prior manual reconciliation output. Imported as historical audit notes.' } },
  { match: /^(jo|bev)$/, def: { role: 'WORKING', compare: false, treatment: 'Personal working tab. Catalogued only; not imported as financial data.' } },
];

export function tabDefinition(name: string): TabDefinition {
  const n = normalize(name);
  return TAB_DEFINITIONS.find((t) => t.match.test(n))?.def ?? { role: 'UNKNOWN', compare: false, treatment: 'Unrecognised tab; catalogued for review.' };
}

export type TrackerField =
  | 'clientName' | 'email' | 'phone' | 'matterText' | 'signupDate' | 'billingType' | 'rate' | 'hoursUpfront'
  | 'initialRetainer' | 'runningUnbilled' | 'billed' | 'runningBill' | 'consumed' | 'paymentMade' | 'discount'
  | 'remaining' | 'outstanding' | 'paidStatus' | 'matterStatus' | 'attorney' | 'paymentDate' | 'quotedTotal'
  | 'notes' | 'billIssueDate' | 'engagementLetterSent' | 'daysOld' | 'aging' | 'leaDocument' | 'billsDocument';

/** Header text (normalised) → canonical field. Order matters for ambiguous headers. */
const HEADER_SYNONYMS: Array<[RegExp, TrackerField]> = [
  [/^client name$/, 'clientName'],
  [/^email$/, 'email'],
  [/^phone( number)?$/, 'phone'],
  [/^matter( description)?$/, 'matterText'],
  [/^signup date$/, 'signupDate'],
  [/^(type of billing|fee type)$/, 'billingType'],
  [/^rate$/, 'rate'],
  [/^(hours paid upfront|total hours for initial retainer)$/, 'hoursUpfront'],
  [/^initial retainer$/, 'initialRetainer'],
  [/^running unbilled$/, 'runningUnbilled'],
  [/^billed$/, 'billed'],
  [/^running bill$/, 'runningBill'],
  [/^consumed$/, 'consumed'],
  [/^(payment|payment made|amount paid)$/, 'paymentMade'],
  [/^discount$/, 'discount'],
  [/^(left|what s left|retainer remaining)$/, 'remaining'],
  [/^(outstanding|outstanding balance)$/, 'outstanding'],
  [/^paid unpaid$/, 'paidStatus'],
  [/^matter status$/, 'matterStatus'],
  [/^assigned attorney$/, 'attorney'],
  [/^payment date$/, 'paymentDate'],
  [/^total$/, 'quotedTotal'],
  [/^notes/, 'notes'],
  [/^bill issue date$/, 'billIssueDate'],
  [/^(engagement letter sent)$/, 'engagementLetterSent'],
  [/^days old$/, 'daysOld'],
  [/^aging$/, 'aging'],
  [/^lea$/, 'leaDocument'],
  [/^bills$/, 'billsDocument'],
];

export const MONEY_FIELDS: TrackerField[] = [
  'rate', 'initialRetainer', 'runningUnbilled', 'billed', 'runningBill', 'consumed', 'paymentMade', 'discount',
  'remaining', 'outstanding', 'quotedTotal',
];

/** Database column each tracker field is stored in (tracker_rows.mapped JSONB) and how it is used. */
export const FIELD_MAPPING: Record<TrackerField, { column: string; use: string }> = {
  clientName: { column: 'client_name', use: 'Matching aid (fuzzy) when no matter number; never overrides Clio client.' },
  email: { column: 'mapped.email', use: 'Matching aid only. PII — not exported in reports.' },
  phone: { column: 'mapped.phone', use: 'Not used for finance. PII — not exported.' },
  matterText: { column: 'matter_text / matter_number', use: 'Clio matter number parsed from leading digits (e.g. "01157-…"); primary matching key.' },
  signupDate: { column: 'mapped.signupDate', use: 'Compared to fee-agreement date.' },
  billingType: { column: 'reported_billing_type', use: 'Compared to verified fee arrangement; mismatch raises discrepancy.' },
  rate: { column: 'mapped.rate', use: 'Compared to arrangement hourly rate.' },
  hoursUpfront: { column: 'mapped.hoursUpfront', use: 'Informational (hours purchased).' },
  initialRetainer: { column: 'reported_initial_retainer', use: 'Compared to initial payment classified in ledger.' },
  runningUnbilled: { column: 'mapped.runningUnbilled', use: 'Compared to unbilled time from Clio activities.' },
  billed: { column: 'mapped.billed', use: 'Compared to issued invoice totals.' },
  runningBill: { column: 'mapped.runningBill', use: 'Compared to invoiced (hourly/flat) or time utilisation (EUR).' },
  consumed: { column: 'mapped.consumed', use: 'Compared to retainer consumed / payments applied.' },
  paymentMade: { column: 'reported_paid', use: 'Compared to ledger cash received.' },
  discount: { column: 'mapped.discount', use: 'Compared to credit notes.' },
  remaining: { column: 'reported_remaining', use: 'Compared to available retainer. NOT imported as a balance.' },
  outstanding: { column: 'reported_outstanding', use: 'Compared to ledger AR. NOT imported as a balance.' },
  paidStatus: { column: 'mapped.paidStatus', use: 'Compared to invoice status.' },
  matterStatus: { column: 'mapped.matterStatus', use: 'Compared to Clio matter status.' },
  attorney: { column: 'mapped.attorney', use: 'Compared to Clio responsible attorney.' },
  paymentDate: { column: 'mapped.paymentDate', use: 'Compared to last payment date.' },
  quotedTotal: { column: 'mapped.quotedTotal', use: 'Quote only. Never a receivable.' },
  notes: { column: 'mapped.notes', use: 'Preserved verbatim as audit history.' },
  billIssueDate: { column: 'mapped.billIssueDate', use: 'Compared to Clio bill issue date.' },
  engagementLetterSent: { column: 'mapped.engagementLetterSent', use: 'Document status.' },
  daysOld: { column: 'mapped.daysOld', use: 'Recomputed by AR aging; spreadsheet value ignored.' },
  aging: { column: 'mapped.aging', use: 'Recomputed by AR aging; spreadsheet value ignored.' },
  leaDocument: { column: 'mapped.leaDocument', use: 'Document status (engagement agreement saved).' },
  billsDocument: { column: 'mapped.billsDocument', use: 'Document status (bills saved).' },
};

export function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/[–—]/g, '-')
    .replace(/['’]/g, ' ')
    .replace(/[^a-z0-9/ -]/g, ' ')
    .replace(/\//g, ' ')
    .replace(/-/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(unpaid) (new leads|follow up invoices)$/, '$1 $2');
}

export function headerField(header: string): TrackerField | null {
  const n = normalize(header);
  if (!n) return null;
  return HEADER_SYNONYMS.find(([re]) => re.test(n))?.[1] ?? null;
}

/** Parse the Clio matter number from tracker matter text, e.g. "01157-McClellan – …" → "01157". */
export function parseMatterNumber(text: string | null | undefined): string | null {
  if (!text) return null;
  const m = /^\s*(\d{4,6})\s*[-–—:]/.exec(text) ?? /^\s*(\d{4,6})\b/.exec(text);
  return m ? m[1]! : null;
}

export type ReportedBillingType = 'EARNED_UPON_RECEIPT' | 'FLAT_FEE' | 'HOURLY' | 'RETAINER' | 'OTHER' | null;

export function parseBillingType(s: unknown): ReportedBillingType {
  if (typeof s !== 'string' || !s.trim()) return null;
  const n = normalize(s);
  if (/earned upon receipt|^eur$/.test(n)) return 'EARNED_UPON_RECEIPT';
  if (/flat/.test(n)) return 'FLAT_FEE';
  if (/retainer|advance/.test(n)) return 'RETAINER';
  if (/hour/.test(n)) return 'HOURLY';
  return 'OTHER';
}

export function parseMoneyCell(v: unknown): Cents | null {
  if (typeof v === 'number') return tryCents(Math.round(v * 100) / 100);
  return tryCents(v);
}

/** Parse M/D/YYYY or MM/DD/YYYY or ISO to ISO date. */
export function parseSheetDate(v: unknown): string | null {
  if (typeof v === 'number' && v > 20000 && v < 80000) {
    // Sheets serial date
    const ms = Math.round((v - 25569) * 86400 * 1000);
    return new Date(ms).toISOString().slice(0, 10);
  }
  if (typeof v !== 'string') return null;
  const s = v.trim();
  let m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (m) return `${m[3]}-${m[1]!.padStart(2, '0')}-${m[2]!.padStart(2, '0')}`;
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return null;
}
