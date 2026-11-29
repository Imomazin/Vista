/**
 * Durable execution attempts (database/attempts.sql). An approved external action is recorded before
 * it is sent to the provider; the provider's verified outcome then creates the receipt and closes the
 * attempt in one transaction. If that final write fails, the attempt stays "executing" and
 * reconciliation reads the provider's state to finish it, so an executed action is never lost and
 * never blindly repeated. The approval is bound to the member, the proposal hash, the target and an
 * expiry, with the approval ID as idempotency key.
 */
import { assertAllowance, recordUsage } from "./usage";
import { createHash } from "node:crypto";
import { CloudError, provider } from "./cloud";
import { serviceKey } from "./intel/spider";
import { redact } from "./receipts";

type Call = typeof provider;
export type Outcome = "succeeded" | "failed" | "unverified";
export type Proposal = { provider: string; action: string; target: string; request: Record<string, unknown> };
export type Attempt = { attempt_id: string; attempt_status: "executing" | Outcome; receipt: string | null; created: boolean };
export type OpenAttempt = { id: string; organisation_id: string; approval_id: string; provider: string; action: string; target: string; request: Record<string, unknown>; created_at: string; reconcile_attempts: number };

const stable = (v: unknown): string => Array.isArray(v) ? "[" + v.map(stable).join(",") + "]"
  : v && typeof v === "object" ? "{" + Object.keys(v as object).sort().map(k => JSON.stringify(k) + ":" + stable((v as Record<string, unknown>)[k])).join(",") + "}" : JSON.stringify(v ?? null);
/** SHA-256 of the canonical proposal: what the approver saw is exactly what is executed. */
export const proposalHash = (p: Proposal) => createHash("sha256").update(stable(p)).digest("hex");

function key() {
  const k = serviceKey();
  if (!k) throw new CloudError("Activation is not configured on this deployment.", 503);
  return k;
}

/** Record the approved attempt before execution (server, service role). Only a newly created attempt may be executed. */
export async function beginAttempt(input: { organisationId: string; approvalId: string; approvedBy: string; approvedAt: string; proposal: Proposal; expectedHash?: string; validMinutes?: number }, call: Call = provider): Promise<Attempt> {
  const hash = proposalHash(input.proposal);
  if (input.expectedHash !== undefined && input.expectedHash !== hash) throw new CloudError("The change differs from the one you approved. Preview it again.", 409);
  const rows = await call("/rest/v1/rpc/vista_begin_attempt", { method: "POST", body: JSON.stringify({
    org: input.organisationId, approver: input.approvedBy, approval: input.approvalId, approved: input.approvedAt, proposal: hash,
    prov: input.proposal.provider, act: input.proposal.action, tgt: input.proposal.target, req: input.proposal.request, valid_minutes: input.validMinutes ?? 15,
  }) }, key()) as Attempt[] | null;
  const a = rows?.[0];
  if (!a) throw new CloudError("The action could not be recorded, so nothing was changed.", 502);
  return a;
}

/** Close the attempt with the provider's verified outcome; returns the receipt ID. */
export async function finishAttempt(attemptId: string, outcome: Outcome, detail: string, reversible: boolean, undo: string, opts: { reconciled?: boolean; call?: Call } = {}): Promise<string> {
  const id = await (opts.call || provider)("/rest/v1/rpc/vista_finish_attempt", { method: "POST", body: JSON.stringify({ attempt: attemptId, result: outcome, info: redact(detail).slice(0, 500), can_undo: reversible, undo_note: redact(undo).slice(0, 500), reconciled: Boolean(opts.reconciled) }) }, key());
  if (typeof id !== "string") throw new CloudError("The action receipt could not be recorded.", 502);
  return id;
}

/**
 * Execute one approved action durably. `execute` performs and verifies the provider call and returns
 * the outcome. A repeated approval returns the existing receipt without executing again; an attempt
 * already in progress is left to reconciliation.
 */
