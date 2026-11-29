/**
 * Activation Studio (mandate WS03 and WS07): turns findings into tenant-scoped interventions
 * (database/interventions.sql). It chooses a supported execution path where one exists, otherwise
 * writes exportable manual instructions (never marked as executed). It captures a Search Console
 * baseline before execution and compares an equal-length window afterwards. A pre/post comparison is
 * reported as an observed change, not as causal lift.
 */
import { CloudError } from "./cloud";
import type { Finding } from "./intel/model";
import type { GoogleCall } from "./search-console";

export type ActionType = "wordpress.title" | "wordpress.excerpt" | "wordpress.alt-text" | "search-console.sitemap" | "manual";
export type InterventionStatus = "proposed" | "approved" | "in_progress" | "reported_done" | "executed" | "measuring" | "measured" | "deferred" | "rejected" | "reverted";
export const statusLabels: Record<InterventionStatus, string> = { proposed: "Proposed", approved: "Approved", in_progress: "In progress", reported_done: "Reported done (manual)", executed: "Executed (receipt)", measuring: "Measuring", measured: "Measured", deferred: "Deferred", rejected: "Rejected", reverted: "Reverted" };
/** Transitions a person may make; execution and measurement are recorded only by the server. */
export const personTransitions: Partial<Record<InterventionStatus, InterventionStatus[]>> = {
  proposed: ["approved", "deferred", "rejected"], approved: ["in_progress", "reported_done", "deferred", "rejected"],
  in_progress: ["reported_done", "deferred", "approved"], reported_done: ["in_progress"], deferred: ["proposed"],
};

/** Findings VisTa can execute through a connected adapter; everything else gets manual instructions. */
const supported: Record<string, ActionType> = { "missing-titles": "wordpress.title", "title-length": "wordpress.title", "duplicate-titles": "wordpress.title", "image-alt": "wordpress.alt-text" };
export function actionFor(rule: string, connections: { wordpress: boolean }): ActionType {
  const a = supported[rule];
  return a && a.startsWith("wordpress.") && connections.wordpress ? a : "manual";
}

const searchModules = new Set(["on-page", "search", "content", "indexability", "architecture", "geo", "competitive"]);
/** Plain implementation steps with prerequisite and verification, for actions VisTa cannot execute itself. */
export function instructionsFor(f: Pick<Finding, "title" | "recommendation" | "affected" | "affectedCount" | "metric" | "module">, action: ActionType): string {
  const where = f.affected.slice(0, 15).map(a => "- " + a.url + (a.detail ? " (" + a.detail.slice(0, 120) + ")" : "")).join("\n");
  const how = action === "manual" ? "Make the change in the website's CMS or code, then mark it as reported done in VisTa." : "Execute it from VisTa: preview each page, approve, and VisTa reads the change back and records a receipt.";
  return [
    "Change: " + f.recommendation,
    "Where (" + f.affectedCount + " affected" + (f.affectedCount > 15 ? ", first 15 shown" : "") + "):\n" + (where || "- See the finding's evidence."),
    "How: " + how,
    "Prerequisite: access to the website" + (action === "manual" ? "'s CMS or repository." : " through the connected WordPress account (Editor role)."),
    "Verification: re-run the investigation; VisTa re-crawls the pages and checks " + f.metric.replace(/\.$/, "") + "." + (searchModules.has(f.module) ? " With Search Console connected, VisTa compares clicks and impressions for these pages with the baseline." : ""),
  ].join("\n\n").slice(0, 4000);
}

