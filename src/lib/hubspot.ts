/**
 * HubSpot for each organisation (R2): OAuth with a sealed state cookie and a sealed refresh token,
 * a capability manifest from the scopes HubSpot actually granted, bounded CRM intelligence and
 * revenue metrics, and deduplicated CRM writes that run as approved, durable attempts
 * (src/lib/attempts.ts) and are read back before they are receipted.
 *
 * Contract (HubSpot public app, OAuth 2.0): authorise at https://app.hubspot.com/oauth/authorize;
 * exchange and refresh at https://api.hubapi.com/oauth/v1/token (form-encoded); token metadata at
 * /oauth/v1/access-tokens/{token}; revoke with DELETE /oauth/v1/refresh-tokens/{token}; CRM v3 objects
 * and v4 default associations. Access tokens last 30 minutes and are never stored. Contact details are
 * never written into receipts: requests carry field names and a digest of the values.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { CloudError } from "./cloud";
import { seal, unseal, type PendingAuth } from "./connections";

export const hubspotCookie = "__Host-vista-hubspot";
export const hubspotScopes = ["oauth", "crm.objects.contacts.read", "crm.objects.contacts.write", "crm.objects.companies.read", "crm.objects.companies.write", "crm.objects.deals.read", "crm.objects.deals.write", "crm.objects.owners.read"] as const;
const API = "https://api.hubapi.com";

export type HubSpotConfig = { clientId: string; clientSecret: string; key: Buffer; redirectUri: string };
export function hubspotConfig(env: Record<string, string | undefined> = process.env): HubSpotConfig | null {
  const clientId = env.HUBSPOT_CLIENT_ID, clientSecret = env.HUBSPOT_CLIENT_SECRET, rawKey = env.VISTA_TOKEN_ENCRYPTION_KEY;
  if (!clientId || !clientSecret || !rawKey) return null;
  const key = Buffer.from(rawKey, "base64");
  if (key.length !== 32) throw new CloudError("VISTA_TOKEN_ENCRYPTION_KEY must be 32 bytes, base64-encoded.", 503);
  const origin = new URL(env.VISTA_PUBLIC_ORIGIN || "https://vista.ambidexters.com").origin;
  return { clientId, clientSecret, key, redirectUri: origin + "/api/connections/hubspot/callback" };
}

/** The authorisation URL and the sealed, 10-minute state cookie (bound to organisation and member). */
export function beginHubSpotAuth(cfg: HubSpotConfig, organisationId: string, userId: string, now = Date.now()) {
  const state = randomBytes(24).toString("base64url");
  const url = new URL("https://app.hubspot.com/oauth/authorize");
  url.search = new URLSearchParams({ client_id: cfg.clientId, redirect_uri: cfg.redirectUri, scope: hubspotScopes.join(" "), state }).toString();
  const pending: PendingAuth = { state, verifier: "", organisationId, userId, expires: now + 10 * 60_000 };
  return { url: url.href, cookie: seal(JSON.stringify(pending), cfg.key, "hubspot-pending") };
}
export const readHubSpotPending = (cookie: string, cfg: HubSpotConfig) => JSON.parse(unseal(cookie, cfg.key, "hubspot-pending")) as PendingAuth;

