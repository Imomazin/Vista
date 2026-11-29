import test from "node:test";
import assert from "node:assert/strict";
import { allowance, assertAllowance, effectiveLimits, parseLimits, recordUsage, usageLabels, usageKinds } from "./usage";
import { executeApproved, type Proposal } from "./attempts";

const proposal: Proposal = { provider: "shopify", action: "shopify.product.seo-title", target: "https://shop.example/products/x", request: { id: "gid://shopify/Product/1", field: "seo_title", before: "A", after: "B" } };
const input = { organisationId: "6f1d7a52-3c11-4c2f-9d55-1a2b3c4d5e6f", approvalId: "5f1d7a52-3c11-4c2f-9d55-1a2b3c4d5e6f", approvedBy: "user", approvedAt: "2026-11-29T10:00:00Z", proposal };
const ok = { outcome: "succeeded" as const, detail: "Shopify now holds the new SEO title (read back).", reversible: true, undo: "Revert from this receipt." };

function ledger(state: { used?: number; limit?: number }) {
  const calls: { fn: string; body: Record<string, unknown> }[] = [];
  const call = (async (path: string, init: RequestInit = {}) => {
    const fn = path.replace("/rest/v1/rpc/", "").split("?")[0], body = init.body ? JSON.parse(String(init.body)) : {};
    calls.push({ fn, body });
    if (fn === "vista_begin_attempt") return [{ attempt_id: "a1", attempt_status: "executing", receipt: null, created: true }];
    if (fn === "vista_finish_attempt") return "receipt-1";
    if (fn === "vista_usage_month") return state.used ? [{ kind: "provider.write", units: state.used }] : [];
    if (fn === "/rest/v1/vista_entitlements") return state.limit ? [{ plan: "starter", limits: { "provider.write": state.limit } }] : [];
    if (fn === "vista_record_usage") return 1;
    return null;
  }) as never;
  return { calls, call };
}

test("Usage: limits are only what the owner set; unknown kinds and bad values are ignored", () => {
  assert.deepEqual(parseLimits('{"ai.sampling": 100, "provider.write": 0, "made.up": 5, "export": 2.5}'), { "ai.sampling": 100 });
  assert.deepEqual(parseLimits("not json"), {});
  assert.deepEqual(effectiveLimits(null, {}), {}, "no limits anywhere: metered, not limited");
  assert.deepEqual(effectiveLimits({ "ai.sampling": 10 }, { VISTA_DEFAULT_MONTHLY_LIMITS: '{"ai.sampling": 50, "export": 20}' }), { "ai.sampling": 10, export: 20 }, "the organisation's entitlement overrides the deployment default");
  assert.deepEqual(allowance({}, { "ai.sampling": 999 }, "ai.sampling"), { limited: false, limit: null, used: 999, remaining: null, allowed: true });
  assert.deepEqual(allowance({ "ai.sampling": 10 }, { "ai.sampling": 9 }, "ai.sampling", 2), { limited: true, limit: 10, used: 9, remaining: 1, allowed: false });
  assert.ok(usageKinds.every(k => usageLabels[k].cost.length > 10), "every kind states its cost basis: the platform is not cost-free");
});

test("Usage: approved changes are metered after they happen, and refused before the provider is called when the owner's limit is reached", async () => {
  process.env.VISTA_SUPABASE_SERVICE_ROLE_KEY = "service";
  try {
    const free = ledger({});
    let executed = 0;
    const r = await executeApproved(input, async () => { executed += 1; return ok; }, free.call);
    assert.equal(r.state, "finished");
    assert.deepEqual(free.calls.find(c => c.fn === "vista_record_usage")?.body, { org: input.organisationId, what: "provider.write", amount: 1, info: { provider: "shopify", action: "shopify.product.seo-title" } });
    const full = ledger({ used: 5, limit: 5 });
    await assert.rejects(executeApproved(input, async () => { executed += 1; return ok; }, full.call), /used its monthly allowance for approved changes in connected systems \(5 of 5 changes\)/);
    assert.equal(executed, 1, "the provider was not called once the limit was reached");
    const finish = full.calls.find(c => c.fn === "vista_finish_attempt")!.body;
    assert.deepEqual([finish.result, /Nothing was changed/.test(String(finish.info))], ["failed", true], "the refusal is recorded as a failed attempt, so it is auditable");
    assert.ok(!full.calls.some(c => c.fn === "vista_record_usage"), "a refused change is not metered");
  } finally { delete process.env.VISTA_SUPABASE_SERVICE_ROLE_KEY; }
});

test("Usage: metering never throws, and does nothing without the service role or a valid organisation", async () => {
  assert.equal(await recordUsage(input.organisationId, "export", 1), false, "no service role configured");
  process.env.VISTA_SUPABASE_SERVICE_ROLE_KEY = "service";
  try {
    const failing = (async () => { throw new Error("ledger unavailable"); }) as never;
    assert.equal(await recordUsage(input.organisationId, "export", 1, {}, failing), false);
    assert.equal(await recordUsage("not-an-org", "export", 1, {}, ledger({}).call), false);
  } finally { delete process.env.VISTA_SUPABASE_SERVICE_ROLE_KEY; }
});

test("Usage: strict mode refuses work when the ledger cannot be read",async()=>{const names=["VISTA_SUPABASE_SERVICE_ROLE_KEY","VISTA_JOB_WORKER_KEY","VISTA_REQUIRE_USAGE_LEDGER"] as const;const before=names.map(k=>process.env[k]);try{process.env.VISTA_SUPABASE_SERVICE_ROLE_KEY="service";const failing=(async()=>{throw Error("ledger down");}) as never;delete process.env.VISTA_REQUIRE_USAGE_LEDGER;assert.equal(await assertAllowance(input.organisationId,"ai.sampling",1,failing),null);process.env.VISTA_REQUIRE_USAGE_LEDGER="1";await assert.rejects(assertAllowance(input.organisationId,"ai.sampling",1,failing),/no provider action was started/);}finally{names.forEach((k,i)=>before[i]===undefined?delete process.env[k]:process.env[k]=before[i]);}});
