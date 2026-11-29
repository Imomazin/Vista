import { NextResponse } from "next/server";
import { authenticated, CloudError, membership, organisationId, provider, readJson, requireSameOrigin } from "@/lib/cloud";
import { credentialAad, seal, sealingKey } from "@/lib/connections";
import { storeConnection, wordpressCredentials, connectionsConfigured } from "@/lib/connections-store";
import { executeApproved, proposalHash, reconcileAttempts, type Proposal } from "@/lib/attempts";
import { reconcilers } from "@/lib/reconcile";
import { captureBaseline, recordExecution } from "@/lib/activation-store";
import { googleOAuthConfig } from "@/lib/connections";
import { accessToken } from "@/lib/connections-store";
import { googleCaller } from "@/lib/search-console";
import { approvalId, receiptById } from "@/lib/receipts";
import { applyChange, changeValue, fieldLabels, receiptAction, resolveTarget, revokeWordPress, seoCompatibility, verifyWordPress, wordpressSite, type ChangeField, type WpKind } from "@/lib/wordpress";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const fields = new Set<ChangeField>(["title", "excerpt", "alt_text", "meta_description", "seo_title"]);
const headers = { "Cache-Control": "no-store" };
const field = (v: unknown): ChangeField => { if (typeof v !== "string" || !fields.has(v as ChangeField)) throw new CloudError("Choose a supported field.", 400); return v as ChangeField; };

/**
 * WordPress change flow for the organisation's own site (R1). Members: { action: "status" | "receipts" }.
 * Owners and editors: "connect" (site, username, applicationPassword), "disconnect", "preview" (url,
 * field, value: a dry run that reads the current value), "apply" (the previewed change, with approve:
 * true, approvalId and expected) and "revert" (receiptId, approve: true, approvalId). Changes are applied
 * only if WordPress still holds the previewed value, are read back, and are receipted by the server.
 */
