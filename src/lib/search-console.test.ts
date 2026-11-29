import test from "node:test";
import assert from "node:assert/strict";
import { inProperty, inspectUrl, listSitemaps, performSitemapSubmission, positionTrends, sitemapProposal, sitemapStatus, writeScope, type GoogleCall } from "./search-console";
import { beginGoogleAuth, googleOAuthConfig } from "./connections";
import { randomBytes } from "node:crypto";

test("Search Console: property scoping for domain and URL-prefix properties", () => {
  assert.ok(inProperty("sc-domain:labmedexpert.com", "https://www.labmedexpert.com/training"));
  assert.ok(inProperty("sc-domain:labmedexpert.com", "https://labmedexpert.com/"));
  assert.ok(!inProperty("sc-domain:labmedexpert.com", "https://labmedexpert.com.evil.example/"));
  assert.ok(inProperty("https://ambidexters.com/", "https://ambidexters.com/services"));
  assert.ok(!inProperty("https://ambidexters.com/", "https://www.ambidexters.com/"));
  assert.ok(!inProperty("https://ambidexters.com/", "javascript:alert(1)"));
});

test("Search Console: URL Inspection request and normalised result", async () => {
  const seen: { url: string; body: Record<string, unknown> }[] = [];
  const g: GoogleCall = async (url, init) => { seen.push({ url, body: JSON.parse(String(init?.body || "{}")) }); return { inspectionResult: { inspectionResultLink: "https://search.google.com/x", indexStatusResult: { verdict: "PASS", coverageState: "Submitted and indexed", indexingState: "INDEXING_ALLOWED", robotsTxtState: "ALLOWED", pageFetchState: "SUCCESSFUL", lastCrawlTime: "2026-11-20T10:00:00Z", googleCanonical: "https://labmedexpert.com/", userCanonical: "https://labmedexpert.com/" } } }; };
  const r = await inspectUrl(g, "sc-domain:labmedexpert.com", "https://labmedexpert.com/", new Date("2026-11-28T00:00:00Z"));
  assert.equal(seen[0].url, "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect");
  assert.deepEqual(seen[0].body, { inspectionUrl: "https://labmedexpert.com/", siteUrl: "sc-domain:labmedexpert.com", languageCode: "en-GB" });
  assert.equal(r.verdict, "PASS");
  assert.equal(r.coverageState, "Submitted and indexed");
  await assert.rejects(inspectUrl(g, "sc-domain:labmedexpert.com", "https://other.example/"), /not part of the selected/);
});

test("Search Console: position trends filter the chosen queries and flag a sudden drop", async () => {
  let body: Record<string, any> = {};
  const days = Array.from({ length: 10 }, (_, i) => "2026-11-" + String(10 + i).padStart(2, "0"));
  const g: GoogleCall = async (_url, init) => {
    body = JSON.parse(String(init?.body));
    return { rows: [...days.map((d, i) => ({ keys: [d, "histology training"], clicks: 3, impressions: 100, position: i < 9 ? 6 + (i % 3) * 0.4 : 18 })), ...days.map(d => ({ keys: [d, "microbiology training"], clicks: 1, impressions: 50, position: 9 }))] };
  };
  const r = await positionTrends(g, "sc-domain:labmedexpert.com", ["Histology Training", "microbiology training", "histology training"], 30, new Date("2026-11-22T00:00:00Z"));
  assert.deepEqual(body.dimensions, ["date", "query"]);
  assert.equal(body.dimensionFilterGroups[0].filters[0].expression, "^(histology training|microbiology training)$");
  assert.equal(body.endDate, "2026-11-20");
  const histology = r.trends.find(t => t.query === "histology training")!;
  assert.equal(histology.points.length, 10);
  assert.equal(histology.signal.basis, "measured");
  assert.equal(histology.signal.status, "anomaly");
  assert.equal(histology.signal.direction, "worse", "a higher average position is worse");
  assert.equal(r.trends.find(t => t.query === "microbiology training")!.signal.status, "normal");
  await assert.rejects(positionTrends(g, "p", [" "]), /at least one query/);
});

