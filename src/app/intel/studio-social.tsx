'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Investigation } from '@/lib/intel/model';
import { approvalValid, calendarIcs, channelLabels, channelLimits, composed, draftPost, planCsv, profilesFromSite, shareablePages, textHash, validatePost, type Channel, type SocialPost } from '@/lib/social';
import { download, slug } from './chart-engine';

const channels: Channel[] = ['linkedin', 'facebook', 'instagram', 'x'];
const local = (iso: string | null) => { if (!iso) return ''; const d = new Date(iso); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16); };
const path = (u: string) => { try { return new URL(u).pathname; } catch { return u; } };

/** Social Studio (mandate §7, organic): posts from the organisation's own pages, approved by a named person, planned on a calendar. */
export default function SocialStudio({ inv, onChange }: { inv: Investigation; onChange: (inv: Investigation) => void }) {
  const posts = useMemo(() => inv.settings?.social || [], [inv.settings?.social]);
  const save = (next: SocialPost[]) => onChange({ ...inv, settings: { ...(inv.settings || {}), social: next } });
  const pages = useMemo(() => shareablePages(inv.pages.map(p => ({ url: p.url, finalUrl: p.finalUrl, title: p.title, description: p.description, og: p.og, status: p.status, indexable: p.indexable, depth: p.depth }))).slice(0, 200), [inv.pages]);
  const profiles = useMemo(() => profilesFromSite(inv.pages.flatMap(p => [...(p.schema.organisation?.sameAs || []), ...p.links.external.map(l => l.url)])), [inv.pages]);
  const [pick, setPick] = useState<{ page: string; channels: Channel[]; campaign: string }>({ page: '', channels: ['linkedin'], campaign: '' });
  const [approver, setApprover] = useState(() => { try { return localStorage.getItem('vista-social-approver') || ''; } catch { return ''; } });
  const [filter, setFilter] = useState<'all' | 'draft' | 'approved'>('all');
  const site = inv.brief.website;
  const create = () => {
    const page = pages.find(p => (p.finalUrl || p.url) === (pick.page || (pages[0]?.finalUrl || pages[0]?.url)));
    if (!page) return;
    const made = pick.channels.map(c => draftPost(page, c, { id: crypto.randomUUID(), now: new Date(), keywords: inv.brief.keywords, campaign: pick.campaign || inv.brief.brand || 'vista' }));
    save([...made, ...posts].slice(0, 200));
  };
  const update = (p: SocialPost) => save(posts.map(x => x.id === p.id ? { ...p, updatedAt: new Date().toISOString() } : x));
  const shown = posts.filter(p => filter === 'all' || (filter === 'approved' ? p.status === 'approved' && approvalValid(p) : p.status === 'draft' || !approvalValid(p)))
    .slice().sort((a, b) => (a.scheduledFor || '9999').localeCompare(b.scheduledFor || '9999'));
  const ready = posts.filter(p => p.status === 'approved' && approvalValid(p)).length;
  return <section className="studio-section" aria-label="Social Studio"><div className="discovery-head"><h3>Social Studio</h3><p className="section-note">Organic posts drafted from your own pages, checked against each channel&apos;s limits, approved by a named person and planned on a calendar. VisTa does not publish or message anyone: export the approved plan to your calendar or scheduling tool.</p></div>
    <div className="pulse-schedule"><span>Profiles your site declares:</span>{profiles.length ? profiles.map(p => <a key={p.channel} className="link-button" href={p.url} target="_blank" rel="noopener noreferrer nofollow">{p.channel === 'x' ? 'X' : p.channel.charAt(0).toUpperCase() + p.channel.slice(1)} · {p.handle}</a>) : <small>none found in structured data or links. Add them as <code>sameAs</code> on your Organization schema.</small>}</div>
    {pages.length ? <div className="rec-add social-new">
      <select value={pick.page} onChange={e => setPick({ ...pick, page: e.target.value })} aria-label="Page to share">{pages.map(p => <option key={p.finalUrl || p.url} value={p.finalUrl || p.url}>{path(p.finalUrl || p.url)} · {(p.og?.title || p.title || '').slice(0, 60)}</option>)}</select>
      <input value={pick.campaign} onChange={e => setPick({ ...pick, campaign: e.target.value.slice(0, 60) })} placeholder="Campaign name for analytics (optional)" aria-label="Campaign name"/>
      <span className="social-channels" role="group" aria-label="Channels">{channels.map(c => <label key={c} className="check"><input type="checkbox" checked={pick.channels.includes(c)} onChange={e => setPick({ ...pick, channels: e.target.checked ? [...pick.channels, c] : pick.channels.filter(x => x !== c) })}/> {channelLabels[c]}</label>)}</span>
      <button className="ghost-button" disabled={!pick.channels.length} onClick={create}>Draft posts</button>
    </div> : <p className="rec-note">No published page with a title and description is available to share in this investigation.</p>}
    {posts.length > 0 && <>
      <div className="kw-filters" role="toolbar" aria-label="Post filters">{(['all', 'draft', 'approved'] as const).map(f => <button key={f} className={'filter-chip' + (filter === f ? ' active' : '')} aria-pressed={filter === f} onClick={() => setFilter(f)}>{f === 'all' ? 'All' : f === 'draft' ? 'Needs approval' : 'Approved'} <em>{f === 'all' ? posts.length : f === 'approved' ? ready : posts.length - ready}</em></button>)}</div>
      <label className="social-approver">Approving as<input value={approver} onChange={e => { setApprover(e.target.value.slice(0, 80)); try { localStorage.setItem('vista-social-approver', e.target.value.slice(0, 80)); } catch { /* optional */ } }} placeholder="Your name and role"/></label>
      <div className="social-grid">{shown.map(p => <PostCard key={p.id} post={p} site={site} approver={approver} onSave={update} onDelete={() => save(posts.filter(x => x.id !== p.id))}/>)}</div>
      <div className="pulse-schedule">
        <button className="ghost-button" disabled={!posts.some(p => p.scheduledFor)} onClick={() => download(new Blob([calendarIcs(posts.filter(p => p.status === 'approved' && approvalValid(p)), inv.brief.brand || 'VisTa')], { type: 'text/calendar' }), slug(inv.brief.brand || 'vista') + '-social-calendar.ics')}>Calendar of approved posts (.ics)</button>
        <button className="ghost-button" onClick={() => download(new Blob([planCsv(posts)], { type: 'text/csv;charset=utf-8' }), slug(inv.brief.brand || 'vista') + '-social-plan.csv')}>Plan (CSV)</button>
        <small>{ready} of {posts.length} approved</small>
      </div>
    </>}
    <p className="lex-method"><small>Post text comes from each page&apos;s own title and description in whole sentences; hashtags only from the investigation&apos;s keywords; links only to your site, tagged <code>utm_medium=organic_social</code> so GA4 attributes the visits. An approval is bound to the exact post: editing it withdraws the approval. Approvals are recorded in this investigation, not as server receipts; publishing through VisTa will need the channel connection and a server-verified approval.</small></p>
  </section>;
}

