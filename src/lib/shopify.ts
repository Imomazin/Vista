/**
 * Shopify for each organisation (mandate §4, class C): OAuth (authorization code grant, offline token)
 * with a sealed state cookie and HMAC-verified callback; the token is sealed at rest. Changes are SEO
 * titles and meta descriptions of products and collections only, through the Admin GraphQL API: each is
 * previewed, approved, applied only if the store still holds the previewed value, read back, receipted
 * by the server as a durable attempt, and revertible. Nothing else in the store is changed.
 *
 * Contract: authorise at https://{shop}/admin/oauth/authorize (client_id, scope, redirect_uri, state);
 * verify the callback's hmac (HMAC-SHA256 of the sorted query without hmac, hex, client secret) and
 * shop; exchange at POST https://{shop}/admin/oauth/access_token; GraphQL at
 * https://{shop}/admin/api/{version}/graphql.json with X-Shopify-Access-Token; revoke with
 * DELETE https://{shop}/admin/api_permissions/current.json. New admin-created custom apps cannot be made
 * after 1 January 2026, so the owner registers an app in the Shopify Dev Dashboard.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { CloudError } from "./cloud";
import { seal, unseal } from "./connections";

export const shopifyCookie = "__Host-vista-shopify";
export const shopifyScopes = ["read_products", "write_products"] as const;
export type ShopifyConfig = { clientId: string; clientSecret: string; key: Buffer; redirectUri: string; version: string };
export function shopifyConfig(env: Record<string, string | undefined> = process.env): ShopifyConfig | null {
  const clientId = env.SHOPIFY_CLIENT_ID, clientSecret = env.SHOPIFY_CLIENT_SECRET, rawKey = env.VISTA_TOKEN_ENCRYPTION_KEY;
  if (!clientId || !clientSecret || !rawKey) return null;
  const key = Buffer.from(rawKey, "base64");
  if (key.length !== 32) throw new CloudError("VISTA_TOKEN_ENCRYPTION_KEY must be 32 bytes, base64-encoded.", 503);
  const origin = new URL(env.VISTA_PUBLIC_ORIGIN || "https://vista.ambidexters.com").origin;
  return { clientId, clientSecret, key, redirectUri: origin + "/api/connections/shopify/callback", version: /^\d{4}-(01|04|07|10)$/.test(env.SHOPIFY_API_VERSION || "") ? env.SHOPIFY_API_VERSION! : "2026-10" };
}

/** The store's myshopify.com domain, from what a person types ("store", "store.myshopify.com", an admin URL). */
export function shopDomain(input: unknown): string {
  let s = String(input || "").trim().toLowerCase();
  s = s.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (/^[a-z0-9][a-z0-9-]{0,60}$/.test(s)) s += ".myshopify.com";
  if (!/^[a-z0-9][a-z0-9-]{0,60}\.myshopify\.com$/.test(s)) throw new CloudError("Enter the store's myshopify.com address, for example your-store.myshopify.com.", 400);
  return s;
}

type Pending = { state: string; shop: string; organisationId: string; userId: string; expires: number };
export function beginShopifyAuth(cfg: ShopifyConfig, shop: string, organisationId: string, userId: string, now = Date.now()) {
  const state = randomBytes(24).toString("base64url");
  const url = new URL("https://" + shopDomain(shop) + "/admin/oauth/authorize");
  url.search = new URLSearchParams({ client_id: cfg.clientId, scope: shopifyScopes.join(","), redirect_uri: cfg.redirectUri, state }).toString();
  const pending: Pending = { state, shop: shopDomain(shop), organisationId, userId, expires: now + 10 * 60_000 };
  return { url: url.href, cookie: seal(JSON.stringify(pending), cfg.key, "shopify-pending") };
}
export const readShopifyPending = (cookie: string, cfg: ShopifyConfig) => JSON.parse(unseal(cookie, cfg.key, "shopify-pending")) as Pending;

/** Shopify signs the callback query: HMAC-SHA256 (hex) of the other parameters, sorted and joined with &. */
export function verifyShopifyHmac(params: URLSearchParams, secret: string): boolean {
  const given = params.get("hmac") || "";
  const message = [...params.entries()].filter(([k]) => k !== "hmac" && k !== "signature").sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => k + "=" + v).join("&");
  const expected = createHmac("sha256", secret).update(message).digest("hex");
  const a = Buffer.from(given, "utf8"), b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}
