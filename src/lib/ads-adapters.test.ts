import test from "node:test";
import assert from "node:assert/strict";
import { adsVersions, createGooglePaused, createMetaPaused, googleAccount, googleAdsCaller, metaAccount, removeGooglePaused, removeMetaPaused, type AdsCall } from "./ads-adapters";
import type { CampaignDraft } from "./campaigns";

const draft: CampaignDraft = {
  id: "abcdef12-0000-4000-8000-000000000000", platform: "google-ads", name: "LabMedExpert · Search", objective: "traffic", landingPage: "https://www.labmedexpert.example/", currency: "GBP", dailyBudget: 20, locations: ["GB"], language: "en",
  keywords: [{ text: "ibms portfolio help", match: "PHRASE" }], headlines: ["LabMedExpert", "IBMS portfolio training", "Histology CPD courses"], descriptions: ["Training and portfolio support for biomedical scientists.", "Practical histology CPD."], path1: "training", path2: "",
  primaryText: "Training and portfolio support for biomedical scientists.", headline: "LabMedExpert", specialCategory: "none", maxCpc: 1.5, createdAt: "", updatedAt: "",
};

/** A Google Ads fixture: GAQL search over an in-memory account, and an atomic mutate. */
function googleFixture(opts: { manager?: boolean; currency?: string; readBackStatus?: string } = {}) {
  const calls: { method: string; url: string; body: Record<string, unknown> }[] = [];
  const state = { campaignStatus: "", budget: "", created: false };
  const call: AdsCall = async (method, url, body) => {
    calls.push({ method, url, body: body as Record<string, unknown> });
    const b = body as { query?: string; mutateOperations?: Record<string, { create?: { status?: string; amountMicros?: string }; remove?: string }>[]; validateOnly?: boolean };
    if (url.endsWith("/googleAds:search")) {
      const q = b.query || "";
      if (q.includes("FROM customer")) return { results: [{ customer: { descriptiveName: "LabMedExpert", currencyCode: opts.currency || "GBP", manager: !!opts.manager, testAccount: true } }] };
      if (!state.created) return { results: [] };
      if (q.includes("FROM campaign")) return { results: [{ campaign: { status: state.campaignStatus }, campaignBudget: { amountMicros: state.budget } }] };
      if (q.includes("FROM ad_group_ad")) return { results: [{ adGroupAd: { status: "PAUSED", policySummary: { approvalStatus: "UNDER_REVIEW" } } }] };
      if (q.includes("FROM ad_group")) return { results: [{ adGroup: { status: "PAUSED" } }] };
    }
    if (url.endsWith("/googleAds:mutate")) {
      const ops = b.mutateOperations || [];
      if (ops[0]?.campaignOperation?.remove) { state.campaignStatus = "REMOVED"; return { mutateOperationResponses: [{ campaignResult: { resourceName: ops[0].campaignOperation.remove } }] }; }
      if (b.validateOnly) return {};
      state.created = true; state.campaignStatus = opts.readBackStatus || ops.find(o => o.campaignOperation)!.campaignOperation.create!.status!; state.budget = ops[0].campaignBudgetOperation.create!.amountMicros!;
      return { mutateOperationResponses: ops.map(o => o.campaignOperation ? { campaignResult: { resourceName: "customers/1234567890/campaigns/555" } } : {}) };
    }
    throw new Error("unexpected " + url);
  };
  return { call, calls, state };
}

