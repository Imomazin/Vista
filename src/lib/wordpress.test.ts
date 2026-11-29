import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { applyChange, changeValue, receiptAction, resolveTarget, revokeWordPress, verifyWordPress, wordpressSite, type WpCredentials } from "./wordpress";

/** A minimal WordPress REST API (fixture) with Application Password authentication. */
function wordpressFixture() {
  const state = {
    pages: [{ id: 7, slug: "about", status: "publish", link: "", title: { raw: "About" } }],
    posts: [{ id: 9, slug: "ibms-guide", status: "publish", link: "", title: { raw: "IBMS guide" }, excerpt: { raw: "Old excerpt" } }],
    media: [{ id: 31, source_url: "", alt_text: "", media_details: { sizes: { medium: { source_url: "" } } } }],
    lyingReadBack: false, revoked: [] as string[], namespaces: ["wp/v2"] as string[], users: { "vista-editor": "editor", "site-admin": "administrator", "author-only": "author" } as Record<string, string>,
  };
  const password = "abcdefghijklmnopqrstuvwx";
  const caps = (role: string) => role === "author" ? { edit_posts: true, upload_files: true } : { edit_posts: true, edit_pages: true, edit_others_posts: true, edit_others_pages: true, edit_published_posts: true, edit_published_pages: true, upload_files: true, ...(role === "administrator" ? { manage_options: true } : {}) };
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const send = (status: number, body: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    const url = new URL(req.url || "/", "http://x");
    if (url.pathname === "/wp-json/moved") { res.writeHead(301, { Location: "https://elsewhere.example/" }); return res.end(); }
    const [user, pass] = Buffer.from(String(req.headers.authorization || "").replace(/^Basic /, ""), "base64").toString().split(":");
    if (!state.users[user] || pass !== password) return send(401, { code: "incorrect_password" });
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    const p = url.pathname.replace(/^\/wp-json/, "");
    if (p === "/" || p === "") return send(200, { namespaces: state.namespaces });
    if (p === "/wp/v2/users/me") return send(200, { username: user, roles: [state.users[user]], capabilities: caps(state.users[user]) });
    if (p === "/wp/v2/users/me/application-passwords/introspect") return send(200, { uuid: "app-1" });
    if (req.method === "DELETE" && p === "/wp/v2/users/me/application-passwords/app-1") { state.revoked.push("app-1"); return send(200, { deleted: true }); }
    const m = /^\/wp\/v2\/(pages|posts|media)(?:\/(\d+))?$/.exec(p);
    if (!m) return send(404, { code: "rest_no_route" });
    const list = state[m[1] as "pages" | "posts" | "media"] as Record<string, unknown>[];
    if (!m[2]) {
      const slug = url.searchParams.get("slug"), search = url.searchParams.get("search");
      return send(200, list.filter(i => (slug ? i.slug === slug : true) && (search ? String(i.source_url).includes(search) : true)));
    }
    const item = list.find(i => i.id === Number(m[2]));
    if (!item) return send(404, { code: "rest_post_invalid_id" });
    if (req.method === "POST") {
      for (const [k, v] of Object.entries(body)) { if (k === "alt_text") item.alt_text = v; else if (k === "meta") item.meta = { ...(item.meta as object || {}), ...(v as object) }; else item[k] = { raw: v }; }
      return send(200, item);
    }
    return send(200, state.lyingReadBack ? { ...item, title: { raw: "Something else" } } : item);
  });
  return { state, server, password };
}

async function withSite(fn: (ctx: { origin: string; creds: WpCredentials; state: ReturnType<typeof wordpressFixture>["state"] }) => Promise<void>) {
  const { state, server, password } = wordpressFixture();
  await new Promise<void>(r => server.listen(0, "127.0.0.1", () => r()));
  const origin = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  state.pages[0].link = origin + "/about/"; state.posts[0].link = origin + "/2026/11/ibms-guide/";
  state.media[0].source_url = origin + "/wp-content/uploads/2026/11/lab.jpg"; state.media[0].media_details.sizes.medium.source_url = origin + "/wp-content/uploads/2026/11/lab-300x200.jpg";
  process.env.VISTA_TEST_CRAWL_ORIGINS = origin;
  try { await fn({ origin, creds: { site: origin, username: "vista-editor", password: "abcd efgh ijkl mnop qrst uvwx" }, state }); }
  finally { delete process.env.VISTA_TEST_CRAWL_ORIGINS; server.close(); }
}

test("WordPress: site addresses must be public HTTPS without query strings; subdirectory installs keep their path", () => {
  assert.equal(wordpressSite("https://www.example.com/blog/"), "https://www.example.com/blog");
  assert.throws(() => wordpressSite("http://example.com"), /must use HTTPS/);
  assert.throws(() => wordpressSite("https://example.com/?p=1"), /without a query string/);
  assert.throws(() => wordpressSite("https://10.0.0.5/"), /public website hostnames/);
  assert.throws(() => wordpressSite(""), /Enter the WordPress site address/);
});

test("WordPress (fixture): an Editor account is accepted; administrators, authors and wrong passwords are refused", async () => {
  await withSite(async ({ creds }) => {
    assert.match((await verifyWordPress(creds)).account, /^vista-editor @ 127\.0\.0\.1:\d+$/);
    await assert.rejects(verifyWordPress({ ...creds, username: "site-admin" }), /not an administrator/);
    await assert.rejects(verifyWordPress({ ...creds, username: "author-only" }), /lacks editing rights.*edit_pages/);
    await assert.rejects(verifyWordPress({ ...creds, password: "wrong wrong wrong wrong" }), /did not accept the username and Application Password/);
  });
});

