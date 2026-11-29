'use client';
import { useCallback, useEffect, useState } from 'react';

type Match = { path: string; occurrences: number; lines: { line: number; before: string; after: string }[] };
type Preview = { repo: string; base: string; matches: Match[]; scanned: number; candidates: number; truncated: boolean; proposalHash: string | null };
type Receipt = { id: string; action: string; outcome: string; detail: string | null; executed_at: string };
type Status = { number: number; url: string; state: string; merged: boolean; checks: { total: number; passed: number; failed: number; pending: number }; deployments: { environment: string; state: string; url: string | null }[]; productionVerified: boolean; intervention: { measuring: boolean } | null };

/** A bounded, approved remediation as a GitHub pull request: find, preview, approve, open, then follow merge and deployment. */
export function GitHubChange({ organisationId, rule, interventionId, initialFind = '', onDone }: { organisationId: string; rule: string; interventionId?: string; initialFind?: string; onDone: (m: string) => void }) {
  const [form, setForm] = useState({ find: initialFind, replace: '', pathPrefix: '', title: '' });
  const [preview, setPreview] = useState<Preview | null>(null);
  const post = async (body: Record<string, unknown>) => { const r = await fetch('/api/remediation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ organisationId, rule, interventionId, ...form, ...body }) }); const d = await r.json(); if (!r.ok) throw new Error(d.error || 'Request failed'); return d; };
  return <div className="activation-exec">
    <form className="assumptions-bar" onSubmit={async e => { e.preventDefault(); try { setPreview(await post({ action: 'preview' })); } catch (err) { onDone((err as Error).message); } }}>
      <label>Exact text to find<input value={form.find} onChange={e => { setForm({ ...form, find: e.target.value }); setPreview(null); }}/></label>
      <label>Replace with<input value={form.replace} onChange={e => { setForm({ ...form, replace: e.target.value }); setPreview(null); }}/></label>
      <label>Only under path (optional)<input value={form.pathPrefix} onChange={e => { setForm({ ...form, pathPrefix: e.target.value }); setPreview(null); }} placeholder="for example app/ or content/"/></label>
      <label>Pull request title<input value={form.title} onChange={e => setForm({ ...form, title: e.target.value })} placeholder="VisTa: fix title length"/></label>
      <button className="ghost-button" disabled={form.find.length < 3 || form.find === form.replace}>Preview</button></form>
    {preview && <div className="index-compare"><small><strong>Preview</strong> · {preview.repo} · base {preview.base} · {preview.scanned} of {preview.candidates} text files scanned{preview.truncated ? ' (narrow with a path to scan the rest)' : ''}</small>
      {preview.matches.length ? <ul>{preview.matches.map(m => <li key={m.path}><strong>{m.path}</strong><span>{m.occurrences} place{m.occurrences === 1 ? '' : 's'}</span>{m.lines.map(l => <small key={l.line} className="activation-instructions">{'line ' + l.line + '\n- ' + l.before + '\n+ ' + l.after}</small>)}</li>)}</ul> : <p className="rec-note">The text was not found in the scanned files.</p>}
      {preview.proposalHash && <button className="ghost-button" onClick={async () => {
        if (!window.confirm('Open a pull request on ' + preview.repo + ' changing ' + preview.matches.length + ' file(s)? VisTa commits to a new vista/ branch only; you merge in GitHub after tests and the preview deployment.')) return;
        try { const d = await post({ action: 'open-pr', approve: true, approvalId: crypto.randomUUID(), proposalHash: preview.proposalHash }); onDone(d.pending ? d.message : 'Receipt: ' + d.receipt.outcome + ' · ' + d.receipt.detail); setPreview(null); }
        catch (err) { onDone((err as Error).message); }
      }}>Approve and open pull request</button>}</div>}
  </div>;
}

/** Website repository (GitHub): install the app, choose the repository, propose changes, follow pull requests. */
export default function GitHubRemediation({ organisationId, canManage }: { organisationId: string | null; canManage: boolean }) {
  const [state, setState] = useState<{ connection: { account: string | null; property: string | null } | null; canManage: boolean } | null>(null);
  const [unavailable, setUnavailable] = useState('');
  const [repos, setRepos] = useState<{ repo: string; defaultBranch: string; private: boolean }[] | null>(null);
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [statuses, setStatuses] = useState<Record<string, Status>>({});
  const [message, setMessage] = useState(() => { try { const m = /github=(\w+)/.exec(location.hash)?.[1]; return m === 'connected' ? 'GitHub connected.' : m === 'failed' ? 'The GitHub installation could not be confirmed.' : ''; } catch { return ''; } });
  const post = useCallback(async (body: Record<string, unknown>) => { const r = await fetch('/api/remediation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ organisationId, ...body }) }); const d = await r.json(); if (!r.ok) throw Object.assign(new Error(d.error || 'Request failed'), { status: r.status }); return d; }, [organisationId]);
  const load = useCallback(async () => { if (!organisationId) return; try { const s = await post({ action: 'status' }); setState(s); if (s.connection) setReceipts((await post({ action: 'receipts' })).receipts); } catch (e) { if ((e as { status?: number }).status === 503) setUnavailable((e as Error).message); else setMessage((e as Error).message); } }, [organisationId, post]);
  useEffect(() => { load(); }, [load]);
  if (!organisationId) return null;
  if (unavailable) return <section className="studio-section dependency-card"><h3>Website repository (GitHub)</h3><p>Approved remediation through pull requests is built but not configured on this deployment ({unavailable}). The owner registers a GitHub App and sets its variables; see <code>docs/provider-setup.md</code>.</p></section>;
  if (!state) return null;
  const c = state.connection;
  return <section className="studio-section" aria-label="Website repository (GitHub)"><div className="discovery-head"><h3>Website repository (GitHub)</h3><p className="section-note">For websites managed in a repository: VisTa proposes a bounded, exact text change, you approve it, and VisTa opens a pull request on its own branch. It never writes to the default branch; you merge in GitHub after tests and the preview deployment.</p></div>
    {message && <p className="lex-coverage" role="status">{message}</p>}
    {!c ? (canManage && state.canManage ? <button className="ghost-button" onClick={async () => { try { const r = await fetch('/api/connections/github/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ organisationId }) }); const d = await r.json(); if (!r.ok) throw new Error(d.error); location.href = d.url; } catch (e) { setMessage((e as Error).message); } }}>Install the VisTa GitHub App</button> : <p className="rec-note">An owner or editor can connect the website&apos;s repository.</p>)
      : <>
        <div className="pulse-schedule"><span>Installed on {c.account}{c.property ? ' · ' + c.property : ''}</span>{state.canManage && <button className="link-button" onClick={async () => { try { setRepos((await post({ action: 'repositories' })).repositories); } catch (e) { setMessage((e as Error).message); } }}>{c.property ? 'Change repository' : 'Choose the repository'}</button>}</div>
        {repos && <ul className="graph-list">{repos.map(r => <li key={r.repo}><button className="link-button" onClick={async () => { try { await post({ action: 'select-repository', repo: r.repo }); setRepos(null); setMessage('Repository selected: ' + r.repo + '.'); await load(); } catch (e) { setMessage((e as Error).message); } }}>{r.repo}</button><small>{r.private ? 'private' : 'public'} · default {r.defaultBranch}</small></li>)}</ul>}
        {c.property && state.canManage && <GitHubChange organisationId={organisationId} rule="fix" onDone={m => { setMessage(m); load(); }}/>}
        {receipts.length > 0 && <div className="table-scroll"><table className="studio-table"><thead><tr><th scope="col">Pull request</th><th scope="col">Outcome</th><th scope="col">Merge and deployment</th></tr></thead><tbody>{receipts.map(r => { const s = statuses[r.id]; return <tr key={r.id}><th scope="row"><small>{r.detail}</small></th><td>{r.outcome}</td><td>{s ? <small>{s.merged ? 'Merged' : s.state === 'closed' ? 'Closed without merging' : 'Open'} · checks {s.checks.passed}/{s.checks.total} passed{s.checks.failed ? ', ' + s.checks.failed + ' failed' : ''}{s.deployments.length ? ' · ' + s.deployments.map(d => d.environment + ' ' + d.state).join(', ') : ''}{s.productionVerified ? ' · production deployment verified' : ''}{s.intervention ? ' · intervention executed' + (s.intervention.measuring ? ', measuring' : '') : ''}</small> : r.outcome !== 'failed' && <button className="link-button" onClick={async () => { try { const st = await post({ action: 'pr-status', receiptId: r.id }); setStatuses({ ...statuses, [r.id]: st }); } catch (e) { setMessage((e as Error).message); } }}>Check status</button>}</td></tr>; })}</tbody></table></div>}
      </>}
  </section>;
}