export type FindingSnapshot = Pick<Finding, "id" | "evidenceId" | "engine" | "title" | "severity" | "confidence" | "evidenceClass" | "summary" | "evidence" | "recommendation" | "metric" | "source" | "collectedAt" | "affected" | "affectedCount" | "module" | "impact" | "effort">;
/** The row an owner or editor inserts for a finding (validated; evidence is a bounded snapshot). */
export function interventionRow(f: FindingSnapshot, ctx: { organisationId: string; projectId: string; investigationId: string | null; userId: string; wordpress: boolean; ownerLabel?: string | null }) {
  if (!/^[a-z0-9][a-z0-9:._-]{1,79}$/.test(f.id)) throw new CloudError("This finding cannot be activated.", 400);
  if (!Number.isInteger(f.engine) || f.engine < 1 || f.engine > 9) throw new CloudError("This finding has no engine.", 400);
  const action = actionFor(f.id, ctx);
  const sev = { critical: 90, high: 75, medium: 55, low: 35, info: 15 }[f.severity] ?? 50;
  return {
    organisation_id: ctx.organisationId, project_id: ctx.projectId.slice(0, 80), investigation_id: ctx.investigationId?.slice(0, 80) || null,
    finding_rule: f.id, evidence_id: f.evidenceId?.slice(0, 120) || null, engine: f.engine, title: f.title.slice(0, 300), action_type: action,
    targets: f.affected.slice(0, 50).map(a => ({ url: String(a.url).slice(0, 2048), detail: String(a.detail || "").slice(0, 300) })),
    evidence: { summary: f.summary.slice(0, 1500), evidence: f.evidence.slice(0, 10).map(e => e.slice(0, 400)), severity: f.severity, confidence: f.confidence, evidenceClass: f.evidenceClass, source: f.source.slice(0, 300), collectedAt: f.collectedAt, affectedCount: f.affectedCount, module: f.module, impact: f.impact, effort: f.effort },
    hypothesis: ("If we " + f.recommendation.charAt(0).toLowerCase() + f.recommendation.slice(1)).replace(/\.$/, "") + ", then " + f.metric.charAt(0).toLowerCase() + f.metric.slice(1),
    success_metric: f.metric.slice(0, 300), instructions: instructionsFor(f, action),
    priority: Math.max(1, Math.min(100, Math.round(sev + f.impact * 2))), owner_label: ctx.ownerLabel?.slice(0, 120) || null, created_by: ctx.userId,
  };
}

// --- Measurement ---------------------------------------------------------------------------------

