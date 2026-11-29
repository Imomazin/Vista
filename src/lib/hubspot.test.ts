import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { beginHubSpotAuth, capabilityManifest, createDeal, dealPipelines, dealProposal, exchangeHubSpotCode, findCreatedSince, hubspotCaller, hubspotConfig, hubspotScopes, leadProposal, moveDealStage, readHubSpotPending, recordKey, recordLead, refreshHubSpot, revenueSummary, revokeHubSpot } from "./hubspot";

const env = { HUBSPOT_CLIENT_ID: "client-1", HUBSPOT_CLIENT_SECRET: "secret-1", VISTA_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64") };
const cfg = hubspotConfig(env)!;

type Obj = { id: string; properties: Record<string, string | null>; assoc: Record<string, string[]> };
/** An in-memory HubSpot (fixture) implementing the endpoints VisTa uses. */
function fakeHubSpot(opts: { lieOnReadBack?: boolean } = {}) {
  const db: Record<string, Obj[]> = { contacts: [], companies: [], deals: [], tasks: [] };
  const calls: { method: string; path: string; body?: unknown }[] = [];
  let seq = 100;
  const json = (status: number, body: unknown) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetcher = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input), method = init.method || "GET", path = url.pathname;
    const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : undefined;
    calls.push({ method, path, body });
    if (path === "/oauth/v1/token") return json(200, { access_token: "at-" + (body as Record<string, string>).grant_type, refresh_token: "rt-1", expires_in: 1800 });
    if (path.startsWith("/oauth/v1/access-tokens/")) return json(200, { hub_id: 4242, hub_domain: "lab-test.hubspot.com", scopes: [...hubspotScopes] });
    if (path.startsWith("/oauth/v1/refresh-tokens/")) return json(204, null);
    if (path === "/crm/v3/pipelines/deals") return json(200, { results: [{ id: "default", label: "Sales", stages: [{ id: "s1", label: "Qualified", metadata: { probability: "0.2", isClosed: "false" } }, { id: "s2", label: "Proposal", metadata: { probability: "0.6", isClosed: "false" } }, { id: "won", label: "Won", metadata: { probability: "1.0", isClosed: "true" } }, { id: "lost", label: "Lost", metadata: { probability: "0.0", isClosed: "true" } }] }] });
    let m = /^\/crm\/v3\/objects\/(\w+)\/search$/.exec(path);
    if (m) {
      const filters = ((body as { filterGroups: { filters: { propertyName: string; operator: string; value: string }[] }[] }).filterGroups[0]?.filters) || [];
      const rows = db[m[1]].filter(o => filters.every(f => f.propertyName === "associations.contact" ? (o.assoc.contacts || []).includes(f.value) : f.operator === "EQ" ? (o.properties[f.propertyName] || "").toLowerCase() === f.value.toLowerCase() : f.operator === "NEQ" ? o.properties[f.propertyName] !== f.value : f.operator === "GTE" ? Date.parse(o.properties[f.propertyName] || "") >= Number(f.value) : true));
      return json(200, { total: rows.length, results: rows.map(o => ({ id: o.id, properties: o.properties })) });
    }
    m = /^\/crm\/v3\/objects\/(\w+)$/.exec(path);
    if (m && method === "POST") { const o: Obj = { id: String(seq++), properties: { createdate: new Date().toISOString(), ...(body as { properties: Record<string, string> }).properties }, assoc: {} }; db[m[1]].push(o); return json(201, { id: o.id, properties: o.properties }); }
    m = /^\/crm\/v3\/objects\/(\w+)\/(\d+)$/.exec(path);
    if (m) {
      const o = db[m[1]].find(x => x.id === m![2]);
      if (!o) return json(404, { message: "Object not found" });
      if (method === "PATCH") { Object.assign(o.properties, (body as { properties: Record<string, string> }).properties); return json(200, { id: o.id, properties: o.properties }); }
      const props = opts.lieOnReadBack ? { ...o.properties, email: "someone-else@x.example" } : o.properties;
      return json(200, { id: o.id, properties: props, ...(url.searchParams.get("associations") ? { associations: { companies: { results: (o.assoc.companies || []).map(id => ({ id })) } } } : {}) });
    }
    m = /^\/crm\/v4\/objects\/(\w+)\/(\d+)\/associations\/default\/(\w+)\/(\d+)$/.exec(path);
    if (m && method === "PUT") { const [, from, id, to, toId] = m; const a = db[from].find(x => x.id === id)!, b = db[to].find(x => x.id === toId)!; (a.assoc[to] ||= []).push(toId); (b.assoc[from] ||= []).push(id); return json(200, {}); }
    return json(404, { message: "No route " + method + " " + path });
  }) as typeof fetch;
  return { db, calls, fetcher, h: hubspotCaller("at", fetcher) };
}

