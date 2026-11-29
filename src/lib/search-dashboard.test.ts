import test from "node:test";
import assert from "node:assert/strict";
import { analyse, keywordDashboard, periods, samePage } from "./search-dashboard";

const row = (keys: string[], clicks: number, impressions: number, position: number) => ({ keys, clicks, impressions, ctr: impressions ? clicks / impressions : 0, position });
const empty = { current: [], previous: [], pagesCurrent: [], pagesPrevious: [], queryPages: [], devices: [], countries: [] };

test("Keyword dashboard: two equal adjacent 28-day periods ending three days ago", () => {
  const p = periods(new Date("2026-11-29T12:00:00Z"));
  assert.deepEqual(p, { current: { startDate: "2026-10-30", endDate: "2026-11-26" }, previous: { startDate: "2026-10-02", endDate: "2026-10-29" } });
});

test("Keyword dashboard: improving and declining need enough impressions in both periods; lower position is better", () => {
  const d = analyse({ ...empty,
    current: [row(["ibms portfolio"], 40, 800, 4.2), row(["biomedical cpd"], 5, 300, 12), row(["rare query"], 1, 20, 3), row(["new query"], 2, 60, 8)],
    previous: [row(["ibms portfolio"], 20, 700, 7.9), row(["biomedical cpd"], 9, 280, 9.5), row(["rare query"], 0, 10, 15)],
  });
  assert.deepEqual(d.improving.map(q => [q.query, q.positionChange]), [["ibms portfolio", -3.7]]);
  assert.deepEqual(d.declining.map(q => [q.query, q.positionChange]), [["biomedical cpd", 2.5]]);
  assert.ok(!d.improving.some(q => q.query === "rare query"), "too few impressions to call a movement");
  assert.equal(d.improving[0].previous?.position, 7.9);
  assert.equal(d.totals.current.clicks, 48);
});

test("Keyword dashboard: low CTR is judged against the property's own median for the same position band", () => {
  const band = [1, 2, 3, 4, 5].map(i => row(["q" + i], 50 + i, 500, 2));   // about 10% CTR in positions 1–3
  const d = analyse({ ...empty, current: [...band, row(["weak snippet"], 10, 1000, 2.4), row(["page two"], 1, 400, 14)] });
  assert.deepEqual(d.lowCtr.map(q => [q.query, q.band]), [["weak snippet", "1–3"]]);
  assert.equal(d.ctrBenchmark["1–3"], 10.5, "the median of all six queries in the band, the weak one included");
  assert.ok(!d.lowCtr.some(q => q.query === "page two"), "no benchmark without five queries in the band");
});

test("Keyword dashboard: emerging, losing, decay and cannibalisation", () => {
  const d = analyse({ ...empty,
    current: [row(["emerging one"], 3, 120, 9), row(["fading"], 0, 10, 30)],
    previous: [row(["fading"], 4, 200, 11), row(["emerging one"], 0, 2, 50)],
    pagesCurrent: [row(["https://x.example/guide/"], 20, 2000, 6), row(["https://x.example/steady/"], 50, 900, 3)],
    pagesPrevious: [row(["https://x.example/guide/"], 60, 2400, 4), row(["https://x.example/steady/"], 52, 950, 3)],
    queryPages: [row(["ibms", "https://x.example/a/"], 10, 300, 5), row(["ibms", "https://x.example/b/"], 8, 250, 7), row(["ibms", "https://x.example/c/"], 0, 20, 40), row(["solo", "https://x.example/a/"], 5, 200, 3)],
  });
  assert.deepEqual(d.emerging.map(q => q.query), ["emerging one"]);
  assert.deepEqual(d.losing.map(q => [q.query, q.previousImpressions, q.impressions]), [["fading", 200, 10]]);
  assert.deepEqual(d.decay.map(p => [p.page, p.change]), [["https://x.example/guide/", -66.7]]);
  assert.deepEqual(d.cannibalisation.map(c => [c.query, c.pages.map(p => p.page)]), [["ibms", ["https://x.example/a/", "https://x.example/b/"]]]);
});

test("Keyword dashboard: intervention history is shown next to measured pages, and manual reports are not called verified", () => {
  const d = analyse({ ...empty,
    pagesCurrent: [row(["https://x.example/guide/"], 20, 2000, 6)], pagesPrevious: [row(["https://x.example/guide/"], 60, 2400, 4)],
    interventions: [
      { id: "i1", title: "Rewrite the guide title", status: "executed", updated_at: "2026-11-01T00:00:00Z", targets: [{ url: "https://X.example/guide#top" }] },
      { id: "i2", title: "Fix the sitemap", status: "reported_done", updated_at: "2026-11-02T00:00:00Z", targets: [{ url: "https://x.example/guide" }] },
      { id: "i3", title: "Still proposed", status: "proposed", updated_at: "2026-11-03T00:00:00Z", targets: [{ url: "https://x.example/guide/" }] },
      { id: "i4", title: "Unmeasured page", status: "executed", updated_at: "2026-11-03T00:00:00Z", targets: [{ url: "https://x.example/elsewhere/" }] },
    ],
  });
  assert.deepEqual(d.interventionHistory.map(i => [i.id, i.verified, i.pages[0].clicks, i.pages[0].previousClicks]), [["i1", true, 20, 60], ["i2", false, 20, 60]]);
  assert.ok(d.decay[0].intervention, "the decaying page is annotated with its intervention");
  assert.equal(samePage("https://X.example/guide/#top"), samePage("https://x.example/guide"));
});

test("Keyword dashboard (fixture): seven bounded requests for web search, final data, over the same periods", async () => {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const g = async (url: string, init?: RequestInit) => { const body = JSON.parse(String(init?.body)); calls.push({ url, body }); return { rows: body.dimensions[0] === "query" && body.dimensions.length === 1 && body.startDate === "2026-10-30" ? [row(["ibms"], 4, 100, 5)] : [] }; };
  const d = await keywordDashboard(g, "sc-domain:x.example", new Date("2026-11-29T12:00:00Z"));
  assert.equal(calls.length, 7);
  assert.ok(calls.every(c => c.url === "https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Ax.example/searchAnalytics/query" && c.body.type === "web" && c.body.dataState === "final"));
  assert.ok(calls.every(c => (c.body.startDate === "2026-10-30" && c.body.endDate === "2026-11-26") || (c.body.startDate === "2026-10-02" && c.body.endDate === "2026-10-29")));
  assert.equal(d.totals.current.clicks, 4);
  assert.match(d.method, /not a live ranking/);
  assert.match(d.method, /not proof that a change caused/);
  await assert.rejects(keywordDashboard(g, ""), /Choose a Search Console property/);
});
