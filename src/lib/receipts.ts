/**
 * Action receipts (database/receipts.sql), written only by the server with the service role after the
 * provider has answered. The approving user is the member the server authenticated, never a value from
 * the browser; the approval ID makes each approval execute and record at most once; times come from the
 * server. Receipts carry no secrets or contact details.
 */
import { CloudError, provider } from "./cloud";
import { serviceKey } from "./intel/spider";

/** Any approved action's receipt (Search Console sitemap submission, WordPress edits, ...). */
export type ActionReceipt = { organisationId: string; approvalId: string; provider: string; action: string; target: string; request: Record<string, unknown>; outcome: "succeeded" | "failed"; detail: string; approvedBy: string; approvedAt: string; reversible: boolean; undo: string };

type Call = typeof provider;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The approval ID the browser generates when the member confirms an action (one per confirmation). */
export function approvalId(value: unknown): string {
  if (typeof value !== "string" || !uuid.test(value)) throw new CloudError("Confirm the action again: the approval is missing or not valid.", 400);
  return value.toLowerCase();
}

/** Email addresses and Google OAuth tokens never enter a receipt. */
export const redact = (text: string) => text.replace(/[^\s@<>"']+@[^\s@<>"']+\.[A-Za-z]{2,}/g, "[email redacted]").replace(/(ya29\.|1\/\/)[A-Za-z0-9._/-]{8,}/g, "[token redacted]");

export type StoredReceipt = { id: string; provider: string; action: string; target: string; request: Record<string, unknown>; outcome: "succeeded" | "failed"; detail: string | null; approved_by: string; approved_at: string; executed_at: string; reversible: boolean; undo: string | null };
const columns = "id,provider,action,target,request,outcome,detail,approved_by,approved_at,executed_at,reversible,undo";

function key() {
  const k = serviceKey();
  if (!k) throw new CloudError("Action receipts are not configured on this deployment.", 503);
  return k;
}

/** A receipt of the organisation by its ID (server, service role). */
export async function receiptById(organisationId: string, id: string, call: Call = provider): Promise<StoredReceipt | null> {
  if (!uuid.test(id)) throw new CloudError("Choose a valid receipt.", 400);
  const rows = await call("/rest/v1/vista_action_receipts?select=" + columns + "&organisation_id=eq." + organisationId + "&id=eq." + id.toLowerCase(), {}, key()) as StoredReceipt[] | null;
  return rows?.[0] || null;
}

/** The receipt already recorded for this approval, if any (an idempotent replay). */
export async function findReceipt(organisationId: string, approval: string, call: Call = provider): Promise<StoredReceipt | null> {
  const rows = await call("/rest/v1/vista_action_receipts?select=" + columns + "&organisation_id=eq." + organisationId + "&approval_id=eq." + approval, {}, key()) as StoredReceipt[] | null;
  return rows?.[0] || null;
}

/** Record the receipt after the provider's outcome is known; returns the receipt ID. */
export async function recordReceipt(r: ActionReceipt, call: Call = provider): Promise<string> {
  const id = await call("/rest/v1/rpc/vista_record_receipt", { method: "POST", body: JSON.stringify({
    org: r.organisationId, approver: r.approvedBy, approval: r.approvalId, approved: r.approvedAt, prov: r.provider, act: r.action, tgt: r.target,
    req: r.request, result: r.outcome, info: redact(r.detail).slice(0, 500), can_undo: r.reversible, undo_note: redact(r.undo).slice(0, 500),
  }) }, key());
  if (typeof id !== "string") throw new CloudError("The action receipt could not be recorded.", 502);
  return id;
}
