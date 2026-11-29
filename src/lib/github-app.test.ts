import test from "node:test";
import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync, randomBytes } from "node:crypto";
import { appJwt, beginGitHubInstall, branchFor, discover, githubCaller, githubConfig, installationToken, openRemediationPr, prForBranch, pullStatus, readGitHubPending, remediationProposal, verifyInstallation } from "./github-app";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = { GITHUB_APP_ID: "123456", GITHUB_APP_SLUG: "vista-remediation", GITHUB_APP_CLIENT_ID: "Iv1.abc", GITHUB_APP_CLIENT_SECRET: "s3cret", GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }).toString(), VISTA_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64") };
const cfg = githubConfig(env)!;
const sha = (s: string) => Buffer.from(s).toString("hex").padEnd(40, "0").slice(0, 40);

/** An in-memory GitHub (fixture): git objects, refs, pull requests, checks and deployments. */
function fakeGitHub(files: Record<string, string>) {
  const blobs = new Map<string, string>(), trees = new Map<string, { path: string; mode: string; type: string; sha: string; size: number }[]>(), commits = new Map<string, { tree: string }>();
  const refs = new Map<string, string>(), pulls: { number: number; head: string; base: string; title: string; body: string; merged: boolean; merge_commit_sha: string | null }[] = [];
  let n = 0;
  const id = () => sha("obj" + ++n);
  const entries = Object.entries(files).map(([path, content]) => { const s = id(); blobs.set(s, content); return { path, mode: "100644", type: "blob", sha: s, size: Buffer.byteLength(content) }; });
  const t0 = id(); trees.set(t0, entries); const c0 = id(); commits.set(c0, { tree: t0 }); refs.set("main", c0);
  const calls: { method: string; path: string }[] = [];
  const json = (status: number, body: unknown) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const contentAt = (commit: string, path: string) => { const e = trees.get(commits.get(commit)!.tree)!.find(x => x.path === path); return e ? blobs.get(e.sha)! : null; };
  const fetcher = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input), method = init.method || "GET", p = url.pathname, body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: p });
    if (p === "/login/oauth/access_token") return json(200, body.code === "good" ? { access_token: "ghu_user" } : { error: "bad_verification_code" });
    if (p === "/user/installations") return json(200, { installations: [{ id: 777, account: { login: "ambidexters" }, permissions: { contents: "write", pull_requests: "write" } }] });
    if (p.startsWith("/applications/")) return json(204, null);
    if (p === "/app/installations/777/access_tokens") return json(201, { token: "ghs_installation" });
    if (p === "/installation/repositories") return json(200, { repositories: [{ full_name: "ambidexters/site", default_branch: "main", private: true, archived: false }] });
    const r = "/repos/ambidexters/site";
    if (p === r) return json(200, { default_branch: "main" });
    let m = new RegExp("^" + r + "/git/ref/heads/(.+)$").exec(p);
    if (m) { const v = refs.get(decodeURIComponent(m[1])); return v ? json(200, { object: { sha: v } }) : json(404, { message: "Not Found" }); }
    m = new RegExp("^" + r + "/git/trees/(\\w+)$").exec(p);
    if (m && method === "GET") return json(200, { tree: trees.get(commits.get(m[1])!.tree), truncated: false });
    m = new RegExp("^" + r + "/git/blobs/(\\w+)$").exec(p);
    if (m) return json(200, { content: Buffer.from(blobs.get(m[1])!).toString("base64"), encoding: "base64" });
    if (p === r + "/git/blobs") { const s = id(); blobs.set(s, body.content); return json(201, { sha: s }); }
    m = new RegExp("^" + r + "/git/commits/(\\w+)$").exec(p);
    if (m) return json(200, { tree: { sha: commits.get(m[1])!.tree } });
    if (p === r + "/git/trees") { const base = trees.get(body.base_tree)!; const next = base.map(e => { const ch = body.tree.find((x: { path: string }) => x.path === e.path); return ch ? { ...e, sha: ch.sha } : e; }); const t = id(); trees.set(t, next); return json(201, { sha: t }); }
    if (p === r + "/git/commits") { const c = id(); commits.set(c, { tree: body.tree }); return json(201, { sha: c }); }
    if (p === r + "/git/refs") { const name = body.ref.replace("refs/heads/", ""); if (refs.has(name)) return json(422, { message: "Reference already exists" }); refs.set(name, body.sha); return json(201, {}); }
    if (p === r + "/pulls" && method === "POST") { const pr = { number: pulls.length + 1, head: body.head, base: body.base, title: body.title, body: body.body, merged: false, merge_commit_sha: null }; pulls.push(pr); return json(201, { number: pr.number, html_url: "https://github.com/ambidexters/site/pull/" + pr.number }); }
    if (p === r + "/pulls" && method === "GET") { const head = url.searchParams.get("head")!.split(":")[1]; return json(200, pulls.filter(x => x.head === head).map(x => ({ number: x.number, html_url: "https://github.com/ambidexters/site/pull/" + x.number }))); }
    m = new RegExp("^" + r + "/pulls/(\\d+)$").exec(p);
    if (m) { const pr = pulls[Number(m[1]) - 1]; return json(200, { state: pr.merged ? "closed" : "open", merged: pr.merged, merge_commit_sha: pr.merge_commit_sha, merged_at: pr.merged ? "2026-11-30T10:00:00Z" : null, head: { sha: refs.get(pr.head), ref: pr.head }, base: { ref: pr.base }, html_url: "https://github.com/ambidexters/site/pull/" + pr.number }); }
    m = new RegExp("^" + r + "/contents/(.+)$").exec(p);
    if (m) { const c = contentAt(refs.get(url.searchParams.get("ref")!)!, decodeURIComponent(m[1])); return c === null ? json(404, { message: "Not Found" }) : json(200, { content: Buffer.from(c).toString("base64"), encoding: "base64" }); }
    if (/\/check-runs$/.test(p)) return json(200, { check_runs: [{ status: "completed", conclusion: "success" }, { status: "completed", conclusion: "success" }] });
    if (p === r + "/deployments") return json(200, [{ id: 9, environment: "Production" }]);
    if (p === r + "/deployments/9/statuses") return json(200, [{ state: "success", environment_url: "https://www.ambidexters.com" }]);
    return json(404, { message: "No route " + method + " " + p });
  }) as typeof fetch;
  return { fetcher, calls, refs, pulls, blobs, commits, contentAt, g: githubCaller("ghs_installation", fetcher) };
}