test("HubSpot OAuth: exact redirect, granted scopes, sealed state; code exchange, refresh and revocation", async () => {
  assert.equal(hubspotConfig({}), null);
  assert.equal(cfg.redirectUri, "https://vista.ambidexters.com/api/connections/hubspot/callback");
  const { url, cookie } = beginHubSpotAuth(cfg, "org-1", "user-1", 1_000);
  const u = new URL(url);
  assert.equal(u.origin + u.pathname, "https://app.hubspot.com/oauth/authorize");
  assert.equal(u.searchParams.get("redirect_uri"), cfg.redirectUri);
  assert.deepEqual(u.searchParams.get("scope")!.split(" "), [...hubspotScopes]);
  const pending = readHubSpotPending(cookie, cfg);
  assert.deepEqual([pending.organisationId, pending.userId, pending.state, pending.expires], ["org-1", "user-1", u.searchParams.get("state"), 601_000]);
  assert.throws(() => readHubSpotPending(cookie, { ...cfg, key: randomBytes(32) }), /integrity/, "a cookie sealed with another key is refused");
  const hs = fakeHubSpot();
  const t = await exchangeHubSpotCode(cfg, "code-1", hs.fetcher, 0);
  assert.deepEqual([t.accessToken, t.refreshToken, t.hubId, t.hubDomain, t.expiresAt], ["at-authorization_code", "rt-1", 4242, "lab-test.hubspot.com", 1_800_000]);
  assert.ok(t.scopes.includes("crm.objects.deals.write"), "scopes from token metadata when the exchange omits them");
  assert.deepEqual(hs.calls[0].body, { grant_type: "authorization_code", client_id: "client-1", client_secret: "secret-1", redirect_uri: cfg.redirectUri, code: "code-1" });
  assert.equal((await refreshHubSpot(cfg, "rt-1", hs.fetcher)).accessToken, "at-refresh_token");
  assert.equal(await revokeHubSpot("rt-1", hs.fetcher), true);
  assert.deepEqual(hs.calls.at(-1)!.method + " " + hs.calls.at(-1)!.path, "DELETE /oauth/v1/refresh-tokens/rt-1");
});

test("HubSpot: the capability manifest follows granted scopes and never offers sending", () => {
  const m = capabilityManifest(["oauth", "crm.objects.contacts.read"]);
  assert.equal(m.find(c => c.label.startsWith("Read contacts"))!.available, true);
  assert.equal(m.find(c => c.label.startsWith("Create deals"))!.available, false);
  assert.equal(capabilityManifest([...hubspotScopes]).find(c => c.label.startsWith("Send emails"))!.available, false);
});

test("HubSpot: rate limits, expired grants and permission errors are explicit", async () => {
  for (const [status, re] of [[429, /rate limit/], [401, /expired or was revoked/], [403, /refused this/]] as const) {
    const h = hubspotCaller("x", (async () => new Response(JSON.stringify({ category: "MISSING_SCOPES" }), { status })) as typeof fetch);
    await assert.rejects(h("/crm/v3/objects/contacts"), re);
  }
});

test("HubSpot (fixture): a qualified lead is deduplicated, never overwrites, is read back, and its receipt holds no contact details", async () => {
  const hs = fakeHubSpot();
  const input = { email: "Ada@Example.org ", firstName: "Ada", lastName: "Byron", companyName: "Analytical Engines", companyDomain: "https://www.example.org/about", lifecycle: "marketingqualifiedlead" as const, taskSubject: "Call about IBMS training", qualification: "Requested a course brochure." };
  const { values, proposal } = leadProposal(input, cfg.key);
  assert.deepEqual([values.email, values.companyDomain], ["ada@example.org", "example.org"]);
  assert.deepEqual(proposal.request.steps, ["contact", "company", "association", "task"]);
  const stored = JSON.stringify(proposal.request);
  for (const pii of ["ada@example.org", "Ada", "Byron", "example.org"]) assert.ok(!stored.includes(pii), "the receipt request contains no " + pii);
  assert.equal(proposal.request.contactKey, recordKey(cfg.key, "ada@example.org"));
  assert.notEqual(recordKey(randomBytes(32), "ada@example.org"), proposal.request.contactKey, "the key is a server secret");
  assert.throws(() => leadProposal({ email: "not-an-email" }, cfg.key), /valid email/);
  const first = await recordLead(hs.h, values);
  assert.deepEqual([first.outcome, first.created, first.matched], ["succeeded", ["contact", "company", "task"], []]);
  assert.equal(hs.db.contacts[0].assoc.companies?.[0], first.ids.company);
  assert.equal(hs.db.tasks[0].properties.hs_task_status, "NOT_STARTED");
  const again = await recordLead(hs.h, { ...values, firstName: "Augusta" });
  assert.deepEqual([again.created, again.matched], [[], ["contact", "company", "task"]], "a repeat creates nothing new");
  assert.deepEqual([hs.db.contacts.length, hs.db.companies.length, hs.db.tasks.length], [1, 1, 1]);
  assert.equal(hs.db.contacts[0].properties.firstname, "Ada", "an existing value is never overwritten");
  assert.ok(!/ada@example\.org|Byron/i.test(first.detail + first.undo), "receipt detail holds IDs, not contact details");
  const lying = fakeHubSpot({ lieOnReadBack: true });
  assert.equal((await recordLead(lying.h, values)).outcome, "unverified", "a read-back mismatch is never reported as success");
  const id = await findCreatedSince(hs.h, cfg.key, "contacts", proposal.request.contactKey, new Date(Date.now() - 60_000).toISOString());
  assert.equal(id, first.ids.contact, "reconciliation matches by keyed digest");
});

