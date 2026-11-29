import { NextResponse } from "next/server";
import { authenticated, CloudError, membership, organisationId, provider, readJson, requireSameOrigin } from "@/lib/cloud";
import { connectionsConfigured, hubspotAccess } from "@/lib/connections-store";
import { executeApproved, proposalHash, reconcileAttempts, type Proposal } from "@/lib/attempts";
import { reconcilers } from "@/lib/reconcile";
import { approvalId, receiptById } from "@/lib/receipts";
import { capabilityManifest, createDeal, dealPipelines, dealProposal, hubspotConfig, leadProposal, moveDealStage, recordLead, revenueSummary, revokeHubSpot, stageProposal, type HubSpotCall } from "@/lib/hubspot";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
const headers = { "Cache-Control": "no-store" };

async function find(h: HubSpotCall, object: string, property: string, value: string) {
  if (!value) return null;
  const d = await h("/crm/v3/objects/" + object + "/search", { method: "POST", body: JSON.stringify({ filterGroups: [{ filters: [{ propertyName: property, operator: "EQ", value }] }], properties: [property], limit: 1 }) }) as { results?: { id: string }[] };
  return d.results?.[0]?.id || null;
}

/**
 * Revenue & CRM (R2) for the organisation's own HubSpot. Members: "status", "summary", "receipts".
 * Owners and editors: "preview-lead", "record-lead", "preview-deal", "create-deal", "preview-stage",
 * "move-stage", "disconnect". Every write needs an approval ID and the preview's proposal hash, runs
 * as a durable attempt, is deduplicated and read back, and is receipted without contact details.
 */
export async function POST(request: Request) {
  try {
    requireSameOrigin(request);
    const cfg = hubspotConfig();
    if (!cfg || !connectionsConfigured()) throw new CloudError("HubSpot connections are not configured on this deployment.", 503);
    const { token: session, user } = await authenticated(request);
    const body = await readJson(request, 16_000);
    const org = organisationId(body.organisationId);
    const role = await membership(session, user.id, org);
    const manage = ["owner", "editor"].includes(role);
    if (body.action === "status" || !body.action) {
      const rows = await provider("/rest/v1/vista_connections?select=account,scopes,connected_at&organisation_id=eq." + org + "&provider=eq.hubspot", {}, session) as { account: string | null; scopes: string[]; connected_at: string }[] | null;
      const c = rows?.[0] || null;
      return NextResponse.json({ connection: c, manifest: c ? capabilityManifest(c.scopes || []) : null, canManage: manage }, { headers });
    }
    if (body.action === "receipts") {
      await reconcileAttempts(reconcilers(), { organisationId: org }).catch(() => undefined);
      return NextResponse.json({ receipts: await provider("/rest/v1/vista_action_receipts?select=id,action,target,request,outcome,detail,approved_at,executed_at&organisation_id=eq." + org + "&provider=eq.hubspot&order=executed_at.desc&limit=30", {}, session) || [] }, { headers });
    }
    if (body.action === "disconnect") {
      if (!manage) throw new CloudError("Only owners and editors can disconnect HubSpot.", 403);
      const revoked = await hubspotAccess(cfg, org).then(a => revokeHubSpot(a.refresh)).catch(() => false);
      await provider("/rest/v1/rpc/vista_delete_connection", { method: "POST", body: JSON.stringify({ org, prov: "hubspot" }) }, session);
      return NextResponse.json({ disconnected: true, revokedAtHubSpot: revoked }, { headers });
    }
    const { h } = await hubspotAccess(cfg, org);
    if (body.action === "summary") return NextResponse.json(await revenueSummary(h), { headers });
    if (!manage) throw new CloudError("Only owners and editors can change the CRM.", 403);
    let proposal: Proposal, run: () => Promise<{ outcome: "succeeded" | "failed" | "unverified"; detail: string; reversible: boolean; undo: string }>;
    if (body.action === "preview-lead" || body.action === "record-lead") {
      const { values, proposal: p } = leadProposal(body.lead || {}, cfg.key);
      if (body.action === "preview-lead") {
        const [contact, company] = await Promise.all([find(h, "contacts", "email", values.email), find(h, "companies", "domain", values.companyDomain)]);
        return NextResponse.json({ steps: p.request.steps, existing: { contact, company }, note: "Existing records are matched, never duplicated; only their empty fields are filled.", proposalHash: proposalHash(p) }, { headers });
      }
      proposal = p; run = () => recordLead(h, values);
    } else if (body.action === "preview-deal" || body.action === "create-deal") {
      const pipelines = await dealPipelines(h);
      const { values, proposal: p } = dealProposal(body.deal || {}, pipelines, cfg.key);
      if (body.action === "preview-deal") return NextResponse.json({ deal: { pipeline: p.request.pipeline, stage: p.request.stage, amount: p.request.amount }, proposalHash: proposalHash(p) }, { headers });
      proposal = p; run = () => createDeal(h, values);
    } else if (body.action === "preview-stage" || body.action === "move-stage") {
      const pipelines = await dealPipelines(h);
      const dealId = String(body.dealId || "");
      const current = body.action === "preview-stage" ? ((await h("/crm/v3/objects/deals/" + encodeURIComponent(dealId) + "?properties=dealstage,dealname")) as { properties: { dealstage?: string; dealname?: string } }).properties : null;
      const p = stageProposal(dealId, current ? String(current.dealstage || "") : String(body.fromStageId || ""), String(body.toStageId || ""), pipelines);
      if (current) return NextResponse.json({ deal: { id: dealId, name: current.dealname, fromStageId: current.dealstage, toStage: p.request.toStage }, proposalHash: proposalHash(p) }, { headers });
      proposal = p; run = () => moveDealStage(h, dealId, p.request.fromStageId, p.request.toStageId, pipelines);
    } else throw new CloudError("Choose a supported action.", 400);
    if (body.approve !== true || typeof body.proposalHash !== "string") throw new CloudError("Preview and approve the change first.", 400);
    const result = await executeApproved({ organisationId: org, approvalId: approvalId(body.approvalId), approvedBy: user.id, approvedAt: new Date().toISOString(), proposal, expectedHash: body.proposalHash }, run);
    if (result.state === "pending") return NextResponse.json({ pending: true, message: "HubSpot received the request; VisTa is completing the receipt from HubSpot's records. Do not repeat it." }, { status: 202, headers });
    return NextResponse.json({ receipt: await receiptById(org, result.receiptId), replayed: result.state === "replayed" }, { headers });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message.slice(0, 220) : "CRM request failed." }, { status: e instanceof CloudError ? e.status : 502, headers });
  }
}
