import { NextResponse } from "next/server";
import { authenticated, CloudError, membership, organisationId, readJson, requireSameOrigin } from "@/lib/cloud";
import { connectionsConfigured } from "@/lib/connections-store";
import { beginGitHubInstall, githubConfig, githubCookie } from "@/lib/github-app";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Start installing the VisTa GitHub App on the organisation's repository (owners and editors). */
export async function POST(request: Request) {
  try {
    requireSameOrigin(request);
    const cfg = githubConfig();
    if (!cfg || !connectionsConfigured()) throw new CloudError("GitHub remediation is not configured on this deployment.", 503);
    const { token, user } = await authenticated(request);
    const body = await readJson(request, 4096);
    const org = organisationId(body.organisationId);
    await membership(token, user.id, org, true);
    const { url, cookie } = beginGitHubInstall(cfg, org, user.id);
    const res = NextResponse.json({ url }, { headers: { "Cache-Control": "no-store" } });
    res.cookies.set(githubCookie, cookie, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 900 });
    return res;
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message.slice(0, 200) : "Could not start the installation." }, { status: e instanceof CloudError ? e.status : 400, headers: { "Cache-Control": "no-store" } });
  }
}