export async function executeApproved<T extends { outcome: Outcome; detail: string; reversible: boolean; undo: string }>(input: Parameters<typeof beginAttempt>[0], execute: () => Promise<T>, call: Call = provider): Promise<{ state: "finished"; receiptId: string; result: T } | { state: "replayed"; receiptId: string; status: Outcome } | { state: "pending"; attemptId: string; result?: T }> {
  const a = await beginAttempt(input, call);
  if (!a.created) {
    if (a.attempt_status === "executing" || !a.receipt) return { state: "pending", attemptId: a.attempt_id };
    return { state: "replayed", receiptId: a.receipt, status: a.attempt_status };
  }
  // Monthly allowance (only where the owner set a limit): refused before the provider is called, recorded as failed.
  try { await assertAllowance(input.organisationId, "provider.write", 1, call); }
  catch (e) { await finishAttempt(a.attempt_id, "failed", (e as Error).message.slice(0, 300) + " Nothing was changed.", false, "Nothing to undo.", { call }).catch(() => undefined); throw e; }
  let result: T;
  try { result = await execute(); }
  catch (e) {
    // The provider refused or the call failed before any change was confirmed: record it as failed.
    const message = (e instanceof Error ? e.message : "The action failed.").slice(0, 300);
    await finishAttempt(a.attempt_id, "failed", message, false, "Nothing to undo.", { call }).catch(() => undefined);
    throw e;
  }
  // A change that happened (verified or not) is metered; metering never fails the action.
  if (result.outcome !== "failed") await recordUsage(input.organisationId, "provider.write", 1, { provider: input.proposal.provider, action: input.proposal.action }, call);
  try { return { state: "finished", receiptId: await finishAttempt(a.attempt_id, result.outcome, result.detail, result.reversible, result.undo, { call }), result }; }
  catch (e) {
    console.warn(JSON.stringify({ event: "vista.attempt.unfinished", attemptId: a.attempt_id, organisationId: input.organisationId, error: e instanceof Error ? e.message.slice(0, 120) : "unknown" }));
    return { state: "pending", attemptId: a.attempt_id, result };
  }
}

/** Attempts still executing after `minutes` (left by a failure after the provider acted), oldest first. */
export async function openAttempts(minutes = 5, call: Call = provider, now = new Date()): Promise<OpenAttempt[]> {
  const before = new Date(now.getTime() - minutes * 60_000).toISOString();
  const rows = await call("/rest/v1/vista_action_attempts?select=id,organisation_id,approval_id,provider,action,target,request,created_at,reconcile_attempts&status=eq.executing&order=created_at.asc&limit=50", {}, key()) as OpenAttempt[] | null;
  return (rows || []).filter(r => r.created_at <= before);
}

export type Reconciler = (attempt: OpenAttempt) => Promise<{ outcome: Outcome; detail: string; reversible: boolean; undo: string } | { inconclusive: string }>;
/** Finish open attempts from the provider's actual state; inconclusive checks are counted and eventually closed as unverified. */
export async function reconcileAttempts(reconcilers: Record<string, Reconciler>, opts: { call?: Call; minutes?: number; now?: Date; organisationId?: string } = {}) {
  const call = opts.call || provider;
  const open = (await openAttempts(opts.minutes ?? 5, call, opts.now)).filter(a => !opts.organisationId || a.organisation_id === opts.organisationId);
  const run = { checked: open.length, finished: 0, inconclusive: 0 };
  for (const a of open) {
    const r = reconcilers[a.provider];
    let verdict: Awaited<ReturnType<Reconciler>>;
    try { verdict = r ? await r(a) : { inconclusive: "No reconciler for provider " + a.provider + "." }; }
    catch (e) { verdict = { inconclusive: (e instanceof Error ? e.message : "The provider could not be checked.").slice(0, 300) }; }
    if ("inconclusive" in verdict) {
      await call("/rest/v1/rpc/vista_note_reconcile", { method: "POST", body: JSON.stringify({ attempt: a.id, info: verdict.inconclusive }) }, key());
      run.inconclusive += 1;
    } else {
      await finishAttempt(a.id, verdict.outcome, verdict.detail, verdict.reversible, verdict.undo, { reconciled: true, call });
      run.finished += 1;
    }
  }
  return run;
}
