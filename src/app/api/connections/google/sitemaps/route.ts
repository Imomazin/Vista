import { NextResponse } from "next/server";
import { authenticated, CloudError, membership, organisationId, readJson, requireSameOrigin } from "@/lib/cloud";
import { googleOAuthConfig } from "@/lib/connections";
import { accessToken } from "@/lib/connections-store";
import { executeApproved, reconcileAttempts } from "@/lib/attempts";
import { reconcilers } from "@/lib/reconcile";
import { approvalId, receiptById } from "@/lib/receipts";
import { googleCaller, listSitemaps, performSitemapSubmission, sitemapProposal, writeScope } from "@/lib/search-console";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const headers = { "Cache-Control": "no-store" };

/**
 * Sitemaps for the organisation's selected property. { action: "list" } for members, which also
 * reconciles interrupted submissions; { action: "submit", sitemap, approve: true, approvalId } for
 * owners and editors with the write scope. A submission is recorded as an attempt before Google is
 * called, and its verified outcome becomes the receipt (src/lib/attempts.ts). A repeated approval
 * returns the existing receipt and is not executed again.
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
    const { token, property, scopes } = await accessToken(cfg, org);
    if (!property) throw new CloudError("Choose a Search Console property first.", 400);
    const g = googleCaller(token);
    if (body.action !== "submit") {
      await reconcileAttempts(reconcilers(), { organisationId: org }).catch(() => undefined);
      return NextResponse.json({ property, canSubmit: scopes.includes(writeScope) && ["owner", "editor"].includes(role), sitemaps: await listSitemaps(g, property) }, { headers });
    }
    if (!["owner", "editor"].includes(role)) throw new CloudError("Only owners and editors can submit sitemaps.", 403);
    const proposal = sitemapProposal({ property, sitemap: String(body.sitemap || "").slice(0, 2048), scopes, approved: body.approve === true });
    const run = await executeApproved({ organisationId: org, approvalId: approvalId(body.approvalId), approvedBy: user.id, approvedAt: new Date().toISOString(), proposal }, () => performSitemapSubmission(g, proposal));
    if (run.state === "pending") return NextResponse.json({ pending: true, attemptId: run.attemptId, message: "Google has been asked to process the sitemap; VisTa is completing the receipt from Google's state. Do not resubmit." }, { status: 202, headers });
    const receipt = await receiptById(org, run.receiptId);
    return NextResponse.json({ receipt: receipt && { ...receipt, approvedAt: receipt.approved_at }, replayed: run.state === "replayed" }, { headers });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message.slice(0, 220) : "Sitemap request failed." }, { status: e instanceof CloudError ? e.status : 502, headers });
  }
}
