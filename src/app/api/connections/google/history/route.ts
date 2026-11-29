import { NextResponse } from "next/server";
import { authenticated, CloudError, membership, organisationId, provider, readJson, requireSameOrigin } from "@/lib/cloud";
import { googleOAuthConfig } from "@/lib/connections";
import { accessToken } from "@/lib/connections-store";
import { googleCaller } from "@/lib/search-console";
import { searchMovers, storedTrends, syncSearchHistory } from "@/lib/search-history";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Stored Search Console history for the organisation's selected property (R1).
 * { action: "status" | "movers" | "trends", queries?, days? } for members (their own session, RLS);
 * { action: "sync", backfillDays? } for owners and editors (Google read with the organisation's
 * connection, rows written by the server with the service role).
 */
export async function POST(request: Request) {
  try {
    requireSameOrigin(request);
    const cfg = googleOAuthConfig();
    if (!cfg) throw new CloudError("Google connections are not configured on this deployment.", 503);
    const { token: session, user } = await authenticated(request);
    const body = await readJson(request, 8192);
    const org = organisationId(body.organisationId);
    const role = await membership(session, user.id, org);
    const conn = (await provider("/rest/v1/vista_connections?select=property&organisation_id=eq." + org + "&provider=eq.google", {}, session) as { property: string | null }[] | null)?.[0];
    if (!conn) throw new CloudError("This organisation has not connected Google yet.", 404);
    if (!conn.property) throw new CloudError("Choose a Search Console property first.", 400);
    const property = conn.property, headers = { "Cache-Control": "no-store" };
    if (body.action === "sync") {
      if (!["owner", "editor"].includes(role)) throw new CloudError("Only owners and editors can store Search Console history.", 403);
      const { token } = await accessToken(cfg, org);
      const result = await syncSearchHistory({ g: googleCaller(token), organisationId: org, property, backfillDays: Number(body.backfillDays) || undefined });
      return NextResponse.json(result, { headers });
    }
    if (body.action === "movers") return NextResponse.json({ property, movers: await searchMovers(session, org, property), note: "Average position as Google reports it for the latest 7 stored days against the 28 before them, weighted by impressions (lower is better)." }, { headers });
    if (body.action === "trends") {
      const queries = Array.isArray(body.queries) ? (body.queries as unknown[]).filter((q): q is string => typeof q === "string") : [];
      return NextResponse.json({ property, ...(await storedTrends(session, org, property, queries, Number(body.days) || 365)) }, { headers });
    }
    const state = (await provider("/rest/v1/vista_search_history_sync?select=synced_through,rows_stored,last_run,last_error&organisation_id=eq." + org + "&property=eq." + encodeURIComponent(property), {}, session) as Record<string, unknown>[] | null)?.[0] || null;
    return NextResponse.json({ property, state }, { headers });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message.slice(0, 220) : "Search history request failed." }, { status: e instanceof CloudError ? e.status : 502, headers: { "Cache-Control": "no-store" } });
  }
}
