/**
 * Keyword performance dashboard (mandate §5) from the organisation's own Search Console: the last 28
 * complete days against the 28 before, with the same filters (web search, final data). Every value is
 * Google's measurement. Average position is an impression-weighted average over the period, not a live
 * ranking for every searcher. Opportunity rules are transparent and benchmarked against the property's
 * own data, never against invented industry figures.
 */
import { CloudError } from "./cloud";
import type { GoogleCall } from "./search-console";

type Row = { keys: string[]; clicks: number; impressions: number; ctr: number; position: number };
const DAY = 86400_000, ymd = (t: number) => new Date(t).toISOString().slice(0, 10);
/** Two equal, adjacent 28-day windows ending three days ago (Search Console finalisation lag). */
export function periods(now: Date) {
  const end = Date.parse(ymd(now.getTime())) - 3 * DAY;
  return { current: { startDate: ymd(end - 27 * DAY), endDate: ymd(end) }, previous: { startDate: ymd(end - 55 * DAY), endDate: ymd(end - 28 * DAY) } };
}
const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : 0; };
const band = (position: number) => position <= 3 ? "1–3" : position <= 6 ? "4–6" : position <= 10 ? "7–10" : position <= 20 ? "11–20" : "21+";

export type QueryChange = { query: string; clicks: number; impressions: number; ctr: number; position: number; previous: { clicks: number; impressions: number; position: number } | null; positionChange: number | null; clicksChange: number };
export type Dashboard = ReturnType<typeof analyse>;
export type InterventionRef = { id: string; title: string; status: string; updated_at: string; targets: { url: string }[] };
/** URLs compare without fragment, query-less trailing slash differences or letter case in the host. */
export const samePage = (a: string) => { try { const u = new URL(a); u.hash = ""; return (u.origin.toLowerCase() + u.pathname.replace(/\/+$/, "") + u.search) || a; } catch { return a.replace(/\/+$/, ""); } };

/** Pure analysis of the fetched rows (exported for tests). */
export function analyse(input: { current: Row[]; previous: Row[]; pagesCurrent: Row[]; pagesPrevious: Row[]; queryPages: Row[]; devices: Row[]; countries: Row[]; interventions?: InterventionRef[] }) {
  const prev = new Map(input.previous.map(r => [r.keys[0], r]));
  const queries: QueryChange[] = input.current.map(r => {
    const p = prev.get(r.keys[0]);
    return { query: r.keys[0], clicks: r.clicks, impressions: r.impressions, ctr: round(r.ctr * 100, 2), position: round(r.position), previous: p ? { clicks: p.clicks, impressions: p.impressions, position: round(p.position) } : null, positionChange: p ? round(r.position - p.position) : null, clicksChange: r.clicks - (p?.clicks || 0) };
  });
  const enough = (q: QueryChange) => q.impressions >= 50 && (q.previous?.impressions || 0) >= 50;
  // Lower position numbers are better: a negative change is an improvement.
  const improving = queries.filter(q => enough(q) && (q.positionChange ?? 0) <= -1).sort((a, b) => (a.positionChange! - b.positionChange!) || b.impressions - a.impressions).slice(0, 25);
  const declining = queries.filter(q => enough(q) && (q.positionChange ?? 0) >= 1).sort((a, b) => (b.positionChange! - a.positionChange!) || b.impressions - a.impressions).slice(0, 25);
  // CTR benchmark: the property's own median CTR for queries in the same position band.
  const bands = new Map<string, number[]>();
  for (const q of queries.filter(x => x.impressions >= 30)) bands.set(band(q.position), [...(bands.get(band(q.position)) || []), q.ctr]);
  const benchmark = Object.fromEntries([...bands].map(([k, v]) => [k, round(median(v), 2)]));
  const lowCtr = queries.filter(q => q.impressions >= 100 && (bands.get(band(q.position))?.length || 0) >= 5 && q.ctr < benchmark[band(q.position)] * 0.5)
    .map(q => ({ ...q, band: band(q.position), bandMedianCtr: benchmark[band(q.position)] })).sort((a, b) => b.impressions - a.impressions).slice(0, 25);
  const curSet = new Map(input.current.map(r => [r.keys[0], r]));
  const emerging = queries.filter(q => q.impressions >= 20 && (!q.previous || q.previous.impressions < 5)).sort((a, b) => b.impressions - a.impressions).slice(0, 25);
  const losing = input.previous.filter(p => p.impressions >= 20 && (curSet.get(p.keys[0])?.impressions || 0) < p.impressions * 0.2)
    .map(p => ({ query: p.keys[0], previousImpressions: p.impressions, impressions: curSet.get(p.keys[0])?.impressions || 0, previousPosition: round(p.position) })).sort((a, b) => b.previousImpressions - a.previousImpressions).slice(0, 25);
  // Content decay: pages whose clicks fell by at least 30% (with at least 100 earlier impressions).
  const pageCur = new Map(input.pagesCurrent.map(r => [r.keys[0], r]));
  const decay = input.pagesPrevious.filter(p => p.impressions >= 100 && p.clicks >= 10).map(p => { const c = pageCur.get(p.keys[0]); return { page: p.keys[0], clicks: c?.clicks || 0, previousClicks: p.clicks, impressions: c?.impressions || 0, previousImpressions: p.impressions, change: round(((c?.clicks || 0) - p.clicks) / p.clicks * 100) }; })
    .filter(x => x.change <= -30).sort((a, b) => a.change - b.change).slice(0, 25);
  // Cannibalisation: a query where two or more pages each take at least 20% of its impressions.
  const byQuery = new Map<string, Row[]>();
  for (const r of input.queryPages) byQuery.set(r.keys[0], [...(byQuery.get(r.keys[0]) || []), r]);
  const cannibalisation = [...byQuery].map(([query, rows]) => { const total = rows.reduce((s, r) => s + r.impressions, 0); const pages = rows.filter(r => total && r.impressions / total >= 0.2).map(r => ({ page: r.keys[1], impressions: r.impressions, share: round(r.impressions / total * 100), position: round(r.position) })); return { query, impressions: total, pages }; })
    .filter(x => x.impressions >= 50 && x.pages.length >= 2).sort((a, b) => b.impressions - a.impressions).slice(0, 20);
  const landing = new Map<string, { page: string; clicks: number; impressions: number }>();
  for (const r of input.queryPages) { const best = landing.get(r.keys[0]); if (!best || r.clicks > best.clicks || (r.clicks === best.clicks && r.impressions > best.impressions)) landing.set(r.keys[0], { page: r.keys[1], clicks: r.clicks, impressions: r.impressions }); }
  const total = (rows: Row[]) => ({ clicks: rows.reduce((s, r) => s + r.clicks, 0), impressions: rows.reduce((s, r) => s + r.impressions, 0) });
  const segment = (rows: Row[]) => { const t = total(rows); return rows.map(r => ({ key: r.keys[0], clicks: r.clicks, impressions: r.impressions, ctr: round(r.ctr * 100, 2), position: round(r.position), share: t.clicks ? round(r.clicks / t.clicks * 100) : 0 })).sort((a, b) => b.clicks - a.clicks); };
  const withLanding = <T extends { query: string }>(xs: T[]) => xs.map(x => ({ ...x, landingPage: landing.get(x.query)?.page || null }));
  // Intervention history: interventions whose targets include a page Google measured, with that page's
  // clicks in both periods. This is observation alongside the change, not attribution to it.
  const curBy = new Map(input.pagesCurrent.map(r => [samePage(r.keys[0]), r])), prevBy = new Map(input.pagesPrevious.map(r => [samePage(r.keys[0]), r]));
  const interventionHistory = (input.interventions || []).filter(i => ["executed", "measuring", "measured", "reported_done"].includes(i.status)).map(i => {
    const pages = [...new Set(i.targets.map(t => samePage(t.url)))].map(k => ({ key: k, now: curBy.get(k), before: prevBy.get(k) }))
      .filter(x => x.now || x.before).slice(0, 10).map(x => ({ page: x.now?.keys[0] || x.before!.keys[0], clicks: x.now?.clicks || 0, previousClicks: x.before?.clicks || 0, impressions: x.now?.impressions || 0, previousImpressions: x.before?.impressions || 0 }));
    return { id: i.id, title: i.title, status: i.status, updatedAt: i.updated_at, verified: i.status !== "reported_done", pages };
  }).filter(i => i.pages.length).slice(0, 25);
  const touched = new Map<string, { id: string; title: string; status: string }>();
  for (const i of interventionHistory) for (const p of i.pages) touched.set(samePage(p.page), { id: i.id, title: i.title, status: i.status });
  const note = <T extends { page: string }>(xs: T[]) => xs.map(x => ({ ...x, intervention: touched.get(samePage(x.page)) || null }));
  return {
    totals: { current: total(input.current), previous: total(input.previous), queries: input.current.length },
    improving: withLanding(improving), declining: withLanding(declining), lowCtr: withLanding(lowCtr), ctrBenchmark: benchmark, emerging: withLanding(emerging), losing, decay: note(decay), cannibalisation, interventionHistory,
    devices: segment(input.devices), countries: segment(input.countries).slice(0, 10),
  };
}

