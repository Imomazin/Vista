import { NextResponse } from "next/server";
import { authenticated, CloudError, membership, organisationId, provider, readJson, requireSameOrigin } from "@/lib/cloud";
import { googleOAuthConfig } from "@/lib/connections";
import { accessToken } from "@/lib/connections-store";
import { analyticsProperty, analyticsReport, analyticsScope, listAnalyticsProperties } from "@/lib/analytics";
import { googleCaller } from "@/lib/search-console";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Tenant GA4 (measured, read-only). { organisationId } returns the report for the selected property,
 * or the properties the connected account can read when none is selected; { organisationId, property }
 * reports on that property and, for owners and editors, selects it once the report has succeeded.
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
    const rows = await provider("/rest/v1/vista_connections?select=analytics_property&organisation_id=eq." + org + "&provider=eq.google", {}, session) as { analytics_property: string | null }[] | null;
    const saved = rows?.[0]?.analytics_property || null;
    const { token, scopes, account } = await accessToken(cfg, org);
    if (!scopes.includes(analyticsScope)) throw new CloudError("This connection has no Google Analytics access. Reconnect Google and allow Analytics.", 403);
    const g = googleCaller(token, fetch, "Google Analytics");
    const wanted = body.property === undefined || body.property === null || body.property === "" ? saved : analyticsProperty(body.property);
    if (!wanted) {
      try { return NextResponse.json({ account, properties: await listAnalyticsProperties(g) }, { headers: { "Cache-Control": "no-store" } }); }
      catch (e) { return NextResponse.json({ account, properties: [], listError: (e instanceof Error ? e.message : "").slice(0, 200) || "The property list is unavailable." }, { headers: { "Cache-Control": "no-store" } }); }
    }
    if (wanted !== saved && !["owner", "editor"].includes(role)) throw new CloudError("Only owners and editors can choose the GA4 property.", 403);
    const report = await analyticsReport(g, wanted);
    if (wanted !== saved) await provider("/rest/v1/rpc/vista_select_analytics_property", { method: "POST", body: JSON.stringify({ org, prop: wanted }) }, session);
    return NextResponse.json({ account, ...report }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message.slice(0, 220) : "Google Analytics request failed." }, { status: e instanceof CloudError ? e.status : 502, headers: { "Cache-Control": "no-store" } });
  }
}
