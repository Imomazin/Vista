import { NextResponse } from "next/server";
import { authenticated, CloudError, membership, organisationId, readJson, requireSameOrigin } from "@/lib/cloud";
import { connectionsConfigured } from "@/lib/connections-store";
import { beginShopifyAuth, shopDomain, shopifyConfig, shopifyCookie } from "@/lib/shopify";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Start connecting the organisation's own Shopify store (owners and editors): { organisationId, shop }. */
export async function POST(request: Request) {
  try {
    requireSameOrigin(request);
    const cfg = shopifyConfig();
    if (!cfg || !connectionsConfigured()) throw new CloudError("Shopify connections are not configured on this deployment.", 503);
    const { token, user } = await authenticated(request);
    const body = await readJson(request, 4096);
    const org = organisationId(body.organisationId);
    await membership(token, user.id, org, true);
    const { url, cookie } = beginShopifyAuth(cfg, shopDomain(body.shop), org, user.id);
    const res = NextResponse.json({ url }, { headers: { "Cache-Control": "no-store" } });
    res.cookies.set(shopifyCookie, cookie, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 600 });
    return res;
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message.slice(0, 200) : "Could not start the connection." }, { status: e instanceof CloudError ? e.status : 400, headers: { "Cache-Control": "no-store" } });
  }
}
