/**
 * Clio synchronisation job: historical import, incremental (updated_since) and manual refresh.
 * Read-only. Idempotent: re-running with the same data changes nothing.
 */
import { toCents, toDecimalString } from '@levacy/core';
import type { Config } from '../config.js';
import { SecretBox } from '../crypto.js';
import type { Db } from '../db/pool.js';
import { markDuplicatePayments } from '../repo/data.js';
import {
  finishRun, lookupId, newContext, recordSource, startRun, upsertAllocation, upsertClient, upsertCreditNote, upsertInvoice,
  upsertMatter, upsertPayment, upsertTimeEntry, type IngestContext,
} from '../repo/ingest.js';
import { ClioClient, ClioOAuth, type ClioTokens } from './client.js';
import {
  CLIO_RESOURCES, SYNC_ORDER, accountType, clioUrl, dec, isoDate, lineKind, mapActivity, mapBankTransaction, mapBillState,
  mapMatterStatus, matterNumberFrom, trustBalance, type AccountType, type ClioResource,
} from './mapper.js';

export type SyncKind = 'HISTORICAL' | 'INCREMENTAL' | 'MANUAL' | 'SCHEDULED';

export async function loadTokens(db: Db, box: SecretBox): Promise<ClioTokens | null> {
  const r = await db.query(`SELECT ciphertext FROM integration_credentials WHERE provider = 'CLIO'`);
  if (!r.rows[0]) return null;
  return JSON.parse(box.open(r.rows[0].ciphertext));
}

