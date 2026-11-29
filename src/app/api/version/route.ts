import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

/** The deployed commit, so a release can be checked against the merged SHA (no secrets or configuration). */
export async function GET() {
  const sha = process.env.VERCEL_GIT_COMMIT_SHA || "";
  return NextResponse.json({
    sha: /^[0-9a-f]{40}$/.test(sha) ? sha : null,
    ref: (process.env.VERCEL_GIT_COMMIT_REF || "").slice(0, 100) || null,
    environment: process.env.VERCEL_ENV || "development",
  }, { headers: { "Cache-Control": "no-store" } });
}
