/**
 * Clio API v4 → normalised record mapping. Isolated here so field names can be
 * verified/adjusted against the firm's Clio account without touching the engine.
 *
 * Principle: never invent missing data. If Clio does not supply a value the
 * mapped field is null / UNKNOWN, which routes the record to manual review.
 */
import { formatHours, hoursToHundredths, toCents, toDecimalString } from '@levacy/core';

export const CLIO_RESOURCES = {
  contacts: 'id,name,type,primary_email_address,updated_at',
  matters: 'id,display_number,description,status,client{id,name},responsible_attorney{id,name},billing_method,account_balances{id,balance,type},updated_at',
  bank_accounts: 'id,name,type,currency,updated_at',
  bills: 'id,number,issued_at,due_at,total,balance,state,type,matters{id},client{id},updated_at,deleted_at,voided_at',
  line_items: 'id,bill{id},matter{id},kind,type,total,updated_at',
  activities: 'id,type,date,quantity_in_hours,price,total,non_billable,billed,bill{id},matter{id},user{name},note,updated_at',
  bank_transactions: 'id,type,transaction_type,date,amount,funds_in,funds_out,bank_account{id,type},matter{id},client{id},description,source,confirmation,updated_at',
  credit_memos: 'id,date,amount,description,voided_at,contact{id},updated_at',
  allocations: 'id,date,amount,voided_at,bill{id},matter{id},contact{id},parent{id,type},updated_at',
} as const;
export type ClioResource = keyof typeof CLIO_RESOURCES;

/** Sync order matters: referenced records first. */
export const SYNC_ORDER: ClioResource[] = ['contacts', 'matters', 'bank_accounts', 'bills', 'line_items', 'activities', 'bank_transactions', 'credit_memos', 'allocations'];

const isoDate = (v: unknown): string | null => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
const dec = (v: unknown): string | null => {
  if (v === null || v === undefined || v === '') return null;
  try {
    return toDecimalString(toCents(typeof v === 'number' ? v : String(v)));
  } catch {
    return null;
  }
};

export function clioUrl(base: string, kind: 'matters' | 'bills' | 'contacts', id: string | number): string {
  const path = { matters: 'matters', bills: 'bills', contacts: 'contacts' }[kind];
  return `${base}/nc/#/${path}/${id}`;
}

export function mapMatterStatus(s: unknown): 'OPEN' | 'PENDING' | 'CLOSED' {
  const v = String(s ?? '').toLowerCase();
  if (v === 'closed') return 'CLOSED';
  if (v === 'pending') return 'PENDING';
  return 'OPEN';
}

export function mapBillState(s: unknown, rec: { voided_at?: unknown; deleted_at?: unknown }): string {
  if (rec.deleted_at) return 'DELETED';
  if (rec.voided_at) return 'VOID';
  const v = String(s ?? '').toLowerCase();
  switch (v) {
    case 'draft': return 'DRAFT';
    case 'awaiting_approval': return 'AWAITING_APPROVAL';
    case 'awaiting_payment': return 'AWAITING_PAYMENT';
    case 'paid': return 'PAID';
    case 'void': return 'VOID';
    case 'deleted': return 'DELETED';
    default: return 'AWAITING_APPROVAL'; // unknown state: not treated as an issued charge
  }
}

export function trustBalance(matter: any): string | null {
  const bals = Array.isArray(matter?.account_balances) ? matter.account_balances : null;
  if (!bals) return null;
  const trust = bals.filter((b: any) => String(b?.type ?? '').toLowerCase().includes('trust'));
  if (!trust.length) return '0.00';
  let total = 0n;
  for (const b of trust) {
    const d = dec(b.balance);
    if (d === null) return null;
    total += toCents(d);
  }
  return toDecimalString(total);
}

export type AccountType = 'TRUST' | 'OPERATING' | 'UNKNOWN';
export function accountType(t: unknown): AccountType {
  const v = String(t ?? '').toLowerCase();
  if (v.includes('trust') || v.includes('iolta')) return 'TRUST';
  if (v.includes('operating')) return 'OPERATING';
  return 'UNKNOWN';
}

export interface MappedBankTxn {
  direction: 'IN' | 'OUT' | 'UNKNOWN';
  amount: string | null;
  account: AccountType;
  date: string | null;
  isTransfer: boolean;
  reference: string | null;
}

/** Interpret a Clio bank transaction as money in/out of a trust or operating account. */
export function mapBankTransaction(t: any, accountTypes: Map<string, AccountType>): MappedBankTxn {
  const account = t?.bank_account?.type ? accountType(t.bank_account.type) : accountTypes.get(String(t?.bank_account?.id)) ?? 'UNKNOWN';
  const fin = dec(t?.funds_in);
  const fout = dec(t?.funds_out);
  let direction: MappedBankTxn['direction'] = 'UNKNOWN';
  let amount: string | null = null;
  if (fin && toCents(fin) > 0n) { direction = 'IN'; amount = fin; }
  else if (fout && toCents(fout) > 0n) { direction = 'OUT'; amount = fout; }
  else {
    const a = dec(t?.amount);
    if (a) {
      const c = toCents(a);
      direction = c > 0n ? 'IN' : c < 0n ? 'OUT' : 'UNKNOWN';
      amount = toDecimalString(c < 0n ? -c : c);
    }
  }
  const kind = `${t?.type ?? ''} ${t?.transaction_type ?? ''} ${t?.source ?? ''}`.toLowerCase();
  return {
    direction,
    amount,
    account,
    date: isoDate(t?.date),
    isTransfer: /transfer|bill payment|payment to bill/.test(kind),
    reference: [t?.description, t?.confirmation].filter(Boolean).join(' · ') || null,
  };
}

export function mapActivity(a: any) {
  const raw = a?.quantity_in_hours != null ? String(a.quantity_in_hours) : null;
  let hours: string | null = null;
  try { hours = raw === null ? null : formatHours(hoursToHundredths(raw)); } catch { hours = null; }
  return {
    isTime: String(a?.type ?? '').toLowerCase().includes('time'),
    date: isoDate(a?.date),
    /** null when Clio's quantity has more precision than hundredths or is missing — never guessed. */
    hours,
    rate: dec(a?.price) ?? '0.00',
    amount: dec(a?.total) ?? '0.00',
    billable: a?.non_billable !== true,
    billed: a?.billed === true,
    timekeeper: a?.user?.name ?? null,
    description: typeof a?.note === 'string' ? a.note.slice(0, 500) : null,
  };
}

export function lineKind(li: any): 'TIME' | 'FLAT_FEE' | 'EXPENSE' | 'OTHER' {
  const v = `${li?.kind ?? ''} ${li?.type ?? ''}`.toLowerCase();
  if (v.includes('expense')) return 'EXPENSE';
  if (v.includes('flat')) return 'FLAT_FEE';
  if (v.includes('service') || v.includes('activity') || v.includes('time')) return 'TIME';
  return 'OTHER';
}

export { isoDate, dec };

/**
 * Clio display numbers look like "01157-Surname" (number, hyphen, name). Use the leading number only
 * when followed by a hyphen and a letter; otherwise keep the whole display number (e.g. "2026-0012").
 */
export function matterNumberFrom(display: unknown, id: string): string {
  const d = String(display ?? '').trim();
  if (!d) return id;
  const m = /^(\d{3,})\s*-\s*[A-Za-z]/.exec(d);
  return m ? m[1]! : d.split(/\s+/)[0]!;
}
