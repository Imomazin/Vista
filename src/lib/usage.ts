/**
 * Usage metering and entitlements (mandate P4, database/usage.sql). Metered operations are recorded by
 * the server after they run; limits are enforced only where the owner has set one, on the
 * organisation's entitlement row or as a deployment default (VISTA_DEFAULT_MONTHLY_LIMITS, JSON).
 * VisTa never invents commercial limits. Strict mode refuses metered work when the ledger is unavailable.
 */
import { CloudError, provider } from "./cloud";
import { serviceKey } from "./intel/spider";

export type UsageKind = "ai.sampling" | "discovery.ai" | "provider.write" | "search-console.request" | "pagespeed" | "export";
export const usageKinds: UsageKind[] = ["ai.sampling", "discovery.ai", "provider.write", "search-console.request", "pagespeed", "export"];
/** What each kind is, and whether it carries a third-party cost for the operator (the platform is not cost-free). */
export const usageLabels: Record<UsageKind, { label: string; unit: string; cost: string }> = {
  "ai.sampling": { label: "AI answer sampling", unit: "answers", cost: "OpenAI API usage, billed per token to the operator" },
  "discovery.ai": { label: "AI-assisted discovery", unit: "calls", cost: "OpenAI API usage, billed per token to the operator" },
  "provider.write": { label: "Approved changes in connected systems", unit: "changes", cost: "No provider fee; uses hosting and database capacity" },
  "search-console.request": { label: "Search Console requests", unit: "requests", cost: "No Google fee within quota; uses hosting capacity" },
  pagespeed: { label: "PageSpeed Insights tests", unit: "tests", cost: "No Google fee within quota; uses hosting capacity" },
  export: { label: "Executive exports", unit: "files", cost: "Hosting and compute" },
};
export type Limits = Partial<Record<UsageKind, number>>;
type Call = typeof provider;

/** Limits from a JSON object: positive whole numbers for known kinds only; anything else is ignored. */
export function parseLimits(raw: unknown): Limits {
  let v = raw;
  if (typeof v === "string") { try { v = JSON.parse(v); } catch { return {}; } }
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const out: Limits = {};
  for (const k of usageKinds) { const n = (v as Record<string, unknown>)[k]; if (typeof n === "number" && Number.isInteger(n) && n > 0) out[k] = n; }
  return out;
}
/** The organisation's limit for a kind: its entitlement row first, then the deployment default, else none. */
export const effectiveLimits = (row: Limits | null, env: Record<string, string | undefined> = process.env): Limits => ({ ...parseLimits(env.VISTA_DEFAULT_MONTHLY_LIMITS), ...(row || {}) });
export function allowance(limits: Limits, used: Partial<Record<UsageKind, number>>, kind: UsageKind, units = 1) {
  const limit = limits[kind] ?? null, spent = used[kind] || 0;
  return { limited: limit !== null, limit, used: spent, remaining: limit === null ? null : Math.max(0, limit - spent), allowed: limit === null || spent + units <= limit };
}

/** Record usage after the operation ran. Never throws: a missing ledger must not break the work it meters. */
export async function recordUsage(organisationId: string, kind: UsageKind, units: number, detail: Record<string, string | number | boolean> = {}, call: Call = provider): Promise<boolean> {
  const key = serviceKey();
  if (!key || !/^[0-9a-f-]{36}$/i.test(organisationId) || !(units >= 1)) return false;
  try { await call("/rest/v1/rpc/vista_record_usage", { method: "POST", body: JSON.stringify({ org: organisationId, what: kind, amount: Math.min(100000, Math.round(units)), info: detail }) }, key); return true; }
  catch (e) { console.warn(JSON.stringify({ event: "vista.usage.unrecorded", kind, reason: e instanceof Error ? e.message.slice(0, 120) : "error" })); return false; }
}
/** The organisation's plan, limits and this month's usage (service role, for enforcement). Null when the ledger is unavailable. */
export async function usageState(organisationId: string, call: Call = provider, token?: string) {
  const key = token || serviceKey();
  if (!key) return null;
  try {
    const [rows, ent] = await Promise.all([
      call("/rest/v1/rpc/vista_usage_month", { method: "POST", body: JSON.stringify({ org: organisationId }) }, key) as Promise<{ kind: UsageKind; units: number }[] | null>,
      call("/rest/v1/vista_entitlements?select=plan,limits&organisation_id=eq." + organisationId, {}, key) as Promise<{ plan: string; limits: unknown }[] | null>,
    ]);
    const used: Partial<Record<UsageKind, number>> = {};
    for (const r of rows || []) used[r.kind] = Number(r.units);
    return { plan: ent?.[0]?.plan || "trial", limits: effectiveLimits(ent?.[0] ? parseLimits(ent[0].limits) : null), used };
  } catch { return null; }
}
/** Refuse an operation over the owner's limit. In strict mode an unavailable ledger fails closed. */
export async function assertAllowance(organisationId: string, kind: UsageKind, units = 1, call: Call = provider) {
  const state = await usageState(organisationId, call);
  if (!state) {
    if (process.env.VISTA_REQUIRE_USAGE_LEDGER === "1") throw new CloudError("Usage protection is temporarily unavailable; no provider action was started.", 503);
    return null;
  }
  const a = allowance(state.limits, state.used, kind, units);
  if (!a.allowed) throw new CloudError("This organisation has used its monthly allowance for " + usageLabels[kind].label.toLowerCase() + " (" + a.used + " of " + a.limit + " " + usageLabels[kind].unit + "). It resets on the first of next month; the owner can change the plan.", 429);
  return a;
}