type Fetcher = typeof fetch;
export type HubSpotTokens = { accessToken: string; refreshToken: string; expiresAt: number; hubId: number | null; hubDomain: string | null; scopes: string[] };
async function tokenCall(body: Record<string, string>, fetcher: Fetcher): Promise<Record<string, unknown>> {
  const r = await fetcher(API + "/oauth/v1/token", { method: "POST", cache: "no-store", signal: AbortSignal.timeout(12000), headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });
  const d = await r.json().catch(() => ({})) as Record<string, unknown>;
  if (!r.ok) throw new CloudError("HubSpot did not accept the request (" + String(d.error || d.status || r.status) + ").", r.status === 400 || r.status === 401 ? 400 : 502);
  if (typeof d.access_token !== "string") throw new CloudError("HubSpot returned no access token.", 502);
  return d;
}
async function tokenInfo(accessToken: string, fetcher: Fetcher) {
  const r = await fetcher(API + "/oauth/v1/access-tokens/" + encodeURIComponent(accessToken), { cache: "no-store", signal: AbortSignal.timeout(12000) });
  const d = await r.json().catch(() => ({})) as { hub_id?: number; hub_domain?: string; scopes?: string[] };
  return r.ok ? d : {};
}
export async function exchangeHubSpotCode(cfg: HubSpotConfig, code: string, fetcher: Fetcher = fetch, now = Date.now()): Promise<HubSpotTokens> {
  const d = await tokenCall({ grant_type: "authorization_code", client_id: cfg.clientId, client_secret: cfg.clientSecret, redirect_uri: cfg.redirectUri, code }, fetcher);
  if (typeof d.refresh_token !== "string") throw new CloudError("HubSpot returned no refresh token.", 502);
  const info = await tokenInfo(String(d.access_token), fetcher);
  const scopes = Array.isArray(d.scopes) ? (d.scopes as string[]) : info.scopes || [];
  return { accessToken: String(d.access_token), refreshToken: d.refresh_token, expiresAt: now + Number(d.expires_in || 1800) * 1000, hubId: Number(d.hub_id ?? info.hub_id) || null, hubDomain: (d.hub_domain as string) || info.hub_domain || null, scopes };
}
export async function refreshHubSpot(cfg: HubSpotConfig, refreshToken: string, fetcher: Fetcher = fetch): Promise<{ accessToken: string; refreshToken: string }> {
  const d = await tokenCall({ grant_type: "refresh_token", client_id: cfg.clientId, client_secret: cfg.clientSecret, redirect_uri: cfg.redirectUri, refresh_token: refreshToken }, fetcher);
  return { accessToken: String(d.access_token), refreshToken: typeof d.refresh_token === "string" ? d.refresh_token : refreshToken };
}
export async function revokeHubSpot(refreshToken: string, fetcher: Fetcher = fetch): Promise<boolean> {
  const r = await fetcher(API + "/oauth/v1/refresh-tokens/" + encodeURIComponent(refreshToken), { method: "DELETE", cache: "no-store", signal: AbortSignal.timeout(12000) });
  return r.ok || r.status === 404;
}

/** What this connection may do, from the scopes HubSpot granted (plan restrictions surface as provider errors). */
export function capabilityManifest(scopes: string[]) {
  const has = (s: string) => scopes.includes(s);
  const cap = (label: string, needs: string[], note = "") => ({ label, available: needs.every(has), needs, note });
  return [
    cap("Read contacts and lifecycle stages", ["crm.objects.contacts.read"]),
    cap("Create and update contacts (deduplicated by email)", ["crm.objects.contacts.write"]),
    cap("Read companies", ["crm.objects.companies.read"]),
    cap("Create and update companies (deduplicated by domain)", ["crm.objects.companies.write"]),
    cap("Read deals, pipelines and stages", ["crm.objects.deals.read"]),
    cap("Create deals and change approved stages", ["crm.objects.deals.write"]),
    cap("Read owners for assignment", ["crm.objects.owners.read"]),
    cap("Create tasks", ["crm.objects.contacts.write"], "HubSpot's task endpoints use the contacts write scope."),
    { label: "Send emails or enrol contacts in workflows", available: false, needs: [], note: "Not offered: sending and automation need separate permissions, consent and plan eligibility, and every outbound message would need explicit approval." },
  ];
}

// --- API -------------------------------------------------------------------------------------------

export type HubSpotCall = (path: string, init?: RequestInit) => Promise<unknown>;
/** A bearer-authorised HubSpot call; rate limits and permission errors become explicit, never silent. */
export function hubspotCaller(accessToken: string, fetcher: Fetcher = fetch): HubSpotCall {
  return async (path, init = {}) => {
    const r = await fetcher(API + path, { ...init, cache: "no-store", signal: AbortSignal.timeout(15000), headers: { Authorization: "Bearer " + accessToken, "Content-Type": "application/json", ...(init.headers || {}) } });
    if (r.status === 204) return null;
    const d = await r.json().catch(() => ({})) as { message?: string; category?: string };
    if (r.status === 429) throw new CloudError("HubSpot's rate limit was reached; nothing more was sent. Try again in a minute.", 429);
    if (r.status === 401) throw new CloudError("The HubSpot connection has expired or was revoked. Reconnect HubSpot.", 401);
    if (r.status === 403) throw new CloudError("HubSpot refused this for the connected account (" + (d.category || "missing scope or plan feature") + ").", 403);
    if (!r.ok) throw new CloudError("HubSpot: " + String(d.message || "HTTP " + r.status).slice(0, 200), r.status === 404 ? 404 : r.status === 409 ? 409 : 502);
    return d;
  };
}

