import { NextResponse } from "next/server";
import { authenticated, CloudError, membership, organisationId, readJson, requireSameOrigin } from "@/lib/cloud";
import { googleOAuthConfig } from "@/lib/connections";
import { accessToken } from "@/lib/connections-store";
import { requestLimit } from "@/lib/rate-limit";
import { googleCaller, inspectUrl } from "@/lib/search-console";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** URL Inspection (read-only, measured by Google) for a page in the organisation's selected property. */
export async function POST(request: Request) {
  try {
    requireSameOrigin(request);
    const cfg = googleOAuthConfig();
    if (!cfg) throw new CloudError("Google connections are not configured on this deployment.", 503);
    const { token: session, user } = await authenticated(request);
    const body = await readJson(request, 4096);
    const org = organisationId(body.organisationId);
    await membership(session, user.id, org);
    // Google allows about 2,000 inspections a day per property; VisTa keeps well inside that.
    if (!(await requestLimit(request, "gsc-inspect-" + org, 200, 86400)).allowed) throw new CloudError("The daily URL Inspection allowance for this organisation has been used.", 429);
    const { token, property } = await accessToken(cfg, org);
    if (!property) throw new CloudError("Choose a Search Console property first.", 400);
    const result = await inspectUrl(googleCaller(token), property, String(body.url || "").slice(0, 2048));
    return NextResponse.json({ source: "Google Search Console URL Inspection API (organisation connection)", property, ...result }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message.slice(0, 220) : "Inspection failed." }, { status: e instanceof CloudError ? e.status : 502, headers: { "Cache-Control": "no-store" } });
  }
}