test("WordPress (fixture): URLs resolve to the published page, post or image on the connected site only", async () => {
  await withSite(async ({ origin, creds }) => {
    assert.deepEqual(await resolveTarget(creds, origin + "/about", "title"), { kind: "page", id: 7, link: origin + "/about/", field: "title", current: "About" });
    assert.deepEqual(await resolveTarget(creds, origin + "/2026/11/ibms-guide/", "excerpt"), { kind: "post", id: 9, link: origin + "/2026/11/ibms-guide/", field: "excerpt", current: "Old excerpt" });
    assert.deepEqual(await resolveTarget(creds, origin + "/wp-content/uploads/2026/11/lab-300x200.jpg", "alt_text"), { kind: "media", id: 31, link: origin + "/wp-content/uploads/2026/11/lab.jpg", field: "alt_text", current: "" }, "a resized copy finds the original image");
    await assert.rejects(resolveTarget(creds, origin + "/about/", "excerpt"), /has no excerpt/);
    await assert.rejects(resolveTarget(creds, "https://other.example/about/", "title"), /not on the connected WordPress site/);
    await assert.rejects(resolveTarget(creds, origin + "/", "title"), /home page/);
    await assert.rejects(resolveTarget(creds, origin + "/missing/", "title"), /No published page or post/);
  });
});

test("WordPress: new values are plain text within the field's limit", () => {
  assert.equal(changeValue("title", "  IBMS   portfolio  training "), "IBMS portfolio training");
  assert.throws(() => changeValue("title", "<script>x</script>"), /plain text/);
  assert.throws(() => changeValue("alt_text", "x".repeat(251)), /at most 250/);
  assert.throws(() => changeValue("excerpt", "  "), /Enter the new excerpt/);
  assert.equal(receiptAction("media", "alt_text"), "wordpress.media.alt-text");
});

test("WordPress (fixture): a change applies only if the previewed value is unchanged, is read back, and can be reverted", async () => {
  await withSite(async ({ origin, creds, state }) => {
    const target = await resolveTarget(creds, origin + "/about/", "title");
    const done = await applyChange(creds, target, "About LabMedExpert", target.current);
    assert.deepEqual(done, { before: "About", after: "About LabMedExpert", verified: true, link: origin + "/about/" });
    assert.equal(state.pages[0].title.raw, "About LabMedExpert");
    await assert.rejects(applyChange(creds, target, "Another title", "About"), /changed in WordPress since the preview/, "a stale approval changes nothing");
    assert.equal(state.pages[0].title.raw, "About LabMedExpert");
    const reverted = await applyChange(creds, target, done.before, done.after);
    assert.equal(reverted.verified, true); assert.equal(state.pages[0].title.raw, "About");
    const image = await resolveTarget(creds, origin + "/wp-content/uploads/2026/11/lab.jpg", "alt_text");
    assert.equal((await applyChange(creds, image, "Biomedical scientist at a microscope", "")).verified, true);
    state.lyingReadBack = true;
    assert.equal((await applyChange(creds, target, "About us", "Something else")).verified, false, "a read-back mismatch is reported, not claimed as success");
  });
});

test("WordPress (fixture): disconnecting revokes the Application Password in use; redirects are refused", async () => {
  await withSite(async ({ origin, creds, state }) => {
    assert.equal(await revokeWordPress(creds), true);
    assert.deepEqual(state.revoked, ["app-1"]);
    const { pinnedTransport } = await import("./wordpress");
    await assert.rejects(pinnedTransport("GET", origin + "/wp-json/moved", null, "Basic x"), /redirected/);
    await assert.rejects(pinnedTransport("GET", "http://example.com/wp-json/", null, "Basic x"), /HTTPS only/, "credentials never travel over plain HTTP");
    await assert.rejects(applyChange(creds, { kind: "page", id: Number("7/../1"), field: "title" }, "x", "y"), /cannot be changed/);
  });
});

test("WordPress (fixture): SEO plugin fields are changed only when exposed through the REST API; otherwise the limitation is disclosed", async () => {
  await withSite(async ({ origin, creds, state }) => {
    const { applyChange, resolveTarget, seoCompatibility } = await import("./wordpress");
    state.namespaces = ["wp/v2", "yoast/v1"];
    const hidden = await seoCompatibility(creds);
    assert.deepEqual([hidden.plugins, hidden.metaDescription.writable], [["Yoast SEO"], false]);
    assert.match(hidden.metaDescription.reason, /Yoast SEO keeps this field outside the WordPress REST API/);
    await assert.rejects(resolveTarget(creds, origin + "/about/", "meta_description"), /not writable through the WordPress REST API/);
    state.namespaces = ["wp/v2", "rankmath/v1"];
    (state.pages[0] as Record<string, unknown>).meta = { rank_math_description: "Old description", unrelated: "x" };
    const exposed = await seoCompatibility(creds);
    assert.deepEqual([exposed.metaDescription.writable, exposed.metaDescription.plugin, exposed.metaDescription.key], [true, "Rank Math", "rank_math_description"]);
    const target = await resolveTarget(creds, origin + "/about/", "meta_description");
    assert.deepEqual([target.current, target.metaKey], ["Old description", "rank_math_description"]);
    const r = await applyChange(creds, target, "IBMS portfolio training for biomedical scientists.", "Old description");
    assert.equal(r.verified, true);
    assert.equal(((state.pages[0] as Record<string, unknown>).meta as Record<string, string>).rank_math_description, "IBMS portfolio training for biomedical scientists.");
    assert.equal(((state.pages[0] as Record<string, unknown>).meta as Record<string, string>).unrelated, "x", "other meta is untouched");
    await assert.rejects(applyChange(creds, { ...target, metaKey: "_wp_page_template" }, "x", "IBMS portfolio training for biomedical scientists."), /not writable/, "only known SEO keys can be written");
  });
});
