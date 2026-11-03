/**
 * Parse and audit the legacy Bill Tracker workbook.
 * Produces mapped rows (with original values and row references preserved),
 * and a list of data-quality issues: duplicates, inconsistent formulas,
 * hard-coded values in formula columns, numbers stored as text, and
 * internally contradictory rows.
 */
import { formatUSD, type Cents } from '../money.js';
import {
  MONEY_FIELDS,
  headerField,
  parseBillingType,
  parseMatterNumber,
  parseMoneyCell,
  parseSheetDate,
  tabDefinition,
  type ReportedBillingType,
  type TabRole,
  type TrackerField,
} from './mapping.js';

export interface SheetCell {
  /** Rendered/unformatted value. */
  v: string | number | boolean | null;
  /** Formula text (with leading "="), when the cell contains a formula. */
  f?: string;
  /** Underlying type when known: n=number, s=string, b=boolean, d=date, e=error. */
  t?: 'n' | 's' | 'b' | 'd' | 'e';
}

export interface SheetTab {
  name: string;
  rows: SheetCell[][];
}

export interface TrackerRow {
  tab: string;
  role: TabRole;
  /** 1-based row number in the sheet. */
  rowNumber: number;
  /** "Tab!Row" */
  ref: string;
  monthGroup: string | null;
  matterNumber: string | null;
  clientName: string | null;
  billingType: ReportedBillingType;
  /** Original cell values keyed by header text — preserved verbatim. */
  original: Record<string, SheetCell>;
  /** Canonical field → raw value. */
  mapped: Partial<Record<TrackerField, string | number | boolean | null>>;
  /** Parsed money fields. Reported values only — never verified truth. */
  money: Partial<Record<TrackerField, Cents | null>>;
  dates: Partial<Record<'signupDate' | 'paymentDate' | 'billIssueDate', string | null>>;
}

export type TrackerIssueCode =
  | 'HEADER_NOT_FOUND'
  | 'UNMAPPED_COLUMN'
  | 'NO_MATTER_NUMBER'
  | 'DUPLICATE_IN_TAB'
  | 'CONFLICTING_TABS'
  | 'ZERO_PAYMENT_WITH_DATE'
  | 'PAID_WITH_OUTSTANDING'
  | 'EUR_REMAINDER_REPORTED'
  | 'INCONSISTENT_ROW'
  | 'NUMBER_STORED_AS_TEXT'
  | 'FORMULA_INCONSISTENT'
  | 'HARDCODED_IN_FORMULA_COLUMN'
  | 'FORMULA_ERROR'
  | 'QUOTE_TOTAL_NOT_RECEIVABLE';

export interface TrackerIssue {
  code: TrackerIssueCode;
  tab: string;
  ref?: string;
  matterNumber?: string | null;
  message: string;
  values?: Record<string, string>;
}

export interface TabSummary {
  name: string;
  role: TabRole;
  treatment: string;
  compare: boolean;
  headerRow: number | null;
  columns: Array<{ header: string; field: TrackerField | null; letter: string }>;
  dataRows: number;
}

export interface TrackerAnalysis {
  tabs: TabSummary[];
  rows: TrackerRow[];
  issues: TrackerIssue[];
}

