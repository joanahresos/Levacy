import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Badge, Card, DataTable, ErrorBox, Kv, Loading, Page } from '../components/ui';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useApi } from '../lib/hooks';
import { label, ts } from '../lib/format';

const TABS: Array<[string, string, string | null]> = [
  ['account', 'My account', null], ['clio', 'Clio & sync', 'sync:run'], ['imports', 'Imports', 'tracker:import'], ['tracker', 'Tracker mapping', 'reconciliation:view'],
  ['policy', 'Ledger policy', 'settings:manage'], ['users', 'Users & roles', 'users:manage'], ['audit', 'Audit log', 'audit:view'],
];

export function Settings() {
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') ?? 'account';
  return (
    <Page title="Settings">
      <div className="tabs">{TABS.filter(([, , p]) => !p || can(p)).map(([k, l]) => <button key={k} className={tab === k ? 'on' : ''} onClick={() => setParams({ tab: k })}>{l}</button>)}</div>
      {tab === 'account' && <Account />}
      {tab === 'clio' && <Clio />}
      {tab === 'imports' && <Imports />}
      {tab === 'tracker' && <Tracker />}
      {tab === 'policy' && <Policy />}
      {tab === 'users' && <Users />}
      {tab === 'audit' && <Audit />}
    </Page>
  );
}

function Account() {
  const { me, refresh } = useAuth();
  const [cur, setCur] = useState('');
  const [next, setNext] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Card title="My account">
      {me?.user.mustChangePassword && <div className="notice">You must change your temporary password before continuing.</div>}
      <Kv items={[['Name', me?.user.name], ['Email', me?.user.email], ['Role', label(me?.user.role)], ...(me?.user.attorneyName ? [['Attorney scope', me.user.attorneyName] as [string, string]] : [])]} />
      <h3>Change password</h3>
      <div className="form-narrow">
        <label>Current password<input type="password" value={cur} onChange={(e) => setCur(e.target.value)} autoComplete="current-password" /></label>
        <label>New password (12+ characters, upper, lower, digit)<input type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" /></label>
        <button className="primary" onClick={() => api.post('/api/auth/change-password', { current: cur, next }).then(() => { setMsg('Password changed. Other sessions were signed out.'); setErr(null); setCur(''); setNext(''); refresh(); }).catch((e) => setErr(e.message))}>Change password</button>
      </div>
      {msg && <div className="notice">{msg}</div>}
      <ErrorBox error={err} />
    </Card>
  );
}

function Clio() {
  const { data, error, reload } = useApi('/api/integrations/clio');
  const { can } = useAuth();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [since, setSince] = useState('');
  const sync = (kind: string) => { setBusy(true); setMsg(null); api.post('/api/sync/clio', { kind, ...(kind === 'HISTORICAL' && since ? { createdSince: since } : {}) }).then((r) => setMsg(`Sync ${r.status.toLowerCase()}. ${r.errors.length} record error(s).`)).catch((e) => setMsg(e.message)).finally(() => { setBusy(false); reload(); }); };
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Loading />;
  return (
    <>
      <Card title="Clio Manage connection (read-only)">
        <Kv items={[
          ['Status', data.connected ? <Badge value="Reconciled" text={`Connected${data.account ? ` as ${data.account}` : ''}`} /> : <Badge value="Sync Error" text="Not connected" />],
          ['Connected', ts(data.connectedAt)], ['Clio region', data.baseUrl], ['OAuth app configured', data.configured ? 'Yes' : 'No — set CLIO_CLIENT_ID / CLIO_CLIENT_SECRET'],
          ['Scheduled sync', data.scheduleMinutes ? `Every ${data.scheduleMinutes} minutes` : 'Off (SYNC_SCHEDULE_MINUTES=0)'],
          ['Write-back to Clio', <Badge value="Void" text="Disabled — not implemented" />], ['Resources', data.resources.join(', ')],
        ]} />
        <div className="btn-row">
          {can('integrations:manage') && data.configured && <a className="primary" href="/api/integrations/clio/connect">{data.connected ? 'Reconnect' : 'Connect to Clio'}</a>}
          {can('integrations:manage') && data.connected && <button className="btn" onClick={() => api.post('/api/integrations/clio/disconnect').then(reload)}>Disconnect</button>}
        </div>
      </Card>
      <Card title="Synchronisation">
        <p className="fine">Incremental sync uses each resource's last successful cursor (updated_since). Historical import re-reads everything (optionally created since a date). Both are idempotent and never modify Clio.</p>
        <div className="btn-row">
          <button className="primary" disabled={busy || !data.connected} onClick={() => sync('INCREMENTAL')}>Manual refresh (incremental)</button>
          <label className="inline">Created since<input type="date" value={since} onChange={(e) => setSince(e.target.value)} /></label>
          <button className="btn" disabled={busy || !data.connected} onClick={() => sync('HISTORICAL')}>Historical import</button>
        </div>
        {msg && <div className="notice">{msg}</div>}
        <DataTable rows={data.runs} rowKey={(r: any) => r.id} initialSort={{ key: 'started_at', dir: -1 }} columns={[
          { key: 'started_at', label: 'Started', render: (r: any) => ts(r.started_at) }, { key: 'source', label: 'Source' }, { key: 'kind', label: 'Kind' },
          { key: 'status', label: 'Status', render: (r: any) => <Badge value={r.status === 'SUCCEEDED' ? 'Reconciled' : r.status === 'FAILED' ? 'Sync Error' : 'UNDER_REVIEW'} text={r.status} /> },
          { key: 'stats', label: 'Records', render: (r: any) => <span className="small">{Object.entries(r.stats ?? {}).filter(([, v]) => typeof v === 'object').map(([k, v]: any) => `${k}: +${v.inserted} ~${v.updated}`).join(' · ')}</span> },
          { key: 'error', label: 'Errors', render: (r: any) => <span className="small neg">{r.error?.split('\n')[0]}</span> },
        ]} />
      </Card>
    </>
  );
}

