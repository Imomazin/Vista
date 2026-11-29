import test from "node:test";
import assert from "node:assert/strict";
import { executeApproved, proposalHash, reconcileAttempts, type Proposal } from "./attempts";

const proposal: Proposal = { provider: "wordpress", action: "wordpress.page.title", target: "https://a.example/about/", request: { site: "https://a.example", kind: "page", id: 7, field: "title", before: "About", after: "About A" } };
const input = { organisationId: "org", approvalId: "5f1d7a52-3c11-4c2f-9d55-1a2b3c4d5e6f", approvedBy: "user", approvedAt: "2026-11-29T10:00:00Z", proposal };
const ok = { outcome: "succeeded" as const, detail: "WordPress now holds the new title (read back).", reversible: true, undo: "Revert from this receipt." };

/** A fake REST layer recording RPC calls; `begin` decides what vista_begin_attempt returns. */
function fakeRest(begin: Record<string, unknown>, opts: { failFinish?: boolean } = {}) {
  const calls: { fn: string; body: Record<string, unknown> }[] = [], usage: { fn: string; body: Record<string, unknown> }[] = [];
  const call = (async (path: string, init: RequestInit = {}) => {
    const fn = path.replace("/rest/v1/rpc/", ""), body = init.body ? JSON.parse(String(init.body)) : {};
    // The usage ledger (no limits set here) is not part of the attempt sequence these tests check.
    if (fn === "vista_usage_month" || fn === "vista_record_usage" || path.startsWith("/rest/v1/vista_entitlements")) { usage.push({ fn, body }); return []; }
    calls.push({ fn, body });
    if (fn === "vista_begin_attempt") return [begin];
    if (fn === "vista_finish_attempt") { if (opts.failFinish) throw new Error("storage unavailable"); return "receipt-1"; }
    if (path.startsWith("/rest/v1/vista_action_attempts")) return [{ id: "a-old", organisation_id: "org", provider: "wordpress", action: proposal.action, target: proposal.target, request: proposal.request, created_at: "2026-11-29T09:00:00Z", reconcile_attempts: 0 }, { id: "a-other", organisation_id: "org", provider: "hubspot", action: "hubspot.contact.create", target: "x", request: {}, created_at: "2026-11-29T09:00:00Z", reconcile_attempts: 0 }];
    return null;
  }) as never;
  return { calls, call, usage };
}

test("Attempts: the proposal hash is canonical and binds exactly what was approved", () => {
  const reordered: Proposal = { target: proposal.target, request: { after: "About A", before: "About", field: "title", id: 7, kind: "page", site: "https://a.example" }, action: proposal.action, provider: "wordpress" } as Proposal;
  assert.equal(proposalHash(reordered), proposalHash(proposal), "key order does not matter");
  assert.notEqual(proposalHash({ ...proposal, request: { ...proposal.request, after: "About B" } }), proposalHash(proposal), "a different value is a different proposal");
  assert.match(proposalHash(proposal), /^[0-9a-f]{64}$/);
});

test("Attempts: recorded before execution, finished with the verified outcome; replays and in-flight attempts never execute again", async () => {
  process.env.VISTA_SUPABASE_SERVICE_ROLE_KEY = "service";
  try {
    let executed = 0;
    const fresh = fakeRest({ attempt_id: "a1", attempt_status: "executing", receipt: null, created: true });
    const r = await executeApproved(input, async () => { executed += 1; assert.equal(fresh.calls.length, 1, "the attempt exists before the provider is called"); return ok; }, fresh.call);
    assert.deepEqual([r.state, executed], ["finished", 1]);
    assert.equal(fresh.calls[0].body.proposal, proposalHash(proposal));
    assert.deepEqual(fresh.calls[1].body, { attempt: "a1", result: "succeeded", info: ok.detail, can_undo: true, undo_note: ok.undo, reconciled: false });
    const replay = fakeRest({ attempt_id: "a1", attempt_status: "succeeded", receipt: "receipt-1", created: false });
    assert.deepEqual(await executeApproved(input, async () => { executed += 1; return ok; }, replay.call), { state: "replayed", receiptId: "receipt-1", status: "succeeded" });
    const inflight = fakeRest({ attempt_id: "a1", attempt_status: "executing", receipt: null, created: false });
    assert.deepEqual(await executeApproved(input, async () => { executed += 1; return ok; }, inflight.call), { state: "pending", attemptId: "a1" });
    assert.equal(executed, 1, "neither the replay nor the in-flight attempt executed");
    await assert.rejects(executeApproved({ ...input, expectedHash: "0".repeat(64) }, async () => ok, fresh.call), /differs from the one you approved/);
  } finally { delete process.env.VISTA_SUPABASE_SERVICE_ROLE_KEY; }
});

test("Attempts: a provider failure is receipted as failed; a lost receipt write leaves the attempt pending for reconciliation", async () => {
  process.env.VISTA_SUPABASE_SERVICE_ROLE_KEY = "service";
  try {
    const failing = fakeRest({ attempt_id: "a2", attempt_status: "executing", receipt: null, created: true });
    await assert.rejects(executeApproved(input, async () => { throw new Error("WordPress returned HTTP 500."); }, failing.call), /HTTP 500/);
    assert.deepEqual(failing.calls[1].body.result, "failed");
    const lost = fakeRest({ attempt_id: "a3", attempt_status: "executing", receipt: null, created: true }, { failFinish: true });
    const r = await executeApproved(input, async () => ok, lost.call);
    assert.equal(r.state, "pending", "the change happened but the receipt could not be stored: not lost, not retried");
  } finally { delete process.env.VISTA_SUPABASE_SERVICE_ROLE_KEY; }
});

test("Attempts: reconciliation finishes open attempts from the provider's state and counts inconclusive checks", async () => {
  process.env.VISTA_SUPABASE_SERVICE_ROLE_KEY = "service";
  try {
    const rest = fakeRest({});
    const run = await reconcileAttempts({ wordpress: async a => (assert.equal(a.id, "a-old"), ok) }, { call: rest.call, now: new Date("2026-11-29T10:00:00Z") });
    assert.deepEqual(run, { checked: 2, finished: 1, inconclusive: 1 });
    assert.deepEqual(rest.calls.find(c => c.fn === "vista_finish_attempt")?.body, { attempt: "a-old", result: "succeeded", info: ok.detail, can_undo: true, undo_note: ok.undo, reconciled: true });
    assert.match(String(rest.calls.find(c => c.fn === "vista_note_reconcile")?.body.info), /No reconciler for provider hubspot/);
  } finally { delete process.env.VISTA_SUPABASE_SERVICE_ROLE_KEY; }
});