export function columnLetter(i: number): string {
  let s = '';
  let n = i + 1;
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function letterToIndex(l: string): number {
  let n = 0;
  for (const ch of l) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

const str = (c: SheetCell | undefined) => (c?.v === null || c?.v === undefined ? '' : String(c.v)).trim();

/** Convert an A1 formula to a relative pattern so the same formula on different rows compares equal. */
export function relativeFormula(formula: string, row: number, col: number): string {
  return formula.replace(/(\$?)([A-Z]{1,3})(\$?)(\d+)(?![\d(])/g, (_m, colAbs: string, letters: string, rowAbs: string, digits: string) => {
    const c = colAbs ? `C${letterToIndex(letters)}` : `C[${letterToIndex(letters) - col}]`;
    const r = rowAbs ? `R${digits}` : `R[${Number(digits) - row}]`;
    return r + c;
  });
}

export function analyzeTracker(tabs: SheetTab[]): TrackerAnalysis {
  const issues: TrackerIssue[] = [];
  const rows: TrackerRow[] = [];
  const summaries: TabSummary[] = [];

  for (const tab of tabs) {
    const def = tabDefinition(tab.name);
    const headerIdx = tab.rows.findIndex((r) => r.some((c) => /^client name$/i.test(str(c))));
    const summary: TabSummary = { name: tab.name, role: def.role, treatment: def.treatment, compare: def.compare, headerRow: headerIdx >= 0 ? headerIdx + 1 : null, columns: [], dataRows: 0 };
    summaries.push(summary);
    if (def.role === 'DASHBOARD' || def.role === 'WORKING' || def.role === 'CLIO_VERIFICATION') {
      // Catalogued only. Still check for formula errors.
      scanFormulaErrors(tab, issues);
      continue;
    }
    if (headerIdx < 0) {
      issues.push({ code: 'HEADER_NOT_FOUND', tab: tab.name, message: 'No "Client Name" header row found; tab not mapped.' });
      continue;
    }
    const header = tab.rows[headerIdx]!;
    const columns = header.map((c, i) => ({ header: str(c), field: headerField(str(c)), letter: columnLetter(i) }));
    summary.columns = columns.filter((c) => c.header);
    for (const c of summary.columns) {
      if (!c.field && !/^\s*$/.test(c.header) && !/^#|total|\(col/i.test(c.header)) {
        issues.push({ code: 'UNMAPPED_COLUMN', tab: tab.name, message: `Column ${c.letter} "${c.header}" has no mapping; preserved in original values only.` });
      }
    }
    const clientCol = columns.findIndex((c) => c.field === 'clientName');
    let monthGroup: string | null = null;

    // Column-level formula analysis (data rows only)
    const formulaPatterns: Map<number, Array<{ row: number; pattern: string | null; ref: string; value: string }>> = new Map();

    for (let r = headerIdx + 1; r < tab.rows.length; r++) {
      const cells = tab.rows[r]!;
      const rowNumber = r + 1;
      const client = str(cells[clientCol]);
      const first = str(cells[0]);
      if (!client) {
        if (first && clientCol > 0) monthGroup = first;
        continue;
      }
      if (clientCol > 0 && first) monthGroup = first;
      summary.dataRows++;
      const ref = `${tab.name}!${rowNumber}`;
      const original: Record<string, SheetCell> = {};
      const mapped: TrackerRow['mapped'] = {};
      const money: TrackerRow['money'] = {};
      columns.forEach((col, i) => {
        const cell = cells[i];
        if (!cell || !col.header) return;
        original[col.header] = cell;
        if (!col.field) return;
        mapped[col.field] = cell.v;
        if (MONEY_FIELDS.includes(col.field)) {
          const parsed = parseMoneyCell(cell.v);
          money[col.field] = parsed;
          if (cell.t === 's' && parsed !== null && !cell.f && /^-?[\d,]+(\.\d+)?$/.test(String(cell.v).trim())) {
            issues.push({ code: 'NUMBER_STORED_AS_TEXT', tab: tab.name, ref: `${tab.name}!${col.letter}${rowNumber}`, message: `${col.header} value "${cell.v}" is stored as text, so sheet totals may ignore it.` });
          }
        }
        if (cell.t === 'e' || /^#(REF|VALUE|DIV\/0|N\/A|NAME|NUM)/.test(String(cell.v ?? ''))) {
          issues.push({ code: 'FORMULA_ERROR', tab: tab.name, ref: `${tab.name}!${col.letter}${rowNumber}`, message: `${col.header} contains an error value (${cell.v}).` });
        }
        const list = formulaPatterns.get(i) ?? [];
        list.push({ row: rowNumber, pattern: cell.f ? relativeFormula(cell.f, rowNumber, i) : null, ref: `${tab.name}!${col.letter}${rowNumber}`, value: String(cell.v ?? '') });
        formulaPatterns.set(i, list);
      });
      const matterText = typeof mapped.matterText === 'string' ? mapped.matterText : null;
      const row: TrackerRow = {
        tab: tab.name,
        role: def.role,
        rowNumber,
        ref,
        monthGroup,
        matterNumber: parseMatterNumber(matterText),
        clientName: client,
        billingType: parseBillingType(mapped.billingType),
        original,
        mapped,
        money,
        dates: {
          signupDate: parseSheetDate(mapped.signupDate),
          paymentDate: parseSheetDate(mapped.paymentDate),
          billIssueDate: parseSheetDate(mapped.billIssueDate),
        },
      };
      rows.push(row);
      rowIssues(row, issues);
    }

    // Formula consistency per column
    for (const [colIdx, cells] of formulaPatterns) {
      const withFormula = cells.filter((c) => c.pattern);
      if (withFormula.length < 2) continue;
      const counts = new Map<string, number>();
      for (const c of withFormula) counts.set(c.pattern!, (counts.get(c.pattern!) ?? 0) + 1);
      const [majority] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]!;
      const colName = columns[colIdx]?.header ?? columnLetter(colIdx);
      for (const c of withFormula) {
        if (c.pattern !== majority) {
          issues.push({ code: 'FORMULA_INCONSISTENT', tab: tab.name, ref: c.ref, message: `${colName} formula differs from the column's predominant formula.`, values: { pattern: c.pattern!, predominant: majority } });
        }
      }
      if (withFormula.length / cells.length >= 0.6) {
        for (const c of cells.filter((x) => !x.pattern && x.value !== '')) {
          issues.push({ code: 'HARDCODED_IN_FORMULA_COLUMN', tab: tab.name, ref: c.ref, message: `${colName} is hard-coded ("${c.value}") in a column that is otherwise calculated.` });
        }
      }
    }

    if (def.role === 'NEW_LEADS') {
      issues.push({ code: 'QUOTE_TOTAL_NOT_RECEIVABLE', tab: tab.name, message: 'This tab totals quoted fees for unsigned leads. Quotes are not receivables and are excluded from AR.' });
    }
  }

  crossRowIssues(rows, issues);
  return { tabs: summaries, rows, issues };
}

function scanFormulaErrors(tab: SheetTab, issues: TrackerIssue[]) {
  tab.rows.forEach((cells, r) =>
    cells.forEach((cell, i) => {
      if (cell.t === 'e' || /^#(REF|VALUE|DIV\/0|N\/A|NAME|NUM)/.test(String(cell.v ?? ''))) {
        issues.push({ code: 'FORMULA_ERROR', tab: tab.name, ref: `${tab.name}!${columnLetter(i)}${r + 1}`, message: `Error value ${cell.v}.` });
      }
    }),
  );
}

function rowIssues(row: TrackerRow, issues: TrackerIssue[]) {
  const m = row.money;
  const base = { tab: row.tab, ref: row.ref, matterNumber: row.matterNumber };
  const fmt = (c: Cents | null | undefined) => (c === null || c === undefined ? '—' : formatUSD(c));

  if (!row.matterNumber && !['NEW_LEADS', 'LOST_LEADS', 'HUB'].includes(row.role)) {
    issues.push({ ...base, code: 'NO_MATTER_NUMBER', message: 'Matter text does not begin with a Clio matter number; row cannot be matched reliably.' });
  }
  if (m.paymentMade === 0n && row.dates.paymentDate) {
    issues.push({ ...base, code: 'ZERO_PAYMENT_WITH_DATE', message: `Payment is $0.00 but a payment date (${row.mapped.paymentDate}) is entered.` });
  }
  const paid = typeof row.mapped.paidStatus === 'string' && /^paid$/i.test(row.mapped.paidStatus.trim());
  if (paid && (m.outstanding ?? 0n) > 0n) {
    issues.push({ ...base, code: 'PAID_WITH_OUTSTANDING', message: `Marked "Paid" but shows an outstanding balance of ${fmt(m.outstanding)}.` });
  }
  if (row.billingType === 'EARNED_UPON_RECEIPT' && ((m.remaining ?? 0n) > 0n || (m.outstanding ?? 0n) > 0n)) {
    issues.push({
      ...base,
      code: 'EUR_REMAINDER_REPORTED',
      message: 'Earned-upon-receipt fee shows a remaining/outstanding amount derived from time recorded. Under an EUR arrangement this is neither a refundable retainer nor an amount the client owes; attorney confirmation required.',
      values: { initialRetainer: fmt(m.initialRetainer), runningBill: fmt(m.runningBill ?? m.runningUnbilled), remaining: fmt(m.remaining), outstanding: fmt(m.outstanding) },
    });
  }
  // Internal arithmetic: remaining should be retainer − bill (retainer-style) or bill − paid (invoice-style).
  const ret = m.initialRetainer ?? null;
  const bill = m.runningBill ?? m.consumed ?? null;
  const left = m.remaining ?? null;
  const pay = m.paymentMade ?? null;
  if (left !== null && bill !== null && (ret !== null || pay !== null)) {
    const candidates: Cents[] = [];
    if (ret !== null) candidates.push(ret - bill - (m.discount ?? 0n));
    if (pay !== null) candidates.push(bill - pay - (m.discount ?? 0n));
    if (ret !== null && pay !== null) candidates.push(ret - pay);
    if (!candidates.includes(left)) {
      issues.push({
        ...base,
        code: 'INCONSISTENT_ROW',
        message: `"Left" (${fmt(left)}) is not consistent with the row's retainer (${fmt(ret)}), bill (${fmt(bill)}) and payment (${fmt(pay)}).`,
      });
    }
  }
}

const EXCLUSIVE: Record<string, 'PAID' | 'UNPAID'> = {
  PAID: 'PAID',
  UNPAID_LIST: 'UNPAID',
  FOLLOW_UP_INVOICES: 'UNPAID',
};

function crossRowIssues(rows: TrackerRow[], issues: TrackerIssue[]) {
  const byTabMatter = new Map<string, TrackerRow[]>();
  for (const r of rows) {
    if (!r.matterNumber) continue;
    const k = `${r.tab}|${r.matterNumber}`;
    byTabMatter.set(k, [...(byTabMatter.get(k) ?? []), r]);
  }
  for (const [k, list] of byTabMatter) {
    if (list.length > 1) {
      issues.push({ code: 'DUPLICATE_IN_TAB', tab: list[0]!.tab, matterNumber: list[0]!.matterNumber, ref: list.map((r) => r.ref).join(', '), message: `Matter ${k.split('|')[1]} appears ${list.length} times in this tab.` });
    }
  }
  const byMatter = new Map<string, TrackerRow[]>();
  for (const r of rows) if (r.matterNumber && EXCLUSIVE[r.role]) byMatter.set(r.matterNumber, [...(byMatter.get(r.matterNumber) ?? []), r]);
  for (const [mn, list] of byMatter) {
    const states = new Set(list.map((r) => EXCLUSIVE[r.role]));
    if (states.size > 1) {
      issues.push({ code: 'CONFLICTING_TABS', tab: list.map((r) => r.tab).join(' / '), matterNumber: mn, ref: list.map((r) => r.ref).join(', '), message: `Matter ${mn} is listed as both paid and unpaid.` });
    }
  }
}
