import { NextResponse } from "next/server";
import { authenticated, CloudError, membership, organisationId, readJson, requireSameOrigin } from "@/lib/cloud";
import { googleOAuthConfig } from "@/lib/connections";
import { accessToken } from "@/lib/connections-store";
import { approvalId, findReceipt, recordReceipt } from "@/lib/receipts";
import { googleCaller, listSitemaps, submitSitemap, writeScope } from "@/lib/search-console";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Sitemaps for the organisation's selected property. { action: "list" } for members; { action: "submit",
 * sitemap, approve: true, approvalId } for owners and editors with the write scope. The server records
 * the action receipt with the service role only after Google has answered, under the authenticated
 * member and the approval's ID; the approval time is the server's. A repeated approval ID returns the
 * existing receipt and is not executed again.
 */
export async function POST(request: Request) {
  try {
    requireSameOrigin(request);
    const cfg = googleOAuthConfig();
    if (!cfg) throw new CloudError("Google connections are not configured on this deployment.", 503);
    const { token: session, user } = await authenticated(request);
    const body = await readJson(request, 4096);
    const org = organisationId(body.organisationId);
    const role = await membership(session, user.id, org);
    if (body.action === "submit") {
      if (!["owner", "editor"].includes(role)) throw new CloudError("Only owners and editors can submit sitemaps.", 403);
      if (body.approve !== true) throw new CloudError("Submitting a sitemap changes your Search Console property: approve the submission first.", 400);
      const approval = approvalId(body.approvalId);
      const sitemap = String(body.sitemap || "").slice(0, 2048);
      const prior = await findReceipt(org, approval);
      if (prior) {
        if (prior.target !== sitemap || prior.approved_by !== user.id) throw new CloudError("This approval was already used for a different action. Confirm again.", 409);
        return NextResponse.json({ receipt: { ...prior, approvedAt: prior.approved_at }, replayed: true }, { headers: { "Cache-Control": "no-store" } });
      }
      const approvedAt = new Date().toISOString();
      const { token, property, scopes } = await accessToken(cfg, org);
      if (!property) throw new CloudError("Choose a Search Console property first.", 400);
      let recorded = true;
      const receipt = await submitSitemap({
        g: googleCaller(token), organisationId: org, approvalId: approval, property, sitemap, scopes, approved: true, approvedBy: user.id, approvedAt,
        record: async r => { try { await recordReceipt(r); } catch (e) { recorded = false; console.warn(JSON.stringify({ event: "vista.receipt.unrecorded", organisationId: org, approvalId: approval, outcome: r.outcome, error: e instanceof Error ? e.message.slice(0, 120) : "unknown" })); } },
      });
      if (!recorded) throw new CloudError("Google accepted the sitemap, but the action receipt could not be recorded. Do not resubmit; the owner has been alerted in the logs.", 502);
      return NextResponse.json({ receipt }, { headers: { "Cache-Control": "no-store" } });
    }
    const { token, property, scopes } = await accessToken(cfg, org);
    if (!property) throw new CloudError("Choose a Search Console property first.", 400);
    return NextResponse.json({ property, canSubmit: scopes.includes(writeScope) && ["owner", "editor"].includes(role), sitemaps: await listSitemaps(googleCaller(token), property) }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message.slice(0, 220) : "Sitemap request failed." }, { status: e instanceof CloudError ? e.status : 502, headers: { "Cache-Control": "no-store" } });
  }
}