const Q = (property: string) => "https://www.googleapis.com/webmasters/v3/sites/" + encodeURIComponent(property) + "/searchAnalytics/query";
/** Fetch the dashboard for a property: seven bounded Search Console requests over two equal periods. */
export async function keywordDashboard(g: GoogleCall, property: string, now = new Date(), interventions: InterventionRef[] = []) {
  if (!property) throw new CloudError("Choose a Search Console property first.", 400);
  const p = periods(now);
  const q = (period: { startDate: string; endDate: string }, dimensions: string[], rowLimit: number) =>
    g(Q(property), { method: "POST", body: JSON.stringify({ ...period, dimensions, type: "web", dataState: "final", rowLimit }) }).then(d => ((d as { rows?: Row[] } | null)?.rows) || []);
  const [current, previous, pagesCurrent, pagesPrevious, queryPages, devices, countries] = await Promise.all([
    q(p.current, ["query"], 5000), q(p.previous, ["query"], 5000), q(p.current, ["page"], 2000), q(p.previous, ["page"], 2000), q(p.current, ["query", "page"], 10000), q(p.current, ["device"], 10), q(p.current, ["country"], 50),
  ]);
  return {
    source: "Google Search Console API (organisation connection)", property, periods: p, observedAt: now.toISOString(), ...analyse({ current, previous, pagesCurrent, pagesPrevious, queryPages, devices, countries, interventions }),
    method: "Measured by Google for web search, final data, over two equal 28-day periods ending three days ago. Average position is Google's impression-weighted average, not a live ranking. Improving and declining need at least 50 impressions in both periods and a change of at least one position. Low CTR means below half the property's own median CTR for queries in the same position band (at least 100 impressions). Emerging means 20 or more impressions now and fewer than 5 before. Losing means at least 20 impressions before and under 20% of that now. Decay means pages whose clicks fell by 30% or more. Cannibalisation means two or more pages each take at least 20% of a query's impressions. Google omits rare queries for privacy, so totals by query are lower than property totals. Intervention history shows measured pages next to the changes made to them; it is observation, not proof that a change caused a movement (Impact Intelligence compares against a baseline and control pages for that).",
  };
}
