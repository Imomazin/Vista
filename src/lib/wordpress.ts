/**
 * WordPress change flow (R1): approved, verified and reversible edits to an organisation's own
 * WordPress site through the WordPress REST API, authenticated with an Application Password
 * (WordPress 5.6+) for a dedicated least-privilege user. Administrator accounts are refused.
 *
 * Every change is previewed first (the current value is read and shown), applied only after an
 * explicit approval and only if the value is still the previewed one, read back to verify, and recorded
 * as an action receipt with the previous value so it can be reverted. Supported fields: page and post
 * titles, post excerpts and image alternative text. Requests go only to the public address the site
 * resolves to, over HTTPS, without following redirects.
 */
import https from "node:https";
import http from "node:http";
import { CloudError } from "./cloud";
import { crawlerUserAgent, FetchFailure, resolvePublic, testOrigins, validatePublicUrl } from "./intel/http";

export type WpCredentials = { site: string; username: string; password: string };
export type WpResponse = { status: number; json: unknown };
export type WpTransport = (method: "GET" | "POST" | "DELETE", url: string, body: unknown, auth: string) => Promise<WpResponse>;
export type ChangeField = "title" | "excerpt" | "alt_text" | "meta_description" | "seo_title";
export type WpKind = "page" | "post" | "media";
export type WpTarget = { kind: WpKind; id: number; link: string; field: ChangeField; current: string; metaKey?: string };

const collection: Record<WpKind, string> = { page: "pages", post: "posts", media: "media" };
export const fieldLabels: Record<ChangeField, string> = { title: "Title", excerpt: "Excerpt", alt_text: "Image alternative text", meta_description: "Meta description", seo_title: "SEO title" };
const limits: Record<ChangeField, number> = { title: 200, excerpt: 600, alt_text: 250, meta_description: 320, seo_title: 200 };
/**
 * SEO plugin fields VisTa may change: only when the site exposes the plugin's post meta through the core
 * WordPress REST API (registered with show_in_rest), so the Editor's own permissions apply and the value
 * can be read back. VisTa never calls plugin-private endpoints.
 */
export const seoMetaKeys: Record<"meta_description" | "seo_title", { key: string; plugin: string }[]> = {
  meta_description: [{ key: "_yoast_wpseo_metadesc", plugin: "Yoast SEO" }, { key: "rank_math_description", plugin: "Rank Math" }, { key: "_seopress_titles_desc", plugin: "SEOPress" }, { key: "_genesis_description", plugin: "The SEO Framework" }],
  seo_title: [{ key: "_yoast_wpseo_title", plugin: "Yoast SEO" }, { key: "rank_math_title", plugin: "Rank Math" }, { key: "_seopress_titles_title", plugin: "SEOPress" }, { key: "_genesis_title", plugin: "The SEO Framework" }],
};
const pluginNamespaces: Record<string, string> = { "yoast/v1": "Yoast SEO", "rankmath/v1": "Rank Math", "aioseo/v1": "All in One SEO", "seopress/v1": "SEOPress", "tsf/v1": "The SEO Framework" };
const MAX_RESPONSE = 2 * 1024 * 1024;

/** The site address: public, HTTPS (except local test origins), no credentials, query or fragment; a subdirectory install keeps its path. */
export function wordpressSite(input: unknown): string {
  if (typeof input !== "string" || !input.trim()) throw new CloudError("Enter the WordPress site address.", 400);
  let url: URL;
  try { url = validatePublicUrl(input.trim()); } catch (e) { throw new CloudError(e instanceof Error ? e.message : "The site address is not valid.", 400); }
  if (url.protocol !== "https:" && !testOrigins().has(url.origin)) throw new CloudError("The WordPress site must use HTTPS: Application Passwords are sent with every request.", 400);
  if (url.search) throw new CloudError("Enter the site address without a query string.", 400);
  return url.origin + url.pathname.replace(/\/+$/, "");
}