const site = {
  "app/layout.tsx": "export const metadata = { title: 'Ambidexters | Expert Biomedical Science Training, Courses and Portfolio Support for Every Stage' };",
  "content/about.md": "# About\n\nAmbidexters | Expert Biomedical Science Training, Courses and Portfolio Support for Every Stage\n",
  "node_modules/pkg/index.html": "<title>Ambidexters | Expert Biomedical Science Training, Courses and Portfolio Support for Every Stage</title>",
  "public/logo.png": "binary",
};
const longTitle = "Ambidexters | Expert Biomedical Science Training, Courses and Portfolio Support for Every Stage";
const shortTitle = "Ambidexters | Biomedical Science Training and Portfolio Support";

test("GitHub App: RS256 app JWT, sealed install state, and installations confirmed by the installing user", async () => {
  assert.equal(githubConfig({}), null);
  const jwt = appJwt(cfg, 1_000_000_000_000);
  const [h, b, sig] = jwt.split(".");
  assert.ok(createVerify("RSA-SHA256").update(h + "." + b).verify(publicKey, Buffer.from(sig, "base64url")), "signed with the app key");
  const claims = JSON.parse(Buffer.from(b, "base64url").toString());
  assert.equal(claims.iss, "123456"); assert.ok(claims.exp - claims.iat <= 600);
  const { url, cookie } = beginGitHubInstall(cfg, "org-1", "user-1");
  assert.match(url, /^https:\/\/github\.com\/apps\/vista-remediation\/installations\/new\?state=/);
  assert.equal(readGitHubPending(cookie, cfg).organisationId, "org-1");
  const gh = fakeGitHub(site);
  assert.deepEqual(await verifyInstallation(cfg, "good", "777", gh.fetcher), { account: "ambidexters", permissions: { contents: "write", pull_requests: "write" } });
  assert.ok(gh.calls.some(c => c.method === "DELETE" && c.path === "/applications/Iv1.abc/token"), "the user token is revoked at once");
  await assert.rejects(verifyInstallation(cfg, "good", "999", gh.fetcher), /not accessible to the user/, "another account's installation is refused");
  await assert.rejects(verifyInstallation(cfg, "bad", "777", gh.fetcher), /did not confirm the installing user/);
  assert.equal(await installationToken(cfg, "777", "ambidexters/site", gh.fetcher), "ghs_installation");
});