test("Google Ads (fixture): versions are configurable; manager accounts and currency mismatches are refused", async () => {
  assert.deepEqual(adsVersions({}), { googleAds: "v26", meta: "v26.0" });
  assert.deepEqual(adsVersions({ GOOGLE_ADS_API_VERSION: "v27", META_GRAPH_API_VERSION: "v27.0" }), { googleAds: "v27", meta: "v27.0" });
  assert.equal(adsVersions({ GOOGLE_ADS_API_VERSION: "latest" }).googleAds, "v26");
  assert.deepEqual(await googleAccount(googleFixture().call, "v26", "123-456-7890", "GBP"), { name: "LabMedExpert", currency: "GBP", testAccount: true });
  await assert.rejects(googleAccount(googleFixture({ manager: true }).call, "v26", "1234567890", "GBP"), /manager account/);
  await assert.rejects(googleAccount(googleFixture({ currency: "USD" }).call, "v26", "1234567890", "GBP"), /uses USD/);
  await assert.rejects(googleAccount(googleFixture().call, "v26", "12345", "GBP"), /10-digit/);
});

test("Google Ads (fixture): validate-only creates nothing; creation is atomic, paused and read back", async () => {
  const f = googleFixture();
  assert.deepEqual(await createGooglePaused(f.call, { version: "v26", customerId: "1234567890", draft, validateOnly: true }), { validated: true });
  assert.equal(f.state.created, false);
  const r = await createGooglePaused(f.call, { version: "v26", customerId: "1234567890", draft });
  assert.ok("outcome" in r);
  assert.equal(r.outcome, "succeeded", r.detail);
  assert.equal(r.resource, "customers/1234567890/campaigns/555");
  assert.match(r.detail, /Nothing serves until someone enables it/);
  const mutate = f.calls.filter(c => c.url.endsWith(":mutate"));
  assert.equal(mutate.length, 2, "one validate-only and one real request");
  assert.equal(mutate[1].url, "https://googleads.googleapis.com/v26/customers/1234567890/googleAds:mutate");
  assert.equal(mutate[1].body.partialFailure, false);
  assert.ok(!JSON.stringify(mutate[1].body).includes("ENABLED"));
});

test("Google Ads (fixture): a read-back that is not paused is reported unverified; undo refuses enabled campaigns", async () => {
  const f = googleFixture({ readBackStatus: "ENABLED" });
  const r = await createGooglePaused(f.call, { version: "v26", customerId: "1234567890", draft });
  assert.ok("outcome" in r); assert.equal(r.outcome, "unverified");
  await assert.rejects(removeGooglePaused(f.call, { version: "v26", customerId: "1234567890", resource: r.resource }), /does not remove a campaign that someone has enabled/);
  const g = googleFixture();
  const made = await createGooglePaused(g.call, { version: "v26", customerId: "1234567890", draft });
  assert.ok("resource" in made);
  assert.deepEqual(await removeGooglePaused(g.call, { version: "v26", customerId: "1234567890", resource: made.resource }), { removed: true, detail: "Removed the paused campaign in Google Ads." });
  await assert.rejects(removeGooglePaused(g.call, { version: "v26", customerId: "1234567890", resource: "customers/1/campaigns/1' OR 1=1" }), /not a Google Ads campaign resource/, "resource names are checked before they reach GAQL");
});

test("Google Ads: the caller sends the developer and manager headers and surfaces Google's error message", async () => {
  let seen: Headers | null = null;
  const fetcher = (async (_url: string, init: RequestInit) => { seen = new Headers(init.headers); return new Response(JSON.stringify({ error: { message: "Request contains an invalid argument.", details: [{ errors: [{ message: "Too many headlines." }] }] } }), { status: 400 }); }) as unknown as typeof fetch;
  const call = googleAdsCaller({ token: "t", developerToken: "dev", loginCustomerId: "999-888-7777", fetcher });
  await assert.rejects(call("POST", "https://googleads.googleapis.com/v26/customers/1/googleAds:search", { query: "x" }), /Google Ads: Too many headlines/);
  assert.equal(seen!.get("developer-token"), "dev"); assert.equal(seen!.get("login-customer-id"), "9998887777"); assert.equal(seen!.get("authorization"), "Bearer t");
});

