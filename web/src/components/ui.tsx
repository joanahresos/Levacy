import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { cents, date, label, usd } from '../lib/format';

const BADGE: Record<string, string> = {
  Reconciled: 'ok', Paid: 'ok', VERIFIED: 'ok', AUTO: 'ok', APPROVED: 'info', CORRECTED: 'info', 'Auto-classified': 'ok',
  Unpaid: 'warn', 'Partially Paid': 'warn', UNPAID: 'warn', PARTIALLY_PAID: 'warn', UNDER_REVIEW: 'warn', Draft: 'muted', NO_INVOICES: 'muted',
  'Review Required': 'alert', NEEDS_REVIEW: 'alert', DETECTED: 'alert', 'Sync Error': 'error', HIGH: 'error', MEDIUM: 'warn', LOW: 'muted', INFO: 'muted',
  Void: 'muted', Overpaid: 'alert', DUPLICATE: 'muted', PROVISIONAL: 'alert', RECONCILED: 'ok', PAID: 'ok',
};
export function Badge({ value, text }: { value: string | null | undefined; text?: string }) {
  if (!value) return <span className="badge muted">—</span>;
  const display = text ?? (BADGE[value] && /^[A-Z_]+$/.test(value) ? label(value) : value);
  return <span className={`badge ${BADGE[value] ?? 'muted'}`}>{display === 'Needs review' ? 'Review Required' : display}</span>;
}

export function Money({ v, strong, signed }: { v: string | null | undefined; strong?: boolean; signed?: boolean }) {
  const c = cents(v);
  const cls = `money${c < 0n ? ' neg' : ''}${strong ? ' strong' : ''}`;
  return <span className={cls}>{signed && c > 0n ? '+' : ''}{usd(v)}</span>;
}

export function Card({ title, children, actions, className }: { title?: ReactNode; children: ReactNode; actions?: ReactNode; className?: string }) {
  return (
    <section className={`card ${className ?? ''}`}>
      {(title || actions) && <header className="card-h"><h2>{title}</h2><div className="actions">{actions}</div></header>}
      <div className="card-b">{children}</div>
    </section>
  );
}

export function Page({ title, subtitle, children, actions }: { title: string; subtitle?: ReactNode; children: ReactNode; actions?: ReactNode }) {
  return (
    <div className="page">
      <div className="page-h">
        <div><h1>{title}</h1>{subtitle && <p className="sub">{subtitle}</p>}</div>
        <div className="actions">{actions}</div>
      </div>
      {children}
    </div>
  );
}

export const Loading = () => <div className="loading">Loading…</div>;
export const ErrorBox = ({ error }: { error: string | null }) => (error ? <div className="error-box" role="alert">{error}</div> : null);

export function ProvisionalBanner({ show, detail }: { show: boolean; detail?: ReactNode }) {
  if (!show) return null;
  return (
    <div className="provisional" role="status">
      <strong>PROVISIONAL — not final.</strong> Figures are calculated from recorded transactions, but unresolved review items or discrepancies exist in this scope. {detail}
    </div>
  );
}

export type Col<T> = {
  key: string;
  label: string;
  type?: 'money' | 'date' | 'text' | 'number';
  render?: (row: T) => ReactNode;
  value?: (row: T) => string | number | bigint | null | undefined;
  align?: 'right';
  width?: string;
};