function Imports() {
  const tpl = useApi('/api/imports/csv/templates');
  const [type, setType] = useState('payments');
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<any>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [tfile, setTfile] = useState<File | null>(null);
  const run = (p: Promise<any>, ok: (r: any) => string) => { setErr(null); setMsg(null); p.then((r) => setMsg(ok(r))).catch((e) => setErr(e.message)); };
  return (
    <>
      <Card title="Legacy Bill Tracker import (comparison & audit only)">
        <p className="fine">Download the Google Sheet as Microsoft Excel (.xlsx) and upload it here, or use the Sheets API connector if configured. The Google Sheet is never modified. Spreadsheet balances are stored as reported values for comparison and are never treated as verified financial truth.</p>
        <div className="btn-row">
          <input type="file" accept=".xlsx" onChange={(e) => setTfile(e.target.files?.[0] ?? null)} />
          <button className="primary" disabled={!tfile} onClick={() => run(api.upload('/api/imports/tracker/xlsx', tfile!), (r) => `Imported ${r.rows} rows from ${r.tabs} tabs; ${r.issues} data-quality issues. Reconciliation re-run.`)}>Upload tracker</button>
          <button className="btn" onClick={() => run(api.post('/api/imports/tracker/google', {}), (r) => `Imported ${r.rows} rows from Google Sheets; ${r.issues} issues.`)}>Import via Google Sheets API</button>
        </div>
      </Card>
      <Card title="Controlled CSV import (fields not exposed by the Clio API)">
        <p className="fine">Rows with a <code>clio_id</code> are keyed to that Clio record and never duplicate synchronised data. A file with any invalid row is rejected in full. Always preview first.</p>
        <div className="btn-row">
          <label className="inline">Record type<select value={type} onChange={(e) => { setType(e.target.value); setPreview(null); }}>{Object.keys(tpl.data?.types ?? {}).map((t) => <option key={t}>{t}</option>)}</select></label>
          <input type="file" accept=".csv" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setPreview(null); }} />
          <button className="btn" disabled={!file} onClick={() => api.upload(`/api/imports/csv/${type}/preview`, file!).then(setPreview).catch((e) => setErr(e.message))}>Preview</button>
          <button className="primary" disabled={!preview || preview.errors.length > 0} onClick={() => run(api.upload(`/api/imports/csv/${type}/commit`, file!), (r) => `Imported ${r.rows} rows (${r.duplicatesMarked} duplicates flagged).`)}>Commit import</button>
        </div>
        {tpl.data && <p className="small">Required columns: <code>{tpl.data.types[type].required.join(', ')}</code>. Optional: <code>{tpl.data.types[type].optional.join(', ')}</code>. Dates MM/DD/YYYY.</p>}
        {preview && (
          <div className={preview.errors.length ? 'error-box' : 'notice'}>
            {preview.rows} rows. {preview.errors.length ? `${preview.errors.length} error(s):` : 'No errors — ready to commit.'}
            <ul>{preview.errors.slice(0, 20).map((e: any, i: number) => <li key={i}>Row {e.row}: {e.error}</li>)}</ul>
          </div>
        )}
      </Card>
      {msg && <div className="notice">{msg}</div>}
      <ErrorBox error={err} />
    </>
  );
}

