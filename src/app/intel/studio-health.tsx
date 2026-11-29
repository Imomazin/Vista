'use client';
import { useEffect, useState } from 'react';

type State = { id: string; label: string; engines: number[]; state: 'ready' | 'blocked' | 'disabled' | 'not built'; missing: string[]; note?: string };
type Report = { checkedAt: string; summary: { ready: number; blocked: number; disabled: number; notBuilt: number }; capabilities: State[]; note: string };
const label: Record<State['state'], string> = { ready: 'Ready (configured)', blocked: 'Blocked', disabled: 'Disabled by flag', 'not built': 'Not built' };

/** Deployment health (owner only): what each capability still needs, so nothing unavailable looks operational. */
export default function HealthPanel({ organisationId }: { organisationId: string }) {
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState('');
  const load = () => fetch('/api/health?organisationId=' + organisationId, { cache: 'no-store' }).then(async r => { const d = await r.json(); if (!r.ok) throw new Error(d.error || 'Health is unavailable.'); setReport(d); setError(''); }).catch(e => setError((e as Error).message));
  useEffect(() => { load(); }, [organisationId]); // eslint-disable-line react-hooks/exhaustive-deps
  return <section className="studio-section" aria-label="Deployment health"><div className="discovery-head"><h3>Deployment health</h3><p className="section-note">{report?.note || 'What each capability needs on this deployment.'}</p></div>
    {error && <p className="rec-note">{error}</p>}
    {report && <><p className="lex-coverage">{report.summary.ready} ready · {report.summary.blocked} blocked · {report.summary.disabled} disabled · {report.summary.notBuilt} not built · checked {report.checkedAt.slice(0, 16).replace('T', ' ')} UTC <button className="link-button" onClick={load}>Check again</button></p>
      <div className="table-scroll"><table className="studio-table"><thead><tr><th scope="col">Capability</th><th scope="col">Engines</th><th scope="col">State</th><th scope="col">Still needed</th></tr></thead><tbody>{report.capabilities.map(c => <tr key={c.id} className={'health-' + c.state.replace(' ', '-')}><th scope="row">{c.label}</th><td>{c.engines.join(', ')}</td><td>{label[c.state]}</td><td><small>{c.missing.length ? c.missing.join('; ') : c.state === 'ready' ? 'Nothing: run its smoke test to live-test it.' : ''}{c.note ? (c.missing.length ? ' · ' : '') + c.note : ''}</small></td></tr>)}</tbody></table></div></>}
  </section>;
}
