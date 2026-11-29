import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { applyShopifyChange, beginShopifyAuth, exchangeShopifyCode, readShopifyPending, resolveShopifyTarget, revokeShopify, shopDomain, shopifyCaller, shopifyConfig, shopifyReceiptAction, shopifyValue, verifyShopifyHmac } from "./shopify";

const env = { SHOPIFY_CLIENT_ID: "cid", SHOPIFY_CLIENT_SECRET: "secret", VISTA_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64") };

/** A Shopify Admin fixture: OAuth token exchange, GraphQL for shop, products, collections and updates, and revocation. */
function store(opts: { lyingReadBack?: boolean; userError?: string } = {}) {
  const items: Record<string, { id: string; handle: string; title: string; seo: { title: string | null; description: string | null } }> = {
    "gid://shopify/Product/1": { id: "gid://shopify/Product/1", handle: "trail-boot", title: "Trail Boot", seo: { title: "Trail Boot | Summit", description: "Waterproof boots." } },
    "gid://shopify/Collection/2": { id: "gid://shopify/Collection/2", handle: "tents", title: "Tents", seo: { title: null, description: null } },
  };
  const calls: { url: string; body: Record<string, unknown>; headers: Headers }[] = [];
  let updated = false;
  const fetcher = (async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : {};
    calls.push({ url, body, headers: new Headers(init.headers) });
    const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status, headers: { "Content-Type": "application/json" } });
    if (url.endsWith("/admin/oauth/access_token")) return body.code === "good" ? json({ access_token: "shpat_x", scope: "read_products,write_products" }) : body.code === "narrow" ? json({ access_token: "shpat_y", scope: "read_products" }) : json({ error: "invalid" }, 400);
    if (url.endsWith("/admin/api_permissions/current.json")) return json({}, 200);
    if (new Headers(init.headers).get("x-shopify-access-token") !== "shpat_x") return json({ errors: "Invalid API key or access token" }, 401);
    const q = String(body.query), v = body.variables || {};
    if (q.includes("shop {")) return json({ data: { shop: { myshopifyDomain: "summit.myshopify.com", primaryDomain: { host: "www.summit.example" } } } });
    for (const kind of ["products", "collections"]) if (q.includes(kind + "(first: 1")) { const handle = /handle:'([^']+)'/.exec(v.q)?.[1]; return json({ data: { [kind]: { nodes: Object.values(items).filter(i => i.id.includes(kind === "products" ? "Product" : "Collection") && i.handle === handle) } } }); }
    if (q.includes("node(id:")) { const i = items[v.id]; return json({ data: { node: i ? { seo: opts.lyingReadBack && updated ? { title: "Other", description: i.seo.description } : i.seo } : null } }); }
    if (q.includes("productUpdate") || q.includes("collectionUpdate")) {
      const input = v.product || v.input, key = q.includes("productUpdate") ? "productUpdate" : "collectionUpdate";
      if (opts.userError) return json({ data: { [key]: { [key === "productUpdate" ? "product" : "collection"]: null, userErrors: [{ field: ["seo"], message: opts.userError }] } } });
      items[input.id].seo = { ...input.seo }; updated = true;
      return json({ data: { [key]: { [key === "productUpdate" ? "product" : "collection"]: { id: input.id }, userErrors: [] } } });
    }
    return json({ errors: [{ message: "unknown" }] }, 400);
  }) as unknown as typeof fetch;
  return { items, calls, fetcher, call: shopifyCaller("summit.myshopify.com", "shpat_x", "2026-10", fetcher) };
}

test("Shopify: store domains are normalised; anything else is refused", () => {
  assert.equal(shopDomain("Summit"), "summit.myshopify.com");
  assert.equal(shopDomain("https://summit.myshopify.com/admin/products"), "summit.myshopify.com");
  assert.throws(() => shopDomain("evil.example.com"), /myshopify\.com address/);
  assert.throws(() => shopDomain("summit.myshopify.com.evil.example"), /myshopify\.com address/);
  assert.equal(shopifyConfig({}), null);
  assert.equal(shopifyConfig(env)!.version, "2026-10");
  assert.equal(shopifyConfig({ ...env, SHOPIFY_API_VERSION: "2027-01" })!.version, "2027-01");
});

test("Shopify: OAuth state is sealed and bound to the store; the callback signature is verified", () => {
  const cfg = shopifyConfig(env)!;
  const { url, cookie } = beginShopifyAuth(cfg, "summit", "org-1", "user-1", 1000);
  const u = new URL(url);
  assert.equal(u.origin + u.pathname, "https://summit.myshopify.com/admin/oauth/authorize");
  assert.deepEqual([u.searchParams.get("client_id"), u.searchParams.get("scope"), u.searchParams.get("redirect_uri")], ["cid", "read_products,write_products", "https://vista.ambidexters.com/api/connections/shopify/callback"]);
  const pending = readShopifyPending(cookie, cfg);
  assert.deepEqual([pending.shop, pending.organisationId, pending.state], ["summit.myshopify.com", "org-1", u.searchParams.get("state")]);
  const params = new URLSearchParams({ code: "abc", shop: "summit.myshopify.com", state: "s", timestamp: "1700000000", host: "aG9zdA" });
  const message = "code=abc&host=aG9zdA&shop=summit.myshopify.com&state=s&timestamp=1700000000";
  params.set("hmac", createHmac("sha256", "secret").update(message).digest("hex"));
  assert.equal(verifyShopifyHmac(params, "secret"), true);
  params.set("shop", "other.myshopify.com");
  assert.equal(verifyShopifyHmac(params, "secret"), false, "a tampered shop fails the signature");
});

