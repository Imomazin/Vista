import { NextResponse } from "next/server";
import { CloudError } from "@/lib/cloud";
import { cronAuthorised, runSpider, spiderConfigured } from "@/lib/intel/spider";
import { historyScheduled, syncAllHistory } from "@/lib/search-history";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Daily worker, invoked by Vercel Cron (Authorization: Bearer CRON_SECRET). Each part runs only when
 * switched on: VisTa Spider recrawling with VISTA_SPIDER_ENABLED=1, and copying Search Console history
 * with VISTA_SEARCH_HISTORY_ENABLED=1. With neither, it reports configured: false and does nothing.
 */
export async function GET(request: Request) {
  const requestId = crypto.randomUUID();
  const spider = spiderConfigured(), history = historyScheduled();
  if (!spider && !history) return NextResponse.json({ configured: false, requestId }, { headers: { "Cache-Control": "no-store" } });
  if (!cronAuthorised(request)) return NextResponse.json({ error: "Worker authorization required.", requestId }, { status: 401, headers: { "Cache-Control": "no-store" } });
  try {
    const started = Date.now();
    const historyRun = history ? await syncAllHistory({ budgetMs: spider ? 20_000 : 45_000 }) : null;
    const spiderRun = spider ? await runSpider({ budgetMs: Math.max(5_000, 50_000 - (Date.now() - started)) }) : null;
    console.info(JSON.stringify({ event: "vista.worker", requestId, spider: spiderRun, history: historyRun }));
    return NextResponse.json({ configured: true, spiderEnabled: spider, ...(spiderRun || {}), history: historyRun, requestId }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    const status = e instanceof CloudError ? e.status : 503;
    console.warn(JSON.stringify({ event: "vista.worker", requestId, status }));
    return NextResponse.json({ error: e instanceof CloudError ? e.message : "Worker execution failed.", requestId }, { status, headers: { "Cache-Control": "no-store" } });
  }
}
export const POST = GET;
