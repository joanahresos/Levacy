import { useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Badge, Card, DataTable, ErrorBox, Kv, Loading, Modal, Money, Page, ProvisionalBanner, SourceLinks } from '../components/ui';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useApi, useFilters } from '../lib/hooks';
import { cents, date, label, ts, usd } from '../lib/format';

const BUCKET_COLS: Array<[string, string]> = [
  ['cashReceived', 'Paid (cash)'], ['trustBalance', 'Retainer (trust)'], ['earnedFees', 'Earned'], ['invoiced', 'Invoiced'],
  ['paymentsApplied', 'Applied'], ['creditsApplied', 'Credits'], ['arOutstanding', 'Client owes'], ['unappliedFunds', 'Unapplied'], ['unclassifiedFunds', 'Pending review'],
];

export function MatterDetail() {
  const { id } = useParams();
  const { query } = useFilters();
  const { data, error, reload } = useApi(`/api/matters/${id}?${query}`, [id, query]);
  const { can } = useAuth();
  const [classify, setClassify] = useState<any>(null);
  const [arrForm, setArrForm] = useState(false);
  const [adjForm, setAdjForm] = useState(false);
  if (error) return <Page title="Matter"><ErrorBox error={error} /></Page>;
  if (!data) return <Loading />;
  const s = data.summary;
  const b = data.balances;
  const provisional = s.reconciliationStatus !== 'Reconciled';
  return (
    <Page title={`${s.matterNumber} · ${s.clientName}`} subtitle={s.description}
      actions={<>{s.clioUrl && <a className="btn" href={s.clioUrl} target="_blank" rel="noreferrer noopener">Open in Clio ↗</a>}<Link className="btn" to={`/reports?report=client-statement&matterId=${s.id}`}>Client statement</Link></>}>
      <ProvisionalBanner show={provisional} detail={<>Status: <Badge value={s.reconciliationStatus} />. {data.warnings.join(' ')}</>} />
      {data.identityViolations.length > 0 && <div className="error-box">Ledger integrity check failed: {data.identityViolations.join('; ')}</div>}

      <div className="answer-grid" aria-label="Matter financial answer">
        {[
          ['What was paid', s.cashReceived, 'All money received from the client (trust and operating), net of reversals.'],
          ['What was earned', s.earnedFees, 'Fees recognised as earned.'],
          ['What was invoiced', s.totalInvoiced, 'Issued invoices net of voids.'],
          ['What was credited', s.paymentsApplied, `Applied to invoices${cents(s.retainerConsumed) > 0n ? ` (${usd(s.retainerConsumed)} from retainer)` : ''}; credit notes ${usd(s.creditsApplied)}.`],
          ['What remains available', s.availableRetainer, 'Retainer funds held in trust, available for future fees.'],
          ['What the client owes', s.additionalAmountDue, 'Outstanding invoice balance after authorised applications.'],
        ].map(([t, v, h]) => (
          <div key={t as string} className="answer"><span>{t}</span><strong><Money v={v as string} /></strong><small>{h}</small></div>
        ))}
      </div>
      {(cents(s.unclassifiedFunds) !== 0n || cents(s.unappliedFunds) !== 0n) && (
        <div className="notice">
          {cents(s.unclassifiedFunds) !== 0n && <><strong>{usd(s.unclassifiedFunds)}</strong> is pending classification review and is not counted as retainer, earned fees or invoice payment. </>}
          {cents(s.unappliedFunds) !== 0n && <><strong>{usd(s.unappliedFunds)}</strong> is held as unapplied client funds (operating).</>}
        </div>
      )}

      <div className="two-col">
        <Card title="Matter profile">
          <Kv items={[
            ['Client', s.clientName], ['Clio matter number', s.matterNumber], ['Responsible attorney', s.responsibleAttorney ?? '—'], ['Matter status', label(s.status)],
            ['Billing arrangement', <>{label(s.billingType ?? 'UNCLASSIFIED')} {s.billingType && <Badge value={s.arrangementVerified ? 'Reconciled' : 'NEEDS_REVIEW'} text={s.arrangementVerified ? 'Verified' : 'Unverified'} />}</>],
            ['Initial payment', <Money v={s.initialPayment} />], ['Additional payments', <Money v={s.additionalPayments} />], ['Total billable time', <Money v={s.totalBillableTime} />],
            ['Unbilled time', <><Money v={s.unbilledTime} />{s.billingType && !['ADVANCE_RETAINER_HOURLY', 'HOURLY_NO_RETAINER', 'HYBRID'].includes(s.billingType) && cents(s.unbilledTime) > 0n ? <small className="muted"> (scope time — not billable under arrangement)</small> : null}</>],
            ['Last payment date', date(s.lastPaymentDate)], ['Last synchronisation', ts(s.lastSyncedAt)], ['Reconciliation status', <Badge value={s.reconciliationStatus} />],
            ...(s.syncError ? [['Sync error', <span className="neg">{s.syncError}</span>] as [string, ReactNode]] : []),
          ]} />
        </Card>
        <Card title="Fee arrangement" actions={can('arrangements:edit') && <button className="btn" onClick={() => setArrForm(true)}>{data.arrangement ? 'New version' : 'Record arrangement'}</button>}>
          {data.arrangement ? (
            <Kv items={[
              ['Classification', label(data.arrangement.classification)],
              ['Status', <Badge value={data.arrangement.status === 'APPROVED' ? 'Reconciled' : 'NEEDS_REVIEW'} text={data.arrangement.status === 'APPROVED' ? 'Verified' : 'Draft — awaiting approval'} />],
              ...(data.arrangement.retainerAmount ? [['Agreed retainer', usd(data.arrangement.retainerAmount)] as [string, string]] : []),
              ...(data.arrangement.earnedUponReceiptAmount ? [['Earned-upon-receipt fee', usd(data.arrangement.earnedUponReceiptAmount)] as [string, string]] : []),
              ...(data.arrangement.flatFeeAmount ? [['Flat fee', `${usd(data.arrangement.flatFeeAmount)} (${data.arrangement.flatFeeEarnedOnReceipt ? 'earned on receipt' : 'earned when invoice paid'})`] as [string, string]] : []),
              ...(data.arrangement.hourlyRate ? [['Hourly rate', usd(data.arrangement.hourlyRate)] as [string, string]] : []),
              ['Basis', data.arrangement.basis ?? '—'], ['Agreement', data.arrangement.agreementReference ?? '—'],
            ]} />
          ) : <p className="muted">No fee arrangement recorded. Payments on this matter cannot be classified automatically.</p>}
          {data.timeSummary.utilization && (
            <div className="notice small">Scope utilisation: {usd(data.timeSummary.utilization.timeValue)} of time recorded against a {usd(data.timeSummary.utilization.feeAmount)} fee ({data.timeSummary.utilization.percentUsed ?? 'n/a'}). Scope value remaining {usd(data.timeSummary.utilization.scopeValueRemaining)} is informational — <strong>not</strong> a refundable retainer and <strong>not</strong> an amount owed.</div>
          )}
          {data.arrangements.filter((a: any) => a.status === 'DRAFT').map((a: any) => <ArrangementApproval key={a.id} a={a} onDone={reload} />)}
          {data.arrangements.length > 0 && (
            <details><summary>Version history ({data.arrangements.length})</summary>
              <ul className="history">{data.arrangements.map((a: any) => <li key={a.id}>v{a.version} · {label(a.classification)} · {a.status} · drafted by {a.created_by_email ?? '—'} {a.approved_by_email ? `· approved by ${a.approved_by_email} ${ts(a.approved_at)}` : ''}</li>)}</ul>
            </details>
          )}
        </Card>
      </div>

      <Card title="Chronological financial ledger" actions={can('adjustments:request') && <button className="btn" onClick={() => setAdjForm(true)}>Request adjustment</button>}>
        <p className="muted small">Every balance below is recalculated from the listed source transactions. Running balances are shown after each entry.</p>
        <div className="table-scroll">
          <table className="data ledger">
            <thead><tr><th>Date</th><th>Entry</th><th>Description</th>{BUCKET_COLS.map(([k, l]) => <th key={k} className="r">{l}</th>)}<th>Source</th></tr></thead>
            <tbody>
              {data.ledger.length === 0 && <tr><td colSpan={BUCKET_COLS.length + 4} className="empty">No transactions in this period.</td></tr>}
              {data.ledger.map((e: any) => (
                <tr key={e.key} className={e.warnings ? 'warn-row' : ''}>
                  <td>{date(e.date)}</td>
                  <td><span className="nowrap">{label(e.type)}</span>{e.classificationStatus === 'NEEDS_REVIEW' && <div><Badge value="NEEDS_REVIEW" /></div>}</td>
                  <td>{e.description}{e.warnings?.map((w: string, i: number) => <div key={i} className="warn-text">⚠ {w}</div>)}</td>
                  {BUCKET_COLS.map(([k]) => (
                    <td key={k} className="r">
                      <div className="bal"><Money v={e.balances[k]} /></div>
                      {e.effects[k] && cents(e.effects[k]) !== 0n && <div className="delta"><Money v={e.effects[k]} signed /></div>}
                    </td>
                  ))}
                  <td><SourceLinks sources={e.sources} /></td>
                </tr>
              ))}
            </tbody>
            {data.ledger.length > 0 && <tfoot><tr><td colSpan={3}><strong>Balances as of period end</strong></td>{BUCKET_COLS.map(([k]) => <td key={k} className="r"><Money v={b[k]} strong /></td>)}<td /></tr></tfoot>}
          </table>
        </div>
      </Card>

      <Card title="Payments and classification">
        <DataTable rows={data.payments} rowKey={(r: any) => r.id} initialSort={{ key: 'date', dir: 1 }}
          columns={[
            { key: 'date', label: 'Date', type: 'date' },
            { key: 'amount', label: 'Amount', type: 'money' },
            { key: 'kind', label: 'Kind', render: (r: any) => label(r.kind) },
            { key: 'account', label: 'Account', render: (r: any) => label(r.account) },
            { key: 'reference', label: 'Reference' },
            { key: 'classification', label: 'Classification', render: (r: any) => r.duplicateOf ? <Badge value="DUPLICATE" /> : <>{label(r.classification ?? r.suggested)} <Badge value={r.status} /></> },
            { key: 'reasons', label: 'Why', render: (r: any) => <span className="small">{r.decision ? `${r.decision.status} by ${r.decision.decidedBy}: ${r.decision.reason}` : r.reasons.join(' ')}</span> },
            { key: 'src', label: 'Source', render: (r: any) => <SourceLinks sources={[{ system: r.system, recordType: 'payment', recordId: r.sourceId, url: r.clioUrl ?? undefined }]} /> },
            { key: 'act', label: '', render: (r: any) => can('review:classify') && !r.duplicateOf ? <button className="btn small" onClick={() => setClassify(r)}>{r.status === 'NEEDS_REVIEW' ? 'Review' : 'Correct'}</button> : null },
          ]} />
        {data.duplicatesExcluded.length > 0 && <p className="muted small">{data.duplicatesExcluded.length} duplicate record(s) excluded from all balances.</p>}
      </Card>

      <div id="invoices" />
      <Card title="Invoices">
        <DataTable rows={data.invoices} rowKey={(r: any) => r.invoiceId} initialSort={{ key: 'issuedDate', dir: 1 }}
          columns={[
            { key: 'number', label: 'Invoice #' }, { key: 'issuedDate', label: 'Issued', type: 'date' }, { key: 'dueDate', label: 'Due', type: 'date' },
            { key: 'total', label: 'Total', type: 'money' }, { key: 'applied', label: 'Applied', type: 'money' }, { key: 'appliedFromTrust', label: 'From retainer', type: 'money' },
            { key: 'credited', label: 'Credits', type: 'money' }, { key: 'balance', label: 'Balance', type: 'money' }, { key: 'clioBalance', label: 'Clio balance', type: 'money' },
            { key: 'status', label: 'Status', render: (r: any) => <>{<Badge value={r.status} />}{r.pastDue && <> <Badge value="HIGH" text={`${r.daysPastDue}d past due`} /></>}</> },
            { key: 'src', label: 'Source', render: (r: any) => <SourceLinks sources={[r.source]} /> },
          ]} />
        {data.unpostedTrustApplications.length > 0 && (
          <div className="notice">{data.unpostedTrustApplications.length} trust application(s) are proposed or awaiting authorisation and have <strong>not</strong> affected any balance: {data.unpostedTrustApplications.map((a: any) => `${usd(a.amount)} (${label(a.authorization)})`).join(', ')}.</div>
        )}
      </Card>

      <div className="two-col">
        <Card title="Reconciliation discrepancies">
          {data.discrepancies.length === 0 ? <p className="muted">None detected.</p> : (
            <ul className="disc-list">{data.discrepancies.map((d: any) => <li key={d.id}><Badge value={d.severity} /> <Badge value={d.status} /> <Link to={`/reconciliation/${d.id}`}>{d.title}</Link>{d.difference && <> · difference <Money v={d.difference} /></>}{!d.currentlyDetected && <em className="muted"> (no longer detected — awaiting verification)</em>}</li>)}</ul>
          )}
        </Card>
        <Card title="Legacy tracker rows (comparison only)">
          {data.tracker.length === 0 ? <p className="muted">Not on the active tracker import.</p> : (
            <table className="data compact"><thead><tr><th>Row</th><th>Type</th><th>Reported values (not verified)</th></tr></thead><tbody>
              {data.tracker.map((t: any) => <tr key={t.ref}><td>{t.ref}</td><td>{label(t.reported_billing_type)}</td><td className="small">{Object.entries(t.money).filter(([, v]) => v !== null).map(([k, v]) => <span key={k} className={t.superseded_fields?.[k] || (k === 'remaining' && t.superseded_fields?.remaining) ? 'struck' : ''}>{k}: {usd(v as string)} </span>)}{Object.keys(t.superseded_fields ?? {}).length > 0 && <em> · superseded: {Object.keys(t.superseded_fields).join(', ')}</em>}</td></tr>)}
            </tbody></table>
          )}
        </Card>
      </div>

      {data.adjustments.length > 0 && (
        <Card title="Adjustments">
          <table className="data compact"><thead><tr><th>Date</th><th>Description</th><th>Effects</th><th>Status</th><th>Requested</th><th>Decision</th></tr></thead><tbody>
            {data.adjustments.map((a: any) => <tr key={a.id}><td>{date(a.date)}</td><td>{a.description}<div className="small muted">{a.reason}</div></td><td className="small">{Object.entries(a.effects).map(([k, v]) => `${k} ${usd(v as string)}`).join(', ')}</td><td><Badge value={a.status === 'PENDING' ? 'UNDER_REVIEW' : a.status === 'APPROVED' ? 'Reconciled' : 'Void'} text={a.status} /></td><td className="small">{a.requested_by_email} {ts(a.requested_at)}</td><td className="small">{a.decided_by_email ? `${a.decided_by_email} ${ts(a.decided_at)}: ${a.decision_reason}` : '—'}</td></tr>)}
          </tbody></table>
        </Card>
      )}

      {classify && <ClassifyModal payment={classify} onClose={() => setClassify(null)} onDone={() => { setClassify(null); reload(); }} />}
      {arrForm && <ArrangementForm matterId={s.id} current={data.arrangement} onClose={() => setArrForm(false)} onDone={() => { setArrForm(false); reload(); }} />}
      {adjForm && <AdjustmentForm matterId={s.id} onClose={() => setAdjForm(false)} onDone={() => { setAdjForm(false); reload(); }} />}
    </Page>
  );
}

