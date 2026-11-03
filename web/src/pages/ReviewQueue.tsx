import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Badge, Card, DataTable, ErrorBox, Loading, MatterLink, Money, Page } from '../components/ui';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useApi } from '../lib/hooks';
import { label, ts, usd } from '../lib/format';
import { ClassifyModal } from './MatterDetail';

export function ReviewQueue() {
  const { data, error, reload } = useApi('/api/review-queue');
  const { can, me } = useAuth();
  const [sel, setSel] = useState<any>(null);
  const [reason, setReason] = useState<Record<string, string>>({});
  const [err, setErr] = useState<string | null>(null);
  const decideAdj = (id: string, approve: boolean) => api.post(`/api/adjustments/${id}/decide`, { approve, reason: reason[id] ?? '' }).then(reload).catch((e) => setErr(e.message));
  const approveTrust = (id: string) => api.post(`/api/allocations/${id}/approve`, { reason: reason[id] ?? '' }).then(reload).catch((e) => setErr(e.message));
  return (
    <Page title="Review Queue" subtitle="Items the system could not resolve confidently. Funds awaiting classification are held separately and never treated as earned, retainer, or invoice payments until reviewed.">
      <ErrorBox error={error ?? err} />
      {!data ? <Loading /> : (
        <>
          <Card title={<>Payments needing classification <Badge value={data.payments.length ? 'NEEDS_REVIEW' : 'Reconciled'} text={String(data.payments.length)} /></>}>
            <DataTable rows={data.payments} rowKey={(r: any) => r.paymentId} initialSort={{ key: 'date', dir: 1 }} empty="No payments awaiting review."
              columns={[
                { key: 'date', label: 'Date', type: 'date' },
                { key: 'matterNumber', label: 'Matter', render: (r: any) => <MatterLink id={r.matterId} number={r.matterNumber ?? 'Unassigned'} /> },
                { key: 'clientName', label: 'Client' },
                { key: 'amount', label: 'Amount', type: 'money' },
                { key: 'account', label: 'Account', render: (r: any) => label(r.account) },
                { key: 'billingType', label: 'Arrangement', render: (r: any) => label(r.billingType ?? 'UNCLASSIFIED') },
                { key: 'suggested', label: 'Suggestion', render: (r: any) => <>{label(r.suggested)} <small className="muted">({r.confidence?.toLowerCase()})</small></> },
                { key: 'reasons', label: 'STATUS: NEEDS REVIEW — reason', render: (r: any) => <span className="small">{r.reasons.join(' ')}</span> },
                { key: 'act', label: '', render: (r: any) => can('review:classify') && r.matterId ? <button className="btn small" onClick={() => setSel({ ...r, id: r.paymentId })}>Review</button> : null },
              ]} />
          </Card>
          <Card title={<>Fee arrangements needing verification <Badge value={data.arrangements.length ? 'NEEDS_REVIEW' : 'Reconciled'} text={String(data.arrangements.length)} /></>}>
            <DataTable rows={data.arrangements} rowKey={(r: any) => r.matterId} empty="All matters have verified arrangements."
              columns={[
                { key: 'matterNumber', label: 'Matter', render: (r: any) => <MatterLink id={r.matterId} number={r.matterNumber} /> },
                { key: 'clientName', label: 'Client' }, { key: 'attorney', label: 'Attorney' },
                { key: 'arrangement', label: 'Current', render: (r: any) => r.arrangement ? `${label(r.arrangement.classification)} (draft)` : 'None recorded' },
                { key: 'go', label: '', render: (r: any) => <Link className="btn small" to={`/matters/${r.matterId}`}>Open matter</Link> },
              ]} />
          </Card>
          {(data.adjustments.length > 0 || can('adjustments:approve')) && (
            <Card title={<>Adjustments awaiting approval <Badge value={data.adjustments.length ? 'NEEDS_REVIEW' : 'Reconciled'} text={String(data.adjustments.length)} /></>}>
              {data.adjustments.length === 0 ? <p className="muted">None.</p> : (
                <table className="data compact"><thead><tr><th>Matter</th><th>Date</th><th>Description / reason</th><th>Effects</th><th>Requested</th><th>Decision</th></tr></thead><tbody>
                  {data.adjustments.map((a: any) => (
                    <tr key={a.id}><td><MatterLink id={a.matter_id} number={a.matter_number} /></td><td>{a.date}</td><td>{a.description}<div className="small muted">{a.reason}</div></td><td className="small">{Object.entries(a.effects).map(([k, v]) => `${k} ${usd(v as string)}`).join(', ')}</td><td className="small">{a.requested_by_email}<br />{ts(a.requested_at)}</td>
                      <td>{can('adjustments:approve') && a.requested_by !== me?.user.id ? <div className="inline-form"><input placeholder="Reason" value={reason[a.id] ?? ''} onChange={(e) => setReason({ ...reason, [a.id]: e.target.value })} /><button className="primary small" onClick={() => decideAdj(a.id, true)}>Approve</button><button className="btn small" onClick={() => decideAdj(a.id, false)}>Reject</button></div> : <span className="muted small">Awaiting a different approver</span>}</td></tr>
                  ))}
                </tbody></table>
              )}
            </Card>
          )}
          {data.trustApplications.length > 0 && (
            <Card title="Trust applications awaiting in-app authorisation">
              <p className="fine">Shown because the trust-application policy requires in-app approval. These applications are recorded in Clio but do not affect balances until approved.</p>
              <table className="data compact"><thead><tr><th>Matter</th><th>Date</th><th>Amount</th><th>Approve</th></tr></thead><tbody>
                {data.trustApplications.map((a: any) => <tr key={a.id}><td><MatterLink id={a.matterId} number={a.matterNumber} /></td><td>{a.date}</td><td><Money v={a.amount} /></td><td>{can('adjustments:approve') && <div className="inline-form"><input placeholder="Authorisation reference" value={reason[a.id] ?? ''} onChange={(e) => setReason({ ...reason, [a.id]: e.target.value })} /><button className="primary small" onClick={() => approveTrust(a.id)}>Approve</button></div>}</td></tr>)}
              </tbody></table>
            </Card>
          )}
          <p className="fine">Reconciliation discrepancies have their own workflow — see <Link to="/reconciliation">Reconciliation</Link>.</p>
        </>
      )}
      {sel && <ClassifyModal payment={sel} onClose={() => setSel(null)} onDone={() => { setSel(null); reload(); }} />}
    </Page>
  );
}
