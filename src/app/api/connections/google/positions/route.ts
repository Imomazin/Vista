import { NextResponse } from "next/server";
import { authenticated, CloudError, membership, organisationId, readJson, requireSameOrigin } from "@/lib/cloud";
import { googleOAuthConfig } from "@/lib/connections";
import { accessToken } from "@/lib/connections-store";
import { stringList } from "@/lib/intel/route-kit";
import { googleCaller, positionTrends } from "@/lib/search-console";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** Daily average position per query (measured by Google), with VisTa Pulse baselines and anomalies. */
export async function POST(request: Request) {
  try {
    requireSameOrigin(request);
    const cfg = googleOAuthConfig();
    if (!cfg) throw new CloudError("Google connections are not configured on this deployment.", 503);
    const { token: session, user } = await authenticated(request);
    const body = await readJson(request, 8192);
    const org = organisationId(body.organisationId);
    await membership(session, user.id, org);
    const { token, property } = await accessToken(cfg, org);
    if (!property) throw new CloudError("Choose a Search Console property first.", 400);
    const days = Math.max(14, Math.min(480, Math.round(Number(body.days) || 90)));
    const result = await positionTrends(googleCaller(token), property, stringList(body.queries, 20, 200), days);
    return NextResponse.json({ source: "Google Search Console API (organisation connection)", property, ...result, note: "Average position as Google reports it for this property, by day; not a ranking for every searcher. Anomalies use VisTa Pulse (median and MAD of earlier days)." }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message.slice(0, 220) : "Position data unavailable." }, { status: e instanceof CloudError ? e.status : 502, headers: { "Cache-Control": "no-store" } });
  }
}
