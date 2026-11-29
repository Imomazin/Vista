/**
 * Stored Search Console history and rank tracking (R1; database/search-history.sql). The server copies
 * each organisation's daily Search Console rows (top queries by clicks, web search, final data) into
 * VisTa with the service role, so average-position trends continue beyond Google's 16-month window.
 * Reads run with the member's own session under row-level security. Values are Google's measurements:
 * average position is an average over impressions, not a ranking for every searcher.
 */
import { CloudError, provider } from "./cloud";
import { assess, type Signal } from "./intel/pulse";
import { serviceKey } from "./intel/spider";
import { googleOAuthConfig } from "./connections";
import { accessToken } from "./connections-store";
import { googleCaller, type GoogleCall } from "./search-console";

type Call = typeof provider;
export const historyLimits = { perDay: 250, backfillDays: 90, maxBackfillDays: 480, daysPerRun: 31, lagDays: 3, overlapDays: 3, batch: 500 } as const;
const DAY = 86400_000;
const ymd = (t: number) => new Date(t).toISOString().slice(0, 10);
const at = (d: string) => Date.parse(d + "T00:00:00Z");

/**
 * The days a sync run fetches. Google finalises data with a lag, so the last complete day is
 * `lagDays` ago, and each run re-reads the last `overlapDays` stored days to pick up late rows.
 */
export function syncWindow(syncedThrough: string | null, now: Date, opts: { backfillDays?: number; daysPerRun?: number } = {}) {
  const backfill = Math.max(1, Math.min(historyLimits.maxBackfillDays, Math.round(opts.backfillDays ?? historyLimits.backfillDays)));
  const perRun = Math.max(1, Math.min(historyLimits.daysPerRun, Math.round(opts.daysPerRun ?? historyLimits.daysPerRun)));
  const last = at(ymd(now.getTime())) - historyLimits.lagDays * DAY;
  const start = syncedThrough ? Math.max(at(syncedThrough) - (historyLimits.overlapDays - 1) * DAY, last - backfill * DAY + DAY) : last - backfill * DAY + DAY;
  if (start > last) return null;
  const end = Math.min(last, start + (perRun - 1) * DAY);
  const days: string[] = [];
  for (let t = start; t <= end; t += DAY) days.push(ymd(t));
  return { from: ymd(start), to: ymd(end), days, remaining: Math.round((last - end) / DAY) };
}

export type HistoryRow = { organisation_id: string; property: string; day: string; query: string; clicks: number; impressions: number; ctr: number; position: number };
type GscRow = { keys?: string[]; clicks?: number; impressions?: number; ctr?: number; position?: number };
/** Validated rows for one day; anything malformed is refused rather than stored. */
export function dayRows(organisationId: string, property: string, day: string, rows: GscRow[]): HistoryRow[] {
  return rows.map(r => {
    const query = String(r.keys?.[0] ?? "");
    const ok = query.length >= 1 && query.length <= 500 && Number.isInteger(r.clicks) && Number.isInteger(r.impressions) && (r.clicks as number) >= 0 && (r.impressions as number) >= 0
      && typeof r.ctr === "number" && r.ctr >= 0 && r.ctr <= 1 && typeof r.position === "number" && r.position >= 1;
    if (!ok) throw new CloudError("Search Console returned an invalid row; nothing was stored for " + day + ".", 502);
    return { organisation_id: organisationId, property, day, query, clicks: r.clicks as number, impressions: r.impressions as number, ctr: Math.round((r.ctr as number) * 10000) / 10000, position: Math.round((r.position as number) * 100) / 100 };
  });
}

export type SyncResult = { property: string; from: string | null; through: string | null; days: number; rows: number; remaining: number; upToDate: boolean; error?: string };

/** Copy the next window of daily rows into VisTa (service role). Days are stored in order; a failure stops at the last complete day. */
export async function syncSearchHistory(input: { g: GoogleCall; organisationId: string; property: string; call?: Call; now?: Date; backfillDays?: number; daysPerRun?: number; concurrency?: number }): Promise<SyncResult> {
  const call = input.call || provider, key = serviceKey();
  if (!key) throw new CloudError("Search history is not configured on this deployment.", 503);
  const { organisationId: org, property } = input, now = input.now || new Date();
  const filter = "organisation_id=eq." + org + "&property=eq." + encodeURIComponent(property);
  const state = ((await call("/rest/v1/vista_search_history_sync?select=synced_through,rows_written&" + filter, {}, key)) as { synced_through: string | null; rows_written: number }[] | null)?.[0];
  const win = syncWindow(state?.synced_through || null, now, input);
  if (!win) return { property, from: null, through: state?.synced_through || null, days: 0, rows: 0, remaining: 0, upToDate: true };
  const fetchDay = (day: string) => input.g("https://www.googleapis.com/webmasters/v3/sites/" + encodeURIComponent(property) + "/searchAnalytics/query", { method: "POST", body: JSON.stringify({ startDate: day, endDate: day, dimensions: ["query"], type: "web", dataState: "final", rowLimit: historyLimits.perDay }) })
    .then(d => dayRows(org, property, day, ((d as { rows?: GscRow[] } | null)?.rows) || []));
  // Fetch with bounded concurrency, then store contiguously from the first day.
  const results: (HistoryRow[] | Error)[] = new Array(win.days.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, Math.min(6, input.concurrency ?? 4)) }, async () => {
    while (next < win.days.length) { const i = next++; try { results[i] = await fetchDay(win.days[i]); } catch (e) { results[i] = e instanceof Error ? e : new Error(String(e)); } }
  }));
  let through = state?.synced_through || null, rows = 0, days = 0, error: string | undefined;
  for (let i = 0; i < win.days.length; i += 1) {
    const r = results[i];
    if (r instanceof Error) { error = r.message.slice(0, 300); break; }
    for (let b = 0; b < r.length; b += historyLimits.batch) await call("/rest/v1/vista_search_history?on_conflict=organisation_id,property,day,query", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify(r.slice(b, b + historyLimits.batch)) }, key);
    rows += r.length; days += 1;
    if (!through || win.days[i] > through) through = win.days[i];
  }
  await call("/rest/v1/vista_search_history_sync?on_conflict=organisation_id,property", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ organisation_id: org, property, synced_through: through, rows_written: Number(state?.rows_written || 0) + rows, last_run: now.toISOString(), last_error: error ?? null }) }, key);
  const remaining = through ? Math.max(0, Math.round((at(ymd(now.getTime())) - historyLimits.lagDays * DAY - at(through)) / DAY)) : win.remaining;
  return { property, from: win.from, through, days, rows, remaining, upToDate: !error && remaining === 0, ...(error ? { error } : {}) };
}

