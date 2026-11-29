import { NextResponse } from "next/server";
import { authenticated, CloudError, membership, organisationId, provider } from "@/lib/cloud";
import { usageKinds, usageLabels, usageState } from "@/lib/usage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** This month's metered usage, the owner's limits and each item's cost basis, for members (their own session, RLS). */
export async function GET(request: Request) {
  const headers = { "Cache-Control": "no-store" };
  try {
    const { token, user } = await authenticated(request);
    const org = organisationId(new URL(request.url).searchParams.get("organisationId"));
    await membership(token, user.id, org);
    const state = await usageState(org, provider, token);
    return NextResponse.json({
      available: state !== null, plan: state?.plan || null, limits: state?.limits || {}, used: state?.used || {},
      kinds: usageKinds.map(k => ({ kind: k, ...usageLabels[k] })),
      note: "Usage is metered from the first of the month (UTC). Limits apply only where the owner has set one. VisTa is not cost-free to run: AI calls are billed per use, and hosting, database and monitoring are paid services.",
    }, { headers });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message.slice(0, 200) : "Usage is unavailable." }, { status: e instanceof CloudError ? e.status : 502, headers });
  }
}
