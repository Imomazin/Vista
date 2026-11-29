import { NextResponse } from "next/server";
import { authenticated, CloudError, membership, organisationId, provider, readJson, requireSameOrigin } from "@/lib/cloud";
import { googleOAuthConfig } from "@/lib/connections";
import { accessToken } from "@/lib/connections-store";
import { googleCaller } from "@/lib/search-console";
import { keywordDashboard, type InterventionRef } from "@/lib/search-dashboard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Keyword performance dashboard (mandate §5): { organisationId } for any member. Google is read with the
 * organisation's Search Console connection for its selected property; the member's own session (RLS)
 * reads the organisation's interventions for the intervention history.
 */
export async function POST(request: Request) {
  const headers = { "Cache-Control": "no-store" };
  try {
    requireSameOrigin(request);
    const cfg = googleOAuthConfig();
    if (!cfg) throw new CloudError("Google connections are not configured on this deployment.", 503);
    const { token: session, user } = await authenticated(request);
    const body = await readJson(request, 2048);
    const org = organisationId(body.organisationId);
    await membership(session, user.id, org);
    const { token, property } = await accessToken(cfg, org);
    if (!property) throw new CloudError("Choose a Search Console property first.", 400);
    // The intervention register arrives with migration 13; until then the history is simply unavailable.
    let interventions: InterventionRef[] = [], interventionsAvailable = true;
    try { interventions = (await provider("/rest/v1/vista_interventions?select=id,title,status,updated_at,targets&organisation_id=eq." + org + "&status=in.(executed,measuring,measured,reported_done)&order=updated_at.desc&limit=200", {}, session) as InterventionRef[] | null) || []; }
    catch { interventionsAvailable = false; }
    const dashboard = await keywordDashboard(googleCaller(token), property, new Date(), interventions);
    return NextResponse.json({ ...dashboard, interventionsAvailable }, { headers });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message.slice(0, 220) : "Keyword dashboard request failed." }, { status: e instanceof CloudError ? e.status : 502, headers });
  }
}