function PostCard({ post, site, approver, onSave, onDelete }: { post: SocialPost; site: string; approver: string; onSave: (p: SocialPost) => void; onDelete: () => void }) {
  const [p, setP] = useState(post);
  const pending = useRef<SocialPost | null>(null), saveRef = useRef(onSave);
  useEffect(() => { saveRef.current = onSave; }, [onSave]);
  useEffect(() => { if (!pending.current) return; const t = setTimeout(() => { if (pending.current) { saveRef.current(pending.current); pending.current = null; } }, 700); return () => clearTimeout(t); }, [p]);
  useEffect(() => () => { if (pending.current) saveRef.current(pending.current); }, []);
  const set = (patch: Partial<SocialPost>) => { const next = { ...p, ...patch }; setP(next); pending.current = next; };
  const v = validatePost(p, site);
  const approved = p.status === 'approved' && approvalValid(p);
  // A stale approval is re-approvable; any other error blocks approval.
  const blocking = v.errors.filter(e => !/changed after approval/.test(e));
  const lim = channelLimits[p.channel], length = composed(p).length;
  return <article className={'social-card' + (approved ? ' approved' : '')} aria-label={channelLabels[p.channel] + ' post'}>
    <header><strong>{channelLabels[p.channel]}</strong><small>{approved ? 'Approved by ' + p.approval!.by + ' · ' + p.approval!.at.slice(0, 10) : p.status === 'approved' ? 'Changed after approval' : 'Draft'}</small></header>
    {p.image && <img src={p.image} alt="" loading="lazy" referrerPolicy="no-referrer"/>}
    <textarea rows={6} value={p.text} onChange={e => set({ text: e.target.value.slice(0, lim.text + 500) })} aria-label="Post text"/>
    <input value={p.hashtags.join(' ')} onChange={e => set({ hashtags: e.target.value.split(/\s+/).filter(Boolean).map(h => h.startsWith('#') ? h : '#' + h).slice(0, 30) })} aria-label="Hashtags" placeholder="#Hashtags"/>
    <small className={length > lim.text ? 'over' : ''}>{length}/{lim.text} characters{p.channel === 'x' ? ' (links count as 23)' : ''} · links to {path(p.source.page)}</small>
    <label className="social-when">Scheduled<input type="datetime-local" value={local(p.scheduledFor)} onChange={e => set({ scheduledFor: e.target.value ? new Date(e.target.value).toISOString() : null })}/></label>
    {(v.errors.length > 0 || v.warnings.length > 0) && <ul className="campaign-checks">{v.errors.map(e => <li key={e} className="error">{e}</li>)}{v.warnings.map(w => <li key={w} className="warn">{w}</li>)}</ul>}
    <footer>
      {approved ? <button className="link-button" onClick={() => set({ status: 'draft', approval: null })}>Withdraw approval</button>
        : <button className="ghost-button" disabled={blocking.length > 0 || !approver.trim()} title={!approver.trim() ? 'Enter your name above to approve' : blocking[0]} onClick={() => { const next = { ...p, status: 'approved' as const }; set({ status: 'approved', approval: { by: approver.trim(), at: new Date().toISOString(), textHash: textHash(next) } }); }}>Approve</button>}
      <button className="link-button" onClick={() => navigator.clipboard?.writeText(composed(p))}>Copy text</button>
      <button className="link-button" onClick={() => { if (window.confirm('Delete this draft post?')) onDelete(); }}>Delete</button>
    </footer>
  </article>;
}