export const CLASSES = ['INITIAL_RETAINER', 'RETAINER_REPLENISHMENT', 'TRUST_DEPOSIT', 'EARNED_UPON_RECEIPT', 'FLAT_FEE_PAYMENT', 'INVOICE_PAYMENT', 'UNIDENTIFIED', 'REFUND_REVERSAL'];

export function ClassifyModal({ payment, onClose, onDone }: { payment: any; onClose: () => void; onDone: () => void }) {
  const [cls, setCls] = useState(payment.classification ?? payment.suggested ?? 'UNIDENTIFIED');
  const [reason, setReason] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const id = payment.id ?? payment.paymentId;
  const submit = () => api.post(`/api/payments/${id}/classification`, { classification: cls, reason }).then(onDone).catch((e) => setErr(e.message));
  return (
    <Modal title="Classify payment" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="primary" disabled={reason.trim().length < 3} onClick={submit}>{cls === payment.suggested ? 'Approve suggestion' : 'Record correction'}</button></>}>
      <Kv items={[['Amount', usd(payment.amount)], ['Date', date(payment.date)], ['Account', label(payment.account)], ['Engine suggestion', `${label(payment.suggested)}${payment.confidence ? ` (${payment.confidence.toLowerCase()} confidence)` : ''}`]]} />
      <div className="reasons"><strong>Why it needs review:</strong><ul>{(payment.reasons ?? []).map((r: string, i: number) => <li key={i}>{r}</li>)}</ul></div>
      {payment.evidence?.length > 0 && <details><summary>Supporting records</summary><ul>{payment.evidence.map((e: any, i: number) => <li key={i}>{e.label}: {e.value}</li>)}</ul></details>}
      <label>Classification<select value={cls} onChange={(e) => setCls(e.target.value)}>{CLASSES.map((c) => <option key={c} value={c}>{label(c)}</option>)}</select></label>
      <label>Reason (recorded in the audit trail)<textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} placeholder="e.g. Confirmed with engagement letter dated 08/04/2026" /></label>
      <p className="fine">This records a classification decision in this application only. It does not change anything in Clio.</p>
      <ErrorBox error={err} />
    </Modal>
  );
}

