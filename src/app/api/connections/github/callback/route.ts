import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { CloudError } from "@/lib/cloud";
import { credentialAad, seal } from "@/lib/connections";
import { storeConnection } from "@/lib/connections-store";
import { githubConfig, githubCookie, readGitHubPending, verifyInstallation } from "@/lib/github-app";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GitHub App callback (exact): <VISTA_PUBLIC_ORIGIN>/api/connections/github/callback. The app must request
 * user authorisation during installation, so GitHub returns a code with the installation ID; VisTa
 * confirms the installing user can access that installation before recording it.
 */
export async function GET(request: Request) {
  const cfg = githubConfig();
  const origin = new URL(process.env.VISTA_PUBLIC_ORIGIN || "https://vista.ambidexters.com").origin;
  const back = (outcome: string) => {
    const res = NextResponse.redirect(origin + "/#studio/search?github=" + encodeURIComponent(outcome), 303);
    res.cookies.set(githubCookie, "", { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 0 });
    res.headers.set("Cache-Control", "no-store");
    return res;
  };
  try {
    if (!cfg) throw new CloudError("GitHub remediation is not configured on this deployment.", 503);
    const url = new URL(request.url);
    const code = url.searchParams.get("code"), installation = url.searchParams.get("installation_id") || "", state = url.searchParams.get("state") || "";
    const raw = request.headers.get("cookie")?.split(";").map(s => s.trim()).find(s => s.startsWith(githubCookie + "="))?.slice(githubCookie.length + 1);
    if (!raw || !code || code.length > 512) throw new CloudError("The installation request has expired. Start again from VisTa.", 400);
    const pending = readGitHubPending(decodeURIComponent(raw), cfg);
    const a = Buffer.from(pending.state), b = Buffer.from(state);
    if (a.length !== b.length || !timingSafeEqual(a, b) || pending.expires < Date.now()) throw new CloudError("The installation request did not match or expired.", 400);
    const verified = await verifyInstallation(cfg, code, installation);
    await storeConnection({ organisationId: pending.organisationId, provider: "github", account: verified.account, scopes: Object.entries(verified.permissions).map(([k, v]) => k + ":" + v).slice(0, 30), sealed: seal(JSON.stringify({ installationId: installation }), cfg.key, credentialAad(pending.organisationId, "github")), userId: pending.userId });
    console.info(JSON.stringify({ event: "vista.connection.github", outcome: "connected" }));
    return back("connected");
  } catch (e) {
    console.warn(JSON.stringify({ event: "vista.connection.github", outcome: "failed", status: e instanceof CloudError ? e.status : 500 }));
    return back("failed");
  }
}
