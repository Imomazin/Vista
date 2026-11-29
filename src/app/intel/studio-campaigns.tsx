'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Investigation } from '@/lib/intel/model';
import { draftFromInvestigation, editorCsv, googleAdsOperations, limits, metaRequests, pausedOnly, supportedLocations, validateDraft, type CampaignDraft, type Platform, type SpecialCategory } from '@/lib/campaigns';
import { download, slug } from './chart-engine';

const categories: { id: SpecialCategory; label: string }[] = [
  { id: 'none', label: 'None of these' }, { id: 'EMPLOYMENT', label: 'Employment' }, { id: 'HOUSING', label: 'Housing' }, { id: 'FINANCIAL_PRODUCTS_SERVICES', label: 'Financial products or services' }, { id: 'ISSUES_ELECTIONS_POLITICS', label: 'Social issues, elections or politics' },
];
const lines = (s: string) => s.split('\n').map(x => x.trim()).filter(Boolean);
const host = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } };
/** Keywords in Google Ads notation: [exact] or plain text for phrase match. */
const keywordText = (k: CampaignDraft['keywords']) => k.map(x => x.match === 'EXACT' ? '[' + x.text + ']' : x.text).join('\n');
const parseKeywords = (s: string) => lines(s).map(l => /^\[.*\]$/.test(l) ? { text: l.slice(1, -1).trim(), match: 'EXACT' as const } : { text: l.replace(/^"|"$/g, ''), match: 'PHRASE' as const });

/** Campaign Studio (mandate §6): paid search and social drafts from the organisation's own website, created paused only. */
export default function CampaignStudio({ inv, onChange }: { inv: Investigation; onChange: (inv: Investigation) => void }) {
  const drafts = useMemo(() => inv.settings?.campaigns || [], [inv.settings?.campaigns]);
  const [openId, setOpenId] = useState<string | null>(drafts[0]?.id || null);
  const save = (next: CampaignDraft[]) => onChange({ ...inv, settings: { ...(inv.settings || {}), campaigns: next } });
  const update = (d: CampaignDraft) => save(drafts.map(x => x.id === d.id ? { ...d, updatedAt: new Date().toISOString() } : x));
  const create = (platform: Platform) => {
    const d = draftFromInvestigation({ brief: inv.brief, pages: inv.pages.map(p => ({ url: p.url, finalUrl: p.finalUrl, title: p.title, description: p.description, h1: p.h1, status: p.status, indexable: p.indexable })), currency: inv.settings?.currency }, platform, { id: crypto.randomUUID(), now: new Date() });
    save([d, ...drafts].slice(0, 20)); setOpenId(d.id);
  };
  const open = drafts.find(d => d.id === openId) || null;
  const pages = useMemo(() => inv.pages.filter(p => p.status < 300 && p.indexable).map(p => p.finalUrl).slice(0, 300), [inv.pages]);
  return <section className="studio-section" aria-label="Campaign Studio"><div className="discovery-head"><h3>Campaign Studio</h3><p className="section-note">Paid search and social drafts built from your own website text. VisTa creates campaigns <strong>paused</strong> and never enables them, raises a budget or changes live targeting. Nothing is spent until you enable a campaign in the ad platform after authorising the spend.</p></div>
    <div className="dependency-card campaign-dependencies"><p><strong>Platform connections are not active on this deployment.</strong> The paused-only adapters for Google Ads (one atomic request, validate-only dry run, read-back, undo while paused) and Meta (campaign, ad set, creative and ad in order, rolled back on failure, read-back) are built and fixture-tested. To activate them, the owner provides a Google Ads developer token and the organisation connects its Google Ads account, or a Meta app with <code>ads_management</code> approval plus the ad account and Page. Until then, export a draft and import it yourself; it stays paused.</p></div>
    <div className="pulse-schedule"><button className="ghost-button" onClick={() => create('google-ads')}>New Google Search draft</button><button className="ghost-button" onClick={() => create('meta')}>New Meta traffic draft</button>{drafts.length > 0 && <small>{drafts.length} draft{drafts.length === 1 ? '' : 's'} saved with this investigation</small>}</div>
    {drafts.length > 0 && <div className="kw-filters" role="toolbar" aria-label="Campaign drafts">{drafts.map(d => <button key={d.id} className={'filter-chip' + (openId === d.id ? ' active' : '')} aria-pressed={openId === d.id} onClick={() => setOpenId(d.id)}>{d.platform === 'google-ads' ? 'Google' : 'Meta'} · {d.name.slice(0, 48)} <em>{validateDraft(d, inv.brief.website).ok ? 'ready' : 'incomplete'}</em></button>)}</div>}
    {open && <DraftEditor key={open.id} draft={open} site={inv.brief.website} brand={inv.brief.brand} pages={pages} onSave={update} onDelete={() => { if (window.confirm('Delete the draft “' + open.name + '”? Nothing has been sent to an ad platform.')) { save(drafts.filter(x => x.id !== open.id)); setOpenId(null); } }}/>}
    <p className="lex-method"><small>Copy is taken from your pages&apos; titles, headings and descriptions and from the brief, in whole phrases and sentences; nothing is invented. Keywords come from the investigation&apos;s list and carry no search volume (VisTa does not estimate paid demand). Budgets are always entered by a person and capped per deployment. Political and issue advertising is refused.</small></p>
  </section>;
}