/** HTTPS request pinned to the address the hostname resolved to (checked to be public); redirects are refused. */
export const pinnedTransport: WpTransport = async (method, raw, body, auth) => {
  const url = validatePublicUrl(raw);
  if (url.protocol !== "https:" && !testOrigins().has(url.origin)) throw new CloudError("WordPress requests are sent over HTTPS only.", 400);
  let ip: string | null;
  try { ip = await resolvePublic(url, 4000); } catch (e) { throw new CloudError(e instanceof FetchFailure ? e.message : "The WordPress site could not be reached.", 502); }
  const payload = body === null || body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise<WpResponse>((resolve, reject) => {
    const client = url.protocol === "http:" ? http : https;
    const req = client.request(url, {
      method, timeout: 15000, maxHeaderSize: 32768,
      headers: { "User-Agent": crawlerUserAgent, Accept: "application/json", Authorization: auth, ...(payload ? { "Content-Type": "application/json", "Content-Length": String(payload.length) } : {}) },
      lookup: ip ? (_h, o, cb) => { const deliver = cb as unknown as (...a: unknown[]) => void; if (typeof o === "object" && o.all) deliver(null, [{ address: ip, family: 4 }]); else deliver(null, ip, 4); } : undefined,
    }, res => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400) { res.destroy(); reject(new CloudError("WordPress redirected the request. Use the site's canonical HTTPS address.", 400)); return; }
      const chunks: Buffer[] = []; let size = 0;
      res.on("data", (c: Buffer) => { size += c.length; if (size > MAX_RESPONSE) { res.destroy(); reject(new CloudError("WordPress returned an unexpectedly large response.", 502)); } else chunks.push(c); });
      res.on("end", () => { let json: unknown = null; try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { json = null; } resolve({ status, json }); });
      res.on("error", () => reject(new CloudError("The WordPress response was interrupted.", 502)));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", () => reject(new CloudError("The WordPress site could not be reached.", 502)));
    if (payload) req.write(payload);
    req.end();
  });
};

const basic = (c: WpCredentials) => "Basic " + Buffer.from(c.username + ":" + c.password.replace(/\s+/g, "")).toString("base64");
async function wp(c: WpCredentials, t: WpTransport, method: "GET" | "POST" | "DELETE", path: string, body: unknown = null): Promise<unknown> {
  const r = await t(method, c.site + "/wp-json" + path, body, basic(c));
  if (r.status >= 200 && r.status < 300) return r.json;
  const code = (r.json as { code?: string } | null)?.code || "";
  if (r.status === 401 || code === "rest_not_logged_in" || code === "invalid_username" || code === "incorrect_password") throw new CloudError("WordPress did not accept the username and Application Password.", 401);
  if (r.status === 403) throw new CloudError("The WordPress user is not allowed to do this" + (code ? " (" + code + ")" : "") + ".", 403);
  if (r.status === 404) throw new CloudError("WordPress could not find this item or the REST API is unavailable at this address.", 404);
  throw new CloudError("WordPress returned HTTP " + r.status + (code ? " (" + code + ")" : "") + ".", 502);
}

const required = ["edit_posts", "edit_pages", "edit_others_posts", "edit_others_pages", "edit_published_posts", "edit_published_pages", "upload_files"];
/** Check the credentials and the account's role: an Editor-level account is required, an administrator is refused. */
export async function verifyWordPress(c: WpCredentials, t: WpTransport = pinnedTransport): Promise<{ account: string; roles: string[]; capabilities: string[] }> {
  const me = await wp(c, t, "GET", "/wp/v2/users/me?context=edit") as { slug?: string; username?: string; roles?: string[]; capabilities?: Record<string, boolean> } | null;
  const roles = Array.isArray(me?.roles) ? me!.roles.map(String) : [];
  const caps = Object.entries(me?.capabilities || {}).filter(([, v]) => v === true).map(([k]) => k);
  if (roles.includes("administrator") || caps.includes("manage_options")) throw new CloudError("Use a dedicated Editor account for VisTa, not an administrator: VisTa needs only content editing rights.", 403);
  const missing = required.filter(k => !caps.includes(k));
  if (missing.length) throw new CloudError("The WordPress account lacks editing rights (" + missing.join(", ") + "). Give it the Editor role.", 403);
  return { account: (me?.username || me?.slug || c.username) + " @ " + new URL(c.site).host, roles, capabilities: required };
}

