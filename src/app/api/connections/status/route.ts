import { NextResponse } from "next/server";
import { authenticated, CloudError, membership, organisationId, provider } from "@/lib/cloud";
import { googleOAuthConfig, sealingKey } from "@/lib/connections";
import { connectionsConfigured } from "@/lib/connections-store";
import { githubConfig } from "@/lib/github-app";
import { hubspotConfig } from "@/lib/hubspot";
import { shopifyConfig } from "@/lib/shopify";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Which providers this deployment can connect, which the organisation has connected (metadata only;
 * secrets are never readable here), and its activation progress for onboarding.
 */
export async function GET(request: Request) {
  try {
    const stored = connectionsConfigured(), safe = (f: () => unknown) => { try { return Boolean(f()); } catch { return false; } };
    const available = { google: Boolean(googleOAuthConfig()) && stored, wordpress: safe(sealingKey) && stored, shopify: safe(shopifyConfig) && stored, github: safe(githubConfig) && stored, hubspot: safe(hubspotConfig) && stored };
    const org = new URL(request.url).searchParams.get("organisationId");
    if (!org) return NextResponse.json({ available, connections: [] }, { headers: { "Cache-Control": "no-store" } });
    const { token, user } = await authenticated(request);
    const id = organisationId(org);
    await membership(token, user.id, id);
    const rows = await provider("/rest/v1/vista_connections?select=provider,account,scopes,property,connected_at&organisation_id=eq." + id, {}, token);
    // Activation progress (migration 13); null where the intervention register is not active yet.
    const progress = await provider("/rest/v1/vista_interventions?select=status&organisation_id=eq." + id + "&limit=1000", {}, token)
      .then(r => { const s = ((r || []) as { status: string }[]).map(x => x.status); return { interventions: s.length, approved: s.filter(x => !["proposed", "deferred", "rejected"].includes(x)).length, executed: s.filter(x => ["executed", "measuring", "measured"].includes(x)).length, measured: s.filter(x => x === "measured").length }; })
      .catch(() => null);
    return NextResponse.json({ available, connections: rows || [], progress }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message.slice(0, 200) : "Status unavailable." }, { status: e instanceof CloudError ? e.status : 502, headers: { "Cache-Control": "no-store" } });
  }
}
