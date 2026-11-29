/**
 * Server-side Activation records (service role, database/interventions.sql): execution linked to a
 * provider receipt, Search Console baselines captured before a change, measurement windows scheduled
 * after it, and the post-change comparison. Browsers cannot write any of these.
 */
import { CloudError, provider } from "./cloud";
import { serviceKey } from "./intel/spider";
import { baselinePeriod, compareSnapshots, measurable, measurementWindow, pageRows, pageSnapshot, snapshotFromRows, type Snapshot } from "./activation";
import { controlComparison } from "./impact";
import type { GoogleCall } from "./search-console";

type Call = typeof provider;
function key() { const k = serviceKey(); if (!k) throw new CloudError("Activation is not configured on this deployment.", 503); return k; }
const json = (method: string, body: unknown, prefer?: string): RequestInit => ({ method, body: JSON.stringify(body), headers: prefer ? { Prefer: prefer } : {} });
const event = (call: Call, org: string, intervention: string, actor: string | null, kind: string, detail: Record<string, unknown>) =>
  call("/rest/v1/rpc/vista_append_event", json("POST", { intervention, org, actor, what: kind, info: detail }), key());

export type Intervention = { id: string; organisation_id: string; status: string; action_type: string; targets: { url: string; detail: string }[] };
async function intervention(call: Call, org: string, id: string): Promise<Intervention> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new CloudError("Choose a valid intervention.", 400);
  const row = ((await call("/rest/v1/vista_interventions?select=id,organisation_id,status,action_type,targets&organisation_id=eq." + org + "&id=eq." + id, {}, key())) as Intervention[] | null)?.[0];
  if (!row) throw new CloudError("This intervention does not exist in the organisation.", 404);
  return row;
}

/** Capture the Search Console baseline for the affected pages before the change (once per intervention). */
export async function captureBaseline(input: { organisationId: string; interventionId: string; g: GoogleCall; property: string; actor: string; call?: Call; now?: Date }): Promise<Snapshot | null> {
  const call = input.call || provider, now = input.now || new Date();
  const i = await intervention(call, input.organisationId, input.interventionId);
  const existing = (await call("/rest/v1/vista_measurements?select=id&intervention_id=eq." + i.id + "&source=eq.search-console", {}, key())) as unknown[] | null;
  if (existing?.length) return null;
  const pages = i.targets.map(t => t.url).filter(u => /^https?:\/\//.test(u));
  if (!pages.length) return null;
  const snapshot = await pageSnapshot(input.g, input.property, pages, baselinePeriod(now), now);
  await call("/rest/v1/vista_measurements", json("POST", { intervention_id: i.id, organisation_id: i.organisation_id, source: "search-console", metric: "Clicks, impressions, CTR and average position of the affected pages", scope: { property: input.property, pages: pages.slice(0, 50) }, baseline: snapshot, status: "baseline" }, "return=minimal"), key());
  await event(call, i.organisation_id, i.id, input.actor, "baseline", { source: "search-console", period: snapshot.period, clicks: snapshot.metrics.clicks, impressions: snapshot.metrics.impressions, pagesWithData: snapshot.metrics.pagesWithData });
  return snapshot;
}

/** Start the measurement window after a change: from a receipt (executed) or a person's report (manual). */
async function schedule(call: Call, i: Intervention, changedAt: Date, receiptId: string | null) {
  const w = measurementWindow(changedAt);
  const rows = (await call("/rest/v1/vista_measurements?select=id&intervention_id=eq." + i.id + "&status=eq.baseline", {}, key())) as { id: string }[] | null;
  if (!rows?.length) return false;
  await call("/rest/v1/vista_measurements?id=eq." + rows[0].id, json("PATCH", { status: "scheduled", window_start: w.startDate, window_end: w.endDate, receipt_id: receiptId }), key());
  await call("/rest/v1/vista_interventions?id=eq." + i.id + "&organisation_id=eq." + i.organisation_id, json("PATCH", { status: "measuring" }), key());
  return true;
}

/** Link a provider receipt to its intervention: executed, then measuring when a baseline exists. */
export async function recordExecution(input: { organisationId: string; interventionId: string; receiptId: string; actor: string; call?: Call; now?: Date }) {
  const call = input.call || provider;
  const i = await intervention(call, input.organisationId, input.interventionId);
  if (!["approved", "in_progress"].includes(i.status)) throw new CloudError("Approve the intervention before executing it.", 409);
  await call("/rest/v1/vista_interventions?id=eq." + i.id + "&organisation_id=eq." + i.organisation_id, json("PATCH", { status: "executed" }), key());
  await event(call, i.organisation_id, i.id, input.actor, "executed", { receiptId: input.receiptId });
  return { measuring: await schedule(call, { ...i, status: "executed" }, input.now || new Date(), input.receiptId) };
}

/** After a person reports a manual change as done, start its measurement window. */
export async function scheduleAfterReport(input: { organisationId: string; interventionId: string; call?: Call; now?: Date }) {
  const call = input.call || provider;
  const i = await intervention(call, input.organisationId, input.interventionId);
  if (i.status !== "reported_done") return { measuring: false };
  return { measuring: await schedule(call, i, input.now || new Date(), null) };
}

/** Measure every due window of the organisation: the same pages and filters over the window after the change. */
export async function measureDue(input: { organisationId: string; g: GoogleCall; call?: Call; now?: Date }) {
  const call = input.call || provider, now = input.now || new Date();
  const due = ((await call("/rest/v1/vista_measurements?select=id,intervention_id,scope,baseline,window_start,window_end&organisation_id=eq." + input.organisationId + "&status=eq.scheduled&source=eq.search-console", {}, key())) as { id: string; intervention_id: string; scope: { property: string; pages: string[] }; baseline: Snapshot; window_start: string; window_end: string }[] | null) || [];
  const run = { due: 0, measured: 0, insufficient: 0, waiting: 0 };
  for (const m of due) {
    if (!measurable(m.window_end, now)) { run.waiting += 1; continue; }
    run.due += 1;
    // Both windows for every page of the property: the changed pages, and the rest of the site as the control group.
    const window = { startDate: m.window_start, endDate: m.window_end };
    const [rowsAfter, rowsBefore] = await Promise.all([pageRows(input.g, m.scope.property, window), pageRows(input.g, m.scope.property, m.baseline.period)]);
    const after = snapshotFromRows(m.scope.property, m.scope.pages, window, rowsAfter, now);
    const outcome = compareSnapshots(m.baseline, after);
    const impact = controlComparison({ targets: m.scope.pages, before: rowsBefore.map(r => ({ page: r.keys[0], clicks: r.clicks, impressions: r.impressions })), after: rowsAfter.map(r => ({ page: r.keys[0], clicks: r.clicks, impressions: r.impressions })) });
    const status = outcome.direction === "insufficient" ? "insufficient" : "measured";
    await call("/rest/v1/vista_measurements?id=eq." + m.id, json("PATCH", { status, outcome: { ...outcome, afterSnapshot: after, impact }, measured_at: now.toISOString() }), key());
    await call("/rest/v1/vista_interventions?id=eq." + m.intervention_id + "&organisation_id=eq." + input.organisationId, json("PATCH", { status: "measured" }), key());
    await event(call, input.organisationId, m.intervention_id, null, "measured", { direction: outcome.direction, clicks: outcome.change.clicks, clicksRelative: outcome.change.clicksRelative, adverse: outcome.adverse, impact: impact.grade, lift: impact.lift });
    if (status === "measured") run.measured += 1; else run.insufficient += 1;
  }
  return run;
}
