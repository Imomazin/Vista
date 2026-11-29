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
export type ChangeField = "title" | "excerpt" | "alt_text";
export type WpKind = "page" | "post" | "media";
export type WpTarget = { kind: WpKind; id: number; link: string; field: ChangeField; current: string };

const collection: Record<WpKind, string> = { page: "pages", post: "posts", media: "media" };
export const fieldLabels: Record<ChangeField, string> = { title: "Title", excerpt: "Excerpt", alt_text: "Image alternative text" };
const limits: Record<ChangeField, number> = { title: 200, excerpt: 600, alt_text: 250 };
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
type WpObject = { id?: number; link?: string; status?: string; source_url?: string; title?: { raw?: string }; excerpt?: { raw?: string }; alt_text?: string; media_details?: { sizes?: Record<string, { source_url?: string }> } };
const currentOf = (o: WpObject, field: ChangeField): string | null => field === "title" ? (o.title?.raw ?? null) : field === "excerpt" ? (o.excerpt?.raw ?? null) : (typeof o.alt_text === "string" ? o.alt_text : null);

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
    const current = currentOf(item, field);
    if (current === null) throw new CloudError("This " + kind + " has no " + fieldLabels[field].toLowerCase() + " in WordPress.", 400);
    return { kind, id: item.id, link: item.link || url, field, current };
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
export async function applyChange(c: WpCredentials, target: Pick<WpTarget, "kind" | "id" | "field">, value: string, expected: string, t: WpTransport = pinnedTransport): Promise<{ before: string; after: string; verified: boolean; link: string }> {
  if (!(target.kind in collection) || !Number.isInteger(target.id) || target.id <= 0) throw new CloudError("This item cannot be changed.", 400);
  const path = "/wp/v2/" + collection[target.kind] + "/" + target.id;
  const now = await wp(c, t, "GET", path + "?context=edit") as WpObject;
  const before = currentOf(now, target.field);
  if (before === null) throw new CloudError("This item has no " + fieldLabels[target.field].toLowerCase() + ".", 400);
  if (before !== expected) throw new CloudError("The " + fieldLabels[target.field].toLowerCase() + " changed in WordPress since the preview. Preview again before approving.", 409);
  await wp(c, t, "POST", path, { [target.field]: value });
  const after = await wp(c, t, "GET", path + "?context=edit") as WpObject;
  return { before, after: value, verified: currentOf(after, target.field) === value, link: now.link || now.source_url || "" };
}

/** The field's current value on a known item (for reconciliation after an interrupted change). */
export async function currentValue(c: WpCredentials, kind: WpKind, id: number, field: ChangeField, t: WpTransport = pinnedTransport): Promise<string | null> {
  if (!(kind in collection) || !Number.isInteger(id) || id <= 0) throw new CloudError("This item cannot be checked.", 400);
  return currentOf(await wp(c, t, "GET", "/wp/v2/" + collection[kind] + "/" + id + "?context=edit") as WpObject, field);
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