export function DataTable<T extends Record<string, any>>({ rows, columns, searchKeys, rowKey, initialSort, empty, filters, pageSize = 50, onRowClick, rowClass }: {
  rows: T[]; columns: Col<T>[]; searchKeys?: (keyof T | ((r: T) => string))[]; rowKey: (r: T) => string; initialSort?: { key: string; dir: 1 | -1 };
  empty?: string; filters?: ReactNode; pageSize?: number; onRowClick?: (r: T) => void; rowClass?: (r: T) => string | undefined;
}) {
  const [q, setQ] = useState('');
  const [sort, setSort] = useState(initialSort ?? null);
  const [page, setPage] = useState(0);
  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    let out = rows;
    if (needle) {
      out = rows.filter((r) => (searchKeys ?? (Object.keys(r) as (keyof T)[])).some((k) => String(typeof k === 'function' ? k(r) : r[k] ?? '').toLowerCase().includes(needle)));
    }
    if (sort) {
      const col = columns.find((c) => c.key === sort.key);
      const val = (r: T) => (col?.value ? col.value(r) : r[sort.key]);
      out = [...out].sort((a, b) => {
        let va: any = val(a), vb: any = val(b);
        if (col?.type === 'money') { va = cents(va); vb = cents(vb); }
        if (va === vb) return 0;
        if (va === null || va === undefined || va === '') return 1;
        if (vb === null || vb === undefined || vb === '') return -1;
        return (va < vb ? -1 : 1) * sort.dir;
      });
    }
    return out;
  }, [rows, q, sort, columns, searchKeys]);
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const shown = filtered.slice(page * pageSize, page * pageSize + pageSize);
  return (
    <div className="table-wrap">
      <div className="table-tools">
        <input className="search" type="search" placeholder="Search…" value={q} onChange={(e) => { setQ(e.target.value); setPage(0); }} aria-label="Search table" />
        {filters}
        <span className="count">{filtered.length} row{filtered.length === 1 ? '' : 's'}</span>
      </div>
      <div className="table-scroll">
        <table className="data">
          <thead>
            <tr>
              {columns.map((c) => (
                <th key={c.key} style={{ width: c.width }} className={c.type === 'money' || c.type === 'number' || c.align === 'right' ? 'r' : ''}
                  onClick={() => setSort((s) => (s?.key === c.key ? { key: c.key, dir: (s.dir * -1) as 1 | -1 } : { key: c.key, dir: 1 }))} aria-sort={sort?.key === c.key ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}>
                  {c.label}{sort?.key === c.key ? (sort.dir === 1 ? ' ▲' : ' ▼') : ''}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 && <tr><td colSpan={columns.length} className="empty">{empty ?? 'No records.'}</td></tr>}
            {shown.map((r) => (
              <tr key={rowKey(r)} onClick={onRowClick ? () => onRowClick(r) : undefined} className={`${onRowClick ? 'click' : ''} ${rowClass?.(r) ?? ''}`}>
                {columns.map((c) => (
                  <td key={c.key} className={c.type === 'money' || c.type === 'number' || c.align === 'right' ? 'r' : ''}>
                    {c.render ? c.render(r) : c.type === 'money' ? <Money v={r[c.key]} /> : c.type === 'date' ? date(r[c.key]) : String(r[c.key] ?? '—')}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {pages > 1 && (
        <div className="pager">
          <button disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button>
          <span>Page {page + 1} of {pages}</span>
          <button disabled={page >= pages - 1} onClick={() => setPage(page + 1)}>Next</button>
        </div>
      )}
    </div>
  );
}

export function Modal({ title, onClose, children, footer }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode }) {
  return (
    <div className="modal-bg" onClick={onClose} role="dialog" aria-modal="true" aria-label={title}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <header><h3>{title}</h3><button className="link" onClick={onClose} aria-label="Close">✕</button></header>
        <div className="modal-b">{children}</div>
        {footer && <footer>{footer}</footer>}
      </div>
    </div>
  );
}

export function SourceLinks({ sources }: { sources: Array<{ system: string; recordType: string; recordId: string; url?: string }> }) {
  return (
    <span className="sources">
      {sources.map((s, i) => (
        s.url ? <a key={i} href={s.url} target="_blank" rel="noreferrer noopener" title={`${s.system} ${s.recordType} ${s.recordId}`}>{s.system} {s.recordType} ↗</a>
          : <span key={i} className="src" title={s.recordId}>{s.system} {s.recordType} {s.recordId.length > 14 ? s.recordId.slice(0, 8) + '…' : s.recordId}</span>
      ))}
    </span>
  );
}

export const MatterLink = ({ id, number }: { id: string | null; number: string | null }) => (id ? <Link to={`/matters/${id}`}>{number}</Link> : <span>{number ?? '—'}</span>);

export function Kv({ items }: { items: Array<[ReactNode, ReactNode]> }) {
  return <dl className="kv">{items.map(([k, v], i) => <div key={i}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>;
}
