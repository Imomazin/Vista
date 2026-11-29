/**
 * GA4 through an organisation's own Google connection (R1, read-only analytics scope). Lists the
 * properties the connected account can read (Analytics Admin API) and builds one measured report
 * from the Analytics Data API: sessions by default channel group and organic-search landing pages for
 * the last 28 complete days, and daily sessions over 90 days with VisTa Pulse anomaly detection.
 * Values are Google's, labelled as measured. Landing pages are paths without query strings, so URL
 * parameters (which can carry personal data) never leave Google.
 */
import { CloudError } from "./cloud";
import { assess, type Signal } from "./intel/pulse";
import type { GoogleCall } from "./search-console";

export const analyticsScope = "https://www.googleapis.com/auth/analytics.readonly";

/** "properties/123456" from "123456" or "properties/123456"; anything else is refused. */
export function analyticsProperty(value: unknown): string {
  const m = typeof value === "string" ? /^(?:properties\/)?(\d{4,25})$/.exec(value.trim()) : null;
  if (!m) throw new CloudError("Enter a GA4 property ID (digits, for example 123456789).", 400);
  return "properties/" + m[1];
}

export type AnalyticsProperty = { property: string; displayName: string; account: string };
export async function listAnalyticsProperties(g: GoogleCall): Promise<AnalyticsProperty[]> {
  const out: AnalyticsProperty[] = [];
  let pageToken = "";
  for (let page = 0; page < 5; page += 1) {
    const d = await g("https://analyticsadmin.googleapis.com/v1beta/accountSummaries?pageSize=200" + (pageToken ? "&pageToken=" + encodeURIComponent(pageToken) : "")) as { accountSummaries?: { displayName?: string; propertySummaries?: { property?: string; displayName?: string }[] }[]; nextPageToken?: string } | null;
    for (const a of d?.accountSummaries || []) for (const p of a.propertySummaries || []) if (p.property && /^properties\/\d+$/.test(p.property)) out.push({ property: p.property, displayName: p.displayName || p.property, account: a.displayName || "" });
    if (!d?.nextPageToken) break;
    pageToken = d.nextPageToken;
  }
  return out;
}

type Row = { dimensionValues?: { value?: string }[]; metricValues?: { value?: string }[] };
type Report = { rows?: Row[]; rowCount?: number; metadata?: { timeZone?: string; currencyCode?: string } };
const num = (v: string | undefined) => { const n = v === undefined || v.trim() === "" ? NaN : Number(v); if (!Number.isFinite(n) || n < 0) throw new CloudError("Google Analytics returned invalid metrics.", 502); return n; };
const ymd = (d: Date) => d.toISOString().slice(0, 10);

export type ChannelRow = { channel: string; sessions: number; engagedSessions: number; engagementRate: number; totalUsers: number; keyEvents: number };
export type LandingRow = { page: string; sessions: number; engagementRate: number; keyEvents: number };
export type AnalyticsReport = {
  source: string; property: string; period: { startDate: string; endDate: string }; trendPeriod: { startDate: string; endDate: string };
  observedAt: string; timeZone: string | null; channels: ChannelRow[]; organicLandingPages: LandingRow[]; truncated: boolean;
  trends: { sessions: Signal; organic: Signal }; note: string;
};

/** One batch request (three reports) for the property. */
export async function analyticsReport(g: GoogleCall, property: string, now = new Date()): Promise<AnalyticsReport> {
  const prop = analyticsProperty(property);
  const end = new Date(now.getTime() - 86400_000), start = new Date(end.getTime() - 27 * 86400_000), trendStart = new Date(end.getTime() - 89 * 86400_000);
  const period = { startDate: ymd(start), endDate: ymd(end) }, trendPeriod = { startDate: ymd(trendStart), endDate: ymd(end) };
  const organic = { filter: { fieldName: "sessionDefaultChannelGroup", stringFilter: { matchType: "EXACT", value: "Organic Search" } } };
  const d = await g("https://analyticsdata.googleapis.com/v1beta/" + prop + ":batchRunReports", { method: "POST", body: JSON.stringify({ requests: [
    { dateRanges: [period], dimensions: [{ name: "sessionDefaultChannelGroup" }], metrics: ["sessions", "engagedSessions", "engagementRate", "totalUsers", "keyEvents"].map(name => ({ name })), orderBys: [{ metric: { metricName: "sessions" }, desc: true }], limit: 25 },
    { dateRanges: [period], dimensions: [{ name: "landingPage" }], metrics: ["sessions", "engagementRate", "keyEvents"].map(name => ({ name })), dimensionFilter: organic, orderBys: [{ metric: { metricName: "sessions" }, desc: true }], limit: 50 },
    { dateRanges: [trendPeriod], dimensions: [{ name: "date" }, { name: "sessionDefaultChannelGroup" }], metrics: [{ name: "sessions" }], orderBys: [{ dimension: { dimensionName: "date" } }], limit: 5000 },
  ] }) }) as { reports?: Report[] } | null;
  const [channels, landing, daily] = d?.reports || [];
  if (!channels || !landing || !daily) throw new CloudError("Google Analytics returned an incomplete report.", 502);
  const dim = (r: Row, i = 0) => String(r.dimensionValues?.[i]?.value || "");
  const met = (r: Row, i: number) => num(r.metricValues?.[i]?.value);
  const totals = new Map<string, { all: number; organic: number }>();
  for (const r of daily.rows || []) {
    const date = dim(r), t = totals.get(date) || { all: 0, organic: 0 }, s = met(r, 0);
    t.all += s; if (dim(r, 1) === "Organic Search") t.organic += s;
    totals.set(date, t);
  }
  const days = [...totals.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([date, t]) => ({ at: date.slice(0, 4) + "-" + date.slice(4, 6) + "-" + date.slice(6, 8), ...t }));
  const trend = (id: string, label: string, pick: (x: { all: number; organic: number }) => number) => assess({ id, label, unit: "", better: "higher", basis: "measured", points: days.map(x => ({ at: x.at, value: pick(x), ref: prop })) });
  return {
    source: "Google Analytics Data API (organisation connection)", property: prop, period, trendPeriod, observedAt: now.toISOString(), timeZone: channels.metadata?.timeZone || null,
    channels: (channels.rows || []).map(r => ({ channel: dim(r) || "(not set)", sessions: met(r, 0), engagedSessions: met(r, 1), engagementRate: Math.round(met(r, 2) * 1000) / 1000, totalUsers: met(r, 3), keyEvents: met(r, 4) })),
    organicLandingPages: (landing.rows || []).map(r => ({ page: dim(r) || "(not set)", sessions: met(r, 0), engagementRate: Math.round(met(r, 1) * 1000) / 1000, keyEvents: met(r, 2) })),
    truncated: (typeof channels.rowCount === "number" && channels.rowCount > (channels.rows || []).length) || (typeof landing.rowCount === "number" && landing.rowCount > (landing.rows || []).length),
    trends: { sessions: trend("ga4-sessions", "Daily sessions", x => x.all), organic: trend("ga4-organic", "Daily organic-search sessions", x => x.organic) },
    note: "Measured by Google Analytics for this property, in the property's time zone. Users can appear in several channels, so user counts must not be summed. Key events are the events the property marks as key events. Landing pages are shown without query strings. Anomalies compare the latest day with the median and MAD of earlier days.",
  };
}
