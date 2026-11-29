import test from "node:test";
import assert from "node:assert/strict";
import { actionFor, baselinePeriod, compareSnapshots, instructionsFor, interventionRow, measurable, measurementWindow, pageSnapshot, type FindingSnapshot, type Snapshot } from "./activation";
import type { GoogleCall } from "./search-console";

const finding: FindingSnapshot = {
  id: "title-length", evidenceId: "LME-TITLE-LENGTH", engine: 1, title: "12 titles are too long", severity: "medium", confidence: "high", evidenceClass: "observed",
  summary: "Titles over 60 characters are truncated in results.", evidence: ["/about: 78 characters", "/courses: 91 characters"], recommendation: "Shorten titles to 50–60 characters with the primary topic first.",
  metric: "Titles within 15–60 characters on affected pages.", source: "VisTa crawl", collectedAt: "2026-11-28T10:00:00Z", affected: [{ url: "https://lab.example/about/", detail: "78 characters" }, { url: "https://lab.example/courses/", detail: "91 characters" }],
  affectedCount: 2, module: "on-page", impact: 3, effort: "low",
};

test("Activation: supported findings run through WordPress only when it is connected; everything else is manual", () => {
  assert.equal(actionFor("title-length", { wordpress: true }), "wordpress.title");
  assert.equal(actionFor("image-alt", { wordpress: true }), "wordpress.alt-text");
  assert.equal(actionFor("title-length", { wordpress: false }), "manual");
  assert.equal(actionFor("missing-descriptions", { wordpress: true }), "manual", "meta descriptions usually live in an SEO plugin, so VisTa does not guess");
  const steps = instructionsFor(finding, "manual");
  assert.match(steps, /^Change: Shorten titles/);
  assert.match(steps, /https:\/\/lab\.example\/about\/ \(78 characters\)/);
  assert.match(steps, /Prerequisite: access to the website's CMS or repository/);
  assert.match(steps.replace(/\n/g, " "), /Verification: re-run the investigation.*Search Console connected/);
});

test("Activation: an intervention row keeps a bounded evidence snapshot, a hypothesis and a priority", () => {
  const row = interventionRow(finding, { organisationId: "org", projectId: "p1", investigationId: "inv-1", userId: "u1", wordpress: true });
  assert.equal(row.action_type, "wordpress.title");
  assert.equal(row.priority, 61, "medium severity (55) + impact 3 × 2");
  assert.match(row.hypothesis, /^If we shorten titles to 50–60 characters with the primary topic first, then titles within/);
  assert.deepEqual(row.targets[0], { url: "https://lab.example/about/", detail: "78 characters" });
  assert.equal((row.evidence as { severity: string }).severity, "medium");
  assert.throws(() => interventionRow({ ...finding, id: "Bad Rule!" }, { organisationId: "org", projectId: "p1", investigationId: null, userId: "u1", wordpress: false }), /cannot be activated/);
});

test("Activation: baseline and measurement windows are equal 28-day periods respecting Google's finalisation lag", () => {
  assert.deepEqual(baselinePeriod(new Date("2026-11-29T12:00:00Z")), { startDate: "2026-10-30", endDate: "2026-11-26" });
  assert.deepEqual(measurementWindow(new Date("2026-11-29T12:00:00Z")), { startDate: "2026-12-02", endDate: "2026-12-29" });
  assert.equal(measurable("2026-12-29", new Date("2027-01-01T00:00:00Z")), true);
  assert.equal(measurable("2026-12-29", new Date("2026-12-31T23:00:00Z")), false);
});

test("Activation (fixture): page snapshots aggregate only the affected pages, with impression-weighted position", async () => {
  let request: Record<string, unknown> = {};
  const g: GoogleCall = async (_u, init) => { request = JSON.parse(String(init?.body)); return { rows: [
    { keys: ["https://lab.example/about/"], clicks: 10, impressions: 1000, position: 8 },
    { keys: ["https://lab.example/courses"], clicks: 30, impressions: 3000, position: 4 },
    { keys: ["https://lab.example/other/"], clicks: 999, impressions: 9999, position: 1 },
  ] }; };
  const s = await pageSnapshot(g, "sc-domain:lab.example", ["https://lab.example/about/", "https://lab.example/courses/", "https://lab.example/new/"], { startDate: "2026-10-30", endDate: "2026-11-26" }, new Date("2026-11-29T00:00:00Z"));
  assert.deepEqual(request, { startDate: "2026-10-30", endDate: "2026-11-26", dimensions: ["page"], type: "web", dataState: "final", rowLimit: 25000 });
  assert.deepEqual(s.metrics, { clicks: 40, impressions: 4000, ctr: 0.01, position: 5, pagesWithData: 2, pages: 3 }, "(8×1000 + 4×3000) / 4000 = 5; the unrelated page is ignored");
});

test("Activation: comparisons need a material change and enough data, and never claim causation", () => {
  const snap = (clicks: number, impressions: number, pagesWithData = 2): Snapshot => ({ source: "search-console", property: "p", period: { startDate: "a", endDate: "b" }, dataState: "final", type: "web", capturedAt: "", metrics: { clicks, impressions, ctr: impressions ? clicks / impressions : null, position: 5, pagesWithData, pages: 2 }, byPage: [] });
  assert.equal(compareSnapshots(snap(100, 5000), snap(130, 5200)).direction, "improved");
  assert.equal(compareSnapshots(snap(100, 5000), snap(105, 5200)).direction, "no-clear-change", "+5% is within noise");
  const down = compareSnapshots(snap(100, 5000), snap(70, 4000, 1));
  assert.deepEqual([down.direction, down.adverse, down.change.clicksRelative], ["declined", true, -30]);
  assert.ok(down.limitations.some(l => /Fewer pages had Search Console data/.test(l)));
  assert.equal(compareSnapshots(snap(2, 50), snap(40, 80)).direction, "insufficient", "fewer than 100 baseline impressions");
  const zero = compareSnapshots(snap(0, 500), snap(15, 600));
  assert.deepEqual([zero.direction, zero.change.clicksRelative], ["improved", null], "no relative change from a zero baseline");
  assert.match(compareSnapshots(snap(100, 5000), snap(130, 5200)).limitations[0], /not causal lift/);
});