/** Exchange the authorization code for an offline access token, and check the granted scopes. */
export async function exchangeShopifyCode(cfg: ShopifyConfig, shop: string, code: string, fetcher: typeof fetch = fetch) {
  const r = await fetcher("https://" + shopDomain(shop) + "/admin/oauth/access_token", { method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(12000), headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ client_id: cfg.clientId, client_secret: cfg.clientSecret, code }) });
  const d = await r.json().catch(() => null) as { access_token?: string; scope?: string } | null;
  if (!r.ok || !d?.access_token) throw new CloudError("Shopify did not issue an access token.", 502);
  const scopes = String(d.scope || "").split(",").map(s => s.trim()).filter(Boolean);
  if (!scopes.includes("write_products")) throw new CloudError("Shopify did not grant product write access.", 400);
  return { token: d.access_token, scopes };
}

export type ShopifyCall = (query: string, variables?: Record<string, unknown>) => Promise<Record<string, unknown>>;
export function shopifyCaller(shop: string, token: string, version: string, fetcher: typeof fetch = fetch): ShopifyCall {
  const url = "https://" + shopDomain(shop) + "/admin/api/" + version + "/graphql.json";
  return async (query, variables = {}) => {
    const r = await fetcher(url, { method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15000), headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token }, body: JSON.stringify({ query, variables }) });
    const d = await r.json().catch(() => null) as { data?: Record<string, unknown>; errors?: { message?: string; extensions?: { code?: string } }[] | string } | null;
    if (r.status === 401 || r.status === 403) throw new CloudError("Shopify refused the connection; reconnect the store.", 403);
    const errors = Array.isArray(d?.errors) ? d.errors : d?.errors ? [{ message: String(d.errors) }] : [];
    if (r.status === 429 || errors.some(e => e.extensions?.code === "THROTTLED")) throw new CloudError("Shopify is rate limiting requests; try again in a minute.", 429);
    if (!r.ok || errors.length || !d?.data) throw new CloudError("Shopify: " + (errors[0]?.message || "HTTP " + r.status).slice(0, 200), 502);
    return d.data;
  };
}

export type ShopifyField = "seo_title" | "seo_description";
export type ShopifyKind = "product" | "collection";
export const shopifyFieldLabels: Record<ShopifyField, string> = { seo_title: "SEO title", seo_description: "Meta description" };
const limits: Record<ShopifyField, number> = { seo_title: 70, seo_description: 320 };
/** New values are plain text within Shopify's SEO limits. */
export function shopifyValue(field: ShopifyField, raw: unknown): string {
  const v = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (!v) throw new CloudError("Enter the new " + shopifyFieldLabels[field].toLowerCase() + ".", 400);
  if (/[<>]/.test(v)) throw new CloudError("Use plain text without HTML.", 400);
  if (v.length > limits[field]) throw new CloudError("The " + shopifyFieldLabels[field].toLowerCase() + " can be at most " + limits[field] + " characters.", 400);
  return v;
}