const norm = (u: string) => { try { const x = new URL(u); return (x.origin + x.pathname).replace(/\/+$/, "").toLowerCase(); } catch { return u.toLowerCase(); } };
type WpObject = { id?: number; link?: string; status?: string; source_url?: string; title?: { raw?: string }; excerpt?: { raw?: string }; alt_text?: string; meta?: Record<string, unknown>; media_details?: { sizes?: Record<string, { source_url?: string }> } };
const metaKeyOf = (o: WpObject, field: ChangeField) => field === "meta_description" || field === "seo_title" ? seoMetaKeys[field].find(k => o.meta && typeof o.meta[k.key] === "string")?.key : undefined;
const currentOf = (o: WpObject, field: ChangeField, metaKey?: string): string | null => {
  if (field === "meta_description" || field === "seo_title") { const k = metaKey || metaKeyOf(o, field); return k && typeof o.meta?.[k] === "string" ? String(o.meta[k]) : null; }
  return field === "title" ? (o.title?.raw ?? null) : field === "excerpt" ? (o.excerpt?.raw ?? null) : (typeof o.alt_text === "string" ? o.alt_text : null);
};

/** Which SEO plugins the site runs and whether their description and title fields are writable through the REST API. */
export async function seoCompatibility(c: WpCredentials, t: WpTransport = pinnedTransport) {
  const index = await wp(c, t, "GET", "/") as { namespaces?: string[] } | null;
  const plugins = [...new Set((index?.namespaces || []).map(n => pluginNamespaces[n]).filter(Boolean))];
  const sample = ([] as WpObject[]).concat(await wp(c, t, "GET", "/wp/v2/pages?context=edit&per_page=1") as WpObject[], await wp(c, t, "GET", "/wp/v2/posts?context=edit&per_page=1") as WpObject[]).find(Boolean);
  const field = (f: "meta_description" | "seo_title") => {
    const key = sample ? metaKeyOf(sample, f) : undefined;
    if (key) return { writable: true, key, plugin: seoMetaKeys[f].find(k => k.key === key)!.plugin, reason: "Exposed through the WordPress REST API; VisTa changes it with the Editor's permissions and reads it back." };
    return { writable: false, key: null, plugin: plugins[0] || null, reason: plugins.length ? plugins.join(", ") + " keeps this field outside the WordPress REST API on this site, so VisTa cannot change it safely. Change it in the plugin's panel, or have the site register the field for the REST API (show_in_rest)." : "No SEO plugin field is exposed. The theme may build this from the title, the excerpt or the content." };
  };
  return { plugins, metaDescription: field("meta_description"), seoTitle: field("seo_title"), sampled: Boolean(sample) };
}

/** Find the published page, post or image a URL refers to on the connected site. */
export async function resolveTarget(c: WpCredentials, url: string, field: ChangeField, t: WpTransport = pinnedTransport): Promise<WpTarget> {
  if (!(field in limits)) throw new CloudError("Choose a supported field.", 400);
  let u: URL;
  try { u = new URL(url); } catch { throw new CloudError("Enter the full address of the page or image.", 400); }
  const site = new URL(c.site);
  if (u.origin !== site.origin || !(u.pathname + "/").startsWith(site.pathname.replace(/\/+$/, "") + "/")) throw new CloudError("The address is not on the connected WordPress site.", 400);
  if (field === "alt_text") {
    const file = decodeURIComponent(u.pathname.split("/").pop() || "").replace(/-\d+x\d+(?=\.\w+$)/, "").replace(/\.\w+$/, "");
    if (!file) throw new CloudError("Enter the image file address.", 400);
    const found = await wp(c, t, "GET", "/wp/v2/media?context=edit&per_page=20&search=" + encodeURIComponent(file)) as WpObject[];
    const match = (found || []).find(m => norm(m.source_url || "") === norm(url) || Object.values(m.media_details?.sizes || {}).some(s => norm(s.source_url || "") === norm(url)));
    if (!match?.id) throw new CloudError("No image in the WordPress media library has this address.", 404);
    return { kind: "media", id: match.id, link: match.source_url || url, field, current: currentOf(match, field) ?? "" };
  }
  const slug = decodeURIComponent(u.pathname.slice(site.pathname.replace(/\/+$/, "").length).split("/").filter(Boolean).pop() || "");
  if (!slug) throw new CloudError("The home page is set in WordPress settings; choose another page.", 400);
  for (const kind of ["page", "post"] as const) {
    const items = await wp(c, t, "GET", "/wp/v2/" + collection[kind] + "?context=edit&status=publish&slug=" + encodeURIComponent(slug)) as WpObject[];
    const item = (items || []).find(i => norm(i.link || "") === norm(url));
    if (!item?.id) continue;
    const metaKey = metaKeyOf(item, field);
    const current = currentOf(item, field, metaKey);
    if (current === null) throw new CloudError(field === "meta_description" || field === "seo_title" ? "The " + fieldLabels[field].toLowerCase() + " is not writable through the WordPress REST API on this site (check SEO plugin compatibility)." : "This " + kind + " has no " + fieldLabels[field].toLowerCase() + " in WordPress.", 400);
    return { kind, id: item.id, link: item.link || url, field, current, ...(metaKey ? { metaKey } : {}) };
  }
  throw new CloudError("No published page or post on the connected site has this address.", 404);
}

