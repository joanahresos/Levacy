import { useEffect, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { usd } from '../lib/format';

const NAV: Array<[string, string, string]> = [
  ['/dashboard', 'Dashboard', 'dashboard:view'],
  ['/matters', 'Matters', 'matters:view'],
  ['/payments', 'Payments', 'matters:view'],
  ['/retainers', 'Retainers', 'matters:view'],
  ['/invoices', 'Invoices', 'matters:view'],
  ['/reconciliation', 'Reconciliation', 'reconciliation:view'],
  ['/reports', 'Reports', 'reports:view'],
  ['/review', 'Review Queue', 'matters:view'],
  ['/settings', 'Settings', 'dashboard:view'],
];

function GlobalSearch() {
  const { can } = useAuth();
  const [q, setQ] = useState('');
  const [res, setRes] = useState<any>(null);
  const nav = useNavigate();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (q.trim().length < 2 || !can('matters:view')) { setRes(null); return; }
    const t = setTimeout(() => api.get(`/api/search?q=${encodeURIComponent(q.trim())}`).then(setRes).catch(() => setRes(null)), 200);
    return () => clearTimeout(t);
  }, [q]);
  useEffect(() => {
    const h = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setRes(null); };
    document.addEventListener('click', h);
    return () => document.removeEventListener('click', h);
  }, []);
  if (!can('matters:view')) return null;
  const go = (path: string) => { setQ(''); setRes(null); nav(path); };
  return (
    <div className="gsearch" ref={box}>
      <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search client, matter # or invoice #" aria-label="Global search" />
      {res && (
        <div className="gsearch-res">
          {res.matters.length === 0 && res.invoices.length === 0 && <div className="none">No matches</div>}
          {res.matters.map((m: any) => (
            <button key={m.id} onClick={() => go(`/matters/${m.id}`)}><strong>{m.matter_number}</strong> {m.client_name}<small>{m.description}</small></button>
          ))}
          {res.invoices.map((i: any) => (
            <button key={i.id} onClick={() => go(`/matters/${i.matter_id}#invoices`)}><strong>Invoice {i.number}</strong> {i.client_name} · {usd(i.total)}<small>Matter {i.matter_number}</small></button>
          ))}
        </div>
      )}
    </div>
  );
}

export function Layout() {
  const { me, can, signOut } = useAuth();
  return (
    <div className="shell">
      <header className="topbar">
        <Link to="/dashboard" className="brand"><span className="logo">L</span><span>Levacy Billing Intelligence</span></Link>
        <GlobalSearch />
        <div className="user">
          <span>{me?.user.name} · <em>{me?.user.role.replace(/_/g, ' ').toLowerCase()}</em></span>
          <button className="link light" onClick={signOut}>Sign out</button>
        </div>
      </header>
      <nav className="mainnav" aria-label="Main">
        {NAV.filter(([, , p]) => can(p)).map(([to, label]) => <NavLink key={to} to={to}>{label}</NavLink>)}
      </nav>
      <main><Outlet /></main>
      <footer className="foot">Confidential — contains client financial information. Clio is the source of truth for recorded transactions; this application never writes to Clio. Times shown in Eastern Time.</footer>
    </div>
  );
}