test("GitHub (fixture): discovery finds exact text in source files only, and proposals are bounded", async () => {
  const gh = fakeGitHub(site);
  const d = await discover(gh.g, "ambidexters/site", longTitle, shortTitle);
  assert.deepEqual(d.matches.map(m => [m.path, m.occurrences]), [["app/layout.tsx", 1], ["content/about.md", 1]], "node_modules and binaries are skipped");
  assert.match(d.matches[1].lines[0].after, /Biomedical Science Training and Portfolio Support/);
  const p = remediationProposal(d, longTitle, shortTitle, "title-length");
  assert.equal(p.request.files.length, 2);
  await assert.rejects(discover(gh.g, "ambidexters/site", "ab", "x"), /3–300 characters/);
  await assert.rejects(discover(gh.g, "ambidexters/site", longTitle, longTitle), /same as the current text/);
  assert.throws(() => remediationProposal(Object.assign({}, { repo: "ambidexters/site", base: "main", baseSha: "x", matches: Array.from({ length: 12 }, (_, i) => ({ path: "p" + i, sha: "s", mode: "100644", occurrences: 1, lines: [] })), scanned: 12, candidates: 12, truncated: false }), "Old phrase", "New phrase", "fix"), /limits a pull request to 10 files/);
  assert.throws(() => remediationProposal({ ...d, matches: [] }, longTitle, shortTitle, "fix"), /not found/);
});

test("GitHub (fixture): the approved change lands on a vista/ branch with a pull request, never on the default branch, and is read back", async () => {
  const gh = fakeGitHub(site);
  const d = await discover(gh.g, "ambidexters/site", longTitle, shortTitle);
  const p = remediationProposal(d, longTitle, shortTitle, "title-length");
  const mainBefore = gh.refs.get("main");
  const branch = branchFor("title-length", "5f1d7a52-3c11-4c2f-9d55-1a2b3c4d5e6f");
  assert.equal(branch, "vista/title-length-5f1d7a52");
  const r = await openRemediationPr(gh.g, p, branch, "VisTa: shorten the site title", "body");
  assert.equal(r.outcome, "succeeded");
  assert.match(r.detail, /#1 https:\/\/github\.com\/ambidexters\/site\/pull\/1/);
  assert.equal(gh.refs.get("main"), mainBefore, "the default branch is untouched");
  assert.ok(!gh.calls.some(c => c.method === "PATCH" && /refs\/heads\/main/.test(c.path)));
  assert.equal(gh.contentAt(gh.refs.get(branch)!, "content/about.md"), "# About\n\n" + shortTitle + "\n");
  assert.deepEqual(gh.pulls[0], { number: 1, head: branch, base: "main", title: "VisTa: shorten the site title", body: "body", merged: false, merge_commit_sha: null });
  // Stale previews change nothing.
  const gh2 = fakeGitHub(site);
  const p2 = remediationProposal(await discover(gh2.g, "ambidexters/site", longTitle, shortTitle), longTitle, shortTitle, "title-length");
  gh2.refs.set("main", "f".repeat(40));
  await assert.rejects(openRemediationPr(gh2.g, p2, "vista/x-1", "t", "b"), /default branch changed since the preview/);
  assert.equal(gh2.pulls.length, 0);
  await assert.rejects(openRemediationPr(gh.g, { ...p, request: { ...p.request, baseSha: mainBefore! } }, "main", "t", "b"), /only to its own vista\/ branches/);
  // Reconciliation by the deterministic branch.
  assert.equal((await prForBranch(gh.g, "ambidexters/site", branch)).pr?.number, 1);
  assert.deepEqual(await prForBranch(gh.g, "ambidexters/site", "vista/none-00000000"), { pr: null, branchExists: false });
});

test("GitHub (fixture): merge, checks and production deployment are read back before an intervention counts as executed", async () => {
  const gh = fakeGitHub(site);
  const p = remediationProposal(await discover(gh.g, "ambidexters/site", longTitle, shortTitle), longTitle, shortTitle, "title-length");
  await openRemediationPr(gh.g, p, "vista/title-length-abcdef12", "t", "b");
  const open = await pullStatus(gh.g, "ambidexters/site", 1);
  assert.deepEqual([open.state, open.merged, open.productionVerified], ["open", false, false]);
  assert.deepEqual(open.checks, { total: 2, passed: 2, failed: 0, pending: 0 });
  gh.pulls[0].merged = true; gh.pulls[0].merge_commit_sha = gh.refs.get("vista/title-length-abcdef12")!;
  const merged = await pullStatus(gh.g, "ambidexters/site", 1);
  assert.deepEqual([merged.merged, merged.productionVerified, merged.deployments[0]], [true, true, { environment: "Production", state: "success", url: "https://www.ambidexters.com" }]);
});
