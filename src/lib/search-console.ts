/**
 * Search Console through an organisation's own Google connection (R1): URL Inspection, daily
 * position trends per query, and sitemap listing and submission. Values are measured by Google and
 * labelled as such; positions are Google's average positions, not a rank for every searcher.
 * Sitemap submission is a write: it needs the optional write scope, an explicit approval for each
 * submission, and an action receipt.
 */
import { CloudError } from "./cloud";
import { assess, type Signal } from "./intel/pulse";

export const writeScope = "https://www.googleapis.com/auth/webmasters";
export type GoogleCall = (url: string, init?: RequestInit) => Promise<unknown>;

/** A bearer-authorised JSON call to Google with a timeout; errors become user-facing messages. */
export function googleCaller(token: string, fetcher: typeof fetch = fetch, service = "Google Search Console"): GoogleCall {
  return async (url, init = {}) => {
    const r = await fetcher(url, { ...init, cache: "no-store", signal: AbortSignal.timeout(20000), headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", ...(init.headers || {}) } });
    if (r.status === 204) return null;
    const data = await r.json().catch(() => ({})) as { error?: { message?: string; status?: string } };
    if (!r.ok) throw new CloudError(service + ": " + (data.error?.message || "HTTP " + r.status).slice(0, 200), r.status === 403 ? 403 : r.status === 429 ? 429 : 502);
    return data;
  };
}

/** Whether a URL belongs to a Search Console property ("sc-domain:example.com" or a URL prefix). */
export function inProperty(property: string, url: string): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (!/^https?:$/.test(u.protocol)) return false;
  if (property.startsWith("sc-domain:")) { const d = property.slice(10).toLowerCase(); const h = u.hostname.toLowerCase(); return h === d || h.endsWith("." + d); }
  return u.href.startsWith(property);
}

export type Inspection = {
  url: string; verdict: string; coverageState: string; indexingState: string; robotsTxtState: string; pageFetchState: string;
  lastCrawlTime: string | null; googleCanonical: string | null; userCanonical: string | null; crawledAs: string | null; link: string | null; inspectedAt: string;
};
export async function inspectUrl(g: GoogleCall, property: string, url: string, now = new Date()): Promise<Inspection> {
  if (!inProperty(property, url)) throw new CloudError("The URL is not part of the selected Search Console property.", 400);
  const d = await g("https://searchconsole.googleapis.com/v1/urlInspection/index:inspect", { method: "POST", body: JSON.stringify({ inspectionUrl: url, siteUrl: property, languageCode: "en-GB" }) }) as { inspectionResult?: { inspectionResultLink?: string; indexStatusResult?: Record<string, string> } };
  const s = d.inspectionResult?.indexStatusResult || {};
  return { url, verdict: s.verdict || "VERDICT_UNSPECIFIED", coverageState: s.coverageState || "", indexingState: s.indexingState || "", robotsTxtState: s.robotsTxtState || "", pageFetchState: s.pageFetchState || "", lastCrawlTime: s.lastCrawlTime || null, googleCanonical: s.googleCanonical || null, userCanonical: s.userCanonical || null, crawledAs: s.crawledAs || null, link: d.inspectionResult?.inspectionResultLink || null, inspectedAt: now.toISOString() };
}

const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export type Trend = { query: string; points: { date: string; position: number; clicks: number; impressions: number }[]; signal: Signal };
/** Daily average position for each query over the last `days` days, with a Pulse assessment. */
export async function positionTrends(g: GoogleCall, property: string, queries: string[], days = 90, now = new Date()): Promise<{ period: { startDate: string; endDate: string }; trends: Trend[] }> {
  const wanted = [...new Set(queries.map(q => q.trim().toLowerCase()).filter(Boolean))].slice(0, 20);
  if (!wanted.length) throw new CloudError("Choose at least one query to track.", 400);
  // Search Console data lags by about two days.
  const end = new Date(now.getTime() - 2 * 86400_000), start = new Date(end.getTime() - (days - 1) * 86400_000);
  const period = { startDate: start.toISOString().slice(0, 10), endDate: end.toISOString().slice(0, 10) };
  const d = await g("https://www.googleapis.com/webmasters/v3/sites/" + encodeURIComponent(property) + "/searchAnalytics/query", { method: "POST", body: JSON.stringify({ ...period, dimensions: ["date", "query"], dimensionFilterGroups: [{ filters: [{ dimension: "query", operator: "includingRegex", expression: "^(" + wanted.map(reEscape).join("|") + ")$" }] }], rowLimit: 25000 }) }) as { rows?: { keys: string[]; clicks: number; impressions: number; position: number }[] };
  const by = new Map<string, Trend["points"]>(wanted.map(q => [q, []]));
  for (const r of d.rows || []) { const [date, q] = r.keys; by.get(q.toLowerCase())?.push({ date, position: Math.round(r.position * 10) / 10, clicks: r.clicks, impressions: r.impressions }); }
  const trends = wanted.map(q => {
    const points = (by.get(q) || []).sort((a, b) => a.date.localeCompare(b.date));
    return { query: q, points, signal: assess({ id: "pos-" + q, label: "Average position: " + q, unit: "", better: "lower", basis: "measured", points: points.map(p => ({ at: p.date, value: p.position, ref: q })) }) };
  });
  return { period, trends };
}

export type SitemapEntry = { path: string; lastSubmitted: string | null; lastDownloaded: string | null; isPending: boolean; warnings: number; errors: number };
export async function listSitemaps(g: GoogleCall, property: string): Promise<SitemapEntry[]> {
  const d = await g("https://www.googleapis.com/webmasters/v3/sites/" + encodeURIComponent(property) + "/sitemaps") as { sitemap?: { path: string; lastSubmitted?: string; lastDownloaded?: string; isPending?: boolean; warnings?: string; errors?: string }[] };
  return (d.sitemap || []).map(s => ({ path: s.path, lastSubmitted: s.lastSubmitted || null, lastDownloaded: s.lastDownloaded || null, isPending: Boolean(s.isPending), warnings: Number(s.warnings || 0), errors: Number(s.errors || 0) }));
}

export type SitemapProposal = { provider: "google"; action: "search-console.sitemap.submit"; target: string; request: { property: string; sitemap: string } };
export type ProviderOutcome = { outcome: "succeeded" | "failed" | "unverified"; detail: string; reversible: boolean; undo: string };
const sitemapResource = (property: string, sitemap: string) => "https://www.googleapis.com/webmasters/v3/sites/" + encodeURIComponent(property) + "/sitemaps/" + encodeURIComponent(sitemap);
export const sitemapUndo = "Remove the sitemap from the property (Search Console sitemaps.delete).";

/**
 * The proposal for submitting a sitemap: refused without approval, without the write scope, or for a
 * sitemap outside the property. The request holds only the property and the sitemap address.
 */
export function sitemapProposal(input: { property: string; sitemap: string; scopes: string[]; approved: boolean }): SitemapProposal {
  if (!input.approved) throw new CloudError("Submitting a sitemap changes your Search Console property: approve the submission first.", 400);
  if (!input.scopes.includes(writeScope)) throw new CloudError("Sitemap submission needs write access. Reconnect Google with “Allow sitemap submission”.", 403);
  if (!inProperty(input.property, input.sitemap) || !/\.xml(\.gz)?(\?.*)?$|sitemap/i.test(input.sitemap)) throw new CloudError("The sitemap must be an XML sitemap URL within the selected property.", 400);
  return { provider: "google", action: "search-console.sitemap.submit", target: input.sitemap, request: { property: input.property, sitemap: input.sitemap } };
}

/** Whether Google lists the sitemap for the property ("absent" only on Google's 404). */
export async function sitemapStatus(g: GoogleCall, property: string, sitemap: string): Promise<{ listed: boolean; lastSubmitted: string | null }> {
  try {
    const d = await g(sitemapResource(property, sitemap)) as { path?: string; lastSubmitted?: string } | null;
    return { listed: d?.path === sitemap, lastSubmitted: d?.lastSubmitted || null };
  } catch (e) {
    if (/HTTP 404|not found/i.test((e as Error).message)) return { listed: false, lastSubmitted: null };
    throw e;
  }
}

/**
 * Submit the approved sitemap and verify it. Success only when Google accepts it and then lists it;
 * accepted but not listed is reported as unverified, never as success. Provider errors are thrown.
 */
export async function performSitemapSubmission(g: GoogleCall, proposal: SitemapProposal): Promise<ProviderOutcome> {
  const { property, sitemap } = proposal.request;
  await g(sitemapResource(property, sitemap), { method: "PUT" });
  try {
    const s = await sitemapStatus(g, property, sitemap);
    if (s.listed) return { outcome: "succeeded", detail: "Google accepted the submission and lists the sitemap" + (s.lastSubmitted ? " (last submitted " + s.lastSubmitted + ")" : "") + ".", reversible: true, undo: sitemapUndo };
    return { outcome: "unverified", detail: "Google accepted the submission, but the follow-up read did not list the sitemap.", reversible: false, undo: sitemapUndo };
  } catch { return { outcome: "unverified", detail: "Google accepted the submission; the follow-up read was not available.", reversible: false, undo: sitemapUndo }; }
}