function ArrangementApproval({ a, onDone }: { a: any; onDone: () => void }) {
  const { can, me } = useAuth();
  const [reason, setReason] = useState('');
  const [err, setErr] = useState<string | null>(null);
  if (!can('arrangements:approve')) return <div className="notice small">Draft v{a.version} ({label(a.classification)}) awaits approval by a billing manager.</div>;
  if (a.created_by === me?.user.id) return <div className="notice small">Draft v{a.version} awaits approval by a different user (you drafted it).</div>;
  return (
    <div className="notice small">
      <strong>Draft v{a.version}: {label(a.classification)}</strong> — basis: {a.basis}
      <div className="inline-form"><input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Approval reason (e.g. reviewed signed engagement letter)" />
        <button className="primary small" disabled={reason.trim().length < 3} onClick={() => api.post(`/api/arrangements/${a.id}/approve`, { reason }).then(onDone).catch((e) => setErr(e.message))}>Verify & approve</button></div>
      <ErrorBox error={err} />
    </div>
  );
}

function ArrangementForm({ matterId, current, onClose, onDone }: { matterId: string; current: any; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState<any>({ classification: current?.classification ?? 'ADVANCE_RETAINER_HOURLY', retainerAmount: current?.retainerAmount ?? '', flatFeeAmount: current?.flatFeeAmount ?? '', earnedUponReceiptAmount: current?.earnedUponReceiptAmount ?? '', hourlyRate: current?.hourlyRate ?? '', flatFeeEarnedOnReceipt: current?.flatFeeEarnedOnReceipt ?? false, agreementReference: '', basis: '', hybrid: { retainerAmount: '', flatFeeAmount: '', earnedUponReceiptAmount: '', flatFeeEarnedOnReceipt: false, hourlyBilling: true } });
  const [err, setErr] = useState<string | null>(null);
  const set = (k: string, v: unknown) => setF({ ...f, [k]: v });
  const clean = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== '' && v !== undefined));
  const submit = () => {
    const body: any = clean({ classification: f.classification, retainerAmount: f.retainerAmount, flatFeeAmount: f.flatFeeAmount, earnedUponReceiptAmount: f.earnedUponReceiptAmount, hourlyRate: f.hourlyRate, agreementReference: f.agreementReference, basis: f.basis });
    if (f.classification === 'FLAT_FEE') body.flatFeeEarnedOnReceipt = !!f.flatFeeEarnedOnReceipt;
    if (f.classification === 'HYBRID') body.hybridRules = { ...clean(f.hybrid), hourlyBilling: !!f.hybrid.hourlyBilling, flatFeeEarnedOnReceipt: !!f.hybrid.flatFeeEarnedOnReceipt };
    api.post(`/api/matters/${matterId}/arrangements`, body).then(onDone).catch((e) => setErr(e.message));
  };
  const c = f.classification;
  return (
    <Modal title="Record fee arrangement (draft)" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="primary" onClick={submit} disabled={f.basis.trim().length < 3}>Save draft for approval</button></>}>
      <p className="fine">Arrangements drive automatic payment classification only after a second user verifies and approves them. Enter amounts exactly as stated in the signed agreement.</p>
      <label>Classification<select value={c} onChange={(e) => set('classification', e.target.value)}>{['ADVANCE_RETAINER_HOURLY', 'EARNED_UPON_RECEIPT', 'FLAT_FEE', 'HOURLY_NO_RETAINER', 'HYBRID'].map((x) => <option key={x} value={x}>{label(x)}</option>)}</select></label>
      {c === 'ADVANCE_RETAINER_HOURLY' && <label>Agreed retainer<input value={f.retainerAmount} onChange={(e) => set('retainerAmount', e.target.value)} placeholder="5500.00" /></label>}
      {c === 'EARNED_UPON_RECEIPT' && <label>Earned-upon-receipt fee<input value={f.earnedUponReceiptAmount} onChange={(e) => set('earnedUponReceiptAmount', e.target.value)} placeholder="5500.00" /></label>}
      {c === 'FLAT_FEE' && <><label>Flat fee<input value={f.flatFeeAmount} onChange={(e) => set('flatFeeAmount', e.target.value)} placeholder="525.00" /></label>
        <label className="check"><input type="checkbox" checked={f.flatFeeEarnedOnReceipt} onChange={(e) => set('flatFeeEarnedOnReceipt', e.target.checked)} /> Agreement states the flat fee is earned on receipt</label></>}
      {['ADVANCE_RETAINER_HOURLY', 'HOURLY_NO_RETAINER'].includes(c) && <label>Hourly rate<input value={f.hourlyRate} onChange={(e) => set('hourlyRate', e.target.value)} placeholder="275.00" /></label>}
      {c === 'HYBRID' && (
        <fieldset><legend>Hybrid rule configuration</legend>
          <label>Retainer component<input value={f.hybrid.retainerAmount} onChange={(e) => set('hybrid', { ...f.hybrid, retainerAmount: e.target.value })} /></label>
          <label>Flat-fee component<input value={f.hybrid.flatFeeAmount} onChange={(e) => set('hybrid', { ...f.hybrid, flatFeeAmount: e.target.value })} /></label>
          <label className="check"><input type="checkbox" checked={f.hybrid.flatFeeEarnedOnReceipt} onChange={(e) => set('hybrid', { ...f.hybrid, flatFeeEarnedOnReceipt: e.target.checked })} /> Flat-fee component earned on receipt</label>
          <label>Earned-upon-receipt component<input value={f.hybrid.earnedUponReceiptAmount} onChange={(e) => set('hybrid', { ...f.hybrid, earnedUponReceiptAmount: e.target.value })} /></label>
          <label className="check"><input type="checkbox" checked={f.hybrid.hourlyBilling} onChange={(e) => set('hybrid', { ...f.hybrid, hourlyBilling: e.target.checked })} /> Hourly work is billed</label>
        </fieldset>
      )}
      <label>Agreement reference<input value={f.agreementReference} onChange={(e) => set('agreementReference', e.target.value)} placeholder="Engagement letter dated 08/04/2026" /></label>
      <label>Basis for classification (required)<textarea rows={2} value={f.basis} onChange={(e) => set('basis', e.target.value)} placeholder="Signed engagement letter §3 — advance fee deposited to trust, billed hourly against retainer" /></label>
      <ErrorBox error={err} />
    </Modal>
  );
}