function Tracker() {
  const { data, error } = useApi('/api/tracker');
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Loading />;
  const active = data.imports.find((i: any) => i.active);
  return (
    <>
      <Card title="Tracker imports">
        {data.imports.length === 0 ? <p className="muted">No tracker imported yet.</p> : (
          <table className="data compact"><thead><tr><th>Imported</th><th>Source</th><th>By</th><th>Status</th></tr></thead><tbody>
            {data.imports.map((i: any) => <tr key={i.id}><td>{ts(i.imported_at)}</td><td>{i.source_name}</td><td>{i.imported_by_email}</td><td>{i.active ? <Badge value="Reconciled" text="Active (compared)" /> : 'Superseded'}</td></tr>)}
          </tbody></table>
        )}
      </Card>
      {active && (
        <Card title="Tabs in the active import">
          <table className="data compact"><thead><tr><th>Tab</th><th>Role</th><th>Rows</th><th>Compared</th><th>Treatment</th></tr></thead><tbody>
            {active.tabs.map((t: any) => <tr key={t.name}><td>{t.name}</td><td>{label(t.role)}</td><td className="r">{t.dataRows}</td><td>{t.compare ? 'Yes' : 'No'}</td><td className="small">{t.treatment}</td></tr>)}
          </tbody></table>
        </Card>
      )}
      <Card title={`Data-quality findings (${data.issues.length})`}>
        <DataTable rows={data.issues} rowKey={(r: any) => `${r.code}-${r.ref}-${r.tab}-${r.message}`} columns={[
          { key: 'code', label: 'Finding', render: (r: any) => label(r.code) }, { key: 'tab', label: 'Tab' }, { key: 'ref', label: 'Cell/row' }, { key: 'matter_number', label: 'Matter' }, { key: 'message', label: 'Detail' },
        ]} />
      </Card>
      <Card title="Column → database mapping">
        <table className="data compact"><thead><tr><th>Tracker field</th><th>Stored in</th><th>How it is used</th></tr></thead><tbody>
          {Object.entries(data.mapping.fields).map(([k, v]: any) => <tr key={k}><td>{k}</td><td><code>{v.column}</code></td><td className="small">{v.use}</td></tr>)}
        </tbody></table>
      </Card>
    </>
  );
}

function Policy() {
  const { data, reload } = useApi('/api/settings');
  const [err, setErr] = useState<string | null>(null);
  const [rates, setRates] = useState('');
  if (!data) return <Loading />;
  const policy = data.settings['ledger.trustApplicationPolicy'] ?? data.defaults['ledger.trustApplicationPolicy'];
  const save = (body: object) => api.put('/api/settings', body).then(reload).catch((e) => setErr(e.message));
  return (
    <>
      <Card title="Trust application authorisation">
        <p className="fine">Determines when a trust-to-invoice application recorded in Clio affects balances. Applications proposed by this application never affect balances.</p>
        {[['CLIO_RECORD_IS_AUTHORIZATION', 'A trust application recorded in Clio is treated as authorised (Clio requires an authorised user to execute it).'], ['REQUIRE_APP_APPROVAL', 'Each trust application recorded in Clio must also be approved here by a billing manager before it posts.']].map(([v, d]) => (
          <label key={v} className="radio"><input type="radio" checked={policy === v} onChange={() => save({ 'ledger.trustApplicationPolicy': v })} /> <strong>{label(v)}</strong><br /><small>{d}</small></label>
        ))}
      </Card>
      <Card title="Profitability cost rates">
        <p className="fine">Timekeeper cost per hour, used only by the Matter Profitability report. JSON object, e.g. {'{"Sample Timekeeper": "120.00"}'}.</p>
        <textarea rows={4} defaultValue={JSON.stringify(data.settings['profitability.costRates'] ?? {}, null, 2)} onChange={(e) => setRates(e.target.value)} />
        <button className="btn" onClick={() => { try { save({ 'profitability.costRates': JSON.parse(rates || '{}') }); } catch { setErr('Invalid JSON'); } }}>Save cost rates</button>
      </Card>
      <Card title="Clio write-back"><p>{data.clioWriteBack}</p></Card>
      <ErrorBox error={err} />
    </>
  );
}

