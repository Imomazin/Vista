'use client';
import { useEffect, useState } from 'react';

type State = { id: string; label: string; engines: number[]; state: 'ready' | 'blocked' | 'disabled' | 'not built'; missing: string[]; note?: string };
type Report = { checkedAt: string; summary: { ready: number; blocked: number; disabled: number; notBuilt: number }; capabilities: State[]; note: string };
const label: Record<State['state'], string> = { ready: 'Ready (configured)', blocked: 'Blocked', disabled: 'Disabled by flag', 'not built': 'Not built' };

/** Deployment health (owner only): what each capability still needs, so nothing unavailable looks operational. */
export default function HealthPanel({ organisationId }: { organisationId: string }) {
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState('');
  const [inviteEmail,setInviteEmail]=useState('');
  const [inviteName,setInviteName]=useState('');
  const [inviteBusy,setInviteBusy]=useState(false);
  const [inviteMessage,setInviteMessage]=useState('');
  const [inviteConfirmed,setInviteConfirmed]=useState(false);
  const invite=async(action:'create'|'revoke')=>{
    setInviteBusy(true);setInviteMessage('');
    try{const r=await fetch('/api/cloud/customer-invitations',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({organisationId,action,email:inviteEmail,name:inviteName,confirm:inviteConfirmed})});const d=await r.json();if(!r.ok)throw Error(d.error||'Invitation failed.');setInviteMessage(action==='create'?'Invitation saved for seven days. Share https://vista.ambidexters.com/login with the invited customer. No email was sent.':'Pending invitation revoked.');setInviteConfirmed(false);}
    catch(e){setInviteMessage(e instanceof Error?e.message:'Invitation failed.');}finally{setInviteBusy(false);}
  };
  const [billingError, setBillingError] = useState('');
  const [billingBusy, setBillingBusy] = useState(false);
  const [billingPlan, setBillingPlan] = useState('basic');
  const [billingCycle, setBillingCycle] = useState('monthly');
  const startTestCheckout = async () => {
    setBillingBusy(true);setBillingError('');
    try { const r=await fetch('/api/billing/test-checkout',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({organisationId,plan:billingPlan,cycle:billingCycle,attempt:crypto.randomUUID()})});const d=await r.json();if(!r.ok)throw new Error(d.error||'Test checkout is unavailable.');const u=new URL(d.url);if(u.protocol!=='https:'||u.hostname!=='checkout.stripe.com'||u.port||u.username||u.password)throw new Error('Unexpected checkout destination.');window.location.assign(u.href); }
    catch(e){setBillingError(e instanceof Error?e.message:'Test checkout failed.');}finally{setBillingBusy(false);}
  };
  const load = () => fetch('/api/health?organisationId=' + organisationId, { cache: 'no-store' }).then(async r => { const d = await r.json(); if (!r.ok) throw new Error(d.error || 'Health is unavailable.'); setReport(d); setError(''); }).catch(e => setError((e as Error).message));
  useEffect(() => { load(); }, [organisationId]); // eslint-disable-line react-hooks/exhaustive-deps
  return <section className="studio-section" aria-label="Deployment health"><div className="discovery-head"><h3>Deployment health</h3><p className="section-note">{report?.note || 'What each capability needs on this deployment.'}</p></div>
    {error && <p className="rec-note">{error}</p>}
    {report?.capabilities.some(c=>c.id==='customer-invitations'&&c.state==='ready')&&<div className="discovery-head"><h4>Founding customer access</h4><p className="section-note">Create a seven-day invitation for an approved customer. Their verified email establishes a separate organisation on first sign-in. No payment or external message is sent.</p><label>Customer email<input type="email" value={inviteEmail} onChange={e=>{setInviteEmail(e.target.value);setInviteConfirmed(false)}}/></label><label>Organisation name<input value={inviteName} maxLength={160} onChange={e=>{setInviteName(e.target.value);setInviteConfirmed(false)}}/></label><label><input type="checkbox" checked={inviteConfirmed} onChange={e=>setInviteConfirmed(e.target.checked)}/> I have approved this customer's founding access.</label><button type="button" disabled={inviteBusy||!inviteConfirmed||!inviteEmail||!inviteName} onClick={()=>void invite('create')}>Create invitation</button><button type="button" disabled={inviteBusy||!inviteEmail} onClick={()=>void invite('revoke')}>Revoke pending invitation</button>{inviteMessage&&<p role="status">{inviteMessage}</p>}</div>}
    {report?.capabilities.some(c=>c.id==='stripe-test-checkout'&&c.state==='ready')&&<div className="discovery-head"><h4>Stripe sandbox</h4><p className="section-note">Operator only. Uses simulated payment details; no real charges or changes to access.</p><label>Test plan <select value={billingPlan} onChange={e=>setBillingPlan(e.target.value)}><option value="basic">Basic</option><option value="standard">Standard</option><option value="platinum">Platinum</option></select></label><label>Billing interval <select value={billingCycle} onChange={e=>setBillingCycle(e.target.value)}><option value="monthly">Monthly</option><option value="annual">Annual</option></select></label><button type="button" className="link-button" disabled={billingBusy} onClick={startTestCheckout}>{billingBusy?'Opening sandbox…':'Open Stripe test checkout'}</button>{billingError&&<p role="alert">{billingError}</p>}</div>}
    {report && <><p className="lex-coverage">{report.summary.ready} ready · {report.summary.blocked} blocked · {report.summary.disabled} disabled · {report.summary.notBuilt} not built · checked {report.checkedAt.slice(0, 16).replace('T', ' ')} UTC <button className="link-button" onClick={load}>Check again</button></p>
      <div className="table-scroll"><table className="studio-table"><thead><tr><th scope="col">Capability</th><th scope="col">Engines</th><th scope="col">State</th><th scope="col">Still needed</th></tr></thead><tbody>{report.capabilities.map(c => <tr key={c.id} className={'health-' + c.state.replace(' ', '-')}><th scope="row">{c.label}</th><td>{c.engines.join(', ')}</td><td>{label[c.state]}</td><td><small>{c.missing.length ? c.missing.join('; ') : c.state === 'ready' ? 'Nothing: run its smoke test to live-test it.' : ''}{c.note ? (c.missing.length ? ' · ' : '') + c.note : ''}</small></td></tr>)}</tbody></table></div></>}
  </section>;
}