const ADJ_BUCKETS = ['trustBalance', 'unappliedFunds', 'unclassifiedFunds', 'earnedFees', 'arOutstanding', 'invoiced', 'paymentsApplied', 'creditsApplied', 'cashReceived', 'refunds'];

function AdjustmentForm({ matterId, onClose, onDone }: { matterId: string; onClose: () => void; onDone: () => void }) {
  const [lines, setLines] = useState<Array<{ bucket: string; amount: string }>>([{ bucket: 'unappliedFunds', amount: '' }, { bucket: 'earnedFees', amount: '' }]);
  const [desc, setDesc] = useState('');
  const [reason, setReason] = useState('');
  const [d, setD] = useState(new Date().toISOString().slice(0, 10));
  const [err, setErr] = useState<string | null>(null);
  const submit = () => {
    const effects = Object.fromEntries(lines.filter((l) => l.amount).map((l) => [l.bucket, l.amount]));
    api.post(`/api/matters/${matterId}/adjustments`, { date: d, description: desc, effects, reason }).then(onDone).catch((e) => setErr(e.message));
  };
  return (
    <Modal title="Request ledger adjustment" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="primary" onClick={submit}>Submit for approval</button></>}>
      <p className="fine">Adjustments correct this application's ledger only (never Clio). They must keep the ledger identities in balance (e.g. move $100 from unapplied funds to earned fees: unapplied −100.00, earned +100.00), require approval by a different user, and become immutable once approved.</p>
      <label>Effective date<input type="date" value={d} onChange={(e) => setD(e.target.value)} /></label>
      <label>Description<input value={desc} onChange={(e) => setDesc(e.target.value)} /></label>
      {lines.map((l, i) => (
        <div key={i} className="inline-form">
          <select value={l.bucket} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, bucket: e.target.value } : x)))}>{ADJ_BUCKETS.map((b) => <option key={b} value={b}>{b}</option>)}</select>
          <input value={l.amount} placeholder="-100.00" onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, amount: e.target.value } : x)))} />
        </div>
      ))}
      <button className="link" onClick={() => setLines([...lines, { bucket: 'arOutstanding', amount: '' }])}>+ Add line</button>
      <label>Reason<textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
      <ErrorBox error={err} />
    </Modal>
  );
}
