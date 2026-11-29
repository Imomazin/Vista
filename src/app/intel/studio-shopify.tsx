'use client';
import { useCallback, useEffect, useState } from 'react';

type Field = 'seo_title' | 'seo_description';
type Preview = { target: { kind: string; id: string; link: string; field: Field; label: string; defaultTitle: string }; before: string; after: string; unchanged: boolean; proposalHash: string };
type Receipt = { id: string; action: string; target: string; request: { before?: string; after?: string; revertOf?: string }; outcome: string; detail: string | null; executed_at: string; reversible: boolean };
const labels: Record<Field, string> = { seo_title: 'SEO title', seo_description: 'Meta description' };
const path = (u: string) => { try { return new URL(u).pathname; } catch { return u; } };

/** Shopify change flow: connect the organisation's store (OAuth), preview, approve, verify and revert SEO fields of products and collections. */
export default function ShopifyChanges({ organisationId, canManage }: { organisationId: string | null; canManage: boolean }) {
  const [connection, setConnection] = useState<{ account: string | null; connected_at: string } | null | undefined>(undefined);
  const [unavailable, setUnavailable] = useState('');
  const [shop, setShop] = useState('');
  const [change, setChange] = useState<{ url: string; field: Field; value: string }>({ url: '', field: 'seo_title', value: '' });
  const [preview, setPreview] = useState<Preview | null>(null);
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [message, setMessage] = useState(() => { try { const m = /shopify=(\w+)/.exec(location.hash)?.[1]; return m === 'connected' ? 'Shopify connected.' : m === 'failed' ? 'The Shopify connection could not be completed. Try again.' : ''; } catch { return ''; } });
  const post = useCallback(async (path: string, body: Record<string, unknown>) => { const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ organisationId, ...body }) }); const d = await r.json(); if (!r.ok) { const e = new Error(d.error || 'Request failed') as Error & { status?: number }; e.status = r.status; throw e; } return d; }, [organisationId]);
  const load = useCallback(async () => {
    if (!organisationId) return;
    try { const s = await post('/api/connections/shopify', { action: 'status' }); setConnection(s.connection); if (s.connection) setReceipts((await post('/api/connections/shopify', { action: 'receipts' })).receipts); }
    catch (e) { if ((e as { status?: number }).status === 503) setUnavailable((e as Error).message); else setMessage((e as Error).message); setConnection(null); }
  }, [organisationId, post]);
  useEffect(() => { load(); }, [load]);
  if (!organisationId) return null;
  if (unavailable) return <section className="studio-section dependency-card"><h3>Store changes (Shopify)</h3><p>Approved, reversible SEO changes to your own Shopify store are built but not active on this deployment ({unavailable}). The owner registers a Shopify app in the Dev Dashboard with the redirect URL <code>https://vista.ambidexters.com/api/connections/shopify/callback</code> and the scopes <code>read_products,write_products</code>, then sets <code>SHOPIFY_CLIENT_ID</code> and <code>SHOPIFY_CLIENT_SECRET</code>. See <code>docs/provider-setup.md</code>.</p></section>;
  if (connection === undefined) return null;
  const apply = async (body: Record<string, unknown>, confirmText: string) => {
    if (!window.confirm(confirmText)) return;
    try { const d = await post('/api/connections/shopify', { ...body, approve: true, approvalId: crypto.randomUUID() }); setMessage(d.pending ? d.message : (d.replayed ? 'Already applied. ' : '') + 'Action receipt: ' + d.receipt.action + ' · ' + d.receipt.outcome + ' · ' + d.receipt.detail); setPreview(null); await load(); }
    catch (e) { setMessage((e as Error).message); await load(); }
  };
  return <section className="studio-section" aria-label="Store changes (Shopify)"><div className="discovery-head"><h3>Store changes (Shopify)</h3><p className="section-note">SEO titles and meta descriptions of your own products and collections, through Shopify&apos;s Admin API: previewed, approved by you, read back to verify, and recorded with the previous value so they can be reverted. Nothing else in the store is changed.</p></div>
    {message && <p className="lex-coverage" role="status">{message}</p>}
    {!connection ? (canManage ? <form className="rec-add" onSubmit={async e => { e.preventDefault(); try { const d = await post('/api/connections/shopify/start', { shop }); location.href = d.url; } catch (err) { setMessage((err as Error).message); } }}>
      <input value={shop} onChange={e => setShop(e.target.value)} placeholder="your-store.myshopify.com" aria-label="Shopify store address"/>
      <button className="ghost-button" disabled={!shop.trim()}>Connect Shopify</button>
      <p className="rec-note">Shopify asks a store owner or staff member with app permissions to approve product access. VisTa stores the access token encrypted and revokes it when you disconnect.</p></form> : <p className="rec-note">An owner or editor can connect the organisation&apos;s Shopify store.</p>)
    : <>
      <div className="pulse-schedule"><span>Connected to {connection.account}</span>{canManage && <button className="link-button" onClick={async () => { if (!window.confirm('Disconnect Shopify? VisTa revokes its access at the store.')) return; try { const d = await post('/api/connections/shopify', { action: 'disconnect' }); setMessage(d.revokedAtShopify ? 'Disconnected and revoked at Shopify.' : 'Disconnected. Remove VisTa from the store’s apps if it is still listed.'); setReceipts([]); await load(); } catch (e) { setMessage((e as Error).message); } }}>Disconnect</button>}</div>
      {canManage && <form className="rec-add" onSubmit={async e => { e.preventDefault(); try { setPreview(await post('/api/connections/shopify', { action: 'preview', ...change })); } catch (err) { setMessage((err as Error).message); } }}>
        <input value={change.url} onChange={e => { setChange({ ...change, url: e.target.value }); setPreview(null); }} placeholder="Product or collection address, e.g. https://shop.example/products/trail-boot" aria-label="Product or collection address"/>
        <select value={change.field} onChange={e => { setChange({ ...change, field: e.target.value as Field }); setPreview(null); }} aria-label="Field to change">{(Object.keys(labels) as Field[]).map(f => <option key={f} value={f}>{labels[f]}</option>)}</select>
        <input value={change.value} onChange={e => { setChange({ ...change, value: e.target.value }); setPreview(null); }} placeholder={'New ' + labels[change.field].toLowerCase()} aria-label="New value" maxLength={change.field === 'seo_title' ? 70 : 320}/>
        <button className="ghost-button" disabled={!change.url.trim() || !change.value.trim()}>Preview</button></form>}
      {preview && <div className="index-compare"><a href={preview.target.link} target="_blank" rel="noopener noreferrer nofollow" className="rec-value">{preview.target.link}</a><small><strong>Preview</strong> · {preview.target.kind} “{preview.target.defaultTitle}” · {preview.target.label}</small><ul><li><strong>Now</strong><span>{preview.before || '(empty: Shopify uses the ' + preview.target.kind + ' title)'}</span><span aria-hidden="true">→</span><span>{preview.after}</span></li></ul>
        {preview.unchanged ? <p className="rec-note">Shopify already holds this value.</p> : <button className="ghost-button" onClick={() => apply({ action: 'apply', url: preview.target.link, field: preview.target.field, value: preview.after, expected: preview.before, proposalHash: preview.proposalHash }, 'Change the ' + preview.target.label.toLowerCase() + ' of ' + preview.target.link + ' to “' + preview.after + '”? This edits your live store and is recorded as an action receipt.')}>Approve and apply</button>}</div>}
      {receipts.length > 0 && <><h4 className="index-h">Action receipts</h4><div className="table-scroll"><table className="studio-table"><thead><tr><th scope="col">Change</th><th scope="col">Before → after</th><th scope="col">Outcome</th><th scope="col">When</th><th scope="col"><span className="sr-only">Revert</span></th></tr></thead><tbody>{receipts.map(r => <tr key={r.id}><th scope="row">{r.action.replace('shopify.', '')} · <a href={r.target} target="_blank" rel="noopener noreferrer nofollow">{path(r.target)}</a></th><td>{(r.request.before || '(empty)') + ' → ' + (r.request.after || '(empty)')}</td><td><small>{r.outcome}{r.detail ? ' · ' + r.detail : ''}</small></td><td>{r.executed_at.slice(0, 16).replace('T', ' ')}</td><td>{canManage && r.outcome === 'succeeded' && r.reversible && r.action !== 'shopify.revert' && !receipts.some(x => x.request.revertOf === r.id) && <button className="link-button" onClick={() => apply({ action: 'revert', receiptId: r.id }, 'Restore “' + (r.request.before || '') + '” on ' + r.target + '? This edits your live store and is recorded as an action receipt.')}>Revert</button>}</td></tr>)}</tbody></table></div></>}
    </>}
  </section>;
}
