import { NextResponse } from "next/server";
import { authenticated, CloudError, membership, organisationId } from "@/lib/cloud";
import { requireProviderOwner } from "@/lib/external-integrations";
import { healthReport } from "@/lib/health";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Configuration health for the deployment owner only: which capabilities are ready, blocked, disabled or not built, and why. */
export async function GET(request: Request) {
  const headers = { "Cache-Control": "no-store" };
  try {
    const { token, user } = await authenticated(request);
    const org = organisationId(new URL(request.url).searchParams.get("organisationId"));
    const role = await membership(token, user.id, org);
    requireProviderOwner(org, role, process.env.VISTA_PROVIDER_ORGANISATION_ID);
    return NextResponse.json(await healthReport(), { headers });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message.slice(0, 200) : "Health is unavailable." }, { status: e instanceof CloudError ? e.status : 502, headers });
  }
}
