import test from "node:test";
import assert from "node:assert/strict";
import { analyticsProperty, analyticsReport, listAnalyticsProperties } from "./analytics";
import type { GoogleCall } from "./search-console";

test("GA4: property IDs are normalised and anything else is refused", () => {
  assert.equal(analyticsProperty("123456789"), "properties/123456789");
  assert.equal(analyticsProperty(" properties/560772567 "), "properties/560772567");
  for (const bad of ["", "abc", "properties/12", "123/../../x", 42, null]) assert.throws(() => analyticsProperty(bad), /GA4 property ID/);
});

test("GA4: properties are listed across accounts and pages from the Admin API", async () => {
  const seen: string[] = [];
  const g: GoogleCall = async url => {
    seen.push(url);
    return url.includes("pageToken") ? { accountSummaries: [{ displayName: "Second", propertySummaries: [{ property: "properties/222", displayName: "Shop" }] }] }
      : { accountSummaries: [{ displayName: "LabMedExpert", propertySummaries: [{ property: "properties/111", displayName: "labmedexpert.com" }, { property: "bad", displayName: "x" }] }], nextPageToken: "n1" };
  };
  assert.deepEqual(await listAnalyticsProperties(g), [{ property: "properties/111", displayName: "labmedexpert.com", account: "LabMedExpert" }, { property: "properties/222", displayName: "Shop", account: "Second" }]);
  assert.equal(seen.length, 2);
});

test("GA4 (fixture): one batch request, measured channels and organic landing pages without query strings, daily Pulse trends", async () => {
  let request: { url: string; body: { requests: Record<string, unknown>[] } } | null = null;
  const now = new Date("2026-11-29T09:00:00Z");
  const days = Array.from({ length: 90 }, (_, i) => new Date(Date.UTC(2026, 7, 31 + i)).toISOString().slice(0, 10).replace(/-/g, ""));
  const g: GoogleCall = async (url, init) => {
    request = { url, body: JSON.parse(String(init?.body)) };
    return { reports: [
      { rows: [{ dimensionValues: [{ value: "Organic Search" }], metricValues: [{ value: "640" }, { value: "410" }, { value: "0.640625" }, { value: "512" }, { value: "18" }] }, { dimensionValues: [{ value: "Direct" }], metricValues: [{ value: "300" }, { value: "150" }, { value: "0.5" }, { value: "260" }, { value: "4" }] }], rowCount: 2, metadata: { timeZone: "Europe/London" } },
      { rows: [{ dimensionValues: [{ value: "/courses/ibms-portfolio" }], metricValues: [{ value: "210" }, { value: "0.7" }, { value: "9" }] }], rowCount: 1 },
      { rows: days.flatMap((d, i) => [{ dimensionValues: [{ value: d }, { value: "Organic Search" }], metricValues: [{ value: String(i === 89 ? 2 : 20 + (i % 3)) }] }, { dimensionValues: [{ value: d }, { value: "Direct" }], metricValues: [{ value: "10" }] }]) },
    ] };
  };
  const r = await analyticsReport(g, "560772567", now);
  assert.equal(request!.url, "https://analyticsdata.googleapis.com/v1beta/properties/560772567:batchRunReports");
  assert.equal(request!.body.requests.length, 3, "one batch call");
  assert.deepEqual((request!.body.requests[1].dimensions as { name: string }[]).map(d => d.name), ["landingPage"], "paths without query strings");
  assert.deepEqual(r.period, { startDate: "2026-11-01", endDate: "2026-11-28" });
  assert.equal(r.trendPeriod.startDate, "2026-08-31");
  assert.equal(r.timeZone, "Europe/London");
  assert.deepEqual(r.channels[0], { channel: "Organic Search", sessions: 640, engagedSessions: 410, engagementRate: 0.641, totalUsers: 512, keyEvents: 18 });
  assert.deepEqual(r.organicLandingPages, [{ page: "/courses/ibms-portfolio", sessions: 210, engagementRate: 0.7, keyEvents: 9 }]);
  assert.equal(r.trends.sessions.points.length, 90);
  assert.equal(r.trends.sessions.points[0].value, 30, "daily sessions sum the channels");
  assert.equal(r.trends.organic.basis, "measured");
  assert.equal(r.trends.organic.status, "anomaly", "an organic collapse on the latest day is flagged");
  assert.equal(r.trends.organic.direction, "worse");
  assert.match(r.note, /must not be summed/);
});

test("GA4: invalid or incomplete provider data is refused rather than shown", async () => {
  await assert.rejects(analyticsReport(async () => ({ reports: [{ rows: [] }] }), "123456"), /incomplete report/);
  const bad: GoogleCall = async () => ({ reports: [{ rows: [{ dimensionValues: [{ value: "Direct" }], metricValues: [{ value: "-1" }, { value: "0" }, { value: "0" }, { value: "0" }, { value: "0" }] }] }, { rows: [] }, { rows: [] }] });
  await assert.rejects(analyticsReport(bad, "123456"), /invalid metrics/);
});