function DraftEditor({ draft, site, brand, pages, onSave, onDelete }: { draft: CampaignDraft; site: string; brand: string; pages: string[]; onSave: (d: CampaignDraft) => void; onDelete: () => void }) {
  const [d, setD] = useState(draft);
  const [kw, setKw] = useState(keywordText(draft.keywords));
  // Saving writes the whole investigation, so edits are saved after a pause in typing and when the editor closes.
  const pending = useRef<CampaignDraft | null>(null), saveRef = useRef(onSave);
  useEffect(() => { saveRef.current = onSave; }, [onSave]);
  useEffect(() => { if (!pending.current) return; const t = setTimeout(() => { if (pending.current) { saveRef.current(pending.current); pending.current = null; } }, 700); return () => clearTimeout(t); }, [d]);
  useEffect(() => () => { if (pending.current) saveRef.current(pending.current); }, []);
  const set = (patch: Partial<CampaignDraft>) => { const next = { ...d, ...patch }; setD(next); pending.current = next; };
  const v = validateDraft(d, site);
  const google = d.platform === 'google-ads';
  const request = google ? { mutateOperations: googleAdsOperations('0000000000', d), partialFailure: false } : (() => { const r = metaRequests('0000000000', '0000000000', d); return { campaign: r.campaign, adset: r.adset('{campaign id}'), creative: r.creative, ad: r.ad('{ad set id}', '{creative id}') }; })();
  const paused = pausedOnly(request);
  const count = (s: string, max: number) => <small className={s.length > max ? 'over' : ''}>{s.length}/{max}</small>;
  return <div className="campaign-editor">
    <div className="brief-grid">
      <label>Campaign name<input value={d.name} maxLength={120} onChange={e => set({ name: e.target.value })}/></label>
      <label>Landing page<select value={d.landingPage} onChange={e => set({ landingPage: e.target.value })}>{[...new Set([d.landingPage, ...pages])].map(p => <option key={p} value={p}>{p}</option>)}</select></label>
      <label>Currency<input value={d.currency} maxLength={3} onChange={e => set({ currency: e.target.value.toUpperCase().replace(/[^A-Z]/g, '') })}/></label>
      <label>Proposed daily budget<input type="number" min={0} step={1} value={d.dailyBudget ?? ''} placeholder="Enter an amount" onChange={e => set({ dailyBudget: e.target.value === '' ? null : Number(e.target.value) })}/></label>
      {google && <label>Maximum cost per click<input type="number" min={0} step={0.05} value={d.maxCpc ?? ''} placeholder="Enter an amount" onChange={e => set({ maxCpc: e.target.value === '' ? null : Number(e.target.value) })}/></label>}
      <label>Locations (country codes)<input value={d.locations.join(', ')} onChange={e => set({ locations: [...new Set(e.target.value.toUpperCase().split(/[\s,]+/).filter(Boolean))] })} placeholder={supportedLocations.slice(0, 6).join(', ')}/></label>
      <label>Language<select value={d.language} onChange={e => set({ language: e.target.value })}>{[['en', 'English'], ['fr', 'French'], ['de', 'German'], ['es', 'Spanish'], ['it', 'Italian'], ['nl', 'Dutch'], ['pt', 'Portuguese']].map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
      <label>Special ad category<select value={d.specialCategory ?? ''} onChange={e => set({ specialCategory: (e.target.value || null) as SpecialCategory | null })}><option value="">Declare one…</option>{categories.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}</select></label>
    </div>
    {google ? <div className="brief-grid campaign-copy">
      <label>Headlines, one per line (3–15, at most {limits.headline} characters)<textarea rows={8} value={d.headlines.join('\n')} onChange={e => set({ headlines: e.target.value.split('\n').map(x => x.slice(0, 60)) })} onBlur={() => set({ headlines: lines(d.headlines.join('\n')) })}/><span className="campaign-counts">{d.headlines.filter(Boolean).map((h, i) => <span key={i}>{count(h, limits.headline)}</span>)}</span></label>
      <label>Descriptions, one per line (2–4, at most {limits.description} characters)<textarea rows={5} value={d.descriptions.join('\n')} onChange={e => set({ descriptions: e.target.value.split('\n').map(x => x.slice(0, 180)) })} onBlur={() => set({ descriptions: lines(d.descriptions.join('\n')) })}/><span className="campaign-counts">{d.descriptions.filter(Boolean).map((h, i) => <span key={i}>{count(h, limits.description)}</span>)}</span></label>
      <label>Keywords, one per line: plain for phrase match, [brackets] for exact<textarea rows={6} value={kw} onChange={e => { setKw(e.target.value); set({ keywords: parseKeywords(e.target.value) }); }}/></label>
      <label>Display path<span className="campaign-paths"><input value={d.path1} maxLength={15} onChange={e => set({ path1: e.target.value.replace(/[\s/]/g, '') })} aria-label="Display path 1"/><input value={d.path2} maxLength={15} onChange={e => set({ path2: e.target.value.replace(/[\s/]/g, '') })} aria-label="Display path 2"/></span></label>
    </div> : <div className="brief-grid campaign-copy">
      <label>Primary text<textarea rows={4} value={d.primaryText} onChange={e => set({ primaryText: e.target.value.slice(0, 600) })}/>{count(d.primaryText, limits.metaPrimary)}</label>
      <label>Headline<input value={d.headline} onChange={e => set({ headline: e.target.value.slice(0, 120) })}/>{count(d.headline, limits.metaHeadline)}</label>
    </div>}
    {(v.errors.length > 0 || v.warnings.length > 0) && <ul className="campaign-checks">{v.errors.map(e => <li key={e} className="error">{e}</li>)}{v.warnings.map(w => <li key={w} className="warn">{w}</li>)}</ul>}
    <h4 className="index-h">Preview</h4>
    {google ? <div className="ad-preview google"><small>Sponsored · {host(d.landingPage)}{d.path1 ? '/' + d.path1 : ''}{d.path2 ? '/' + d.path2 : ''}</small><strong>{d.headlines.filter(Boolean).slice(0, 3).join(' | ') || 'Add headlines'}</strong><p>{d.descriptions.filter(Boolean).slice(0, 2).join(' ') || 'Add descriptions'}</p><em>Google assembles headlines and descriptions in many combinations; this is one of them.</em></div>
      : <div className="ad-preview meta"><small><strong>{brand}</strong> · Sponsored</small><p>{d.primaryText || 'Add primary text'}</p><div className="ad-card"><small>{host(d.landingPage).toUpperCase()}</small><strong>{d.headline || 'Add a headline'}</strong><span>Learn more</span></div></div>}
    <details className="campaign-request"><summary>The exact request VisTa would send ({paused ? 'every serving entity PAUSED' : 'not paused-only: refused'})</summary><pre>{JSON.stringify(request, null, 1)}</pre></details>
    <div className="pulse-schedule">
      {google && <button className="ghost-button" disabled={!v.ok} onClick={() => download(new Blob([editorCsv(d)], { type: 'text/csv;charset=utf-8' }), slug(d.name) + '-google-ads-editor.csv')}>Download Google Ads Editor CSV</button>}
      <button className="ghost-button" disabled={!v.ok} onClick={() => download(new Blob([JSON.stringify({ draft: d, request, note: 'Every serving entity is created PAUSED. Enabling and spend are approved separately in the ad platform.' }, null, 2)], { type: 'application/json' }), slug(d.name) + '-request.json')}>Download request (JSON)</button>
      <button className="link-button" onClick={onDelete}>Delete draft</button>
      {!v.ok && <small>Resolve the {v.errors.length} issue{v.errors.length === 1 ? '' : 's'} above to export.</small>}
    </div>
    <p className="rec-note">Imports and future platform submissions stay paused. Review the Google Ads Editor column mapping on import, and check ad policy review in the platform before enabling.</p>
  </div>;
}
