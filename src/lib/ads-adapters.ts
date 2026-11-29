/**
 * Paused-only advertising adapters (mandate §6). Google Ads: one atomic mutate request that creates a
 * budget, campaign, criteria, ad group, keywords and a responsive search ad, with every serving entity
 * PAUSED. Meta: campaign, ad set, creative and ad in order, each PAUSED, rolled back if a later step
 * fails. Both check the account first (no manager accounts, currency must match), support the
 * platforms' validate-only modes for a dry run, and read the result back: success is claimed only when
 * the platform reports everything paused with the approved budget. Nothing here enables, raises a
 * budget or edits a live entity; the only change to an existing entity is removing a campaign that is
 * still paused, as the undo of VisTa's own creation.
 */
import { googleAdsOperations, metaRequests, pausedOnly, type CampaignDraft } from "./campaigns";

export type AdsCall = (method: "GET" | "POST" | "DELETE", url: string, body?: unknown) => Promise<unknown>;
export class AdsError extends Error { constructor(message: string, readonly status = 502) { super(message); } }
export type AdsOutcome = { outcome: "succeeded" | "unverified"; resource: string; detail: string; readBack: Record<string, unknown>; undo: string };

/** Configured API versions (override when the platforms release new ones; both sunset older versions). */
export const adsVersions = (env: Record<string, string | undefined> = {}) => ({
  googleAds: /^v\d{2,3}$/.test(env.GOOGLE_ADS_API_VERSION || "") ? env.GOOGLE_ADS_API_VERSION! : "v26",
  meta: /^v\d{2,3}\.0$/.test(env.META_GRAPH_API_VERSION || "") ? env.META_GRAPH_API_VERSION! : "v26.0",
});
const digits = (id: string) => id.replace(/\D/g, "");

