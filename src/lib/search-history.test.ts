import test from "node:test";
import assert from "node:assert/strict";
import { dayRows, historyLimits, historyScheduled, syncSearchHistory, syncWindow } from "./search-history";
import type { GoogleCall } from "./search-console";

const now = new Date("2026-11-29T10:00:00Z");

test("Search history: the sync window lags Google's finalisation, backfills 90 days, caps runs and overlaps recent days", () => {
  const first = syncWindow(null, now)!;
  assert.equal(first.from, "2026-08-29", "90 days ending 2026-11-26 (three days ago)");
  assert.equal(first.days.length, historyLimits.daysPerRun);
  assert.equal(first.to, "2026-09-28");
  assert.equal(first.remaining, 59);
  const later = syncWindow("2026-09-28", now)!;
  assert.equal(later.from, "2026-09-26", "the last three stored days are re-read for late rows");
  const current = syncWindow("2026-11-26", now)!;
  assert.deepEqual([current.from, current.to, current.remaining], ["2026-11-24", "2026-11-26", 0]);
  assert.equal(syncWindow(null, now, { backfillDays: 5000 })!.from, "2025-08-04", "backfill is capped at 480 days");
});

test("Search history: malformed Search Console rows are refused, not stored", () => {
  const ok = dayRows("org", "sc-domain:a.example", "2026-11-20", [{ keys: ["ibms portfolio"], clicks: 3, impressions: 120, ctr: 0.025, position: 4.537 }]);
  assert.deepEqual(ok[0], { organisation_id: "org", property: "sc-domain:a.example", day: "2026-11-20", query: "ibms portfolio", clicks: 3, impressions: 120, ctr: 0.025, position: 4.54 });
  for (const bad of [{ keys: [""], clicks: 1, impressions: 1, ctr: 0.1, position: 2 }, { keys: ["q"], clicks: -1, impressions: 1, ctr: 0.1, position: 2 }, { keys: ["q"], clicks: 1, impressions: 1, ctr: 1.5, position: 2 }, { keys: ["q"], clicks: 1, impressions: 1, ctr: 0.1, position: 0.4 }])
    assert.throws(() => dayRows("org", "p", "2026-11-20", [bad]), /invalid row/);
});

test("Search history (fixture): one request per day, contiguous storage, stops at the first failure, state carried forward", async () => {
  process.env.VISTA_SUPABASE_SERVICE_ROLE_KEY = "service";
  try {
    const requests: Record<string, unknown>[] = [];
    const g: GoogleCall = async (_url, init) => {
      const body = JSON.parse(String(init?.body)); requests.push(body);
      if (body.startDate === "2026-08-31") throw new Error("Google Search Console: Quota exceeded");
      return { rows: [{ keys: ["q " + body.startDate], clicks: 1, impressions: 10, ctr: 0.1, position: 3 }, { keys: ["shared"], clicks: 0, impressions: 5, ctr: 0, position: 8 }] };
    };
    const writes: { path: string; body: unknown; token?: string }[] = [];
    let state: Record<string, unknown> | null = null;
    const call = (async (path: string, init: RequestInit = {}, token?: string) => {
      if (!init.method) return state ? [state] : [];
      const body = JSON.parse(String(init.body)); writes.push({ path, body, token });
      if (path.startsWith("/rest/v1/vista_search_history_sync")) state = body;
      return null;
    }) as never;
    const r = await syncSearchHistory({ g, organisationId: "org-1", property: "sc-domain:a.example", call, now });
    assert.equal(requests.length, 31);
    assert.deepEqual(requests[0], { startDate: "2026-08-29", endDate: "2026-08-29", dimensions: ["query"], type: "web", dataState: "final", rowLimit: 250 });
    assert.deepEqual([r.from, r.through, r.days, r.rows], ["2026-08-29", "2026-08-30", 2, 4], "days after the failure are not stored, so none is skipped");
    assert.match(String(r.error), /Quota exceeded/);
    assert.equal(r.upToDate, false);
    assert.ok(writes.every(w => w.token === "service"), "rows are written with the service role");
    assert.deepEqual(state, { organisation_id: "org-1", property: "sc-domain:a.example", synced_through: "2026-08-30", rows_written: 4, last_run: now.toISOString(), last_error: "Google Search Console: Quota exceeded" });
    const resumed = await syncSearchHistory({ g: async (_u, init) => ({ rows: [{ keys: ["q " + JSON.parse(String(init?.body)).startDate], clicks: 1, impressions: 10, ctr: 0.1, position: 3 }] }), organisationId: "org-1", property: "sc-domain:a.example", call, now });
    assert.equal(resumed.from, "2026-08-29", "resumes by re-reading the overlap, never earlier than the 90-day backfill");
    assert.equal(resumed.through, "2026-09-28");
    assert.equal(resumed.error, undefined);
    assert.equal((state as unknown as { rows_written: number }).rows_written, 4 + resumed.rows);
  } finally { delete process.env.VISTA_SUPABASE_SERVICE_ROLE_KEY; }
});

test("Search history: scheduled copying is off unless explicitly enabled with the service role and Google client", () => {
  const google = { GOOGLE_OAUTH_CLIENT_ID: "c", GOOGLE_OAUTH_CLIENT_SECRET: "s", VISTA_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"), VISTA_SUPABASE_SERVICE_ROLE_KEY: "k" };
  assert.equal(historyScheduled(google), false);
  assert.equal(historyScheduled({ ...google, VISTA_SEARCH_HISTORY_ENABLED: "1" }), true);
  assert.equal(historyScheduled({ ...google, VISTA_SEARCH_HISTORY_ENABLED: "1", VISTA_SUPABASE_SERVICE_ROLE_KEY: "" }), false);
  assert.equal(historyScheduled({ VISTA_SEARCH_HISTORY_ENABLED: "1", VISTA_SUPABASE_SERVICE_ROLE_KEY: "k" }), false);
});
