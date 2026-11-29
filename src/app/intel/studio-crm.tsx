'use client';
import { useCallback, useEffect, useState } from 'react';
import { Metric } from './studio-ui';

type Manifest = { label: string; available: boolean; needs: string[]; note: string }[];
type Summary = {
  source: string; observedAt: string; coverage: { contacts: { analysed: number; total: number; complete: boolean }; deals: { analysed: number; total: number; complete: boolean } };
  lifecycle: [string, number][]; leadSources: [string, number][];
  pipeline: { open: number; openValue: number; weightedValue: number; byStage: { stage: string; deals: number; value: number }[] };
  last90Days: { closed: number; won: number; lost: number; wonValue: number; winRate: number | null; medianCycleDays: number | null };
  pipelines: { id: string; label: string; stages: { id: string; label: string; probability: number | null }[] }[]; note: string;
};
type Receipt = { id: string; action: string; outcome: string; detail: string | null; executed_at: string };
const lifecycleLabel: Record<string, string> = { subscriber: 'Subscriber', lead: 'Lead', marketingqualifiedlead: 'Marketing-qualified lead', salesqualifiedlead: 'Sales-qualified lead', opportunity: 'Opportunity', customer: 'Customer', evangelist: 'Evangelist', other: 'Other' };

/** Revenue & CRM (R2): the organisation's own HubSpot, measured revenue intelligence and approved CRM writes. */
export default function RevenueCrm({ organisationId }: { organisationId: string | null }) {
  const [status, setStatus] = useState<{ connection: { account: string | null; connected_at: string } | null; manifest: Manifest | null; canManage: boolean } | null>(null);
  const [unavailable, setUnavailable] = useState('');
  const [summary, setSummary] = useState<Summary | null>(null);
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [message, setMessage] = useState(() => { try { const m = /connection=(\w+)/.exec(location.hash)?.[1]; return m === 'connected' ? 'HubSpot connected.' : m === 'declined' ? 'The HubSpot connection was declined.' : m === 'failed' ? 'The HubSpot connection could not be completed.' : ''; } catch { return ''; } });
  const [lead, setLead] = useState({ email: '', firstName: '', lastName: '', companyName: '', companyDomain: '', lifecycle: 'marketingqualifiedlead', taskSubject: '', taskDue: '', qualification: '' });
  const [leadPreview, setLeadPreview] = useState<{ steps: string[]; existing: { contact: string | null; company: string | null }; note: string; proposalHash: string } | null>(null);
  const [deal, setDeal] = useState({ name: '', amount: '', pipelineId: '', stageId: '', closeDate: '' });
  const [dealPreview, setDealPreview] = useState<{ deal: { pipeline: string; stage: string; amount: number | null }; proposalHash: string } | null>(null);
  const post = useCallback(async (body: Record<string, unknown>) => { const r = await fetch('/api/crm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ organisationId, ...body }) }); const d = await r.json(); if (!r.ok) throw Object.assign(new Error(d.error || 'Request failed'), { status: r.status }); return d; }, [organisationId]);
  const load = useCallback(async () => {
    if (!organisationId) return;
    try { const s = await post({ action: 'status' }); setStatus(s); if (s.connection) { setReceipts((await post({ action: 'receipts' })).receipts); post({ action: 'summary' }).then(setSummary).catch(e => setMessage((e as Error).message)); } }
    catch (e) { if ((e as { status?: number }).status === 503) setUnavailable((e as Error).message); else setMessage((e as Error).message); }
  }, [organisationId, post]);
  useEffect(() => { load(); }, [load]);
  const execute = async (body: Record<string, unknown>, confirmText: string, done: () => void) => {
    if (!window.confirm(confirmText)) return;
    try { const d = await post({ ...body, approve: true, approvalId: crypto.randomUUID() }); setMessage(d.pending ? d.message : (d.replayed ? 'Already done. ' : '') + 'Receipt: ' + d.receipt.outcome + ' · ' + d.receipt.detail); done(); await load(); }
    catch (e) { setMessage((e as Error).message); }
  };
  if (!organisationId) return <section className="studio-section dependency-card"><h3>Revenue &amp; CRM</h3><p>Sign in to an organisation to connect its own HubSpot account.</p></section>;
  if (unavailable) return <section className="studio-section dependency-card"><h3>Revenue &amp; CRM</h3><p>Connecting each organisation&apos;s own HubSpot (OAuth, sealed tokens, approved and verified CRM writes) is built but not configured on this deployment ({unavailable}). The owner creates a HubSpot app with the redirect URI <code>https://vista.ambidexters.com/api/connections/hubspot/callback</code> and sets <code>HUBSPOT_CLIENT_ID</code>, <code>HUBSPOT_CLIENT_SECRET</code> and <code>VISTA_SUPABASE_SERVICE_ROLE_KEY</code> (see <code>docs/dependency-register.md</code>).</p></section>;
  if (!status) return <section className="studio-section"><p className="section-note">Loading the CRM connection…</p></section>;
  const money = (n: number) => n.toLocaleString('en-GB', { maximumFractionDigits: 0 });
  const stages = summary?.pipelines.find(p => p.id === deal.pipelineId)?.stages || [];
  return <div className="studio-panel">
    {message && <p className="lex-coverage" role="status">{message}</p>}
    <section className="studio-section" aria-label="HubSpot connection"><div className="discovery-head"><h3>HubSpot connection</h3><p className="section-note">This organisation&apos;s own HubSpot account. Values are measured in HubSpot; CRM changes need your approval, are deduplicated and are read back before they are receipted.</p></div>
      {!status.connection ? (status.canManage ? <button className="ghost-button" onClick={async () => { try { const r = await fetch('/api/connections/hubspot/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ organisationId }) }); const d = await r.json(); if (!r.ok) throw new Error(d.error); location.href = d.url; } catch (e) { setMessage((e as Error).message); } }}>Connect HubSpot</button> : <p className="rec-note">An owner or editor can connect HubSpot.</p>)
        : <><div className="pulse-schedule"><span>Connected: {status.connection.account}</span>{status.canManage && <button className="link-button" onClick={async () => { if (!window.confirm('Disconnect HubSpot? VisTa revokes its access at HubSpot.')) return; try { const d = await post({ action: 'disconnect' }); setMessage(d.revokedAtHubSpot ? 'Disconnected and revoked at HubSpot.' : 'Disconnected. Uninstall the app in HubSpot if it is still listed.'); setSummary(null); await load(); } catch (e) { setMessage((e as Error).message); } }}>Disconnect</button>}</div>
          <ul className="graph-list">{(status.manifest || []).map(c => <li key={c.label}><strong>{c.available ? '✓' : '—'}</strong><span>{c.label}</span><small>{c.available ? 'Granted' : c.needs.length ? 'Needs ' + c.needs.join(', ') : ''}{c.note ? ' · ' + c.note : ''}</small></li>)}</ul></>}
    </section>
    {summary && <section className="studio-section" aria-label="Revenue intelligence"><div className="discovery-head"><h3>Revenue intelligence</h3><p className="section-note"><strong>Measured</strong> · {summary.source} · {summary.observedAt.slice(0, 16).replace('T', ' ')} · {summary.coverage.contacts.analysed} of {summary.coverage.contacts.total} contacts, {summary.coverage.deals.analysed} of {summary.coverage.deals.total} deals analysed.</p></div>
      <div className="metric-row"><Metric label="Open deals" value={summary.pipeline.open}/><Metric label="Open pipeline value" value={summary.pipeline.openValue}/><Metric label="Weighted pipeline" value={summary.pipeline.weightedValue}/><Metric label="Won, last 90 days" value={summary.last90Days.won} note={'Value ' + money(summary.last90Days.wonValue)}/><Metric label="Win rate, last 90 days" value={summary.last90Days.winRate} suffix="%" decimals={1}/><Metric label="Median sales cycle" value={summary.last90Days.medianCycleDays} suffix=" days"/></div>
      <div className="finding-grid"><section><h5>Lifecycle stages</h5><ul className="graph-list">{summary.lifecycle.map(([k, n]) => <li key={k}><span>{lifecycleLabel[k] || k}</span><small>{n}</small></li>)}</ul><h5>Lead sources</h5><ul className="graph-list">{summary.leadSources.map(([k, n]) => <li key={k}><span>{k.replace(/_/g, ' ').toLowerCase()}</span><small>{n}</small></li>)}</ul></section>
        <section><h5>Open pipeline by stage</h5><div className="table-scroll"><table className="studio-table"><thead><tr><th scope="col">Stage</th><th scope="col">Deals</th><th scope="col">Value</th></tr></thead><tbody>{summary.pipeline.byStage.map(s => <tr key={s.stage}><th scope="row">{s.stage}</th><td>{s.deals}</td><td>{money(s.value)}</td></tr>)}</tbody></table></div></section></div>
      <p className="lex-method"><small>{summary.note}</small></p></section>}
    {status.connection && status.canManage && <section className="studio-section" aria-label="Record a qualified lead"><div className="discovery-head"><h3>Record a qualified lead</h3><p className="section-note">Finds the contact by email and the company by domain before creating anything, associates them and can add a follow-up task. Nothing is sent to the contact.</p></div>
      <form className="assumptions-bar" onSubmit={async e => { e.preventDefault(); try { setLeadPreview(await post({ action: 'preview-lead', lead })); } catch (err) { setMessage((err as Error).message); } }}>
        {([['email', 'Email (consented enquiry)'], ['firstName', 'First name'], ['lastName', 'Last name'], ['companyName', 'Company'], ['companyDomain', 'Company domain'], ['taskSubject', 'Follow-up task (optional)'], ['qualification', 'Qualification rationale']] as const).map(([k, label]) => <label key={k}>{label}<input value={lead[k]} onChange={e => { setLead({ ...lead, [k]: e.target.value }); setLeadPreview(null); }} type={k === 'email' ? 'email' : 'text'}/></label>)}
        <label>Lifecycle<select value={lead.lifecycle} onChange={e => { setLead({ ...lead, lifecycle: e.target.value }); setLeadPreview(null); }}>{['lead', 'marketingqualifiedlead', 'salesqualifiedlead'].map(l => <option key={l} value={l}>{lifecycleLabel[l]}</option>)}</select></label>
        <label>Task due<input type="date" value={lead.taskDue} onChange={e => { setLead({ ...lead, taskDue: e.target.value }); setLeadPreview(null); }}/></label>
        <button className="ghost-button" disabled={!lead.email}>Preview</button></form>
      {leadPreview && <div className="index-compare"><small><strong>Preview</strong> · steps: {leadPreview.steps.join(' → ')} · contact {leadPreview.existing.contact ? 'exists (HubSpot ID ' + leadPreview.existing.contact + ')' : 'new'} · company {lead.companyDomain ? (leadPreview.existing.company ? 'exists (ID ' + leadPreview.existing.company + ')' : 'new') : 'not set'}</small><p className="rec-note">{leadPreview.note}</p>
        <button className="ghost-button" onClick={() => execute({ action: 'record-lead', lead, proposalHash: leadPreview.proposalHash }, 'Record this lead in HubSpot? VisTa will ' + leadPreview.steps.join(', ') + ' and record an action receipt.', () => setLeadPreview(null))}>Approve and record</button></div>}
    </section>}
    {status.connection && status.canManage && summary && <section className="studio-section" aria-label="Create a deal"><div className="discovery-head"><h3>Create a deal</h3><p className="section-note">Validated against this account&apos;s pipelines and stages; an open deal with the same name in the pipeline is matched, not duplicated.</p></div>
      <form className="assumptions-bar" onSubmit={async e => { e.preventDefault(); try { setDealPreview(await post({ action: 'preview-deal', deal: { ...deal, amount: deal.amount === '' ? null : Number(deal.amount) } })); } catch (err) { setMessage((err as Error).message); } }}>
        <label>Deal name<input value={deal.name} onChange={e => { setDeal({ ...deal, name: e.target.value }); setDealPreview(null); }}/></label>
        <label>Amount<input type="number" min={0} value={deal.amount} onChange={e => { setDeal({ ...deal, amount: e.target.value }); setDealPreview(null); }}/></label>
        <label>Pipeline<select value={deal.pipelineId} onChange={e => { setDeal({ ...deal, pipelineId: e.target.value, stageId: '' }); setDealPreview(null); }}><option value="">Choose…</option>{summary.pipelines.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}</select></label>
        <label>Stage<select value={deal.stageId} onChange={e => { setDeal({ ...deal, stageId: e.target.value }); setDealPreview(null); }}><option value="">Choose…</option>{stages.map(s => <option key={s.id} value={s.id}>{s.label}{s.probability !== null ? ' (' + Math.round(s.probability * 100) + '%)' : ''}</option>)}</select></label>
        <label>Close date<input type="date" value={deal.closeDate} onChange={e => { setDeal({ ...deal, closeDate: e.target.value }); setDealPreview(null); }}/></label>
        <button className="ghost-button" disabled={!deal.name || !deal.pipelineId || !deal.stageId}>Preview</button></form>
      {dealPreview && <div className="index-compare"><small><strong>Preview</strong> · {dealPreview.deal.pipeline} · {dealPreview.deal.stage}{dealPreview.deal.amount !== null ? ' · ' + money(dealPreview.deal.amount) : ''}</small>
        <button className="ghost-button" onClick={() => execute({ action: 'create-deal', deal: { ...deal, amount: deal.amount === '' ? null : Number(deal.amount) }, proposalHash: dealPreview.proposalHash }, 'Create this deal in HubSpot? It is recorded as an action receipt.', () => setDealPreview(null))}>Approve and create</button></div>}
    </section>}
    {receipts.length > 0 && <section className="studio-section" aria-label="CRM receipts"><h3>CRM action receipts</h3><div className="table-scroll"><table className="studio-table"><thead><tr><th scope="col">Action</th><th scope="col">Outcome</th><th scope="col">When</th></tr></thead><tbody>{receipts.map(r => <tr key={r.id}><th scope="row">{r.action.replace('hubspot.', '')}</th><td><small>{r.outcome}{r.detail ? ' · ' + r.detail : ''}</small></td><td>{r.executed_at.slice(0, 16).replace('T', ' ')}</td></tr>)}</tbody></table></div></section>}
  </div>;
}