/** A Meta Graph fixture with optional failure at a step. */
function metaFixture(opts: { failAt?: string; readBackStatus?: string; currency?: string; accountStatus?: number } = {}) {
  const calls: { method: string; url: string; body: Record<string, unknown> }[] = [];
  const objects = new Map<string, Record<string, unknown>>(); let next = 1000;
  const call: AdsCall = async (method, url, body) => {
    calls.push({ method, url, body: body as Record<string, unknown> });
    const path = url.replace("https://graph.facebook.com/v26.0/", "");
    if (method === "GET" && path.startsWith("act_")) return { name: "LabMedExpert ads", currency: opts.currency || "GBP", account_status: opts.accountStatus ?? 1 };
    if (method === "POST") {
      const edge = path.split("/")[1];
      if (edge === opts.failAt) throw new Error("Meta: Invalid parameter");
      if ((body as { execution_options?: string[] }).execution_options) return { success: true };
      const id = String(next++); objects.set(id, { ...(body as object), edge }); return { id };
    }
    if (method === "DELETE") { const o = objects.get(path); if (o) o.status = "DELETED"; return { success: true }; }
    const o = objects.get(path.split("?")[0]);
    return o ? { status: opts.readBackStatus && o.edge === "campaigns" ? opts.readBackStatus : o.status, daily_budget: o.daily_budget, effective_status: "IN_PROCESS" } : { error: { message: "missing" } };
  };
  return { call, calls, objects };
}

test("Meta (fixture): the account is checked; creation is paused, read back, and undo deletes only paused campaigns", async () => {
  const m = { ...draft, platform: "meta" as const };
  await assert.rejects(metaAccount(metaFixture({ accountStatus: 2 }).call, "v26.0", "98765", "GBP"), /not active/);
  await assert.rejects(metaAccount(metaFixture({ currency: "EUR" }).call, "v26.0", "98765", "GBP"), /uses EUR/);
  const f = metaFixture();
  assert.deepEqual(await createMetaPaused(f.call, { version: "v26.0", adAccountId: "98765", pageId: "112233", draft: m, validateOnly: true }), { validated: true });
  assert.equal(f.objects.size, 0, "validate-only creates nothing");
  const r = await createMetaPaused(f.call, { version: "v26.0", adAccountId: "98765", pageId: "112233", draft: m });
  assert.ok("outcome" in r); assert.equal(r.outcome, "succeeded", r.detail);
  assert.deepEqual(f.calls.filter(c => c.method === "POST" && !c.body.execution_options).map(c => c.url.split("/").pop()), ["campaigns", "adsets", "adcreatives", "ads"]);
  assert.ok(f.calls.filter(c => c.method === "POST").every(c => !JSON.stringify(c.body).includes("ACTIVE")));
  assert.deepEqual(await removeMetaPaused(f.call, { version: "v26.0", campaignId: String(r.readBack.campaign), creativeId: String(r.readBack.creative) }), { removed: true, detail: "Deleted the paused campaign in Meta." });
  const live = metaFixture({ readBackStatus: "ACTIVE" });
  const made = await createMetaPaused(live.call, { version: "v26.0", adAccountId: "98765", pageId: "112233", draft: m });
  assert.ok("outcome" in made); assert.equal(made.outcome, "unverified");
  await assert.rejects(removeMetaPaused(live.call, { version: "v26.0", campaignId: String(made.readBack.campaign) }), /does not delete a campaign that someone has activated/);
});

test("Meta (fixture): a failure part-way rolls back what was created", async () => {
  const f = metaFixture({ failAt: "adcreatives" });
  await assert.rejects(createMetaPaused(f.call, { version: "v26.0", adAccountId: "98765", pageId: "112233", draft: { ...draft, platform: "meta" } }), /Invalid parameter Rolled back 2 of 2 created objects\./);
  assert.deepEqual(f.calls.filter(c => c.method === "DELETE").map(c => c.url.split("/").pop()), ["1001", "1000"], "ad set first, then the campaign");
  await assert.rejects(createMetaPaused(f.call, { version: "v26.0", adAccountId: "98765", pageId: "x", draft }), /Facebook Page ID/);
});