test("Shopify (fixture): the code exchange requires product write access", async () => {
  const s = store(), cfg = shopifyConfig(env)!;
  assert.deepEqual(await exchangeShopifyCode(cfg, "summit.myshopify.com", "good", s.fetcher), { token: "shpat_x", scopes: ["read_products", "write_products"] });
  await assert.rejects(exchangeShopifyCode(cfg, "summit.myshopify.com", "narrow", s.fetcher), /product write access/);
  await assert.rejects(exchangeShopifyCode(cfg, "summit.myshopify.com", "bad", s.fetcher), /did not issue/);
});

test("Shopify (fixture): storefront URLs resolve to products and collections on the connected store only", async () => {
  const s = store();
  const t = await resolveShopifyTarget(s.call, "https://www.summit.example/collections/boots/products/trail-boot", "seo_title");
  assert.deepEqual([t.kind, t.id, t.current, t.other, t.link], ["product", "gid://shopify/Product/1", "Trail Boot | Summit", "Waterproof boots.", "https://www.summit.example/products/trail-boot"]);
  const c = await resolveShopifyTarget(s.call, "https://summit.myshopify.com/collections/tents", "seo_description");
  assert.deepEqual([c.kind, c.current], ["collection", ""]);
  await assert.rejects(resolveShopifyTarget(s.call, "https://elsewhere.example/products/trail-boot", "seo_title"), /not on the connected Shopify store/);
  await assert.rejects(resolveShopifyTarget(s.call, "https://www.summit.example/pages/about", "seo_title"), /Only product and collection pages/);
  await assert.rejects(resolveShopifyTarget(s.call, "https://www.summit.example/products/missing", "seo_title"), /No product with that address/);
  assert.equal(s.calls.at(-1)!.url, "https://summit.myshopify.com/admin/api/2026-10/graphql.json");
});

test("Shopify (fixture): a change applies only if unchanged since preview, keeps the other SEO field, is read back and can be reverted", async () => {
  const s = store();
  const t = await resolveShopifyTarget(s.call, "https://www.summit.example/products/trail-boot", "seo_title");
  const done = await applyShopifyChange(s.call, t, "Waterproof Trail Boots | Summit", t.current);
  assert.deepEqual(done, { before: "Trail Boot | Summit", after: "Waterproof Trail Boots | Summit", verified: true });
  assert.deepEqual(s.items["gid://shopify/Product/1"].seo, { title: "Waterproof Trail Boots | Summit", description: "Waterproof boots." }, "the description is untouched");
  await assert.rejects(applyShopifyChange(s.call, t, "Another", "Trail Boot | Summit"), /changed in Shopify since the preview/);
  assert.equal((await applyShopifyChange(s.call, t, done.before, done.after)).verified, true, "revert restores the previous title");
  const c = await resolveShopifyTarget(s.call, "https://www.summit.example/collections/tents", "seo_description");
  assert.equal((await applyShopifyChange(s.call, c, "Lightweight tents for every season.", "")).verified, true);
  assert.equal(shopifyReceiptAction("collection", "seo_description"), "shopify.collection.meta-description");
  const refused = store({ userError: "SEO title is too long" });
  const rt = await resolveShopifyTarget(refused.call, "https://www.summit.example/products/trail-boot", "seo_title");
  await assert.rejects(applyShopifyChange(refused.call, rt, "x", "Trail Boot | Summit"), /Shopify refused the change: SEO title is too long/);
});

test("Shopify (fixture): a read-back mismatch is unverified; values are plain text within limits; disconnect revokes", async () => {
  const s = store({ lyingReadBack: true });
  const r = await applyShopifyChange(s.call, { kind: "product", id: "gid://shopify/Product/1", field: "seo_title" }, "New title", "Trail Boot | Summit");
  assert.equal(r.verified, false, "a read-back mismatch is reported, not claimed as success");
  const t = store();
  assert.throws(() => shopifyValue("seo_title", "x".repeat(71)), /at most 70/);
  assert.throws(() => shopifyValue("seo_description", "<b>bold</b>"), /plain text/);
  assert.equal(shopifyValue("seo_title", "  Trail   Boots "), "Trail Boots");
  await assert.rejects(applyShopifyChange(t.call, { kind: "product", id: "gid://shopify/Product/1 OR 1", field: "seo_title" }, "x", "y"), /cannot be changed/);
  await assert.rejects(shopifyCaller("summit.myshopify.com", "wrong", "2026-10", t.fetcher)("{ shop { myshopifyDomain } }"), /reconnect the store/);
  assert.equal(await revokeShopify("summit", "shpat_x", t.fetcher), true);
  assert.equal(t.calls.at(-1)!.url, "https://summit.myshopify.com/admin/api_permissions/current.json");
});
