import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { cronAuthorised, runSpider, shareable, spiderConfigured } from "./intel/spider";
import { analysePage } from "./intel/page";

test("VisTa Spider: inactive until migrations and secrets exist and it is explicitly enabled; cron authorisation is exact", () => {
  assert.equal(spiderConfigured({}), false);
  const secret = "s".repeat(40);
  const saved = { url: process.env.VISTA_SUPABASE_URL, key: process.env.VISTA_SUPABASE_ANON_KEY };
  process.env.VISTA_SUPABASE_URL = "https://project.supabase.co"; process.env.VISTA_SUPABASE_ANON_KEY = "anon";
  try {
    const secrets = { VISTA_SUPABASE_SERVICE_ROLE_KEY: "service", CRON_SECRET: secret };
    assert.equal(spiderConfigured(secrets), false, "CRON_SECRET and the service role alone do not start scheduled monitoring");
    assert.equal(spiderConfigured({ ...secrets, VISTA_SPIDER_ENABLED: "true" }), false, "only the exact value 1 enables it");
    assert.equal(spiderConfigured({ ...secrets, VISTA_SPIDER_ENABLED: "1" }), true);
    assert.equal(spiderConfigured({ VISTA_SPIDER_ENABLED: "1", CRON_SECRET: secret }), false, "the service role is required");
  } finally {
    if (saved.url === undefined) delete process.env.VISTA_SUPABASE_URL; else process.env.VISTA_SUPABASE_URL = saved.url;
    if (saved.key === undefined) delete process.env.VISTA_SUPABASE_ANON_KEY; else process.env.VISTA_SUPABASE_ANON_KEY = saved.key;
  }
  assert.equal(cronAuthorised(new Request("https://x.example/", { headers: { authorization: "Bearer " + secret } }), { CRON_SECRET: secret }), true);
  assert.equal(cronAuthorised(new Request("https://x.example/", { headers: { authorization: "Bearer wrong" } }), { CRON_SECRET: secret }), false);
  assert.equal(cronAuthorised(new Request("https://x.example/"), { CRON_SECRET: "short" }), false, "short secrets are refused");
});

test("VisTa Spider: only public, indexable pages without query strings are shared", () => {
  assert.equal(shareable({ finalUrl: "https://a.example/pricing", status: 200, indexable: true }), true);
  assert.equal(shareable({ finalUrl: "https://a.example/preview?token=abc", status: 200, indexable: true }), false);
  assert.equal(shareable({ finalUrl: "https://a.example/draft", status: 200, indexable: false }), false);
  assert.equal(shareable({ finalUrl: "https://a.example/account", status: 401, indexable: true }), false);
  assert.equal(shareable({ finalUrl: "https://user:pw@a.example/", status: 200, indexable: true }), false);
});

test("VisTa Spider worker: schedules, claims, crawls, records observations and finishes under lease", async () => {
  process.env.VISTA_SUPABASE_SERVICE_ROLE_KEY = "service-role-test";
  const calls: { path: string; body: Record<string, unknown>; token?: string }[] = [];
  const call = (async (path: string, init: RequestInit = {}, token?: string) => {
    const body = JSON.parse(String(init.body || "{}"));
    calls.push({ path, body, token });
    if (path.endsWith("vista_spider_schedule")) return 2;
    if (path.endsWith("vista_index_retention")) return 3;
    if (path.endsWith("vista_spider_claim")) return [{ id: 1, url: "https://ok.example/", host: "ok.example", render: false, lease_token: "t1" }, { id: 2, url: "https://down.example/", host: "down.example", render: true, lease_token: "t2" }, { id: 3, url: "https://private.example/", host: "private.example", render: false, lease_token: "t3" }];
    if (path.endsWith("vista_spider_finish")) return body.job !== 2;
    return null;
  }) as never;
  const page = (url: string, html: string) => ({ page: analysePage({ url, finalUrl: url, status: 200, chain: [], headers: {}, html, fetchedAt: "2026-11-28T03:23:00Z", durationMs: 1, depth: 1 }) });
  const crawl = (async (url: string, _d: number, _k: string[], _dl: number, opts: { render?: boolean }) => url.startsWith("https://ok") ? page(url, "<html><head><title>OK</title></head><body><h1>Training</h1><a href='https://ibms.org/'>IBMS</a></body></html>")
    : url.startsWith("https://private") ? page(url, "<html><head><title>Client preview</title><meta name='robots' content='noindex'></head><body><h1>Unreleased plans</h1></body></html>")
    : { failure: { url, depth: 1, kind: "dns", message: "The hostname did not resolve." + (opts.render ? " (render)" : ""), chain: [] } }) as never;
  const run = await runSpider({ call, crawl });
  assert.deepEqual(run, { scheduled: 2, claimed: 3, done: 2, failed: 0, lost: 1, observations: 1, withheld: 1, expired: 3 });
  assert.equal(calls.filter(c => c.path.startsWith("/rest/v1/vista_index_")).length, 2, "the noindex page never reaches the shared index");
  assert.ok(calls.every(c => c.token === "service-role-test"), "service role used for worker RPCs");
  const obs = calls.find(c => c.path.startsWith("/rest/v1/vista_index_observations"))!;
  assert.equal(obs.body.key, "ok.example");
  assert.equal(obs.body.source, "vista");
  assert.deepEqual((obs.body.links_out as { external: string[] }).external, ["https://ibms.org/"]);
  const finishes = calls.filter(c => c.path.endsWith("vista_spider_finish")).map(c => c.body);
  assert.deepEqual(finishes[0], { job: 1, fence: "t1", failure: null });
  assert.match(String(finishes[1].failure), /did not resolve/);
  assert.deepEqual(finishes[2], { job: 3, fence: "t3", failure: null }, "a withheld page still completes its job");
  delete process.env.VISTA_SUPABASE_SERVICE_ROLE_KEY;
});

const chromium = ["/opt/pw-browsers/chromium-1243/chrome-linux64/chrome", process.env.VISTA_CHROMIUM_PATH || ""].find(p => p && existsSync(p));
test("VisTa Spider rendering: JavaScript content is rendered and private-network requests are blocked", { skip: !chromium && "no local Chromium" }, async () => {
  const server = createServer((req, res) => {
    if (req.url === "/app.js") { res.writeHead(200, { "Content-Type": "application/javascript" }); return res.end("document.getElementById('root').innerHTML='<h1>Rendered analytics platform</h1><p>Dashboards and funnels for product teams.</p>';fetch('http://10.1.2.3/x').catch(function(){});"); }
    res.writeHead(200, { "Content-Type": "text/html" }); res.end('<html><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>');
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", () => r()));
  const origin = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  process.env.VISTA_TEST_CRAWL_ORIGINS = origin; process.env.VISTA_CHROMIUM_PATH = chromium;
  try {
    const { renderLocally } = await import("./intel/render-local");
    const r = await renderLocally(origin + "/", 2_000_000, 20000);
    const page = analysePage({ url: origin + "/", finalUrl: origin + "/", status: 200, chain: [], headers: {}, html: r.html, fetchedAt: new Date().toISOString(), durationMs: 0, depth: 0, rendered: true });
    assert.deepEqual(page.h1, ["Rendered analytics platform"]);
    assert.ok(r.blocked >= 1, "the private-address request was blocked");
  } finally { server.close(); delete process.env.VISTA_TEST_CRAWL_ORIGINS; delete process.env.VISTA_CHROMIUM_PATH; }
});