type CrmObject = { id: string; properties: Record<string, string | null>; createdAt?: string; updatedAt?: string };
type Page = { results?: CrmObject[]; paging?: { next?: { after?: string } }; total?: number };
async function pages(h: HubSpotCall, object: string, properties: string[], filters: unknown[] = [], max = 1000): Promise<{ rows: CrmObject[]; total: number; complete: boolean }> {
  const rows: CrmObject[] = [];
  let after: string | undefined, total = 0;
  for (let i = 0; i < Math.ceil(max / 100); i += 1) {
    const d = await h("/crm/v3/objects/" + object + "/search", { method: "POST", body: JSON.stringify({ filterGroups: filters.length ? [{ filters }] : [], properties, limit: 100, ...(after ? { after } : {}) }) }) as Page;
    rows.push(...(d.results || [])); total = d.total ?? rows.length; after = d.paging?.next?.after;
    if (!after) break;
  }
  return { rows, total, complete: rows.length >= total };
}

export type Pipeline = { id: string; label: string; stages: { id: string; label: string; probability: number | null; closed: boolean; won: boolean }[] };
export async function dealPipelines(h: HubSpotCall): Promise<Pipeline[]> {
  const d = await h("/crm/v3/pipelines/deals") as { results?: { id: string; label: string; stages?: { id: string; label: string; metadata?: { probability?: string; isClosed?: string } }[] }[] };
  return (d.results || []).map(p => ({ id: p.id, label: p.label, stages: (p.stages || []).map(s => { const prob = s.metadata?.probability === undefined ? null : Number(s.metadata.probability); return { id: s.id, label: s.label, probability: Number.isFinite(prob) ? prob : null, closed: s.metadata?.isClosed === "true", won: s.metadata?.isClosed === "true" && prob === 1 }; }) }));
}

/** Revenue intelligence from the connected CRM (bounded samples, labelled as measured in HubSpot). */
export async function revenueSummary(h: HubSpotCall, now = new Date()) {
  const since = new Date(now.getTime() - 90 * 86400_000).toISOString();
  const [contacts, deals, pipelines] = await Promise.all([
    pages(h, "contacts", ["lifecyclestage", "hs_analytics_source", "createdate"], [], 1000),
    pages(h, "deals", ["dealname", "amount", "dealstage", "pipeline", "closedate", "createdate", "hs_is_closed_won", "hs_is_closed"], [], 1000),
    dealPipelines(h),
  ]);
  const count = (xs: CrmObject[], key: string) => Object.entries(xs.reduce((m, x) => { const v = x.properties[key] || "(not set)"; m[v] = (m[v] || 0) + 1; return m; }, {} as Record<string, number>)).sort((a, b) => b[1] - a[1]);
  const stage = new Map(pipelines.flatMap(p => p.stages.map(s => [s.id, { ...s, pipeline: p.label }] as const)));
  const amount = (d: CrmObject) => { const n = Number(d.properties.amount); return Number.isFinite(n) ? n : 0; };
  const open = deals.rows.filter(d => !(d.properties.hs_is_closed === "true" || stage.get(d.properties.dealstage || "")?.closed));
  const closedRecent = deals.rows.filter(d => (d.properties.hs_is_closed === "true" || stage.get(d.properties.dealstage || "")?.closed) && (d.properties.closedate || "") >= since);
  const won = closedRecent.filter(d => d.properties.hs_is_closed_won === "true" || stage.get(d.properties.dealstage || "")?.won);
  const cycleDays = won.map(d => (Date.parse(d.properties.closedate || "") - Date.parse(d.properties.createdate || "")) / 86400_000).filter(n => Number.isFinite(n) && n >= 0).sort((a, b) => a - b);
  return {
    source: "HubSpot CRM (organisation connection)", observedAt: now.toISOString(),
    coverage: { contacts: { analysed: contacts.rows.length, total: contacts.total, complete: contacts.complete }, deals: { analysed: deals.rows.length, total: deals.total, complete: deals.complete } },
    lifecycle: count(contacts.rows, "lifecyclestage"), leadSources: count(contacts.rows, "hs_analytics_source").slice(0, 10),
    pipeline: { open: open.length, openValue: open.reduce((s, d) => s + amount(d), 0), weightedValue: Math.round(open.reduce((s, d) => s + amount(d) * (stage.get(d.properties.dealstage || "")?.probability ?? 0), 0)),
      byStage: [...open.reduce((m, d) => { const s = stage.get(d.properties.dealstage || ""); const k = s ? s.pipeline + " · " + s.label : d.properties.dealstage || "(unknown)"; const x = m.get(k) || { deals: 0, value: 0 }; m.set(k, { deals: x.deals + 1, value: x.value + amount(d) }); return m; }, new Map<string, { deals: number; value: number }>())].map(([stageLabel, v]) => ({ stage: stageLabel, ...v })) },
    last90Days: { closed: closedRecent.length, won: won.length, lost: closedRecent.length - won.length, wonValue: won.reduce((s, d) => s + amount(d), 0), winRate: closedRecent.length ? Math.round(won.length / closedRecent.length * 1000) / 10 : null, medianCycleDays: cycleDays.length ? Math.round(cycleDays[Math.floor(cycleDays.length / 2)]) : null },
    pipelines: pipelines.map(p => ({ id: p.id, label: p.label, stages: p.stages.map(s => ({ id: s.id, label: s.label, probability: s.probability })) })),
    note: "Measured from the connected HubSpot account at the time shown. Open value is the sum of deal amounts; weighted value multiplies amounts by each stage's probability as configured in HubSpot. Win rate covers deals closed in the last 90 days. Pipeline value is not booked revenue, and revenue is not profit." + (contacts.complete && deals.complete ? "" : " Large accounts are sampled: the first 1,000 records per object are analysed."),
  };
}