/** A Google Ads REST caller: OAuth access token, developer token and, for managed accounts, the manager's ID. */
export function googleAdsCaller(input: { token: string; developerToken: string; loginCustomerId?: string | null; fetcher?: typeof fetch }): AdsCall {
  const fetcher = input.fetcher || fetch;
  return async (method, url, body) => {
    const r = await fetcher(url, { method, cache: "no-store", signal: AbortSignal.timeout(30000), headers: { Authorization: "Bearer " + input.token, "developer-token": input.developerToken, ...(input.loginCustomerId ? { "login-customer-id": digits(input.loginCustomerId) } : {}), "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const d = await r.json().catch(() => null) as { error?: { message?: string; details?: { errors?: { message?: string }[] }[] } } | null;
    if (!r.ok) throw new AdsError("Google Ads: " + (d?.error?.details?.[0]?.errors?.map(e => e.message).filter(Boolean).join("; ") || d?.error?.message || "HTTP " + r.status).slice(0, 300), r.status === 401 || r.status === 403 ? 403 : 502);
    return d;
  };
}
/** A Meta Graph API caller (token in the Authorization header, never in the URL). */
export function metaCaller(input: { token: string; fetcher?: typeof fetch }): AdsCall {
  const fetcher = input.fetcher || fetch;
  return async (method, url, body) => {
    const r = await fetcher(url, { method, cache: "no-store", signal: AbortSignal.timeout(30000), headers: { Authorization: "Bearer " + input.token, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const d = await r.json().catch(() => null) as { error?: { message?: string; error_user_msg?: string } } | null;
    if (!r.ok || d?.error) throw new AdsError("Meta: " + (d?.error?.error_user_msg || d?.error?.message || "HTTP " + r.status).slice(0, 300), r.status === 401 || r.status === 403 ? 403 : 502);
    return d;
  };
}

const gBase = (version: string, customerId: string) => "https://googleads.googleapis.com/" + version + "/customers/" + digits(customerId);
const gaql = async (call: AdsCall, version: string, customerId: string, query: string) => ((await call("POST", gBase(version, customerId) + "/googleAds:search", { query })) as { results?: Record<string, Record<string, unknown>>[] } | null)?.results || [];
const campaignResource = /^customers\/\d{1,20}\/campaigns\/\d{1,20}$/;

/** The account must be a client account (not a manager) in the draft's currency. */
export async function googleAccount(call: AdsCall, version: string, customerId: string, currency: string) {
  if (!/^\d{10}$/.test(digits(customerId))) throw new AdsError("Enter the 10-digit Google Ads customer ID.", 400);
  const c = (await gaql(call, version, customerId, "SELECT customer.id, customer.descriptive_name, customer.currency_code, customer.manager, customer.test_account FROM customer LIMIT 1"))[0]?.customer as { descriptiveName?: string; currencyCode?: string; manager?: boolean; testAccount?: boolean } | undefined;
  if (!c) throw new AdsError("Google Ads did not return this customer account.", 404);
  if (c.manager) throw new AdsError("This is a manager account; choose the client account the campaign belongs to.", 400);
  if (c.currencyCode !== currency) throw new AdsError("The draft is in " + currency + " but the Google Ads account uses " + c.currencyCode + ".", 400);
  return { name: c.descriptiveName || null, currency: c.currencyCode, testAccount: !!c.testAccount };
}

/** Read back a campaign VisTa created: statuses of the campaign, ad groups and ads, the budget and ad review status. */
export async function googleReadBack(call: AdsCall, version: string, customerId: string, resource: string) {
  if (!campaignResource.test(resource)) throw new AdsError("That is not a Google Ads campaign resource.", 400);
  const where = " WHERE campaign.resource_name = '" + resource + "'";
  const [c, g, a] = await Promise.all([
    gaql(call, version, customerId, "SELECT campaign.status, campaign_budget.amount_micros FROM campaign" + where),
    gaql(call, version, customerId, "SELECT ad_group.status FROM ad_group" + where),
    gaql(call, version, customerId, "SELECT ad_group_ad.status, ad_group_ad.policy_summary.approval_status FROM ad_group_ad" + where),
  ]);
  return {
    campaignStatus: (c[0]?.campaign?.status as string) || null, budgetMicros: (c[0]?.campaignBudget?.amountMicros as string) || null,
    adGroupStatuses: g.map(r => r.adGroup?.status as string), adStatuses: a.map(r => r.adGroupAd?.status as string),
    adReview: a.map(r => ((r.adGroupAd?.policySummary as { approvalStatus?: string } | undefined)?.approvalStatus) || "UNKNOWN"),
  };
}

/** Create the draft in Google Ads, paused. validateOnly asks Google to check every operation without creating anything. */
export async function createGooglePaused(call: AdsCall, input: { version: string; customerId: string; draft: CampaignDraft; validateOnly?: boolean }): Promise<AdsOutcome | { validated: true }> {
  const ops = googleAdsOperations(input.customerId, input.draft);
  if (!pausedOnly(ops)) throw new AdsError("Refused: the request would enable or change an entity. VisTa creates paused campaigns only.", 400);
  const res = await call("POST", gBase(input.version, input.customerId) + "/googleAds:mutate", { mutateOperations: ops, partialFailure: false, validateOnly: !!input.validateOnly }) as { mutateOperationResponses?: { campaignResult?: { resourceName?: string } }[] } | null;
  if (input.validateOnly) return { validated: true };
  const resource = res?.mutateOperationResponses?.find(r => r.campaignResult)?.campaignResult?.resourceName || "";
  if (!campaignResource.test(resource)) return { outcome: "unverified", resource, detail: "Google Ads accepted the request but returned no campaign resource; check the account before retrying.", readBack: {}, undo: "Remove the paused campaign in Google Ads." };
  const rb = await googleReadBack(call, input.version, input.customerId, resource);
  const expected = String(Math.round((input.draft.dailyBudget || 0) * 1_000_000));
  const paused = rb.campaignStatus === "PAUSED" && rb.adGroupStatuses.length > 0 && rb.adGroupStatuses.every(s => s === "PAUSED") && rb.adStatuses.length > 0 && rb.adStatuses.every(s => s === "PAUSED");
  const ok = paused && rb.budgetMicros === expected;
  return { outcome: ok ? "succeeded" : "unverified", resource, readBack: rb, undo: "Remove the paused campaign (VisTa can do this while it is still paused).",
    detail: ok ? "Created paused in Google Ads and read back: campaign, " + rb.adGroupStatuses.length + " ad group and " + rb.adStatuses.length + " ad paused; daily budget as approved. Ad review: " + rb.adReview.join(", ").toLowerCase() + ". Nothing serves until someone enables it in Google Ads." : "Created, but the read-back did not confirm everything paused with the approved budget (campaign " + rb.campaignStatus + ", budget " + rb.budgetMicros + "). Check the campaign in Google Ads now." };
}
/** Undo: remove a VisTa-created campaign only while it is still paused. */
export async function removeGooglePaused(call: AdsCall, input: { version: string; customerId: string; resource: string }) {
  const rb = await googleReadBack(call, input.version, input.customerId, input.resource);
  if (rb.campaignStatus === "REMOVED" || rb.campaignStatus === null) return { removed: true, detail: "Already removed." };
  if (rb.campaignStatus !== "PAUSED") throw new AdsError("The campaign is " + String(rb.campaignStatus).toLowerCase() + " in Google Ads; VisTa does not remove a campaign that someone has enabled.", 409);
  await call("POST", gBase(input.version, input.customerId) + "/googleAds:mutate", { mutateOperations: [{ campaignOperation: { remove: input.resource } }], partialFailure: false });
  const after = await googleReadBack(call, input.version, input.customerId, input.resource);
  return { removed: after.campaignStatus === "REMOVED" || after.campaignStatus === null, detail: "Removed the paused campaign in Google Ads." };
}

const mBase = (version: string) => "https://graph.facebook.com/" + version + "/";
/** The ad account must be active and in the draft's currency. */
export async function metaAccount(call: AdsCall, version: string, adAccountId: string, currency: string) {
  if (!/^\d{5,20}$/.test(digits(adAccountId))) throw new AdsError("Enter the Meta ad account ID.", 400);
  const a = await call("GET", mBase(version) + "act_" + digits(adAccountId) + "?fields=name,currency,account_status") as { name?: string; currency?: string; account_status?: number } | null;
  if (a?.account_status !== 1) throw new AdsError("The Meta ad account is not active (status " + a?.account_status + ").", 400);
  if (a.currency !== currency) throw new AdsError("The draft is in " + currency + " but the Meta ad account uses " + a.currency + ".", 400);
  return { name: a.name || null, currency: a.currency };
}
/** Create the draft in Meta, paused, rolling back created objects if a later step fails. */
export async function createMetaPaused(call: AdsCall, input: { version: string; adAccountId: string; pageId: string; draft: CampaignDraft; validateOnly?: boolean }): Promise<AdsOutcome | { validated: true }> {
  if (!/^\d{5,20}$/.test(digits(input.pageId))) throw new AdsError("Enter the Facebook Page ID the ad runs from.", 400);
  const r = metaRequests(input.adAccountId, input.pageId, input.draft), base = mBase(input.version);
  const probe = [r.campaign.body, r.adset("0").body, r.creative.body, r.ad("0", "0").body];
  if (!probe.every(pausedOnly)) throw new AdsError("Refused: the request would enable an entity. VisTa creates paused campaigns only.", 400);
  if (input.validateOnly) { await call("POST", base + r.campaign.path, { ...r.campaign.body, execution_options: ["validate_only"] }); return { validated: true }; }
  const created: string[] = [];
  const make = async (req: { path: string; body: unknown }) => { const d = await call("POST", base + req.path, req.body) as { id?: string } | null; if (!d?.id || !/^\d{1,30}$/.test(d.id)) throw new AdsError("Meta returned no ID for " + req.path.split("/")[1] + "."); created.push(d.id); return d.id; };
  let ids: { campaign: string; adset: string; creative: string; ad: string };
  try {
    const campaign = await make(r.campaign), adset = await make(r.adset(campaign)), creative = await make(r.creative), ad = await make(r.ad(adset, creative));
    ids = { campaign, adset, creative, ad };
  } catch (e) {
    const rolledBack: string[] = [];
    for (const id of [...created].reverse()) { try { await call("DELETE", base + id); rolledBack.push(id); } catch { /* reported below */ } }
    throw new AdsError((e as Error).message + (created.length ? " Rolled back " + rolledBack.length + " of " + created.length + " created object" + (created.length === 1 ? "" : "s") + (rolledBack.length < created.length ? "; delete the rest in Ads Manager" : "") + "." : ""), e instanceof AdsError ? e.status : 502);
  }
  const [c, s, a] = await Promise.all([
    call("GET", base + ids.campaign + "?fields=status,effective_status,objective"), call("GET", base + ids.adset + "?fields=status,daily_budget"), call("GET", base + ids.ad + "?fields=status,effective_status"),
  ]) as { status?: string; daily_budget?: string; effective_status?: string }[];
  const expected = r.adset(ids.campaign).body.daily_budget;
  const ok = c?.status === "PAUSED" && s?.status === "PAUSED" && a?.status === "PAUSED" && String(s?.daily_budget) === expected;
  return { outcome: ok ? "succeeded" : "unverified", resource: "meta:" + ids.campaign, readBack: { ...ids, campaignStatus: c?.status, adsetStatus: s?.status, adStatus: a?.status, dailyBudget: s?.daily_budget, adReview: a?.effective_status }, undo: "Delete the paused campaign (VisTa can do this while it is still paused).",
    detail: ok ? "Created paused in Meta and read back: campaign, ad set and ad paused; daily budget as approved. Ad status " + String(a?.effective_status || "unknown").toLowerCase() + ". Nothing is delivered until someone activates it in Ads Manager." : "Created, but the read-back did not confirm everything paused with the approved budget. Check the campaign in Ads Manager now." };
}
/** Undo: delete a VisTa-created Meta campaign only while it is still paused. */
export async function removeMetaPaused(call: AdsCall, input: { version: string; campaignId: string; creativeId?: string }) {
  const base = mBase(input.version), id = digits(input.campaignId);
  const c = await call("GET", base + id + "?fields=status") as { status?: string } | null;
  if (c?.status === "DELETED" || c?.status === "ARCHIVED") return { removed: true, detail: "Already deleted." };
  if (c?.status !== "PAUSED") throw new AdsError("The campaign is " + String(c?.status).toLowerCase() + " in Meta; VisTa does not delete a campaign that someone has activated.", 409);
  await call("DELETE", base + id);
  if (input.creativeId) { try { await call("DELETE", base + digits(input.creativeId)); } catch { /* an unused creative is harmless */ } }
  return { removed: true, detail: "Deleted the paused campaign in Meta." };
}