const SEO = "id handle title seo { title description }";
type Node = { id: string; handle: string; title: string; seo: { title: string | null; description: string | null } };
export type ShopifyTarget = { kind: ShopifyKind; id: string; handle: string; link: string; field: ShopifyField; current: string; other: string; defaultTitle: string };
/** Resolve a storefront URL (/products/x, /collections/x, /collections/y/products/x) on the connected store to the item and its current value. */
export async function resolveShopifyTarget(call: ShopifyCall, url: string, field: ShopifyField): Promise<ShopifyTarget> {
  let u: URL; try { u = new URL(url); } catch { throw new CloudError("Enter the full address of a product or collection page.", 400); }
  const shop = await call("{ shop { myshopifyDomain primaryDomain { host } } }") as { shop: { myshopifyDomain: string; primaryDomain: { host: string } } };
  const hosts = new Set([shop.shop.myshopifyDomain, shop.shop.primaryDomain.host].map(h => h.replace(/^www\./, "").toLowerCase()));
  if (!hosts.has(u.hostname.replace(/^www\./, "").toLowerCase())) throw new CloudError("That address is not on the connected Shopify store (" + shop.shop.primaryDomain.host + ").", 400);
  const m = /\/(products|collections)\/([a-z0-9][a-z0-9-]{0,254})\/?$/i.exec(u.pathname);
  if (!m) throw new CloudError("Only product and collection pages can be changed.", 400);
  const kind: ShopifyKind = m[1].toLowerCase() === "products" ? "product" : "collection", handle = m[2].toLowerCase();
  const data = await call("query($q: String!) { " + kind + "s(first: 1, query: $q) { nodes { " + SEO + " } } }", { q: "handle:'" + handle + "'" }) as Record<string, { nodes: Node[] }>;
  const node = data[kind + "s"]?.nodes?.[0];
  if (!node || node.handle !== handle) throw new CloudError("No " + kind + " with that address exists in the store.", 404);
  const value = (f: ShopifyField) => (f === "seo_title" ? node.seo.title : node.seo.description) || "";
  return { kind, id: node.id, handle, link: "https://" + shop.shop.primaryDomain.host + "/" + kind + "s/" + handle, field, current: value(field), other: value(field === "seo_title" ? "seo_description" : "seo_title"), defaultTitle: node.title };
}
/** The live value of a field (for stale checks, read-back and reconciliation). */
export async function shopifyCurrent(call: ShopifyCall, id: string, field: ShopifyField): Promise<{ value: string; other: string }> {
  if (!/^gid:\/\/shopify\/(Product|Collection)\/\d{1,20}$/.test(id)) throw new CloudError("This item cannot be changed.", 400);
  const d = await call("query($id: ID!) { node(id: $id) { ... on Product { seo { title description } } ... on Collection { seo { title description } } } }", { id }) as { node: { seo: { title: string | null; description: string | null } } | null };
  if (!d.node) throw new CloudError("The item no longer exists in the store.", 404);
  return { value: (field === "seo_title" ? d.node.seo.title : d.node.seo.description) || "", other: (field === "seo_title" ? d.node.seo.description : d.node.seo.title) || "" };
}
/** Apply a change only if the store still holds the previewed value; the other SEO field is sent unchanged. Read back to verify. */
export async function applyShopifyChange(call: ShopifyCall, target: { kind: ShopifyKind; id: string; field: ShopifyField }, after: string, expectedBefore: string) {
  const now = await shopifyCurrent(call, target.id, target.field);
  if (now.value !== expectedBefore) throw new CloudError("The " + shopifyFieldLabels[target.field].toLowerCase() + " changed in Shopify since the preview; preview again.", 409);
  const seo = target.field === "seo_title" ? { title: after, description: now.other } : { title: now.other, description: after };
  const result = target.kind === "product"
    ? await call("mutation($product: ProductUpdateInput!) { productUpdate(product: $product) { product { id } userErrors { field message } } }", { product: { id: target.id, seo } }) as { productUpdate: { userErrors: { message: string }[] } }
    : await call("mutation($input: CollectionInput!) { collectionUpdate(input: $input) { collection { id } userErrors { field message } } }", { input: { id: target.id, seo } }) as { collectionUpdate: { userErrors: { message: string }[] } };
  const errors = ("productUpdate" in result ? result.productUpdate : result.collectionUpdate).userErrors;
  if (errors.length) throw new CloudError("Shopify refused the change: " + errors.map(e => e.message).join("; ").slice(0, 200), 400);
  const back = await shopifyCurrent(call, target.id, target.field);
  return { before: expectedBefore, after, verified: back.value === after && back.other === now.other };
}
export const shopifyReceiptAction = (kind: ShopifyKind, field: ShopifyField) => "shopify." + kind + "." + (field === "seo_title" ? "seo-title" : "meta-description");
/** Disconnecting revokes VisTa's access token at the store (uninstalling the app's grant). */
export async function revokeShopify(shop: string, token: string, fetcher: typeof fetch = fetch): Promise<boolean> {
  try { const r = await fetcher("https://" + shopDomain(shop) + "/admin/api_permissions/current.json", { method: "DELETE", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10000), headers: { "X-Shopify-Access-Token": token } }); return r.ok; } catch { return false; }
}