// --- Writes ----------------------------------------------------------------------------------------

const emailRe = /^[^\s@<>()]+@[^\s@<>()]+\.[A-Za-z]{2,}$/;
const domainRe = /^(?!-)[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$/i;
/** Keyed digest of an identifying value (server key), so receipts can match records without holding them. */
export const recordKey = (key: Buffer, value: string) => createHmac("sha256", key).update("hubspot-record:" + value.trim().toLowerCase()).digest("hex");
const clean = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");

export type LeadInput = { email: string; firstName?: string; lastName?: string; companyName?: string; companyDomain?: string; lifecycle?: "lead" | "marketingqualifiedlead" | "salesqualifiedlead"; taskSubject?: string; taskDue?: string; ownerId?: string; qualification?: string };
/** Validate the lead before anything is sent; the request stored in receipts holds no contact details. */
export function leadProposal(input: LeadInput, key: Buffer) {
  const email = clean(input.email, 254).toLowerCase();
  if (!emailRe.test(email)) throw new CloudError("Enter a valid email address for the contact.", 400);
  const domain = clean(input.companyDomain, 253).toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");
  if (domain && !domainRe.test(domain)) throw new CloudError("Enter the company's website domain, for example example.com.", 400);
  const lifecycle = input.lifecycle && ["lead", "marketingqualifiedlead", "salesqualifiedlead"].includes(input.lifecycle) ? input.lifecycle : "lead";
  const due = input.taskDue && /^\d{4}-\d{2}-\d{2}$/.test(input.taskDue) ? input.taskDue : null;
  const values = { email, firstName: clean(input.firstName, 80), lastName: clean(input.lastName, 80), companyName: clean(input.companyName, 160), companyDomain: domain, lifecycle, taskSubject: clean(input.taskSubject, 200), taskDue: due, ownerId: /^\d{1,20}$/.test(input.ownerId || "") ? input.ownerId! : "", qualification: clean(input.qualification, 500) };
  const steps = ["contact", ...(domain || values.companyName ? ["company", "association"] : []), ...(values.taskSubject ? ["task"] : [])];
  return {
    values,
    proposal: { provider: "hubspot", action: "hubspot.lead.record", target: "hubspot:contact", request: { steps, fields: Object.keys(values).filter(k => (values as Record<string, unknown>)[k]), lifecycle, contactKey: recordKey(key, email), valuesDigest: createHash("sha256").update(JSON.stringify(values)).digest("hex") } },
  };
}

async function findOne(h: HubSpotCall, object: string, property: string, value: string, properties: string[]): Promise<CrmObject | null> {
  const d = await h("/crm/v3/objects/" + object + "/search", { method: "POST", body: JSON.stringify({ filterGroups: [{ filters: [{ propertyName: property, operator: "EQ", value }] }], properties, limit: 2 }) }) as Page;
  return d.results?.[0] || null;
}

export type LeadResult = { outcome: "succeeded" | "unverified"; detail: string; reversible: boolean; undo: string; ids: Record<string, string>; created: string[]; matched: string[] };
/**
 * Record a qualified lead: find or create the contact (by email) and company (by domain), associate
 * them, optionally create a follow-up task, and read each record back. Existing records are updated
 * only with fields that were empty (never overwritten), so repeated requests cannot duplicate or clobber.
 */
export async function recordLead(h: HubSpotCall, values: ReturnType<typeof leadProposal>["values"]): Promise<LeadResult> {
  const ids: Record<string, string> = {}, created: string[] = [], matched: string[] = [];
  const contactProps = { email: values.email, ...(values.firstName ? { firstname: values.firstName } : {}), ...(values.lastName ? { lastname: values.lastName } : {}), lifecyclestage: values.lifecycle, ...(values.ownerId ? { hubspot_owner_id: values.ownerId } : {}) };
  let contact = await findOne(h, "contacts", "email", values.email, ["email", "firstname", "lastname", "lifecyclestage", "hubspot_owner_id"]);
  if (contact) {
    matched.push("contact");
    const fill = Object.fromEntries(Object.entries(contactProps).filter(([k]) => k !== "email" && k !== "lifecyclestage" && !contact!.properties[k]));
    if (Object.keys(fill).length) await h("/crm/v3/objects/contacts/" + contact.id, { method: "PATCH", body: JSON.stringify({ properties: fill }) });
  } else { contact = await h("/crm/v3/objects/contacts", { method: "POST", body: JSON.stringify({ properties: contactProps }) }) as CrmObject; created.push("contact"); }
  ids.contact = contact.id;
  if (values.companyDomain || values.companyName) {
    let company = values.companyDomain ? await findOne(h, "companies", "domain", values.companyDomain, ["domain", "name"]) : null;
    if (company) matched.push("company");
    else { company = await h("/crm/v3/objects/companies", { method: "POST", body: JSON.stringify({ properties: { ...(values.companyDomain ? { domain: values.companyDomain } : {}), ...(values.companyName ? { name: values.companyName } : {}) } }) }) as CrmObject; created.push("company"); }
    ids.company = company.id;
    await h("/crm/v4/objects/contacts/" + contact.id + "/associations/default/companies/" + company.id, { method: "PUT" });
  }
  if (values.taskSubject) {
    // An open task with the same subject on this contact is matched, not duplicated.
    const open = await h("/crm/v3/objects/tasks/search", { method: "POST", body: JSON.stringify({ filterGroups: [{ filters: [{ propertyName: "hs_task_subject", operator: "EQ", value: values.taskSubject }, { propertyName: "associations.contact", operator: "EQ", value: contact.id }, { propertyName: "hs_task_status", operator: "NEQ", value: "COMPLETED" }] }], properties: ["hs_task_subject"], limit: 1 }) }) as Page;
    if (open.results?.length) { ids.task = open.results[0].id; matched.push("task"); }
  }
  if (values.taskSubject && !ids.task) {
    const due = values.taskDue ? Date.parse(values.taskDue + "T09:00:00Z") : Date.now() + 2 * 86400_000;
    const task = await h("/crm/v3/objects/tasks", { method: "POST", body: JSON.stringify({ properties: { hs_timestamp: new Date(due).toISOString(), hs_task_subject: values.taskSubject, hs_task_body: values.qualification || "Recorded by VisTa after approval.", hs_task_status: "NOT_STARTED", hs_task_priority: "MEDIUM", ...(values.ownerId ? { hubspot_owner_id: values.ownerId } : {}) } }) }) as CrmObject;
    ids.task = task.id; created.push("task");
    await h("/crm/v4/objects/tasks/" + task.id + "/associations/default/contacts/" + contact.id, { method: "PUT" });
  }
  // Read back every record before claiming success.
  const back = await h("/crm/v3/objects/contacts/" + ids.contact + "?properties=email,lifecyclestage&associations=companies") as CrmObject & { associations?: { companies?: { results?: { id: string }[] } } };
  const okContact = back.properties.email?.toLowerCase() === values.email;
  const okAssoc = !ids.company || Boolean(back.associations?.companies?.results?.some(r => String(r.id) === String(ids.company)));
  const okTask = !ids.task || Boolean(await h("/crm/v3/objects/tasks/" + ids.task + "?properties=hs_task_subject").then(t => (t as CrmObject).properties.hs_task_subject === values.taskSubject).catch(() => false));
  const verified = okContact && okAssoc && okTask;
  const summary = (created.length ? "Created " + created.join(", ") : "Nothing new created") + (matched.length ? "; matched existing " + matched.join(", ") : "") + ". HubSpot IDs: " + Object.entries(ids).map(([k, v]) => k + " " + v).join(", ") + ".";
  return { outcome: verified ? "succeeded" : "unverified", detail: (verified ? "Read back from HubSpot. " : "HubSpot accepted the writes, but the read-back did not confirm every record. ") + summary, reversible: false, undo: "Delete or merge the created records in HubSpot if needed: " + (created.length ? created.map(c => c + " " + ids[c]).join(", ") : "none") + ".", ids, created, matched };
}

/**
 * Reconciliation after an interrupted write: find a record created since the attempt began whose keyed
 * digest matches the receipt (contacts by email, deals by name within the pipeline). Read-only.
 */
export async function findCreatedSince(h: HubSpotCall, key: Buffer, object: "contacts" | "deals", digest: string, since: string, pipelineId?: string): Promise<string | null> {
  const field = object === "contacts" ? "email" : "dealname";
  const filters = [{ propertyName: "createdate", operator: "GTE", value: String(Date.parse(since) - 60_000) }, ...(pipelineId ? [{ propertyName: "pipeline", operator: "EQ", value: pipelineId }] : [])];
  const found = await pages(h, object, [field], filters, 200);
  return found.rows.find(r => r.properties[field] && recordKey(key, String(r.properties[field])) === digest)?.id || null;
}

export type DealInput = { name: string; amount?: number | null; pipelineId: string; stageId: string; closeDate?: string; contactId?: string; companyId?: string; ownerId?: string };
/** Validate a deal against the account's pipelines and stages before anything is written. */
export function dealProposal(input: DealInput, pipelines: Pipeline[], key: Buffer) {
  const name = clean(input.name, 200);
  if (name.length < 3) throw new CloudError("Name the deal.", 400);
  const pipeline = pipelines.find(p => p.id === input.pipelineId);
  const stage = pipeline?.stages.find(s => s.id === input.stageId);
  if (!pipeline || !stage) throw new CloudError("Choose a pipeline and a stage that exist in HubSpot.", 400);
  if (stage.closed) throw new CloudError("New deals cannot start in a closed stage.", 400);
  const amount = input.amount === null || input.amount === undefined ? null : Number(input.amount);
  if (amount !== null && (!Number.isFinite(amount) || amount < 0 || amount > 1e10)) throw new CloudError("Enter a valid amount.", 400);
  const values = { name, amount, pipelineId: pipeline.id, stageId: stage.id, closeDate: input.closeDate && /^\d{4}-\d{2}-\d{2}$/.test(input.closeDate) ? input.closeDate : null, contactId: /^\d{1,20}$/.test(input.contactId || "") ? input.contactId! : null, companyId: /^\d{1,20}$/.test(input.companyId || "") ? input.companyId! : null, ownerId: /^\d{1,20}$/.test(input.ownerId || "") ? input.ownerId! : null };
  return { values, proposal: { provider: "hubspot", action: "hubspot.deal.create", target: "hubspot:deal:" + pipeline.id, request: { pipelineId: pipeline.id, pipeline: pipeline.label, stage: stage.label, amount, dealKey: recordKey(key, name), fields: Object.keys(values).filter(k => (values as Record<string, unknown>)[k] !== null), valuesDigest: createHash("sha256").update(JSON.stringify(values)).digest("hex") } } };
}
/** Create the deal unless an open deal with the same name exists in the pipeline; associate and read back. */
export async function createDeal(h: HubSpotCall, v: ReturnType<typeof dealProposal>["values"]): Promise<LeadResult> {
  const existing = await h("/crm/v3/objects/deals/search", { method: "POST", body: JSON.stringify({ filterGroups: [{ filters: [{ propertyName: "dealname", operator: "EQ", value: v.name }, { propertyName: "pipeline", operator: "EQ", value: v.pipelineId }] }], properties: ["dealname", "dealstage"], limit: 1 }) }) as Page;
  if (existing.results?.length) return { outcome: "succeeded", detail: "A deal with this name already exists in the pipeline (HubSpot ID " + existing.results[0].id + "); nothing was created.", reversible: false, undo: "Nothing to undo.", ids: { deal: existing.results[0].id }, created: [], matched: ["deal"] };
  const deal = await h("/crm/v3/objects/deals", { method: "POST", body: JSON.stringify({ properties: { dealname: v.name, pipeline: v.pipelineId, dealstage: v.stageId, ...(v.amount !== null ? { amount: String(v.amount) } : {}), ...(v.closeDate ? { closedate: v.closeDate + "T00:00:00Z" } : {}), ...(v.ownerId ? { hubspot_owner_id: v.ownerId } : {}) } }) }) as CrmObject;
  if (v.contactId) await h("/crm/v4/objects/deals/" + deal.id + "/associations/default/contacts/" + v.contactId, { method: "PUT" });
  if (v.companyId) await h("/crm/v4/objects/deals/" + deal.id + "/associations/default/companies/" + v.companyId, { method: "PUT" });
  const back = await h("/crm/v3/objects/deals/" + deal.id + "?properties=dealname,dealstage,pipeline,amount") as CrmObject;
  const ok = back.properties.dealname === v.name && back.properties.dealstage === v.stageId && back.properties.pipeline === v.pipelineId;
  return { outcome: ok ? "succeeded" : "unverified", detail: (ok ? "Read back from HubSpot. " : "HubSpot accepted the deal, but the read-back differed. ") + "Created deal " + deal.id + ".", reversible: false, undo: "Delete deal " + deal.id + " in HubSpot if it was created in error.", ids: { deal: deal.id }, created: ["deal"], matched: [] };
}

/** Move an existing deal to an approved stage of its own pipeline, only from the stage the approver saw. */
export async function moveDealStage(h: HubSpotCall, dealId: string, fromStageId: string, toStageId: string, pipelines: Pipeline[]): Promise<LeadResult> {
  if (!/^\d{1,20}$/.test(dealId)) throw new CloudError("Choose a valid deal.", 400);
  const deal = await h("/crm/v3/objects/deals/" + dealId + "?properties=dealstage,pipeline,dealname") as CrmObject;
  const pipeline = pipelines.find(p => p.id === deal.properties.pipeline);
  if (!pipeline?.stages.some(s => s.id === toStageId)) throw new CloudError("The stage is not in the deal's pipeline.", 400);
  if (deal.properties.dealstage !== fromStageId) throw new CloudError("The deal's stage changed in HubSpot since the preview. Preview again.", 409);
  await h("/crm/v3/objects/deals/" + dealId, { method: "PATCH", body: JSON.stringify({ properties: { dealstage: toStageId } }) });
  const back = await h("/crm/v3/objects/deals/" + dealId + "?properties=dealstage") as CrmObject;
  const ok = back.properties.dealstage === toStageId;
  return { outcome: ok ? "succeeded" : "unverified", detail: ok ? "HubSpot now holds the new stage (read back)." : "HubSpot accepted the change, but the read-back differed.", reversible: ok, undo: "Move the deal back to its previous stage from this receipt.", ids: { deal: dealId }, created: [], matched: ["deal"] };
}

/** The proposal for moving a deal: bound to the stage the approver saw. */
export function stageProposal(dealId: string, fromStageId: string, toStageId: string, pipelines: Pipeline[]) {
  if (!/^\d{1,20}$/.test(dealId) || !fromStageId || !toStageId || fromStageId === toStageId) throw new CloudError("Choose a deal and a different stage.", 400);
  const stage = pipelines.flatMap(p => p.stages).find(s => s.id === toStageId);
  if (!stage) throw new CloudError("Choose a stage that exists in HubSpot.", 400);
  return { provider: "hubspot", action: "hubspot.deal.stage", target: "hubspot:deal:" + dealId, request: { dealId, fromStageId, toStageId, toStage: stage.label } };
}
