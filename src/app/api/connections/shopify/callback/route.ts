import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { CloudError } from "@/lib/cloud";
import { credentialAad, seal } from "@/lib/connections";
import { storeConnection } from "@/lib/connections-store";
import { exchangeShopifyCode, readShopifyPending, shopDomain, shopifyConfig, shopifyCookie, verifyShopifyHmac } from "@/lib/shopify";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** OAuth redirect URI (exact): <VISTA_PUBLIC_ORIGIN>/api/connections/shopify/callback. */
export async function GET(request: Request) {
  const cfg = shopifyConfig();
  const back = (outcome: string) => {
    const res = NextResponse.redirect(new URL(cfg?.redirectUri || request.url).origin + "/#studio/search?shopify=" + encodeURIComponent(outcome), 303);
    res.cookies.set(shopifyCookie, "", { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 0 });
    res.headers.set("Cache-Control", "no-store");
    return res;
  };
  try {
    if (!cfg) throw new CloudError("Shopify connections are not configured on this deployment.", 503);
    const url = new URL(request.url);
    // Shopify signs every callback parameter; the signature, the store and the sealed state must all match.
    if (!verifyShopifyHmac(url.searchParams, cfg.clientSecret)) throw new CloudError("The Shopify callback signature is invalid.", 400);
    const code = url.searchParams.get("code"), state = url.searchParams.get("state") || "", shop = shopDomain(url.searchParams.get("shop"));
    const raw = request.headers.get("cookie")?.split(";").map(s => s.trim()).find(s => s.startsWith(shopifyCookie + "="))?.slice(shopifyCookie.length + 1);
    if (!raw || !code || code.length > 512) throw new CloudError("The connection request has expired. Start again from VisTa.", 400);
    const pending = readShopifyPending(decodeURIComponent(raw), cfg);
    const a = Buffer.from(pending.state), b = Buffer.from(state);
    if (a.length !== b.length || !timingSafeEqual(a, b) || pending.expires < Date.now() || pending.shop !== shop) throw new CloudError("The connection request did not match or expired.", 400);
    const { token, scopes } = await exchangeShopifyCode(cfg, shop, code);
    await storeConnection({ organisationId: pending.organisationId, provider: "shopify", account: shop, scopes, sealed: seal(JSON.stringify({ shop, token }), cfg.key, credentialAad(pending.organisationId, "shopify")), userId: pending.userId });
    console.info(JSON.stringify({ event: "vista.connection.shopify", outcome: "connected" }));
    return back("connected");
  } catch (e) {
    console.warn(JSON.stringify({ event: "vista.connection.shopify", outcome: "failed", status: e instanceof CloudError ? e.status : 500 }));
    return back("failed");
  }
}
