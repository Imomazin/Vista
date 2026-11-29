import test from "node:test";
import assert from "node:assert/strict";
import { capabilities, evaluate, healthReport, tableExists } from "./health";

const cap = (id: string) => capabilities.find(c => c.id === id)!;

test("Health: missing configuration and unapplied migrations block a capability, with the exact reasons", () => {
  const google = evaluate(cap("google"), { env: n => n === "VISTA_TOKEN_ENCRYPTION_KEY", table: () => true });
  assert.equal(google.state, "blocked");
  assert.deepEqual(google.missing, ["environment variable GOOGLE_OAUTH_CLIENT_ID", "environment variable GOOGLE_OAUTH_CLIENT_SECRET", "environment variable VISTA_SUPABASE_SERVICE_ROLE_KEY"]);
  const activation = evaluate(cap("activation"), { env: () => true, table: t => t !== "vista_interventions" });
  assert.deepEqual([activation.state, activation.missing], ["blocked", ["database table vista_interventions (migration not applied)"]]);
  assert.match(evaluate(cap("usage"), { env: () => true, table: () => null }).missing[0], /cannot be checked without the service role/);
});

test("Health: scheduled work stays disabled until its flag is set; unbuilt adapters never read as ready", () => {
  const all = { env: (n: string) => n !== "VISTA_SPIDER_ENABLED", table: () => true };
  assert.equal(evaluate(cap("spider"), all).state, "disabled");
  assert.match(evaluate(cap("spider"), all).note!, /Off until VISTA_SPIDER_ENABLED is set/);
  assert.equal(evaluate(cap("spider"), { env: () => true, table: () => true }).state, "ready");
  assert.equal(evaluate(cap("spider"), { env: () => true, table: () => true, flag: () => false }).state, "disabled");
  assert.equal(evaluate(cap("durable-limits"), { env: () => true, table: () => true, flag: (n,v) => n === "VISTA_RATE_LIMIT_MODE" && v === "supabase" }).state, "ready");
  assert.equal(evaluate(cap("google-ads"), { env: () => true, table: () => true }).state, "not built", "a developer token alone does not make an unbuilt connection operational");
});

test("Health (fixture): tables are probed with the service role; values are never returned", async () => {
  const env = { VISTA_SUPABASE_URL: "https://abc.supabase.co", VISTA_SUPABASE_ANON_KEY: "anon", VISTA_SUPABASE_SERVICE_ROLE_KEY: "service-secret", OPENAI_API_KEY: "sk-secret" };
  const saved = { ...process.env }; Object.assign(process.env, env);
  try {
    const seen: string[] = [];
    const fetcher = (async (url: string, init: RequestInit) => { seen.push(url + " " + new Headers(init.headers).get("authorization")); return new Response("[]", { status: url.includes("vista_usage_events") || url.includes("vista_interventions") ? 404 : 200 }); }) as unknown as typeof fetch;
    assert.equal(await tableExists("vista_connections", fetcher), true);
    assert.equal(await tableExists("vista_usage_events", fetcher), false);
    assert.equal(await tableExists("pg_catalog.pg_user", fetcher), null, "only VisTa tables can be probed");
    const report = await healthReport(env, fetcher);
    assert.ok(seen.every(s => s.includes("/rest/v1/vista_") && s.endsWith("Bearer service-secret")));
    assert.equal(report.capabilities.find(c => c.id === "ai-sampling")!.state, "ready");
    assert.equal(report.capabilities.find(c => c.id === "usage")!.state, "blocked");
    assert.ok(!JSON.stringify(report).includes("sk-secret") && !JSON.stringify(report).includes("service-secret"), "values are never exposed");
    assert.match(report.note, /not evidence of a live test/);
  } finally { process.env = saved; }
});
