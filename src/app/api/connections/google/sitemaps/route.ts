import { NextResponse } from "next/server";
import { authenticated, CloudError, membership, organisationId, provider, readJson, requireSameOrigin } from "@/lib/cloud";
import { googleOAuthConfig } from "@/lib/connections";
import { accessToken } from "@/lib/connections-store";
import { googleCaller, listSitemaps, submitSitemap, writeScope } from "@/lib/search-console";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Sitemaps for the organisation's selected property. { action: "list" } for members; { action: "submit",
 * sitemap, approve: true, approvedAt } for owners and editors with the write scope. Each submission is
 * recorded as an action receipt under the approving member's session.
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
    if (body.action !== "submit") return NextResponse.json({ property, canSubmit: scopes.includes(writeScope) && ["owner", "editor"].includes(role), sitemaps: await listSitemaps(g, property) }, { headers: { "Cache-Control": "no-store" } });
    if (!["owner", "editor"].includes(role)) throw new CloudError("Only owners and editors can submit sitemaps.", 403);
    const receipt = await submitSitemap({
      g, organisationId: org, property, sitemap: String(body.sitemap || "").slice(0, 2048), scopes, approved: body.approve === true, approvedBy: user.id,
      approvedAt: typeof body.approvedAt === "string" ? body.approvedAt : new Date().toISOString(),
      record: async r => { await provider("/rest/v1/rpc/vista_record_receipt", { method: "POST", body: JSON.stringify({ org, prov: r.provider, act: r.action, tgt: r.target, req: r.request, result: r.outcome, info: r.detail, approved: r.approvedAt, can_undo: r.reversible, undo_note: r.undo }) }, session); },
    });
    return NextResponse.json({ receipt }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message.slice(0, 220) : "Sitemap request failed." }, { status: e instanceof CloudError ? e.status : 502, headers: { "Cache-Control": "no-store" } });
  }
}