export type Mover = { query: string; impressions: number; clicks: number; recent_position: number; base_position: number; change: number; recent_days_observed: number; base_days_observed: number };
/** Queries whose average position moved most between the latest 7 stored days and the 28 before (member's session). */
export async function searchMovers(session: string, organisationId: string, property: string, call: Call = provider): Promise<Mover[]> {
  return ((await call("/rest/v1/rpc/vista_search_movers", { method: "POST", body: JSON.stringify({ org: organisationId, prop: property, recent_days: 7, base_days: 28, max_rows: 100 }) }, session)) as Mover[] | null) || [];
}

export type StoredTrend = { query: string; points: { date: string; position: number; clicks: number; impressions: number }[]; signal: Signal };
/** Stored daily average position per query since `days` ago, with a Pulse assessment (member's session). */
export async function storedTrends(session: string, organisationId: string, property: string, queries: string[], days: number, call: Call = provider, now = new Date()): Promise<{ since: string; trends: StoredTrend[] }> {
  const wanted = [...new Set(queries.map(q => q.trim()).filter(q => q.length >= 1 && q.length <= 500))].slice(0, 20);
  if (!wanted.length) throw new CloudError("Choose at least one query.", 400);
  const since = ymd(now.getTime() - Math.max(7, Math.min(1825, Math.round(days))) * DAY);
  const rows = ((await call("/rest/v1/rpc/vista_search_series", { method: "POST", body: JSON.stringify({ org: organisationId, prop: property, queries: wanted, since }) }, session)) as { day: string; query: string; clicks: number; impressions: number; position: number }[] | null) || [];
  const trends = wanted.map(q => {
    const points = rows.filter(r => r.query === q).map(r => ({ date: r.day, position: Math.round(r.position * 10) / 10, clicks: r.clicks, impressions: r.impressions }));
    return { query: q, points, signal: assess({ id: "stored-" + q, label: "Average position: " + q, unit: "", better: "lower", basis: "measured", points: points.map(p => ({ at: p.date, value: p.position, ref: q })) }) };
  });
  return { since, trends };
}

/** Scheduled daily copying runs only when explicitly enabled, independently of VisTa Spider. */
export function historyScheduled(env: Record<string, string | undefined> = process.env): boolean {
  if (env.VISTA_SEARCH_HISTORY_ENABLED !== "1" || !serviceKey(env)) return false;
  try { return Boolean(googleOAuthConfig(env)); } catch { return false; }
}

export type HistoryRun = { organisations: number; synced: number; rows: number; failed: number; deferred: number; expired: number };
/** Daily run over every organisation with a Google connection and a selected property (service role). */
export async function syncAllHistory(opts: { call?: Call; fetcher?: typeof fetch; budgetMs?: number; now?: Date } = {}): Promise<HistoryRun> {
  const call = opts.call || provider, key = serviceKey(), cfg = googleOAuthConfig();
  if (!key || !cfg) throw new CloudError("Search history is not configured on this deployment.", 503);
  const started = Date.now(), budget = opts.budgetMs ?? 25_000;
  const expired = Number(await call("/rest/v1/rpc/vista_search_history_retention", { method: "POST", body: "{}" }, key)) || 0;
  const conns = (((await call("/rest/v1/vista_connections?select=organisation_id,property&provider=eq.google", {}, key)) as { organisation_id: string; property: string | null }[] | null) || []).filter(c => c.property);
  const run: HistoryRun = { organisations: conns.length, synced: 0, rows: 0, failed: 0, deferred: 0, expired };
  for (const c of conns) {
    if (Date.now() - started > budget) { run.deferred += 1; continue; }
    try {
      const { token } = await accessToken(cfg, c.organisation_id, "google", call, opts.fetcher);
      const r = await syncSearchHistory({ g: googleCaller(token, opts.fetcher), organisationId: c.organisation_id, property: c.property as string, call, now: opts.now, daysPerRun: 7 });
      run.rows += r.rows;
      if (r.error) run.failed += 1; else run.synced += 1;
    } catch (e) {
      run.failed += 1;
      console.warn(JSON.stringify({ event: "vista.search-history.sync", organisationId: c.organisation_id, error: e instanceof Error ? e.message.slice(0, 160) : "unknown" }));
    }
  }
  return run;
}