export async function saveTokens(db: Db, box: SecretBox, tokens: ClioTokens, userId: string | null, label?: string) {
  await db.query(
    `INSERT INTO integration_credentials(provider, ciphertext, account_label, updated_by) VALUES ('CLIO', $1, $2, $3)
     ON CONFLICT (provider) DO UPDATE SET ciphertext = EXCLUDED.ciphertext, account_label = COALESCE(EXCLUDED.account_label, integration_credentials.account_label), updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [box.seal(JSON.stringify(tokens)), label ?? null, userId],
  );
}

export function oauthFor(cfg: Config) {
  const api = new URL(cfg.APP_BASE_URL);
  return new ClioOAuth({ baseUrl: cfg.CLIO_BASE_URL, clientId: cfg.CLIO_CLIENT_ID, clientSecret: cfg.CLIO_CLIENT_SECRET, redirectUri: `${api.origin}${cfg.CLIO_REDIRECT_PATH}` });
}

export function clientFor(cfg: Config, db: Db, box: SecretBox, fetchImpl?: typeof fetch): ClioClient {
  const oauth = oauthFor(cfg);
  let cached: ClioTokens | null = null;
  return new ClioClient({
    baseUrl: cfg.CLIO_BASE_URL,
    fetchImpl,
    getAccessToken: async () => {
      cached ??= await loadTokens(db, box);
      if (!cached) throw new Error('Clio is not connected');
      if (Date.now() >= cached.expires_at) {
        cached = await oauth.refresh(cached.refresh_token);
        await saveTokens(db, box, cached, null);
      }
      return cached.access_token;
    },
  });
}

let running = false;

export interface SyncResult {
  runId: string;
  status: 'SUCCEEDED' | 'FAILED' | 'PARTIAL';
  stats: Record<string, unknown>;
  errors: string[];
}

export async function runClioSync(db: Db, cfg: Config, client: ClioClient, kind: SyncKind, userId: string | null, opts: { createdSince?: string } = {}): Promise<SyncResult> {
  if (running) throw new Error('A Clio sync is already running');
  running = true;
  const lock = await db.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(424242) AS locked');
  if (!lock.rows[0]?.locked) {
    running = false;
    throw new Error('A Clio sync is already running on another instance');
  }
  const runId = await startRun(db, 'CLIO', kind, userId, opts);
  const errors: string[] = [];
  const ctx = newContext(db, runId, 'CLIO');
  const accountTypes = new Map<string, AccountType>();
  const startedAt = new Date().toISOString();
  try {
    // Account types are needed to classify every bank transaction, so always load all bank accounts.
    for await (const page of client.list('bank_accounts', CLIO_RESOURCES.bank_accounts)) {
      for (const a of page) {
        accountTypes.set(String(a.id), accountType(a.type));
        await recordSource(ctx, 'bank_accounts', String(a.id), a, a.updated_at ?? null);
      }
    }
    const pendingTrustWithdrawals: any[] = [];
    for (const resource of SYNC_ORDER) {
      if (resource === 'bank_accounts') continue;
      const cursor = (await db.query(`SELECT updated_since FROM sync_cursors WHERE source = 'CLIO' AND resource = $1`, [resource])).rows[0]?.updated_since;
      const params: Record<string, string> = {};
      if (kind !== 'HISTORICAL' && cursor) params.updated_since = new Date(cursor).toISOString();
      if (kind === 'HISTORICAL' && opts.createdSince) params.created_since = opts.createdSince;
      for await (const page of client.list(resource, CLIO_RESOURCES[resource], params)) {
        for (const rec of page) {
          try {
            await ingestRecord(ctx, cfg, resource, rec, accountTypes, pendingTrustWithdrawals);
          } catch (e) {
            errors.push(`${resource} ${rec?.id}: ${(e as Error).message}`);
            if (resource === 'matters' || rec?.matter?.id) {
              await db.query(`UPDATE matters SET sync_error = $2 WHERE system = 'CLIO' AND source_id = $1`, [String(rec?.matter?.id ?? rec?.id), `${resource} ${rec?.id}: ${(e as Error).message}`.slice(0, 500)]);
            }
          }
        }
      }
      await db.query(
        `INSERT INTO sync_cursors(source, resource, updated_since, last_run_id) VALUES ('CLIO', $1, $2, $3)
         ON CONFLICT (source, resource) DO UPDATE SET updated_since = EXCLUDED.updated_since, last_run_id = EXCLUDED.last_run_id`,
        [resource, startedAt, runId],
      );
    }
    await resolveTrustWithdrawals(ctx, pendingTrustWithdrawals);
    const dups = await markDuplicatePayments(db);
    const status = errors.length ? 'PARTIAL' : 'SUCCEEDED';
    const stats = { ...ctx.stats, duplicatesMarked: dups, errors: errors.length };
    await finishRun(db, runId, status, stats, errors.slice(0, 50).join('\n') || undefined);
    return { runId, status, stats, errors };
  } catch (e) {
    await finishRun(db, runId, 'FAILED', ctx.stats, (e as Error).message);
    return { runId, status: 'FAILED', stats: ctx.stats, errors: [...errors, (e as Error).message] };
  } finally {
    await db.query('SELECT pg_advisory_unlock(424242)');
    running = false;
  }
}

async function ingestRecord(ctx: IngestContext, cfg: Config, resource: ClioResource, r: any, accountTypes: Map<string, AccountType>, pendingTrustWithdrawals: any[]) {
  const id = String(r.id);
  await recordSource(ctx, resource, id, r, r.updated_at ?? null);
  const db = ctx.db;
  switch (resource) {
    case 'contacts':
      await upsertClient(ctx, id, { name: r.name ?? '(unnamed)', email: r.primary_email_address ?? null, clio_url: clioUrl(cfg.CLIO_BASE_URL, 'contacts', id) });
      return;
    case 'matters': {
      let clientId = await lookupId(db, 'clients', 'CLIO', r.client?.id ? String(r.client.id) : null);
      if (!clientId && r.client?.id) clientId = await upsertClient(ctx, String(r.client.id), { name: r.client.name ?? '(unnamed)' });
      await upsertMatter(ctx, id, {
        client_id: clientId,
        matter_number: matterNumberFrom(r.display_number, id),
        description: [String(r.display_number ?? ''), r.description ?? ''].filter(Boolean).join(' — '),
        responsible_attorney: r.responsible_attorney?.name ?? null,
        status: mapMatterStatus(r.status),
        clio_trust_balance: trustBalance(r),
        clio_billing_method: r.billing_method ?? null,
        clio_url: clioUrl(cfg.CLIO_BASE_URL, 'matters', id),
      });
      return;
    }
    case 'bills': {
      const matters = Array.isArray(r.matters) ? r.matters : [];
      if (matters.length !== 1) throw new Error(`bill linked to ${matters.length} matters; import per-matter bills via CSV`);
      const matterId = await lookupId(db, 'matters', 'CLIO', String(matters[0].id));
      if (!matterId) throw new Error('bill references unknown matter');
      const total = dec(r.total);
      const issued = isoDate(r.issued_at);
      if (total === null || !issued) throw new Error('bill missing total or issue date');
      await upsertInvoice(ctx, id, {
        matter_id: matterId, number: String(r.number ?? id), issued_date: issued, due_date: isoDate(r.due_at), total,
        state: mapBillState(r.state, r), voided_date: isoDate(r.voided_at) ?? isoDate(r.deleted_at), clio_balance: dec(r.balance),
        clio_url: clioUrl(cfg.CLIO_BASE_URL, 'bills', id),
      });
      return;
    }
    case 'line_items': {
      const billId = await lookupId(db, 'invoices', 'CLIO', r.bill?.id ? String(r.bill.id) : null);
      if (!billId) return;
      const k = lineKind(r);
      await db.query(`UPDATE invoices SET line_kinds = (SELECT ARRAY(SELECT DISTINCT unnest(COALESCE(line_kinds, '{}') || ARRAY[$2]::text[]))) WHERE id = $1`, [billId, k]);
      return;
    }
    case 'activities': {
      const a = mapActivity(r);
      if (!a.isTime) return;
      if (!a.date || a.hours === null) throw new Error('time entry missing date or has unsupported hours precision');
      const matterId = await lookupId(db, 'matters', 'CLIO', r.matter?.id ? String(r.matter.id) : null);
      if (!matterId) throw new Error('activity references unknown matter');
      await upsertTimeEntry(ctx, id, {
        matter_id: matterId, date: a.date, hours: a.hours!, rate: a.rate, amount: a.amount, billable: a.billable, billed: a.billed,
        invoice_id: await lookupId(db, 'invoices', 'CLIO', r.bill?.id ? String(r.bill.id) : null), timekeeper: a.timekeeper, description: a.description,
      });
      return;
    }
    case 'bank_transactions': {
      const t = mapBankTransaction(r, accountTypes);
      if (!t.amount || !t.date || t.direction === 'UNKNOWN') throw new Error('bank transaction missing amount, date or direction');
      const matterId = await lookupId(db, 'matters', 'CLIO', r.matter?.id ? String(r.matter.id) : null);
      const clientId = await lookupId(db, 'clients', 'CLIO', r.client?.id ? String(r.client.id) : null);
      if (t.direction === 'OUT') {
        if (t.account === 'TRUST') ((ctx as any).trustWithdrawalIds ??= new Set<string>()).add(id);
        // Trust withdrawals that fund bill payments are internal transfers (recorded via allocations), not refunds.
        if (t.isTransfer) return;
        pendingTrustWithdrawals.push({ id, t, matterId, clientId });
        return;
      }
      if (t.isTransfer && t.account === 'OPERATING') return; // transfer-in from trust for an earned fee; not a client receipt
      await upsertPayment(ctx, id, { matter_id: matterId, client_id: clientId, date: t.date, amount: t.amount, account: t.account, kind: 'RECEIPT', reference: t.reference, method: r.source ?? null });
      return;
    }
    case 'credit_memos': {
      const amount = dec(r.amount);
      const date = isoDate(r.date);
      if (!amount || !date) throw new Error('credit memo missing amount or date');
      // Credit memos are client-level in Clio. The memo version is stored in source_records (above); a credit
      // note is created per bill allocation, which supplies the matter. Unallocated memos are not assumed
      // to belong to any matter. A voided memo voids its existing credit notes.
      if (r.voided_at) await db.query(`UPDATE credit_notes SET voided = TRUE, updated_at = now() WHERE system = 'CLIO' AND source_id LIKE $1`, [`${id}:%`]);
      return;
    }
    case 'allocations': {
      const invoiceId = await lookupId(db, 'invoices', 'CLIO', r.bill?.id ? String(r.bill.id) : null);
      const amount = dec(r.amount);
      const date = isoDate(r.date);
      if (!invoiceId || !amount || !date) throw new Error('allocation missing bill, amount or date');
      const parentType = String(r.parent?.type ?? '').toLowerCase();
      const parentId = r.parent?.id ? String(r.parent.id) : null;
      if (parentType.includes('credit')) {
        if (!parentId) throw new Error('credit allocation has no parent credit memo');
        // The memo may have been synchronised in an earlier run: read its latest stored version.
        const memo = (await db.query(`SELECT payload FROM source_records WHERE system = 'CLIO' AND record_type = 'credit_memos' AND record_id = $1 ORDER BY received_at DESC, id DESC LIMIT 1`, [parentId])).rows[0]?.payload;
        if (!memo) throw new Error(`credit memo ${parentId} has not been synchronised`);
        const memoAmount = dec(memo.amount);
        const memoDate = isoDate(memo.date);
        if (!memoAmount || !memoDate) throw new Error(`credit memo ${parentId} missing amount or date`);
        const matterId = (await db.query('SELECT matter_id FROM invoices WHERE id = $1', [invoiceId])).rows[0].matter_id;
        // A memo applied to a bill becomes a credit note for the applied amount on that bill.
        await upsertCreditNote(ctx, `${parentId}:${id}`, { matter_id: matterId, invoice_id: invoiceId, date, amount, reason: memo.description ?? null, voided: !!memo.voided_at || !!r.voided_at });
        return;
      }
      const paymentRow = parentId ? (await db.query(`SELECT id, account FROM payments WHERE system = 'CLIO' AND source_id = $1`, [parentId])).rows[0] : undefined;
      // Funding account: a trust-funded allocation is a trust application. If the parent is a trust withdrawal
      // (not imported as a receipt) or the payment is in trust, treat as TRUST; otherwise OPERATING.
      const trustParent = parentId ? (ctx as any).trustWithdrawalIds?.has(parentId) : false;
      const funding = paymentRow?.account === 'TRUST' || trustParent ? 'TRUST' : 'OPERATING';
      await upsertAllocation(ctx, id, {
        invoice_id: invoiceId,
        payment_id: funding === 'OPERATING' ? paymentRow?.id ?? null : null,
        funding_account: funding,
        amount, date, authorization_status: 'RECORDED_IN_CLIO', voided: !!r.voided_at, voided_date: isoDate(r.voided_at),
      });
      return;
    }
  }
}

/**
 * Trust withdrawals not marked as transfers: if a trust-funded allocation of the same amount exists on
 * the matter within 3 days, it is the internal transfer for that application. Otherwise it is
 * recorded as a refund (and appears in the classification review queue).
 */
async function resolveTrustWithdrawals(ctx: IngestContext, list: any[]) {
  for (const w of list) {
    const match = await ctx.db.query(
      `SELECT a.id FROM allocations a JOIN invoices i ON i.id = a.invoice_id
        WHERE a.funding_account = 'TRUST' AND i.matter_id = $1 AND a.amount = $2 AND abs(a.date - $3::date) <= 3 LIMIT 1`,
      [w.matterId, w.t.amount, w.t.date],
    );
    if (match.rows[0]) continue;
    await upsertPayment(ctx, w.id, {
      matter_id: w.matterId, client_id: w.clientId, date: w.t.date, amount: toDecimalString(toCents(w.t.amount)), account: w.t.account, kind: 'REFUND',
      reference: w.t.reference, description: 'Withdrawal recorded in Clio without a matching bill application — confirm refund',
    });
  }
}