export async function POST(request: Request) {
  try {
    requireSameOrigin(request);
    const key = sealingKey();
    if (!key || !connectionsConfigured()) throw new CloudError("WordPress connections are not configured on this deployment.", 503);
    const { token: session, user } = await authenticated(request);
    const body = await readJson(request, 8192);
    const org = organisationId(body.organisationId);
    const role = await membership(session, user.id, org);
    const manage = ["owner", "editor"].includes(role);
    if (body.action === "status" || !body.action) {
      const rows = await provider("/rest/v1/vista_connections?select=account,connected_at&organisation_id=eq." + org + "&provider=eq.wordpress", {}, session) as { account: string | null; connected_at: string }[] | null;
      return NextResponse.json({ connection: rows?.[0] || null }, { headers });
    }
    if (body.action === "receipts") {
      // Interrupted changes are completed from WordPress's actual state before receipts are shown.
      await reconcileAttempts(reconcilers(), { organisationId: org }).catch(() => undefined);
      const rows = await provider("/rest/v1/vista_action_receipts?select=id,action,target,request,outcome,detail,approved_by,approved_at,executed_at,reversible,undo&organisation_id=eq." + org + "&provider=eq.wordpress&order=executed_at.desc&limit=30", {}, session);
      return NextResponse.json({ receipts: rows || [] }, { headers });
    }
    if (!manage) throw new CloudError("Only owners and editors can change the WordPress site.", 403);
    if (body.action === "connect") {
      const credentials = { site: wordpressSite(body.site), username: String(body.username || "").trim().slice(0, 60), password: String(body.applicationPassword || "").trim().slice(0, 100) };
      if (!credentials.username || credentials.password.replace(/\s+/g, "").length < 16) throw new CloudError("Enter the WordPress username and an Application Password (Users → Profile → Application Passwords).", 400);
      const verified = await verifyWordPress(credentials);
      await storeConnection({ organisationId: org, provider: "wordpress", account: verified.account, scopes: verified.capabilities, sealed: seal(JSON.stringify(credentials), key, credentialAad(org, "wordpress")), userId: user.id });
      return NextResponse.json({ connected: true, account: verified.account }, { headers });
    }
    if (body.action === "disconnect") {
      // Revoke the Application Password at the site when possible; the stored connection is deleted regardless.
      const revoked = await wordpressCredentials(key, org).then(c => revokeWordPress(c.credentials)).catch(() => false);
      await provider("/rest/v1/rpc/vista_delete_connection", { method: "POST", body: JSON.stringify({ org, prov: "wordpress" }) }, session);
      return NextResponse.json({ disconnected: true, revokedAtWordPress: revoked }, { headers });
    }
    const { credentials } = await wordpressCredentials(key, org);
    if (body.action === "compatibility") return NextResponse.json(await seoCompatibility(credentials), { headers });
    const proposalFor = (kind: WpKind, id: number, f: ChangeField, link: string, before: string, after: string, revertOf: string | null, metaKey?: string): Proposal =>
      ({ provider: "wordpress", action: revertOf ? "wordpress.revert" : receiptAction(kind, f), target: link, request: { site: credentials.site, kind, id, field: f, before, after, ...(metaKey ? { metaKey } : {}), ...(revertOf ? { revertOf } : {}) } });
    if (body.action === "preview") {
      const f = field(body.field), value = changeValue(f, body.value);
      const target = await resolveTarget(credentials, String(body.url || "").slice(0, 2048), f);
      return NextResponse.json({ target: { kind: target.kind, id: target.id, link: target.link, field: f, label: fieldLabels[f] }, before: target.current, after: value, unchanged: target.current === value,
        proposalHash: proposalHash(proposalFor(target.kind, target.id, f, target.link, target.current, value, null, target.metaKey)), ...(target.metaKey ? { metaKey: target.metaKey } : {}) }, { headers });
    }
    if (body.action !== "apply" && body.action !== "revert") throw new CloudError("Choose a supported action.", 400);
    if (body.approve !== true) throw new CloudError("Changing the website needs your approval.", 400);
    const approval = approvalId(body.approvalId);
    let proposal: Proposal, expectedHash: string | undefined;
    if (body.action === "apply") {
      const f = field(body.field), value = changeValue(f, body.value);
      if (typeof body.expected !== "string" || typeof body.proposalHash !== "string") throw new CloudError("Preview the change before approving it.", 400);
      const target = await resolveTarget(credentials, String(body.url || "").slice(0, 2048), f);
      proposal = proposalFor(target.kind, target.id, f, target.link, body.expected, value, null, target.metaKey); expectedHash = body.proposalHash;
    } else {
      const original = await receiptById(org, String(body.receiptId || ""));
      const req = original?.request as { kind?: WpKind; id?: number; field?: ChangeField; before?: string; after?: string; metaKey?: string } | undefined;
      if (!original || original.provider !== "wordpress" || original.outcome !== "succeeded" || !original.reversible || !req?.kind || !req.id || !req.field || typeof req.before !== "string" || typeof req.after !== "string") throw new CloudError("This receipt cannot be reverted.", 400);
      proposal = proposalFor(req.kind, req.id, field(req.field), original.target, req.after, req.before, original.id, req.metaKey);
    }
    const req = proposal.request as { kind: WpKind; id: number; field: ChangeField; before: string; after: string; revertOf?: string; metaKey?: string };
    // Linked to an Activation intervention: capture the Search Console baseline before the change.
    const interventionId = typeof body.interventionId === "string" && /^[0-9a-f-]{36}$/i.test(body.interventionId) ? body.interventionId : null;
    if (interventionId) {
      const cfg = googleOAuthConfig();
      if (cfg) await accessToken(cfg, org).then(t => t.property ? captureBaseline({ organisationId: org, interventionId, g: googleCaller(t.token), property: t.property, actor: user.id }) : null).catch(() => null);
    }
    const label = fieldLabels[req.field].toLowerCase();
    // Recorded as an attempt before WordPress is called; the verified outcome becomes the receipt.
    const run = await executeApproved({ organisationId: org, approvalId: approval, approvedBy: user.id, approvedAt: new Date().toISOString(), proposal, expectedHash }, async () => {
      const result = await applyChange(credentials, { kind: req.kind, id: req.id, field: req.field, metaKey: req.metaKey }, req.after, req.before);
      return result.verified
        ? { outcome: "succeeded" as const, detail: "WordPress now holds the new " + label + " (read back).", reversible: true, undo: req.revertOf ? "Apply the original change again from its receipt." : "Revert from this receipt: VisTa restores the previous " + label + " if it has not changed since." }
        : { outcome: "unverified" as const, detail: "WordPress accepted the change, but reading it back returned a different value.", reversible: false, undo: "Check the item in WordPress." };
    });
    if (run.state === "pending") return NextResponse.json({ pending: true, attemptId: run.attemptId, message: "The change was sent to WordPress; VisTa is completing the receipt from the site's state. Do not repeat it." }, { status: 202, headers });
    const receipt = await receiptById(org, run.receiptId);
    let linked: { measuring: boolean } | null = null;
    if (interventionId && run.state === "finished" && receipt?.outcome === "succeeded") linked = await recordExecution({ organisationId: org, interventionId, receiptId: run.receiptId, actor: user.id }).catch(() => null);
    return NextResponse.json({ receipt, replayed: run.state === "replayed", intervention: linked }, { headers });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message.slice(0, 220) : "WordPress request failed." }, { status: e instanceof CloudError ? e.status : 502, headers });
  }
}