test("HubSpot (fixture): deals are validated against pipelines, deduplicated by name, and stage changes are fenced", async () => {
  const hs = fakeHubSpot();
  const pipelines = await dealPipelines(hs.h);
  assert.equal(pipelines[0].stages.find(s => s.id === "won")!.won, true);
  assert.throws(() => dealProposal({ name: "IBMS cohort", pipelineId: "default", stageId: "nope" }, pipelines, cfg.key), /pipeline and a stage that exist/);
  assert.throws(() => dealProposal({ name: "IBMS cohort", pipelineId: "default", stageId: "won" }, pipelines, cfg.key), /closed stage/);
  assert.throws(() => dealProposal({ name: "IBMS cohort", pipelineId: "default", stageId: "s1", amount: -5 }, pipelines, cfg.key), /valid amount/);
  const { values, proposal } = dealProposal({ name: "IBMS cohort, Jane Doe", amount: 4800, pipelineId: "default", stageId: "s1" }, pipelines, cfg.key);
  assert.ok(!JSON.stringify(proposal.request).includes("Jane Doe"), "deal names stay out of receipts");
  const made = await createDeal(hs.h, values);
  assert.deepEqual([made.outcome, made.created], ["succeeded", ["deal"]]);
  assert.deepEqual((await createDeal(hs.h, values)).matched, ["deal"], "an open deal with the same name in the pipeline is matched");
  assert.equal(hs.db.deals.length, 1);
  await assert.rejects(moveDealStage(hs.h, made.ids.deal, "s2", "won", pipelines), /changed in HubSpot since the preview/);
  const moved = await moveDealStage(hs.h, made.ids.deal, "s1", "s2", pipelines);
  assert.deepEqual([moved.outcome, hs.db.deals[0].properties.dealstage], ["succeeded", "s2"]);
  await assert.rejects(moveDealStage(hs.h, made.ids.deal, "s2", "elsewhere", pipelines), /not in the deal's pipeline/);
});

test("HubSpot (fixture): revenue intelligence reports lifecycle, weighted pipeline, win rate and sales cycle with coverage", async () => {
  const hs = fakeHubSpot();
  const now = new Date("2026-11-29T00:00:00Z");
  hs.db.contacts.push(...["lead", "marketingqualifiedlead", "marketingqualifiedlead", "customer"].map((l, i) => ({ id: "c" + i, properties: { lifecyclestage: l, hs_analytics_source: i ? "ORGANIC_SEARCH" : "DIRECT_TRAFFIC" }, assoc: {} })));
  hs.db.deals.push(
    { id: "d1", properties: { dealname: "A", amount: "1000", dealstage: "s1", pipeline: "default", createdate: "2026-10-01T00:00:00Z" }, assoc: {} },
    { id: "d2", properties: { dealname: "B", amount: "2000", dealstage: "s2", pipeline: "default", createdate: "2026-10-01T00:00:00Z" }, assoc: {} },
    { id: "d3", properties: { dealname: "C", amount: "5000", dealstage: "won", pipeline: "default", hs_is_closed: "true", hs_is_closed_won: "true", createdate: "2026-10-01T00:00:00Z", closedate: "2026-11-01T00:00:00Z" }, assoc: {} },
    { id: "d4", properties: { dealname: "D", amount: "900", dealstage: "lost", pipeline: "default", hs_is_closed: "true", hs_is_closed_won: "false", createdate: "2026-10-01T00:00:00Z", closedate: "2026-11-10T00:00:00Z" }, assoc: {} },
  );
  const r = await revenueSummary(hs.h, now);
  assert.deepEqual(r.lifecycle[0], ["marketingqualifiedlead", 2]);
  assert.deepEqual([r.pipeline.open, r.pipeline.openValue, r.pipeline.weightedValue], [2, 3000, 1400], "1000 × 0.2 + 2000 × 0.6");
  assert.deepEqual(r.last90Days, { closed: 2, won: 1, lost: 1, wonValue: 5000, winRate: 50, medianCycleDays: 31 });
  assert.equal(r.coverage.deals.complete, true);
  assert.match(r.note, /not booked revenue/);
});