test("Search Console: sitemap submission needs approval, the write scope and an in-property URL; the outcome is verified by reading back", async () => {
  const base = { property: "sc-domain:labmedexpert.com", sitemap: "https://labmedexpert.com/sitemap.xml", scopes: [writeScope], approved: true };
  assert.throws(() => sitemapProposal({ ...base, approved: false }), /approve the submission/);
  assert.throws(() => sitemapProposal({ ...base, scopes: ["https://www.googleapis.com/auth/webmasters.readonly"] }), /needs write access/);
  assert.throws(() => sitemapProposal({ ...base, sitemap: "https://evil.example/sitemap.xml" }), /within the selected property/);
  const proposal = sitemapProposal(base);
  assert.deepEqual(proposal, { provider: "google", action: "search-console.sitemap.submit", target: base.sitemap, request: { property: base.property, sitemap: base.sitemap } }, "the request holds no tokens or contact details");
  const calls: { url: string; method?: string }[] = [];
  const ok: GoogleCall = async (url, init) => { calls.push({ url, method: init?.method }); return init?.method === "PUT" ? null : { path: base.sitemap, lastSubmitted: "2026-11-28T10:00:01Z" }; };
  const r = await performSitemapSubmission(ok, proposal);
  assert.equal(calls[0].method, "PUT");
  assert.equal(calls[0].url, "https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Alabmedexpert.com/sitemaps/https%3A%2F%2Flabmedexpert.com%2Fsitemap.xml");
  assert.equal(calls[1].method, undefined, "the outcome is verified by reading the sitemap back");
  assert.deepEqual([r.outcome, r.reversible], ["succeeded", true]);
  assert.match(r.detail, /lists the sitemap \(last submitted 2026-11-28T10:00:01Z\)/);
  const notListed: GoogleCall = async (_u, init) => init?.method === "PUT" ? null : { path: "https://labmedexpert.com/other.xml" };
  assert.equal((await performSitemapSubmission(notListed, proposal)).outcome, "unverified", "accepted but not listed is never reported as success");
  await assert.rejects(performSitemapSubmission(async () => { throw new Error("Google Search Console: Sitemap could not be fetched"); }, proposal), /could not be fetched/);
  assert.deepEqual(await sitemapStatus(async () => { throw new Error("Google Search Console: Requested entity was not found."); }, base.property, base.sitemap), { listed: false, lastSubmitted: null }, "Google's 404 means absent");
  await assert.rejects(sitemapStatus(async () => { throw new Error("Google Search Console: HTTP 503"); }, base.property, base.sitemap), /503/, "other errors stay inconclusive");
  const list = await listSitemaps(async () => ({ sitemap: [{ path: "https://labmedexpert.com/sitemap.xml", lastSubmitted: "2026-11-01T00:00:00Z", isPending: false, warnings: "2", errors: "0" }] }), "sc-domain:labmedexpert.com");
  assert.deepEqual(list[0], { path: "https://labmedexpert.com/sitemap.xml", lastSubmitted: "2026-11-01T00:00:00Z", lastDownloaded: null, isPending: false, warnings: 2, errors: 0 });
});

test("Search Console: the write scope is requested only when the owner opts in", () => {
  const cfg = googleOAuthConfig({ GOOGLE_OAUTH_CLIENT_ID: "c", GOOGLE_OAUTH_CLIENT_SECRET: "s", VISTA_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64") })!;
  const scopes = (write: boolean) => new URL(beginGoogleAuth(cfg, "org", "user", 0, { write }).url).searchParams.get("scope")!.split(" ");
  assert.ok(!scopes(false).includes(writeScope));
  assert.ok(scopes(true).includes(writeScope));
});
