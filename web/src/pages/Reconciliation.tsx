import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Badge, Card, DataTable, ErrorBox, Kv, Loading, MatterLink, Money, Page, SourceLinks } from '../components/ui';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useApi } from '../lib/hooks';
import { label, ts, usd } from '../lib/format';

const FLOW = ['DETECTED', 'UNDER_REVIEW', 'APPROVED', 'CORRECTED', 'VERIFIED'];

export function Reconciliation() {
  const [status, setStatus] = useState('');
  const [info, setInfo] = useState(false);
  const { data, error, reload } = useApi(`/api/reconciliation?${new URLSearchParams({ ...(status ? { status } : {}), ...(info ? { includeInfo: 'true' } : {}) })}`, [status, info]);
  const { can } = useAuth();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const nav = useNavigate();
  const run = async () => {
    setBusy(true);
    try {
      const r = await api.post('/api/reconciliation/run');
      setMsg(`Reconciliation complete: ${r.detected} detected, ${r.created} new, ${r.reopened} reopened, ${r.noLongerDetected} no longer detected (still open until verified).`);
      reload();
    } catch (e) { setMsg((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Page title="Reconciliation" subtitle="Clio records vs. application ledger vs. legacy Google Sheets tracker. Nothing is corrected silently; every item follows Detected → Under Review → Approved → Corrected → Verified."
      actions={can('reconciliation:review') && <button className="primary" disabled={busy} onClick={run}>{busy ? 'Running…' : 'Run reconciliation'}</button>}>
      {msg && <div className="notice">{msg}</div>}
      <ErrorBox error={error} />
      {!data ? <Loading /> : (
        <>
          <div className="flow">{FLOW.map((s) => <button key={s} className={`flow-step ${status === s ? 'on' : ''}`} onClick={() => setStatus(status === s ? '' : s)}><span>{label(s)}</span><strong>{data.counts[s] ?? 0}</strong></button>)}</div>
          {data.lastRun && <p className="muted small">Last run {ts(data.lastRun.finished_at ?? data.lastRun.started_at)}.</p>}
          <DataTable rows={data.discrepancies} rowKey={(r: any) => r.id} onRowClick={(r: any) => nav(`/reconciliation/${r.id}`)} initialSort={{ key: 'severity', dir: 1 }}
            searchKeys={['matterNumber', 'title', 'type', 'explanation']}
            filters={<label className="check inline"><input type="checkbox" checked={info} onChange={(e) => setInfo(e.target.checked)} /> Include informational</label>}
            columns={[
              { key: 'severity', label: 'Severity', render: (r: any) => <Badge value={r.severity} />, value: (r: any) => ['HIGH', 'MEDIUM', 'LOW', 'INFO'].indexOf(r.severity) },
              { key: 'status', label: 'Status', render: (r: any) => <>{<Badge value={r.status} />}{!r.currentlyDetected && <small className="muted"> cleared</small>}</> },
              { key: 'matterNumber', label: 'Matter', render: (r: any) => <MatterLink id={r.matterId} number={r.matterNumber} /> },
              { key: 'type', label: 'Type', render: (r: any) => label(r.type) },
              { key: 'title', label: 'Issue' },
              { key: 'sourceValues', label: 'Source values', render: (r: any) => <span className="small">{r.sourceValues.map((s: any) => `${s.source}: ${/^-?\d+\.\d{2}$/.test(s.value) ? usd(s.value) : s.value}`).join(' · ')}</span> },
              { key: 'difference', label: 'Difference', type: 'money' },
              { key: 'firstDetectedAt', label: 'First detected', render: (r: any) => ts(r.firstDetectedAt) },
            ]} />
        </>
      )}
    </Page>
  );
}

const NEXT: Record<string, Array<[string, string, 'reconciliation:review' | 'reconciliation:approve']>> = {
  DETECTED: [['UNDER_REVIEW', 'Start review', 'reconciliation:review']],
  UNDER_REVIEW: [['APPROVED', 'Approve proposed correction', 'reconciliation:approve'], ['DETECTED', 'Return to detected', 'reconciliation:review']],
  APPROVED: [['CORRECTED', 'Record correction', 'reconciliation:approve'], ['UNDER_REVIEW', 'Back to review', 'reconciliation:approve']],
  CORRECTED: [['VERIFIED', 'Verify (independent)', 'reconciliation:approve'], ['UNDER_REVIEW', 'Reopen', 'reconciliation:approve']],
  VERIFIED: [['UNDER_REVIEW', 'Reopen', 'reconciliation:approve']],
};

export function DiscrepancyDetail() {
  const { id } = useParams();
  const { data, error, reload } = useApi(`/api/reconciliation/${id}`, [id]);
  const { can } = useAuth();
  const [reason, setReason] = useState('');
  const [err, setErr] = useState<string | null>(null);
  if (error) return <Page title="Discrepancy"><ErrorBox error={error} /></Page>;
  if (!data) return <Loading />;
  const d = data.discrepancy;
  const actions = [...(NEXT[d.status] ?? []), ...(d.status === 'DETECTED' && d.severity === 'INFO' ? [['VERIFIED', 'Acknowledge', 'reconciliation:approve'] as [string, string, 'reconciliation:approve']] : [])].filter(([, , p]) => can(p));
  const go = (to: string) => api.post(`/api/reconciliation/${d.id}/transition`, { to, reason }).then(() => { setReason(''); setErr(null); reload(); }).catch((e) => setErr(e.message));
  return (
    <Page title={d.title} subtitle={<><Badge value={d.severity} /> <Badge value={d.status} /> {label(d.type)} · Matter <MatterLink id={d.matterId} number={d.matterNumber} /></>} actions={<Link className="btn" to="/reconciliation">Back to list</Link>}>
      <div className="flow">{FLOW.map((s) => <div key={s} className={`flow-step ${d.status === s ? 'on' : ''} ${FLOW.indexOf(s) < FLOW.indexOf(d.status) ? 'done' : ''}`}><span>{label(s)}</span></div>)}</div>
      {!d.currentlyDetected && <div className="notice">The condition is no longer detected by the latest reconciliation run. It remains open until verified by a user.</div>}
      <div className="two-col">
        <Card title="Source values">
          <table className="data compact"><thead><tr><th>Source</th><th>Value</th></tr></thead><tbody>
            {d.sourceValues.map((s: any, i: number) => <tr key={i}><td><Badge value={s.source === 'CLIO' ? 'APPROVED' : s.source === 'LEDGER' ? 'Reconciled' : 'UNDER_REVIEW'} text={s.source} /> {s.label}</td><td className="r">{/^-?\d+\.\d{2}$/.test(s.value) ? <Money v={s.value} /> : s.value}</td></tr>)}
            <tr><td><strong>Calculated value</strong></td><td className="r"><Money v={d.calculatedValue} strong /></td></tr>
            <tr><td><strong>Difference</strong></td><td className="r"><Money v={d.difference} strong /></td></tr>
          </tbody></table>
          <h3>Explanation</h3><p>{d.explanation}</p>
          <h3>Proposed correction</h3><p>{d.proposedCorrection}</p>
          <Kv items={[['Correction action', label(d.correctionAction.kind)], ...(d.correctionAction.amount ? [['Amount', usd(d.correctionAction.amount)] as [string, string]] : []), ['Evidence', <SourceLinks sources={d.evidence} />]]} />
        </Card>
        <Card title="Workflow">
          {actions.length > 0 ? (
            <>
              <label>Reason (required; recorded with your name and timestamp)<textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
              <div className="btn-row">{actions.map(([to, text]) => <button key={to} className={to === 'VERIFIED' || to === 'APPROVED' ? 'primary' : 'btn'} disabled={reason.trim().length < 3} onClick={() => go(to)}>{text}</button>)}</div>
              {d.status === 'APPROVED' && ['CORRECT_IN_CLIO', 'PROPOSE_TRUST_APPLICATION'].includes(d.correctionAction.kind) && <p className="fine">Make the correction in Clio first. Recording it here does not create any Clio transaction; the next sync must confirm it before verification.</p>}
              {d.status === 'APPROVED' && d.correctionAction.kind === 'SUPERSEDE_TRACKER_VALUE' && <p className="fine">Marks the tracker value as superseded in this application. The Google Sheet is not modified.</p>}
              {d.status === 'CORRECTED' && <p className="fine">Verification requires the condition to be cleared by a reconciliation run and must be performed by a different user than the one who recorded the correction.</p>}
              <ErrorBox error={err} />
            </>
          ) : <p className="muted">No actions available for your role.</p>}
          <h3>History</h3>
          <ol className="history">{data.events.map((e: any) => <li key={e.id}><strong>{ts(e.at)}</strong> · {e.email ?? 'system'} · {e.from_status ? `${label(e.from_status)} → ` : ''}{e.to_status ? label(e.to_status) : 'note'}{e.reason && <> — {e.reason}</>}{e.after?.correction?.note && <div className="small muted">{e.after.correction.note}</div>}</li>)}</ol>
        </Card>
      </div>
    </Page>
  );
}

export { DataTable };