export type PageMetrics = { clicks: number; impressions: number; ctr: number | null; position: number | null; pagesWithData: number; pages: number };
export type Snapshot = { source: "search-console"; property: string; period: { startDate: string; endDate: string }; dataState: "final"; type: "web"; capturedAt: string; metrics: PageMetrics; byPage: { page: string; clicks: number; impressions: number; position: number | null }[] };
const DAY = 86400_000;
const ymd = (t: number) => new Date(t).toISOString().slice(0, 10);
const normPage = (u: string) => u.replace(/#.*$/, "").replace(/\/+$/, "").toLowerCase();

/** The 28 complete days ending three days before `end` (Search Console finalises data with a lag). */
export function baselinePeriod(now: Date) { const end = Date.parse(ymd(now.getTime())) - 3 * DAY; return { startDate: ymd(end - 27 * DAY), endDate: ymd(end) }; }
/** The equal-length window after a change: from three days after it, for 28 days. */
export function measurementWindow(changedAt: Date) { const start = Date.parse(ymd(changedAt.getTime())) + 3 * DAY; return { startDate: ymd(start), endDate: ymd(start + 27 * DAY) }; }
/** A window can be measured once Google's data for its last day is final (three days later). */
export const measurable = (windowEnd: string, now: Date) => Date.parse(windowEnd) + 3 * DAY <= now.getTime();

type Row = { keys: string[]; clicks: number; impressions: number; position: number };
/** Every page of the property with data in a period (web search, final data): the changed pages and the control group. */
export async function pageRows(g: GoogleCall, property: string, period: { startDate: string; endDate: string }): Promise<Row[]> {
  const d = await g("https://www.googleapis.com/webmasters/v3/sites/" + encodeURIComponent(property) + "/searchAnalytics/query", { method: "POST", body: JSON.stringify({ ...period, dimensions: ["page"], type: "web", dataState: "final", rowLimit: 25000 }) }) as { rows?: Row[] } | null;
  return d?.rows || [];
}
/** Page-level metrics for the affected pages, from rows already fetched for the period. */
export function snapshotFromRows(property: string, pages: string[], period: { startDate: string; endDate: string }, all: Row[], now = new Date()): Snapshot {
  const wanted = [...new Set(pages.map(normPage))].slice(0, 50);
  if (!wanted.length) throw new CloudError("The intervention has no pages to measure.", 400);
  const rows = all.filter(r => wanted.includes(normPage(r.keys[0])));
  const clicks = rows.reduce((s, r) => s + r.clicks, 0), impressions = rows.reduce((s, r) => s + r.impressions, 0);
  const weighted = rows.reduce((s, r) => s + r.position * r.impressions, 0);
  return {
    source: "search-console", property, period, dataState: "final", type: "web", capturedAt: now.toISOString(),
    metrics: { clicks, impressions, ctr: impressions ? Math.round(clicks / impressions * 10000) / 10000 : null, position: impressions ? Math.round(weighted / impressions * 10) / 10 : null, pagesWithData: rows.length, pages: wanted.length },
    byPage: rows.map(r => ({ page: r.keys[0], clicks: r.clicks, impressions: r.impressions, position: r.impressions ? Math.round(r.position * 10) / 10 : null })),
  };
}
/** Page-level Search Console metrics for the affected pages over a period (web search, final data). */
export async function pageSnapshot(g: GoogleCall, property: string, pages: string[], period: { startDate: string; endDate: string }, now = new Date()): Promise<Snapshot> {
  if (![...new Set(pages.map(normPage))].length) throw new CloudError("The intervention has no pages to measure.", 400);
  return snapshotFromRows(property, pages, period, await pageRows(g, property, period), now);
}

export type Comparison = {
  method: string; baseline: PageMetrics; after: PageMetrics; change: { clicks: number; impressions: number; clicksRelative: number | null; impressionsRelative: number | null; ctrPoints: number | null; position: number | null };
  direction: "improved" | "no-clear-change" | "declined" | "insufficient"; adverse: boolean; limitations: string[];
};
const rel = (a: number, b: number) => (a === 0 ? null : Math.round((b - a) / a * 1000) / 10);
/**
 * Compare equal-length periods with identical filters. The direction requires a material change in
 * clicks (at least 10% and at least 10 clicks); fewer than 100 baseline impressions is insufficient.
 */
export function compareSnapshots(before: Snapshot, after: Snapshot): Comparison {
  const b = before.metrics, a = after.metrics;
  const limitations = [
    "A pre/post comparison of two equal 28-day periods with the same pages and filters. It is not causal lift: seasonality, algorithm updates, demand shifts and other site changes can explain differences.",
    "Search Console omits rare queries for privacy and reports average positions over impressions, not a ranking for every searcher.",
  ];
  if (a.pagesWithData < b.pagesWithData) limitations.push("Fewer pages had Search Console data after the change (" + a.pagesWithData + " of " + a.pages + ") than before (" + b.pagesWithData + ").");
  const change = { clicks: a.clicks - b.clicks, impressions: a.impressions - b.impressions, clicksRelative: rel(b.clicks, a.clicks), impressionsRelative: rel(b.impressions, a.impressions),
    ctrPoints: a.ctr !== null && b.ctr !== null ? Math.round((a.ctr - b.ctr) * 10000) / 100 : null, position: a.position !== null && b.position !== null ? Math.round((a.position - b.position) * 10) / 10 : null };
  const material = Math.abs(change.clicks) >= 10 && (b.clicks === 0 || Math.abs(change.clicks) / b.clicks >= 0.1);
  const direction: Comparison["direction"] = b.impressions < 100 ? "insufficient" : !material ? "no-clear-change" : change.clicks > 0 ? "improved" : "declined";
  if (direction === "insufficient") limitations.push("Fewer than 100 baseline impressions: too little data to judge a change.");
  return { method: "Equal-period pre/post comparison (Search Console, web, final data)", baseline: b, after: a, change, direction, adverse: direction === "declined", limitations };
}
