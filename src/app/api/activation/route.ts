import { NextResponse } from "next/server";
import { authenticated, CloudError, membership, organisationId, provider, readJson, requireSameOrigin } from "@/lib/cloud";
import { googleOAuthConfig } from "@/lib/connections";
import { accessToken, connectionsConfigured } from "@/lib/connections-store";
import { interventionRow, personTransitions, type FindingSnapshot, type InterventionStatus } from "@/lib/activation";
import { captureBaseline, measureDue, scheduleAfterReport } from "@/lib/activation-store";
import { serviceKey } from "@/lib/intel/spider";
import { redact } from "@/lib/receipts";
import { googleCaller } from "@/lib/search-console";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const headers = { "Cache-Control": "no-store" };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const columns = "id,project_id,investigation_id,finding_rule,evidence_id,engine,title,action_type,targets,evidence,hypothesis,success_metric,instructions,priority,owner_label,owner_id,due,depends_on,status,created_by,created_at,updated_at";

/** The organisation's Google connection for baselines and measurement, when one with a property exists. */
async function google(org: string) {
  const cfg = googleOAuthConfig();
  if (!cfg || !serviceKey()) return null;
  try { const t = await accessToken(cfg, org); return t.property ? { g: googleCaller(t.token), property: t.property } : null; } catch { return null; }
}

/**
 * Activation Studio (mandate WS03). Members: { action: "list", projectId? }. Owners and editors:
 * "create" (finding snapshot, projectId, investigationId), "update" (id, status or planning fields),
 * "note" (id, note) and "measure". People plan and report; execution is recorded only from provider
 * receipts and measurement only by the server, both enforced in the database.
 */