function Users() {
  const { data, reload } = useApi('/api/users');
  const [f, setF] = useState({ email: '', name: '', role: 'BILLING_STAFF', attorneyName: '', temporaryPassword: '' });
  const [err, setErr] = useState<string | null>(null);
  if (!data) return <Loading />;
  return (
    <>
      <Card title="Users">
        <DataTable rows={data.users} rowKey={(r: any) => r.id} columns={[
          { key: 'name', label: 'Name' }, { key: 'email', label: 'Email' },
          { key: 'role', label: 'Role', render: (r: any) => <select value={r.role} onChange={(e) => api.patch(`/api/users/${r.id}`, { role: e.target.value }).then(reload).catch((x) => setErr(x.message))}>{data.roles.map((x: string) => <option key={x} value={x}>{label(x)}</option>)}</select> },
          { key: 'attorney_name', label: 'Attorney scope' },
          { key: 'active', label: 'Active', render: (r: any) => <input type="checkbox" checked={r.active} onChange={(e) => api.patch(`/api/users/${r.id}`, { active: e.target.checked }).then(reload).catch((x) => setErr(x.message))} /> },
          { key: 'last_login_at', label: 'Last sign-in', render: (r: any) => ts(r.last_login_at) },
          { key: 'locked_until', label: '', render: (r: any) => r.locked_until && new Date(r.locked_until) > new Date() ? <button className="btn small" onClick={() => api.patch(`/api/users/${r.id}`, { unlock: true }).then(reload)}>Unlock</button> : null },
        ]} />
      </Card>
      <Card title="Add user">
        <div className="form-grid">
          <label>Name<input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
          <label>Email<input value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></label>
          <label>Role<select value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })}>{data.roles.map((x: string) => <option key={x} value={x}>{label(x)}</option>)}</select></label>
          {f.role === 'ATTORNEY' && <label>Attorney name (as in Clio)<input value={f.attorneyName} onChange={(e) => setF({ ...f, attorneyName: e.target.value })} /></label>}
          <label>Temporary password<input type="password" value={f.temporaryPassword} onChange={(e) => setF({ ...f, temporaryPassword: e.target.value })} /></label>
        </div>
        <button className="primary" onClick={() => api.post('/api/users', { ...f, attorneyName: f.attorneyName || undefined }).then(() => { setF({ email: '', name: '', role: 'BILLING_STAFF', attorneyName: '', temporaryPassword: '' }); reload(); }).catch((e) => setErr(e.message))}>Create user</button>
        <p className="fine">The user must change the temporary password at first sign-in.</p>
      </Card>
      <ErrorBox error={err} />
    </>
  );
}

function Audit() {
  const { data } = useApi('/api/audit?limit=500');
  if (!data) return <Loading />;
  return (
    <Card title="Audit log (append-only)">
      <DataTable rows={data.events} rowKey={(r: any) => r.id} initialSort={{ key: 'at', dir: -1 }} searchKeys={['user_email', 'action', 'entity_type', 'entity_id', 'reason']} columns={[
        { key: 'at', label: 'When (ET)', render: (r: any) => ts(r.at) }, { key: 'user_email', label: 'User' }, { key: 'action', label: 'Action' },
        { key: 'entity_type', label: 'Entity' }, { key: 'entity_id', label: 'ID', render: (r: any) => <code className="small">{r.entity_id?.slice(0, 12)}</code> },
        { key: 'reason', label: 'Reason', render: (r: any) => <span className="small">{r.reason}</span> },
        { key: 'after', label: 'Before → after', render: (r: any) => <details><summary className="small">view</summary><pre className="small">{JSON.stringify({ before: r.before, after: r.after }, null, 1)}</pre></details> },
      ]} />
    </Card>
  );
}
