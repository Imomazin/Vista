'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';

type Field = 'title' | 'excerpt' | 'alt_text' | 'meta_description' | 'seo_title';
type Compat = { plugins: string[]; metaDescription: { writable: boolean; plugin: string | null; reason: string }; seoTitle: { writable: boolean; plugin: string | null; reason: string } };
type Preview = { target: { kind: string; id: number; link: string; field: Field; label: string }; before: string; after: string; unchanged: boolean; proposalHash: string };
type Receipt = { id: string; action: string; target: string; request: { field?: string; before?: string; after?: string; revertOf?: string }; outcome: string; detail: string | null; executed_at: string; reversible: boolean };
export type WpPage = { url: string; title: string; missingAlt: number };
const labels: Record<Field, string> = { title: 'Title', excerpt: 'Excerpt', alt_text: 'Image alternative text', meta_description: 'Meta description (SEO plugin)', seo_title: 'SEO title (SEO plugin)' };
const path = (u: string) => { try { return new URL(u).pathname; } catch { return u; } };

/** WordPress change flow (R1): connect a least-privilege account, preview, approve, verify and revert edits. */
export default function WordPressChanges({ organisationId, canManage, pages }: { organisationId: string | null; canManage: boolean; pages: WpPage[] }) {
  const [connection, setConnection] = useState<{ account: string | null; connected_at: string } | null | undefined>(undefined);
  const [unavailable, setUnavailable] = useState('');
  const [form, setForm] = useState({ site: '', username: '', applicationPassword: '' });
  const [change, setChange] = useState<{ url: string; field: Field; value: string }>({ url: '', field: 'title', value: '' });
  const [preview, setPreview] = useState<Preview | null>(null);
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [message, setMessage] = useState('');
  const [compat, setCompat] = useState<Compat | null>(null);
  const post = useCallback(async (body: Record<string, unknown>) => { const r = await fetch('/api/connections/wordpress', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ organisationId, ...body }) }); const d = await r.json(); if (!r.ok) { const e = new Error(d.error || 'Request failed') as Error & { status?: number }; e.status = r.status; throw e; } return d; }, [organisationId]);
  const load = useCallback(async () => {
    if (!organisationId) return;
    try { const s = await post({ action: 'status' }); setConnection(s.connection); if (s.connection) setReceipts((await post({ action: 'receipts' })).receipts); }
    catch (e) { if ((e as { status?: number }).status === 503) setUnavailable((e as Error).message); else setMessage((e as Error).message); setConnection(null); }
  }, [organisationId, post]);
  useEffect(() => { load(); }, [load]);
  // Suggestions from this investigation: titles outside 15–60 characters, and pages with images lacking alternative text.
  const suggestions = useMemo(() => pages.filter(p => !p.title || p.title.length > 60 || p.title.length < 15).slice(0, 6).map(p => ({ url: p.url, field: 'title' as Field, why: p.title ? 'title is ' + p.title.length + ' characters' : 'no title' })), [pages]);
  const imagePages = useMemo(() => pages.filter(p => p.missingAlt > 0).slice(0, 4), [pages]);
  if (!organisationId) return null;
  if (unavailable) return <section className="studio-section dependency-card"><h3>Website changes (WordPress)</h3><p>Approved, reversible edits to your own WordPress site are built but not active on this deployment ({unavailable}). The owner sets <code>VISTA_SUPABASE_SERVICE_ROLE_KEY</code>; the encryption key is already in place. See <code>docs/provider-setup.md</code>.</p></section>;
  if (connection === undefined) return null;
  const apply = async (body: Record<string, unknown>, confirmText: string) => {
    if (!window.confirm(confirmText)) return;
    try { const d = await post({ ...body, approve: true, approvalId: crypto.randomUUID() }); setMessage(d.pending ? d.message : (d.replayed ? 'Already applied. ' : '') + 'Action receipt: ' + d.receipt.action + ' · ' + d.receipt.outcome + ' · ' + d.receipt.detail); setPreview(null); await load(); }
    catch (e) { setMessage((e as Error).message); await load(); }
  };
  return <section className="studio-section" aria-label="Website changes (WordPress)"><div className="discovery-head"><h3>Website changes (WordPress)</h3><p className="section-note">Edits to your own WordPress site through its REST API: each change is previewed, approved by you, read back to verify, and recorded with the previous value so it can be reverted.</p></div>
    {message && <p className="lex-coverage" role="status">{message}</p>}
    {!connection ? (canManage ? <form className="rec-add" onSubmit={async e => { e.preventDefault(); try { const d = await post({ action: 'connect', ...form }); setForm({ site: '', username: '', applicationPassword: '' }); setMessage('Connected as ' + d.account + '.'); await load(); } catch (err) { setMessage((err as Error).message); } }}>
      <input value={form.site} onChange={e => setForm({ ...form, site: e.target.value })} placeholder="https://www.example.com" aria-label="WordPress site address"/>
      <input value={form.username} onChange={e => setForm({ ...form, username: e.target.value })} placeholder="WordPress username (Editor role)" aria-label="WordPress username" autoComplete="off"/>
      <input type="password" value={form.applicationPassword} onChange={e => setForm({ ...form, applicationPassword: e.target.value })} placeholder="Application Password" aria-label="WordPress Application Password" autoComplete="new-password"/>
      <button className="ghost-button" disabled={!form.site || !form.username || !form.applicationPassword}>Connect WordPress</button>
      <p className="rec-note">Create a dedicated user with the <strong>Editor</strong> role and an Application Password (Users → Profile → Application Passwords). VisTa refuses administrator accounts, stores the password encrypted, and revokes it when you disconnect.</p></form> : <p className="rec-note">An owner or editor can connect the organisation&apos;s WordPress site.</p>)
    : <>
      <div className="pulse-schedule"><span>Connected as {connection.account}</span>{canManage && <button className="link-button" onClick={async () => { if (!window.confirm('Disconnect WordPress? VisTa revokes its Application Password at the site.')) return; try { const d = await post({ action: 'disconnect' }); setMessage(d.revokedAtWordPress ? 'Disconnected and revoked at WordPress.' : 'Disconnected. Revoke the Application Password in WordPress if it is still listed.'); setReceipts([]); await load(); } catch (e) { setMessage((e as Error).message); } }}>Disconnect</button>}</div>
      {canManage && <>
        {(suggestions.length > 0 || imagePages.length > 0) && <ul className="graph-list">{suggestions.map(s => <li key={s.url}><button className="link-button" onClick={() => { setChange({ url: s.url, field: 'title', value: '' }); setPreview(null); }}>Fix the title of {path(s.url)}</button><small>{s.why} in this investigation</small></li>)}{imagePages.map(p => <li key={'img' + p.url}><span>{path(p.url)}</span><small>{p.missingAlt} image{p.missingAlt === 1 ? '' : 's'} without alternative text: enter each image&apos;s address with “Image alternative text”</small></li>)}</ul>}
        <div className="pulse-schedule"><button className="link-button" onClick={async () => { try { setCompat(await post({ action: 'compatibility' })); } catch (e) { setMessage((e as Error).message); } }}>Check SEO plugin compatibility</button>{compat && <small>{compat.plugins.length ? 'Detected: ' + compat.plugins.join(', ') : 'No SEO plugin detected'} · meta description {compat.metaDescription.writable ? 'writable (' + compat.metaDescription.plugin + ')' : 'not writable'} · SEO title {compat.seoTitle.writable ? 'writable' : 'not writable'}</small>}</div>
        {compat && (!compat.metaDescription.writable || !compat.seoTitle.writable) && <p className="rec-note">{!compat.metaDescription.writable ? compat.metaDescription.reason : compat.seoTitle.reason}</p>}
        <form className="rec-add" onSubmit={async e => { e.preventDefault(); try { setPreview(await post({ action: 'preview', ...change })); } catch (err) { setMessage((err as Error).message); } }}>
          <input value={change.url} onChange={e => { setChange({ ...change, url: e.target.value }); setPreview(null); }} placeholder="Page, post or image address on the site" aria-label="Address to change" list="vista-wp-pages"/>
          <datalist id="vista-wp-pages">{pages.slice(0, 200).map(p => <option key={p.url} value={p.url}/>)}</datalist>
          <select value={change.field} onChange={e => { setChange({ ...change, field: e.target.value as Field }); setPreview(null); }} aria-label="Field to change">{(Object.keys(labels) as Field[]).map(f => <option key={f} value={f}>{labels[f]}</option>)}</select>
          <input value={change.value} onChange={e => { setChange({ ...change, value: e.target.value }); setPreview(null); }} placeholder={'New ' + labels[change.field].toLowerCase()} aria-label="New value" maxLength={change.field === 'excerpt' ? 600 : change.field === 'alt_text' ? 250 : change.field === 'meta_description' ? 320 : 200}/>
          <button className="ghost-button" disabled={!change.url.trim() || !change.value.trim()}>Preview</button></form>
        {preview && <div className="index-compare"><a href={preview.target.link} target="_blank" rel="noopener noreferrer nofollow" className="rec-value">{preview.target.link}</a><small><strong>Preview</strong> · {preview.target.kind} {preview.target.id} · {preview.target.label}</small><ul><li><strong>Now</strong><span>{preview.before || '(empty)'}</span><span aria-hidden="true">→</span><span>{preview.after}</span></li></ul>
          {preview.unchanged ? <p className="rec-note">WordPress already holds this value.</p> : <button className="ghost-button" onClick={() => apply({ action: 'apply', url: preview.target.link, field: preview.target.field, value: preview.after, expected: preview.before, proposalHash: preview.proposalHash }, 'Change the ' + preview.target.label.toLowerCase() + ' of ' + preview.target.link + ' to “' + preview.after + '”? This edits your live website and is recorded as an action receipt.')}>Approve and apply</button>}</div>}
      </>}
      {receipts.length > 0 && <><h4 className="index-h">Action receipts</h4><div className="table-scroll"><table className="studio-table"><thead><tr><th scope="col">Change</th><th scope="col">Before → after</th><th scope="col">Outcome</th><th scope="col">When</th><th scope="col"><span className="sr-only">Revert</span></th></tr></thead><tbody>{receipts.map(r => <tr key={r.id}><th scope="row">{r.action.replace('wordpress.', '')} · <a href={r.target} target="_blank" rel="noopener noreferrer nofollow">{path(r.target)}</a></th><td>{(r.request.before || '(empty)') + ' → ' + (r.request.after || '(empty)')}</td><td><small>{r.outcome}{r.detail ? ' · ' + r.detail : ''}</small></td><td>{r.executed_at.slice(0, 16).replace('T', ' ')}</td><td>{canManage && r.outcome === 'succeeded' && r.reversible && r.action !== 'wordpress.revert' && !receipts.some(x => x.request.revertOf === r.id) && <button className="link-button" onClick={() => apply({ action: 'revert', receiptId: r.id }, 'Restore “' + (r.request.before || '') + '” on ' + r.target + '? This edits your live website and is recorded as an action receipt.')}>Revert</button>}</td></tr>)}</tbody></table></div></>}
    </>}
  </section>;
}
