'use client';
import { useEffect, useState } from 'react';

type Usage = { available: boolean; plan: string | null; limits: Record<string, number>; used: Record<string, number>; kinds: { kind: string; label: string; unit: string; cost: string }[]; note: string };

/** Usage and plan (mandate P4): this month's metered usage, the owner's limits and what each item costs to run. */
export default function UsagePanel({ organisationId }: { organisationId: string | null }) {
  const [usage, setUsage] = useState<Usage | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { if (!organisationId) return; fetch('/api/usage?organisationId=' + organisationId, { cache: 'no-store' }).then(async r => { const d = await r.json(); if (!r.ok) throw new Error(d.error || 'Usage is unavailable.'); setUsage(d); }).catch(e => setError((e as Error).message)); }, [organisationId]);
  if (!organisationId) return null;
  return <section className="studio-section" aria-label="Usage and plan"><div className="discovery-head"><h3>Usage and plan</h3><p className="section-note">{usage?.note || 'Metered usage for this organisation.'}</p></div>
    {error && <p className="rec-note">{error}</p>}
    {usage && !usage.available && <p className="rec-note">The usage ledger is not active on this deployment yet (database migration 14 and the service role). Nothing is limited meanwhile.</p>}
    {usage && <div className="table-scroll"><table className="studio-table"><thead><tr><th scope="col">Item</th><th scope="col">This month</th><th scope="col">Monthly limit</th><th scope="col">Cost basis</th></tr></thead><tbody>{usage.kinds.map(k => { const used = usage.used[k.kind] || 0, limit = usage.limits[k.kind]; return <tr key={k.kind}><th scope="row">{k.label}</th><td>{used.toLocaleString('en-GB')} {k.unit}</td><td>{limit ? limit.toLocaleString('en-GB') + ' ' + k.unit + (used >= limit ? ' · reached' : ' · ' + (limit - used).toLocaleString('en-GB') + ' left') : 'Not limited'}</td><td><small>{k.cost}</small></td></tr>; })}</tbody></table></div>}
    {usage?.plan && <p className="rec-note">Plan: {usage.plan}. The owner sets limits per organisation; VisTa does not invent them.</p>}
  </section>;
}
