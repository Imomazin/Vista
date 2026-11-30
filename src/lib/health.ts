/**
 * Configuration health (mandate 3, P0): for every capability, whether this deployment has what it needs
 * (environment variables, applied migrations, a built adapter) so unavailable functionality never
 * appears operational. Only presence is reported, never values. "Ready" means configured; it is not a
 * claim that the capability has been live-tested.
 */
import { cloudConfig } from "./cloud";
import { serviceKey } from "./intel/spider";

export type Requirement = { env?: string[]; anyEnv?: string[][]; tables?: string[]; flag?: string; flagValue?: string; built?: boolean };
export type Capability = { id: string; label: string; engines: number[]; needs: Requirement; note?: string };
export const capabilities: Capability[] = [
  { id: "customer-invitations", label: "Controlled founding customer onboarding", engines: [7], needs: { env: ["VISTA_SUPABASE_SERVICE_ROLE_KEY", "VISTA_PROVIDER_ORGANISATION_ID"], tables: ["vista_customer_invitations"], flag: "VISTA_CUSTOMER_INVITATIONS_ENABLED" }, note: "Seven-day owner-approved invitations; no unrestricted signup or paid entitlement." },
  { id: "workspace", label: "Organisation workspaces (sign-in, projects, members)", engines: [7], needs: { env: ["VISTA_SUPABASE_URL", "VISTA_SUPABASE_ANON_KEY"] } },
  { id: "server", label: "Server-side records (service role)", engines: [7], needs: { env: ["VISTA_SUPABASE_SERVICE_ROLE_KEY"] } },
  { id: "sealing", label: "Encrypted credential storage", engines: [7], needs: { env: ["VISTA_TOKEN_ENCRYPTION_KEY", "VISTA_SUPABASE_SERVICE_ROLE_KEY"], tables: ["vista_connections"] } },
  { id: "google", label: "Organisation Google connection (Search Console, GA4)", engines: [1, 8], needs: { env: ["GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET", "VISTA_TOKEN_ENCRYPTION_KEY", "VISTA_SUPABASE_SERVICE_ROLE_KEY"], tables: ["vista_connections"] } },
  { id: "search-history", label: "Stored Search Console history (scheduled)", engines: [1], needs: { env: ["CRON_SECRET"], tables: ["vista_search_history"], flag: "VISTA_SEARCH_HISTORY_ENABLED" }, note: "Enable only after the Google smoke test passes." },
  { id: "spider", label: "Scheduled crawling (VisTa Spider)", engines: [3], needs: { env: ["CRON_SECRET", "VISTA_SUPABASE_SERVICE_ROLE_KEY"], tables: ["vista_spider_queue", "vista_index_pages"], flag: "VISTA_SPIDER_ENABLED" }, note: "Enable only after the worker test passes." },
  { id: "receipts", label: "Action receipts and durable attempts", engines: [2], needs: { env: ["VISTA_SUPABASE_SERVICE_ROLE_KEY"], tables: ["vista_action_receipts", "vista_action_attempts"] } },
  { id: "activation", label: "Activation Studio (interventions and measurement)", engines: [2], needs: { env: ["VISTA_SUPABASE_SERVICE_ROLE_KEY"], tables: ["vista_interventions", "vista_action_attempts"] } },
  { id: "durable-limits", label: "Native durable request protection (Supabase)", engines: [7, 9], needs: { env: ["VISTA_SUPABASE_SERVICE_ROLE_KEY"], tables: ["vista_request_limits"], flag: "VISTA_RATE_LIMIT_MODE", flagValue: "supabase" }, note: "Shared counters across deployment instances. Enable after migration and a live smoke test." },
  { id: "usage", label: "Usage metering and entitlements", engines: [7], needs: { env: ["VISTA_SUPABASE_SERVICE_ROLE_KEY"], tables: ["vista_usage_events"] } },
  { id: "wordpress", label: "WordPress changes", engines: [1, 3, 4], needs: { env: ["VISTA_TOKEN_ENCRYPTION_KEY", "VISTA_SUPABASE_SERVICE_ROLE_KEY"], tables: ["vista_connections", "vista_action_attempts"] } },
  { id: "shopify", label: "Shopify store changes", engines: [1, 4], needs: { env: ["SHOPIFY_CLIENT_ID", "SHOPIFY_CLIENT_SECRET", "VISTA_TOKEN_ENCRYPTION_KEY", "VISTA_SUPABASE_SERVICE_ROLE_KEY"], tables: ["vista_connections", "vista_action_attempts"] } },
  { id: "github", label: "GitHub remediation pull requests", engines: [3, 4], needs: { env: ["GITHUB_APP_ID", "GITHUB_APP_SLUG", "GITHUB_APP_CLIENT_ID", "GITHUB_APP_CLIENT_SECRET", "GITHUB_APP_PRIVATE_KEY", "VISTA_TOKEN_ENCRYPTION_KEY", "VISTA_SUPABASE_SERVICE_ROLE_KEY"], tables: ["vista_connections", "vista_action_attempts"] } },
  { id: "hubspot", label: "HubSpot CRM and revenue intelligence", engines: [2, 8], needs: { env: ["HUBSPOT_CLIENT_ID", "HUBSPOT_CLIENT_SECRET", "VISTA_TOKEN_ENCRYPTION_KEY", "VISTA_SUPABASE_SERVICE_ROLE_KEY"], tables: ["vista_connections", "vista_action_attempts"] } },
  { id: "ai-sampling", label: "AI answer sampling (GEO)", engines: [9], needs: { env: ["OPENAI_API_KEY"] }, note: "Billed per token." },
  { id: "pagespeed", label: "PageSpeed Insights", engines: [3], needs: { env: ["PAGESPEED_API_KEY"] } },
  { id: "google-ads", label: "Google Ads connection and paused campaigns", engines: [2], needs: { env: ["GOOGLE_ADS_DEVELOPER_TOKEN"], built: false }, note: "Adapter fixture-tested; account connection not built yet." },
  { id: "meta-ads", label: "Meta Ads connection and paused campaigns", engines: [2], needs: { env: ["META_APP_ID", "META_APP_SECRET"], built: false }, note: "Adapter fixture-tested; account connection not built yet." },
  { id: "stripe-test-checkout", label: "Stripe sandbox checkout and signed event verification", engines: [7], needs: { env: ["VISTA_STRIPE_TEST_SECRET_KEY", "VISTA_STRIPE_TEST_WEBHOOK_SECRET", "VISTA_PROVIDER_ORGANISATION_ID"], flag: "VISTA_STRIPE_TEST_ENABLED" }, note: "Operator-only, test mode. No real payments or plan changes." },
  { id: "stripe-live-billing", label: "Stripe live billing and subscription entitlements", engines: [7], needs: { built: false }, note: "Pending approved prices, terms, tax settings, webhook reconciliation and entitlement enforcement." },
  { id: "social-publishing", label: "Social publishing (LinkedIn, Facebook, Instagram)", engines: [4, 6], needs: { built: false }, note: "Drafting and approval exist; publishing not built yet." },
];