/** Plain text within the field's limit; markup and control characters are refused. */
export function changeValue(field: ChangeField, value: unknown): string {
  const v = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!v) throw new CloudError("Enter the new " + fieldLabels[field].toLowerCase() + ".", 400);
  if (v.length > limits[field]) throw new CloudError(fieldLabels[field] + " must be at most " + limits[field] + " characters.", 400);
  if (/[<>]|[\u0000-\u001f\u007f]/.test(v)) throw new CloudError("Use plain text without markup.", 400);
  return v;
}

/**
 * Apply one approved change: only if the value is still `expected` (what the approver saw), then read
 * back. Returns the previous and new value and whether WordPress now holds the new value.
 */
export async function applyChange(c: WpCredentials, target: Pick<WpTarget, "kind" | "id" | "field" | "metaKey">, value: string, expected: string, t: WpTransport = pinnedTransport): Promise<{ before: string; after: string; verified: boolean; link: string }> {
  if (!(target.kind in collection) || !Number.isInteger(target.id) || target.id <= 0) throw new CloudError("This item cannot be changed.", 400);
  const path = "/wp/v2/" + collection[target.kind] + "/" + target.id;
  const now = await wp(c, t, "GET", path + "?context=edit") as WpObject;
  const meta = target.field === "meta_description" || target.field === "seo_title";
  if (meta && !(target.metaKey && seoMetaKeys[target.field as "meta_description" | "seo_title"].some(k => k.key === target.metaKey))) throw new CloudError("This SEO field is not writable through the WordPress REST API.", 400);
  const before = currentOf(now, target.field, target.metaKey);
  if (before === null) throw new CloudError("This item has no " + fieldLabels[target.field].toLowerCase() + ".", 400);
  if (before !== expected) throw new CloudError("The " + fieldLabels[target.field].toLowerCase() + " changed in WordPress since the preview. Preview again before approving.", 409);
  await wp(c, t, "POST", path, meta ? { meta: { [target.metaKey!]: value } } : { [target.field]: value });
  const after = await wp(c, t, "GET", path + "?context=edit") as WpObject;
  return { before, after: value, verified: currentOf(after, target.field, target.metaKey) === value, link: now.link || now.source_url || "" };
}

/** The field's current value on a known item (for reconciliation after an interrupted change). */
export async function currentValue(c: WpCredentials, kind: WpKind, id: number, field: ChangeField, t: WpTransport = pinnedTransport, metaKey?: string): Promise<string | null> {
  if (!(kind in collection) || !Number.isInteger(id) || id <= 0) throw new CloudError("This item cannot be checked.", 400);
  return currentOf(await wp(c, t, "GET", "/wp/v2/" + collection[kind] + "/" + id + "?context=edit") as WpObject, field, metaKey);
}

/** Revoke the Application Password in use (WordPress 5.6+ introspection), so disconnecting also cuts access at the site. */
export async function revokeWordPress(c: WpCredentials, t: WpTransport = pinnedTransport): Promise<boolean> {
  try {
    const me = await wp(c, t, "GET", "/wp/v2/users/me/application-passwords/introspect") as { uuid?: string } | null;
    if (!me?.uuid) return false;
    await wp(c, t, "DELETE", "/wp/v2/users/me/application-passwords/" + encodeURIComponent(me.uuid));
    return true;
  } catch { return false; }
}

export const receiptAction = (kind: WpKind, field: ChangeField) => "wordpress." + kind + "." + field.replace("_", "-");
