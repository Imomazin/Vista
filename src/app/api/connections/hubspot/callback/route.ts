import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { CloudError } from "@/lib/cloud";
import { credentialAad, seal } from "@/lib/connections";
import { storeConnection } from "@/lib/connections-store";
import { exchangeHubSpotCode, hubspotConfig, hubspotCookie, readHubSpotPending } from "@/lib/hubspot";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** OAuth redirect URI (exact): <VISTA_PUBLIC_ORIGIN>/api/connections/hubspot/callback. */
export async function GET(request: Request) {
  const cfg = hubspotConfig();
  const back = (outcome: string) => {
    const res = NextResponse.redirect(new URL(cfg?.redirectUri || request.url).origin + "/#studio/crm?connection=" + encodeURIComponent(outcome), 303);
    res.cookies.set(hubspotCookie, "", { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 0 });
    res.headers.set("Cache-Control", "no-store");
    return res;
  };
  try {
    if (!cfg) throw new CloudError("HubSpot connections are not configured on this deployment.", 503);
    const url = new URL(request.url);
    if (url.searchParams.get("error")) return back("declined");
    const code = url.searchParams.get("code"), state = url.searchParams.get("state") || "";
    const raw = request.headers.get("cookie")?.split(";").map(s => s.trim()).find(s => s.startsWith(hubspotCookie + "="))?.slice(hubspotCookie.length + 1);
    if (!raw || !code || code.length > 2048) throw new CloudError("The connection request has expired. Start again from VisTa.", 400);
    const pending = readHubSpotPending(decodeURIComponent(raw), cfg);
    const a = Buffer.from(pending.state), b = Buffer.from(state);
    if (a.length !== b.length || !timingSafeEqual(a, b) || pending.expires < Date.now()) throw new CloudError("The connection request did not match or expired.", 400);
    const tokens = await exchangeHubSpotCode(cfg, code);
    if (!tokens.scopes.includes("crm.objects.contacts.read")) throw new CloudError("HubSpot did not grant CRM access.", 400);
    const account = (tokens.hubDomain || "HubSpot account") + (tokens.hubId ? " (hub " + tokens.hubId + ")" : "");
    await storeConnection({ organisationId: pending.organisationId, provider: "hubspot", account, scopes: tokens.scopes, sealed: seal(tokens.refreshToken, cfg.key, credentialAad(pending.organisationId, "hubspot")), userId: pending.userId });
    console.info(JSON.stringify({ event: "vista.connection.hubspot", outcome: "connected" }));
    return back("connected");
  } catch (e) {
    console.warn(JSON.stringify({ event: "vista.connection.hubspot", outcome: "failed", status: e instanceof CloudError ? e.status : 500 }));
    return back("failed");
  }
}
