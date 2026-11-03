/**
 * Duplicate payment detection.
 *
 * Layer 1 (idempotency) is enforced at import time: a record with the same
 * (source system, record type, record ID) is never inserted twice.
 *
 * Layer 2 (this module) detects the same real-world payment arriving under
 * different IDs — e.g. a CSV export row for a payment already synchronised from
 * the Clio API. Clio is the primary source of truth, so when a non-Clio record
 * matches a Clio record it is marked as the duplicate. Two Clio records with the
 * same fingerprint are only flagged (they may be two genuine payments).
 */
import type { Payment } from './types.js';

export function paymentFingerprint(p: Payment): string {
  const ref = (p.reference ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return [p.matterId ?? '-', p.date, p.amount.toString(), p.account, p.kind, ref].join('|');
}

/** Looser fingerprint ignoring reference/account (different exports format these differently). */
function looseFingerprint(p: Payment): string {
  return [p.matterId ?? '-', p.date, p.amount.toString(), p.kind].join('|');
}

export interface DuplicateFindings {
  /** paymentId → id of the record it duplicates (to be excluded from balances). */
  duplicates: Map<string, string>;
  /** Pairs that look alike but cannot be resolved automatically (flag for review). */
  possible: Array<{ a: string; b: string; reason: string }>;
}

/** Precedence: Clio (and SAMPLE, which stands in for Clio in the prototype) over CSV, CSV over tracker/manual. */
const rank = (p: Payment) => (p.source.system === 'CLIO' || p.source.system === 'SAMPLE' ? 0 : p.source.system === 'CSV_IMPORT' ? 1 : 2);

export function detectDuplicatePayments(payments: Payment[]): DuplicateFindings {
  const duplicates = new Map<string, string>();
  const possible: DuplicateFindings['possible'] = [];
  const groups = new Map<string, Payment[]>();
  for (const p of payments) {
    if (p.duplicateOfId) continue;
    const k = looseFingerprint(p);
    const g = groups.get(k) ?? [];
    g.push(p);
    groups.set(k, g);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) => rank(a) - rank(b) || (a.id < b.id ? -1 : 1));
    const primary = sorted[0]!;
    for (const other of sorted.slice(1)) {
      if (rank(other) > rank(primary)) {
        // Cross-source copy of the same payment: the lower-precedence copy is a duplicate.
        duplicates.set(other.id, primary.id);
      } else {
        possible.push({
          a: primary.id,
          b: other.id,
          reason: paymentFingerprint(primary) === paymentFingerprint(other)
            ? 'Identical matter, date, amount, account and reference recorded under different IDs.'
            : 'Same matter, date and amount recorded under different IDs.',
        });
      }
    }
  }
  return { duplicates, possible };
}