export type CapabilityState = { id: string; label: string; engines: number[]; state: "ready" | "blocked" | "disabled" | "not built"; missing: string[]; note?: string };
/** Evaluate a capability from presence facts only (pure, for tests and the route). */
export function evaluate(c: Capability, has: { env: (name: string) => boolean; table: (name: string) => boolean | null; flag?: (name: string, value: string) => boolean }): CapabilityState {
  const missing = [
    ...(c.needs.env || []).filter(n => !has.env(n)).map(n => "environment variable " + n),
    ...(c.needs.anyEnv || []).filter(group => !group.some(has.env)).map(group => "one of " + group.join(", ")),
    ...(c.needs.tables || []).filter(t => has.table(t) === false).map(t => "database table " + t + " (migration not applied)"),
    ...(c.needs.tables || []).filter(t => has.table(t) === null).map(t => "database table " + t + " (cannot be checked without the service role)"),
  ];
  const state = c.needs.built === false ? "not built" : missing.length ? "blocked" : c.needs.flag && !(has.flag ? has.flag(c.needs.flag, c.needs.flagValue || "1") : has.env(c.needs.flag)) ? "disabled" : "ready";
  return { id: c.id, label: c.label, engines: c.engines, state, missing, note: state === "disabled" ? (c.note || "") + " Off until " + c.needs.flag + " is set to " + (c.needs.flagValue || "1") + "." : c.note };
}

/** Whether a table exists, through PostgREST with the service role: true, false (not found), or null (cannot tell). */
export async function tableExists(table: string, fetcher: typeof fetch = fetch): Promise<boolean | null> {
  const cfg = (() => { try { return cloudConfig(); } catch { return null; } })(), key = serviceKey();
  if (!cfg || !key || !/^vista_[a-z_]{2,60}$/.test(table)) return null;
  try {
    const r = await fetcher(cfg.url + "/rest/v1/" + table + "?select=*&limit=0", { cache: "no-store", signal: AbortSignal.timeout(8000), headers: { apikey: cfg.key, Authorization: "Bearer " + key } });
    if (r.ok) return true;
    if (r.status === 404) return false;
    return null;
  } catch { return null; }
}

export async function healthReport(env: Record<string, string | undefined> = process.env, fetcher: typeof fetch = fetch) {
  const tables = [...new Set(capabilities.flatMap(c => c.needs.tables || []))];
  const found = Object.fromEntries(await Promise.all(tables.map(async t => [t, await tableExists(t, fetcher)] as const)));
  const states = capabilities.map(c => evaluate(c, { env: n => Boolean(env[n] && String(env[n]).trim()), table: t => found[t] ?? null, flag: (n, v) => env[n] === v }));
  return { checkedAt: new Date().toISOString(), summary: { ready: states.filter(s => s.state === "ready").length, blocked: states.filter(s => s.state === "blocked").length, disabled: states.filter(s => s.state === "disabled").length, notBuilt: states.filter(s => s.state === "not built").length }, capabilities: states,
    note: "Ready means configured on this deployment; it is not evidence of a live test. Values are never shown, only whether they are present." };
}
