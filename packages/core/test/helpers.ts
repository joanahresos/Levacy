import {
  buildMatterLedger,
  toCents,
  type Allocation,
  type ClassificationDecision,
  type CreditNote,
  type FeeArrangement,
  type Invoice,
  type LedgerOptions,
  type Matter,
  type MatterLedgerInput,
  type Payment,
  type TimeEntry,
  type Adjustment,
} from '../src/index.js';

export const $ = (s: string) => toCents(s);
const src = (recordType: string, recordId: string) => ({ system: 'SAMPLE' as const, recordType, recordId });

export function matter(id = 'm1', number = '01157'): Matter {
  return { id, clientId: 'c1', clientName: 'Sample Client', matterNumber: number, description: 'Sample matter', responsibleAttorney: 'A. Attorney', status: 'OPEN', source: src('matter', id) };
}

export function arrangement(classification: FeeArrangement['classification'], extra: Partial<FeeArrangement> = {}): FeeArrangement {
  return { id: 'fa1', matterId: 'm1', classification, status: 'APPROVED', approvedBy: 'manager', approvedAt: '2026-01-01T00:00:00Z', ...extra };
}

let n = 0;
export function payment(amount: string, extra: Partial<Payment> = {}): Payment {
  const id = extra.id ?? `p${++n}`;
  return { id, source: src('payment', id), matterId: 'm1', clientId: 'c1', date: '2026-09-01', amount: $(amount), account: 'TRUST', kind: 'RECEIPT', ...extra };
}

export function invoice(total: string, extra: Partial<Invoice> = {}): Invoice {
  const id = extra.id ?? `i${++n}`;
  return { id, source: src('bill', id), matterId: 'm1', number: extra.number ?? `INV-${id}`, issuedDate: '2026-09-15', dueDate: '2026-10-15', total: $(total), state: 'AWAITING_PAYMENT', ...extra };
}

export function allocation(amount: string, invoiceId: string, extra: Partial<Allocation> = {}): Allocation {
  const id = extra.id ?? `a${++n}`;
  return { id, source: src('allocation', id), invoiceId, fundingAccount: 'TRUST', amount: $(amount), date: '2026-09-20', authorization: 'RECORDED_IN_CLIO', ...extra };
}

export function time(amount: string, extra: Partial<TimeEntry> = {}): TimeEntry {
  const id = extra.id ?? `t${++n}`;
  return { id, source: src('activity', id), matterId: 'm1', date: '2026-09-10', hours: '1.0', rate: $(amount), amount: $(amount), billable: true, billed: false, ...extra };
}

export function credit(amount: string, extra: Partial<CreditNote> = {}): CreditNote {
  const id = extra.id ?? `cn${++n}`;
  return { id, source: src('credit_memo', id), matterId: 'm1', date: '2026-09-25', amount: $(amount), ...extra };
}

export function ledger(
  parts: Partial<Omit<MatterLedgerInput, 'matter'>> & { matter?: Matter; adjustments?: Adjustment[]; decisions?: ClassificationDecision[] },
  options: LedgerOptions = {},
) {
  return buildMatterLedger(
    {
      matter: parts.matter ?? matter(),
      arrangement: parts.arrangement ?? null,
      payments: parts.payments ?? [],
      allocations: parts.allocations ?? [],
      invoices: parts.invoices ?? [],
      timeEntries: parts.timeEntries ?? [],
      creditNotes: parts.creditNotes ?? [],
      adjustments: parts.adjustments ?? [],
      decisions: parts.decisions ?? [],
    },
    options,
  );
}
