import { NextResponse } from "next/server";
import { authenticated, CloudError, membership, organisationId, provider, readJson, requireSameOrigin } from "@/lib/cloud";
import { googleOAuthConfig } from "@/lib/connections";
import { accessToken, connectionsConfigured, shopifyAccess } from "@/lib/connections-store";
import { executeApproved, proposalHash, reconcileAttempts, type Proposal } from "@/lib/attempts";
import { reconcilers } from "@/lib/reconcile";
import { captureBaseline, recordExecution } from "@/lib/activation-store";
import { googleCaller } from "@/lib/search-console";
import { approvalId, receiptById } from "@/lib/receipts";
import { applyShopifyChange, resolveShopifyTarget, revokeShopify, shopifyCaller, shopifyConfig, shopifyFieldLabels, shopifyReceiptAction, shopifyValue, type ShopifyField, type ShopifyKind } from "@/lib/shopify";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const headers = { "Cache-Control": "no-store" };
const field = (v: unknown): ShopifyField => { if (v !== "seo_title" && v !== "seo_description") throw new CloudError("Choose the SEO title or the meta description.", 400); return v; };

/**
 * Shopify change flow for the organisation's own store. Members: { action: "status" | "receipts" }.
 * Owners and editors: "disconnect", "preview" (url, field, value), "apply" (the previewed change, with
 * approve: true, approvalId, expected and proposalHash) and "revert" (receiptId, approve: true, approvalId).
 */
export async function POST(request: Request) {
  try {
    requireSameOrigin(request);
    const cfg = shopifyConfig();
    if (!cfg || !connectionsConfigured()) throw new CloudError("Shopify connections are not configured on this deployment.", 503);
    const { token: session, user } = await authenticated(request);
    const body = await readJson(request, 8192);
    const org = organisationId(body.organisationId);
    const role = await membership(session, user.id, org);
    if (body.action === "status" || !body.action) {
      const rows = await provider("/rest/v1/vista_connections?select=account,connected_at&organisation_id=eq." + org + "&provider=eq.shopify", {}, session) as { account: string | null; connected_at: string }[] | null;
      return NextResponse.json({ connection: rows?.[0] || null }, { headers });
    }
    if (body.action === "receipts") {
      await reconcileAttempts(reconcilers(), { organisationId: org }).catch(() => undefined);
      return NextResponse.json({ receipts: await provider("/rest/v1/vista_action_receipts?select=id,action,target,request,outcome,detail,approved_by,approved_at,executed_at,reversible,undo&organisation_id=eq." + org + "&provider=eq.shopify&order=executed_at.desc&limit=30", {}, session) || [] }, { headers });
    }
    if (!["owner", "editor"].includes(role)) throw new CloudError("Only owners and editors can change the Shopify store.", 403);
    const access = await shopifyAccess(cfg.key, org);
    if (body.action === "disconnect") {
      const revoked = await revokeShopify(access.shop, access.token);
      await provider("/rest/v1/rpc/vista_delete_connection", { method: "POST", body: JSON.stringify({ org, prov: "shopify" }) }, session);
      return NextResponse.json({ disconnected: true, revokedAtShopify: revoked }, { headers });
    }
    const call = shopifyCaller(access.shop, access.token, cfg.version);
    const proposalFor = (kind: ShopifyKind, id: string, f: ShopifyField, link: string, before: string, after: string, revertOf: string | null): Proposal =>
      ({ provider: "shopify", action: revertOf ? "shopify.revert" : shopifyReceiptAction(kind, f), target: link, request: { shop: access.shop, kind, id, field: f, before, after, ...(revertOf ? { revertOf } : {}) } });
    if (body.action === "preview") {
      const f = field(body.field), value = shopifyValue(f, body.value);
      const t = await resolveShopifyTarget(call, String(body.url || "").slice(0, 2048), f);
      return NextResponse.json({ target: { kind: t.kind, id: t.id, link: t.link, field: f, label: shopifyFieldLabels[f], defaultTitle: t.defaultTitle }, before: t.current, after: value, unchanged: t.current === value, proposalHash: proposalHash(proposalFor(t.kind, t.id, f, t.link, t.current, value, null)) }, { headers });
    }
    if (body.action !== "apply" && body.action !== "revert") throw new CloudError("Choose a supported action.", 400);
    if (body.approve !== true) throw new CloudError("Changing the store needs your approval.", 400);
    const approval = approvalId(body.approvalId);
    let proposal: Proposal, expectedHash: string | undefined;
    if (body.action === "apply") {
      const f = field(body.field), value = shopifyValue(f, body.value);
      if (typeof body.expected !== "string" || typeof body.proposalHash !== "string") throw new CloudError("Preview the change before approving it.", 400);
      const t = await resolveShopifyTarget(call, String(body.url || "").slice(0, 2048), f);
      proposal = proposalFor(t.kind, t.id, f, t.link, body.expected, value, null); expectedHash = body.proposalHash;
    } else {
      const original = await receiptById(org, String(body.receiptId || ""));
      const req = original?.request as { kind?: ShopifyKind; id?: string; field?: ShopifyField; before?: string; after?: string } | undefined;
      if (!original || original.provider !== "shopify" || original.outcome !== "succeeded" || !original.reversible || !req?.kind || !req.id || !req.field || typeof req.before !== "string" || typeof req.after !== "string") throw new CloudError("This receipt cannot be reverted.", 400);
      proposal = proposalFor(req.kind, req.id, field(req.field), original.target, req.after, req.before, original.id);
    }
    const req = proposal.request as { kind: ShopifyKind; id: string; field: ShopifyField; before: string; after: string; revertOf?: string };
    const interventionId = typeof body.interventionId === "string" && /^[0-9a-f-]{36}$/i.test(body.interventionId) ? body.interventionId : null;
    if (interventionId) {
      const g = googleOAuthConfig();
      if (g) await accessToken(g, org).then(t => t.property ? captureBaseline({ organisationId: org, interventionId, g: googleCaller(t.token), property: t.property, actor: user.id }) : null).catch(() => null);
    }
    const label = shopifyFieldLabels[req.field].toLowerCase();
    const run = await executeApproved({ organisationId: org, approvalId: approval, approvedBy: user.id, approvedAt: new Date().toISOString(), proposal, expectedHash }, async () => {
      const result = await applyShopifyChange(call, { kind: req.kind, id: req.id, field: req.field }, req.after, req.before);
      return result.verified
        ? { outcome: "succeeded" as const, detail: "Shopify now holds the new " + label + " (read back).", reversible: true, undo: req.revertOf ? "Apply the original change again from its receipt." : "Revert from this receipt: VisTa restores the previous " + label + " if it has not changed since." }
        : { outcome: "unverified" as const, detail: "Shopify accepted the change, but reading it back returned a different value.", reversible: false, undo: "Check the item in Shopify." };
    });
    if (run.state === "pending") return NextResponse.json({ pending: true, attemptId: run.attemptId, message: "The change was sent to Shopify; VisTa is completing the receipt from the store's state. Do not repeat it." }, { status: 202, headers });
    const receipt = await receiptById(org, run.receiptId);
    let linked: { measuring: boolean } | null = null;
    if (interventionId && run.state === "finished" && receipt?.outcome === "succeeded") linked = await recordExecution({ organisationId: org, interventionId, receiptId: run.receiptId, actor: user.id }).catch(() => null);
    return NextResponse.json({ receipt, replayed: run.state === "replayed", intervention: linked }, { headers });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message.slice(0, 220) : "Shopify request failed." }, { status: e instanceof CloudError ? e.status : 502, headers });
  }
}
