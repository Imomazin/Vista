import { NextResponse } from "next/server";
import { authenticated, CloudError, membership, organisationId, provider, readJson, requireSameOrigin } from "@/lib/cloud";
import { credentialAad, seal, sealingKey } from "@/lib/connections";
import { storeConnection, wordpressCredentials, connectionsConfigured } from "@/lib/connections-store";
import { approvalId, findReceipt, receiptById, recordReceipt, type ActionReceipt } from "@/lib/receipts";
import { applyChange, changeValue, fieldLabels, receiptAction, resolveTarget, revokeWordPress, verifyWordPress, wordpressSite, type ChangeField, type WpKind } from "@/lib/wordpress";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const fields = new Set<ChangeField>(["title", "excerpt", "alt_text"]);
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
    if (body.action === "preview") {
      const f = field(body.field), value = changeValue(f, body.value);
      const target = await resolveTarget(credentials, String(body.url || "").slice(0, 2048), f);
      return NextResponse.json({ target: { kind: target.kind, id: target.id, link: target.link, field: f, label: fieldLabels[f] }, before: target.current, after: value, unchanged: target.current === value }, { headers });
    }
    if (body.action !== "apply" && body.action !== "revert") throw new CloudError("Choose a supported action.", 400);
    if (body.approve !== true) throw new CloudError("Changing the website needs your approval.", 400);
    const approval = approvalId(body.approvalId);
    const prior = await findReceipt(org, approval);
    if (prior) {
      if (prior.approved_by !== user.id) throw new CloudError("This approval was already used. Confirm again.", 409);
      return NextResponse.json({ receipt: { ...prior, approvedAt: prior.approved_at }, replayed: true }, { headers });
    }
    let kind: WpKind, id: number, f: ChangeField, value: string, expected: string, link: string, revertOf: string | null = null;
    if (body.action === "apply") {
      f = field(body.field); value = changeValue(f, body.value);
      if (typeof body.expected !== "string") throw new CloudError("Preview the change before approving it.", 400);
      const target = await resolveTarget(credentials, String(body.url || "").slice(0, 2048), f);
      kind = target.kind; id = target.id; link = target.link; expected = body.expected;
    } else {
      const original = await receiptById(org, String(body.receiptId || ""));
      const req = original?.request as { kind?: WpKind; id?: number; field?: ChangeField; before?: string; after?: string } | undefined;
      if (!original || original.provider !== "wordpress" || original.outcome !== "succeeded" || !original.reversible || !req?.kind || !req.id || !req.field || typeof req.before !== "string" || typeof req.after !== "string") throw new CloudError("This receipt cannot be reverted.", 400);
      kind = req.kind; id = req.id; f = field(req.field); value = req.before; expected = req.after; link = original.target; revertOf = original.id;
    }
    const approvedAt = new Date().toISOString();
    const receipt: ActionReceipt = { organisationId: org, approvalId: approval, provider: "wordpress", action: revertOf ? "wordpress.revert" : receiptAction(kind, f), target: link, request: { site: credentials.site, kind, id, field: f, before: expected, after: value, ...(revertOf ? { revertOf } : {}) }, outcome: "succeeded", detail: "", approvedBy: user.id, approvedAt, reversible: true, undo: revertOf ? "Apply the original change again from its receipt." : "Revert from this receipt: VisTa restores the previous " + fieldLabels[f].toLowerCase() + " if it has not changed since." };
    try {
      const result = await applyChange(credentials, { kind, id, field: f }, value, expected);
      receipt.detail = result.verified ? "WordPress now holds the new " + fieldLabels[f].toLowerCase() + " (read back)." : "WordPress accepted the change, but reading it back returned a different value.";
      if (!result.verified) receipt.reversible = false;
    } catch (e) {
      // Nothing changed when the value no longer matched the preview; other failures are receipted.
      if (e instanceof CloudError && e.status === 409) throw e;
      receipt.outcome = "failed"; receipt.reversible = false; receipt.detail = (e instanceof Error ? e.message : "The change failed.").slice(0, 300);
      await recordReceipt(receipt).catch(() => undefined);
      throw e;
    }
    try { await recordReceipt(receipt); }
    catch (e) {
      console.warn(JSON.stringify({ event: "vista.receipt.unrecorded", organisationId: org, approvalId: approval, action: receipt.action, error: e instanceof Error ? e.message.slice(0, 120) : "unknown" }));
      throw new CloudError("The website was changed, but the action receipt could not be recorded. Do not repeat the change; the owner has been alerted in the logs.", 502); }
    return NextResponse.json({ receipt }, { headers });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message.slice(0, 220) : "WordPress request failed." }, { status: e instanceof CloudError ? e.status : 502, headers });
  }
}