export async function POST(request: Request) {
  try {
    requireSameOrigin(request);
    if (!connectionsConfigured()) throw new CloudError("Activation is not configured on this deployment.", 503);
    const { token: session, user } = await authenticated(request);
    const body = await readJson(request, 64_000);
    const org = organisationId(body.organisationId);
    const role = await membership(session, user.id, org);
    const manage = ["owner", "editor"].includes(role);
    if (body.action === "list" || !body.action) {
      const project = typeof body.projectId === "string" && body.projectId ? "&project_id=eq." + encodeURIComponent(body.projectId.slice(0, 80)) : "";
      const [interventions, measurements, events, wordpress] = await Promise.all([
        provider("/rest/v1/vista_interventions?select=" + columns + "&organisation_id=eq." + org + project + "&order=priority.desc,created_at.asc&limit=300", {}, session),
        provider("/rest/v1/vista_measurements?select=id,intervention_id,source,metric,baseline,window_start,window_end,outcome,status,receipt_id,measured_at&organisation_id=eq." + org + "&limit=300", {}, session),
        provider("/rest/v1/vista_intervention_events?select=intervention_id,at,actor,kind,detail&organisation_id=eq." + org + "&order=at.desc&limit=300", {}, session),
        provider("/rest/v1/vista_connections?select=provider,property,scopes&organisation_id=eq." + org, {}, session),
      ]);
      const conns = (wordpress || []) as { provider: string; property: string | null; scopes: string[] | null }[];
      const google = conns.find(c => c.provider === "google");
      return NextResponse.json({ interventions: interventions || [], measurements: measurements || [], events: events || [], connections: { wordpress: conns.some(c => c.provider === "wordpress"), searchConsole: google?.property || null, googleWrite: Boolean(google?.scopes?.includes("https://www.googleapis.com/auth/webmasters")), hubspot: conns.some(c => c.provider === "hubspot"), github: Boolean(conns.find(c => c.provider === "github")?.property) }, canManage: manage }, { headers });
    }
    if (!manage) throw new CloudError("Only owners and editors can plan interventions.", 403);
    if (body.action === "create") {
      const f = body.finding as FindingSnapshot;
      if (!f || typeof f !== "object" || typeof f.id !== "string" || !Array.isArray(f.affected) || !Array.isArray(f.evidence)) throw new CloudError("Choose a finding to activate.", 400);
      if (typeof body.projectId !== "string" || !body.projectId) throw new CloudError("Choose a project.", 400);
      const conns = await provider("/rest/v1/vista_connections?select=provider&organisation_id=eq." + org + "&provider=eq.wordpress", {}, session) as unknown[] | null;
      const row = interventionRow(f, { organisationId: org, projectId: body.projectId, investigationId: typeof body.investigationId === "string" ? body.investigationId : null, userId: user.id, wordpress: Boolean(conns?.length), ownerLabel: typeof body.ownerLabel === "string" ? body.ownerLabel : null });
      try {
        const created = await provider("/rest/v1/vista_interventions?select=" + columns, { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(row) }, session) as unknown[];
        return NextResponse.json({ intervention: created?.[0] }, { headers });
      } catch (e) {
        if (e instanceof CloudError && e.status === 409) throw new CloudError("This finding already has an open intervention for the project.", 409);
        throw e;
      }
    }
    const id = String(body.id || "");
    if (!uuid.test(id)) throw new CloudError("Choose a valid intervention.", 400);
    if (body.action === "note") {
      const note = typeof body.note === "string" ? body.note.trim().slice(0, 2000) : "";
      if (!note) throw new CloudError("Write a note.", 400);
      await provider("/rest/v1/rpc/vista_append_event", { method: "POST", body: JSON.stringify({ intervention: id, org, actor: user.id, what: "note", info: { note: redact(note) } }) }, serviceKey());
      return NextResponse.json({ noted: true }, { headers });
    }
    if (body.action === "update") {
      const patch: Record<string, unknown> = {};
      const status = body.status as InterventionStatus | undefined;
      if (status !== undefined) { if (!Object.values(personTransitions).some(list => list?.includes(status))) throw new CloudError("Choose a status you can set; execution and measurement are recorded by VisTa.", 400); patch.status = status; }
      if (typeof body.ownerLabel === "string") patch.owner_label = body.ownerLabel.trim().slice(0, 120) || null;
      if (body.assignToMe === true) patch.owner_id = user.id;
      if (body.due === null || (typeof body.due === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.due))) patch.due = body.due;
      if (Number.isInteger(body.priority)) patch.priority = Math.max(1, Math.min(100, Number(body.priority)));
      if (Array.isArray(body.dependsOn)) patch.depends_on = (body.dependsOn as unknown[]).filter((d): d is string => typeof d === "string" && uuid.test(d)).slice(0, 20);
      if (body.actionType === "manual" || (typeof body.actionType === "string" && body.actionType.startsWith("wordpress."))) patch.action_type = body.actionType;
      if (!Object.keys(patch).length) throw new CloudError("Nothing to change.", 400);
      let updated: unknown[] | null;
      try { updated = await provider("/rest/v1/vista_interventions?select=" + columns + "&organisation_id=eq." + org + "&id=eq." + id, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(patch) }, session) as unknown[] | null; }
      catch (e) { if (e instanceof CloudError && [400, 403, 409].includes(e.status)) throw new CloudError("This change is not allowed in the intervention's current state (dependencies, lifecycle or role).", 409); throw e; }
      if (!updated?.length) throw new CloudError("This intervention does not exist in the organisation.", 404);
      // Baselines are captured before the change starts; a manual report starts the measurement window.
      let baseline: unknown = null, measuring = false;
      if (status === "approved" || status === "in_progress") { const gc = await google(org); if (gc) baseline = await captureBaseline({ organisationId: org, interventionId: id, g: gc.g, property: gc.property, actor: user.id }).catch(() => null); }
      if (status === "reported_done") measuring = (await scheduleAfterReport({ organisationId: org, interventionId: id }).catch(() => ({ measuring: false }))).measuring;
      return NextResponse.json({ intervention: updated[0], baselineCaptured: Boolean(baseline), measuring }, { headers });
    }
    if (body.action === "measure") {
      const gc = await google(org);
      if (!gc) throw new CloudError("Connect Google and choose a Search Console property to measure outcomes.", 400);
      return NextResponse.json(await measureDue({ organisationId: org, g: gc.g }), { headers });
    }
    throw new CloudError("Choose a supported action.", 400);
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message.slice(0, 220) : "Activation request failed." }, { status: e instanceof CloudError ? e.status : 502, headers });
  }
}
