/**
 * GitHub remediation for client websites managed in repositories (mandate §4). A GitHub App is
 * installed on the client's account; VisTa confirms the installation belongs to the installing user
 * through their own GitHub authorisation (so an organisation cannot attach someone else's
 * installation), then works with short-lived installation tokens narrowed to one repository with
 * contents and pull-request permissions only.
 *
 * A remediation is a bounded, exact text change (at most 10 files and 50 replacements) found in the
 * repository, previewed line by line, approved, and delivered as one commit on a dedicated
 * `vista/...` branch with a pull request. VisTa never writes to the default branch: merging happens in
 * GitHub after the repository's own tests and preview deployment. Merge, check runs and deployments
 * are read back from GitHub.
 */
import { createPrivateKey, createSign, randomBytes, type KeyObject } from "node:crypto";
import { CloudError } from "./cloud";
import { seal, unseal, type PendingAuth } from "./connections";

const API = "https://api.github.com";
export const githubCookie = "__Host-vista-github";
export type GitHubConfig = { appId: string; slug: string; clientId: string; clientSecret: string; privateKey: KeyObject; key: Buffer };
export function githubConfig(env: Record<string, string | undefined> = process.env): GitHubConfig | null {
  const { GITHUB_APP_ID: appId, GITHUB_APP_SLUG: slug, GITHUB_APP_CLIENT_ID: clientId, GITHUB_APP_CLIENT_SECRET: clientSecret, GITHUB_APP_PRIVATE_KEY: pem, VISTA_TOKEN_ENCRYPTION_KEY: rawKey } = env;
  if (!appId || !slug || !clientId || !clientSecret || !pem || !rawKey) return null;
  const key = Buffer.from(rawKey, "base64");
  if (key.length !== 32) throw new CloudError("VISTA_TOKEN_ENCRYPTION_KEY must be 32 bytes, base64-encoded.", 503);
  if (!/^\d{1,12}$/.test(appId) || !/^[a-z0-9-]{1,100}$/.test(slug)) throw new CloudError("The GitHub App configuration needs review.", 503);
  let privateKey: KeyObject;
  try { privateKey = createPrivateKey(pem.replace(/\\n/g, "\n")); } catch { throw new CloudError("GITHUB_APP_PRIVATE_KEY is not a valid private key.", 503); }
  return { appId, slug, clientId, clientSecret, privateKey, key };
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");
/** The app's own JWT (RS256, at most 10 minutes), used only to mint installation tokens. */
export function appJwt(cfg: GitHubConfig, now = Date.now()) {
  const iat = Math.floor(now / 1000) - 60;
  const head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT" })), body = b64u(JSON.stringify({ iat, exp: iat + 540, iss: cfg.appId }));
  return head + "." + body + "." + createSign("RSA-SHA256").update(head + "." + body).sign(cfg.privateKey).toString("base64url");
}

/** The installation URL with a sealed state cookie bound to the organisation and member. */
export function beginGitHubInstall(cfg: GitHubConfig, organisationId: string, userId: string, now = Date.now()) {
  const state = randomBytes(24).toString("base64url");
  const pending: PendingAuth = { state, verifier: "", organisationId, userId, expires: now + 15 * 60_000 };
  return { url: "https://github.com/apps/" + cfg.slug + "/installations/new?state=" + state, cookie: seal(JSON.stringify(pending), cfg.key, "github-pending") };
}
export const readGitHubPending = (cookie: string, cfg: GitHubConfig) => JSON.parse(unseal(cookie, cfg.key, "github-pending")) as PendingAuth;

type Fetcher = typeof fetch;
const ghHeaders = (auth: string) => ({ Authorization: auth, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "VisTa-Remediation" });

/**
 * Confirm that the installing user can access the installation (their own authorisation code, then
 * GET /user/installations), and return the installation's account. The user token is revoked at once.
 */
export async function verifyInstallation(cfg: GitHubConfig, code: string, installationId: string, fetcher: Fetcher = fetch): Promise<{ account: string; permissions: Record<string, string> }> {
  if (!/^\d{1,15}$/.test(installationId)) throw new CloudError("GitHub returned no valid installation.", 400);
  const t = await fetcher("https://github.com/login/oauth/access_token", { method: "POST", cache: "no-store", signal: AbortSignal.timeout(12000), headers: { Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify({ client_id: cfg.clientId, client_secret: cfg.clientSecret, code }) });
  const tok = await t.json().catch(() => ({})) as { access_token?: string; error?: string };
  if (!tok.access_token) throw new CloudError("GitHub did not confirm the installing user (" + (tok.error || t.status) + ").", 400);
  try {
    let found: { id: number; account?: { login?: string }; permissions?: Record<string, string> } | undefined;
    for (let page = 1; page <= 5 && !found; page += 1) {
      const r = await fetcher(API + "/user/installations?per_page=100&page=" + page, { cache: "no-store", signal: AbortSignal.timeout(12000), headers: ghHeaders("Bearer " + tok.access_token) });
      const d = await r.json().catch(() => ({})) as { installations?: { id: number; account?: { login?: string }; permissions?: Record<string, string> }[] };
      if (!r.ok) throw new CloudError("GitHub did not list the user's installations.", 502);
      found = d.installations?.find(i => String(i.id) === installationId);
      if ((d.installations || []).length < 100) break;
    }
    if (!found) throw new CloudError("This GitHub App installation is not accessible to the user who installed it.", 403);
    return { account: found.account?.login || "GitHub account", permissions: found.permissions || {} };
  } finally {
    await fetcher(API + "/applications/" + cfg.clientId + "/token", { method: "DELETE", cache: "no-store", signal: AbortSignal.timeout(12000), headers: { ...ghHeaders("Basic " + Buffer.from(cfg.clientId + ":" + cfg.clientSecret).toString("base64")), "Content-Type": "application/json" }, body: JSON.stringify({ access_token: tok.access_token }) }).catch(() => undefined);
  }
}

/** A one-hour installation token, narrowed to one repository and to contents and pull requests when a repository is given. */
export async function installationToken(cfg: GitHubConfig, installationId: string, repo: string | null, fetcher: Fetcher = fetch): Promise<string> {
  const body = repo ? { repositories: [repo.split("/")[1]], permissions: { contents: "write", pull_requests: "write", checks: "read", deployments: "read", statuses: "read" } } : {};
  const r = await fetcher(API + "/app/installations/" + installationId + "/access_tokens", { method: "POST", cache: "no-store", signal: AbortSignal.timeout(12000), headers: { ...ghHeaders("Bearer " + appJwt(cfg)), "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({})) as { token?: string; message?: string };
  if (!r.ok || !d.token) throw new CloudError("GitHub did not issue an installation token (" + (d.message || r.status) + "). Check that the app is still installed on the repository.", r.status === 404 ? 404 : 502);
  return d.token;
}

export type GitHubCall = (path: string, init?: RequestInit) => Promise<unknown>;
export function githubCaller(token: string, fetcher: Fetcher = fetch): GitHubCall {
  return async (path, init = {}) => {
    const r = await fetcher(API + path, { ...init, cache: "no-store", signal: AbortSignal.timeout(20000), headers: { ...ghHeaders("Bearer " + token), ...(init.body ? { "Content-Type": "application/json" } : {}), ...(init.headers || {}) } });
    if (r.status === 204) return null;
    const d = await r.json().catch(() => ({})) as { message?: string };
    if (r.status === 403 && r.headers.get("x-ratelimit-remaining") === "0") throw new CloudError("GitHub's rate limit was reached; nothing more was sent.", 429);
    if (r.status === 401) throw new CloudError("The GitHub installation token was refused. Reconnect the repository.", 401);
    if (!r.ok) throw new CloudError("GitHub: " + String(d.message || "HTTP " + r.status).slice(0, 200), r.status === 404 ? 404 : r.status === 409 || r.status === 422 ? 409 : r.status === 403 ? 403 : 502);
    return d;
  };
}

export const repoName = (v: unknown) => { if (typeof v !== "string" || !/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(v)) throw new CloudError("Choose a repository.", 400); return v; };
export async function listRepositories(g: GitHubCall) {
  const d = await g("/installation/repositories?per_page=100") as { repositories?: { full_name: string; default_branch: string; private: boolean; archived: boolean }[] };
  return (d.repositories || []).filter(r => !r.archived).map(r => ({ repo: r.full_name, defaultBranch: r.default_branch, private: r.private }));
}

const textFile = /\.(html?|md|mdx|tsx?|jsx?|json|astro|vue|svelte|njk|liquid|hbs|ya?ml|xml|txt|php|erb)$/i;
const skipped = /(^|\/)(node_modules|\.git|dist|build|out|\.next|vendor|coverage)\//;
export type Match = { path: string; sha: string; mode: string; occurrences: number; lines: { line: number; before: string; after: string }[] };
export const limits = { files: 10, replacements: 50, scanned: 150, fileBytes: 300_000, text: 300 } as const;

/** Exact-text discovery over the default branch (bounded): which text files contain `find`, and where. */
export async function discover(g: GitHubCall, repo: string, find: string, replace: string, opts: { pathPrefix?: string } = {}) {
  if (find.length < 3 || find.length > limits.text || replace.length > limits.text) throw new CloudError("Use 3–300 characters of exact text to find, and at most 300 to replace it with.", 400);
  if (find === replace) throw new CloudError("The replacement is the same as the current text.", 400);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(find + replace)) throw new CloudError("Use plain text.", 400);
  const meta = await g("/repos/" + repo) as { default_branch: string };
  const ref = await g("/repos/" + repo + "/git/ref/heads/" + encodeURIComponent(meta.default_branch)) as { object: { sha: string } };
  const baseSha = ref.object.sha;
  const tree = await g("/repos/" + repo + "/git/trees/" + baseSha + "?recursive=1") as { tree?: { path: string; type: string; sha: string; size?: number; mode: string }[]; truncated?: boolean };
  const prefix = (opts.pathPrefix || "").replace(/^\/+/, "");
  const candidates = (tree.tree || []).filter(e => e.type === "blob" && textFile.test(e.path) && !skipped.test(e.path) && (e.size ?? 0) <= limits.fileBytes && e.path.startsWith(prefix));
  const scanned = candidates.slice(0, limits.scanned), matches: Match[] = [];
  for (const e of scanned) {
    const blob = await g("/repos/" + repo + "/git/blobs/" + e.sha) as { content: string; encoding: string };
    const text = Buffer.from(blob.content, blob.encoding === "base64" ? "base64" : "utf8").toString("utf8");
    const occurrences = text.split(find).length - 1;
    if (!occurrences) continue;
    const lines = text.split("\n").map((l, i) => ({ line: i + 1, before: l })).filter(l => l.before.includes(find)).slice(0, 5).map(l => ({ line: l.line, before: l.before.trim().slice(0, 240), after: l.before.split(find).join(replace).trim().slice(0, 240) }));
    matches.push({ path: e.path, sha: e.sha, mode: e.mode, occurrences, lines });
  }
  return { repo, base: meta.default_branch, baseSha, matches, scanned: scanned.length, candidates: candidates.length, truncated: Boolean(tree.truncated) || candidates.length > scanned.length };
}

/** The bounded proposal for a remediation pull request (what the approver sees is what is committed). */
export function remediationProposal(d: Awaited<ReturnType<typeof discover>>, find: string, replace: string, rule: string, interventionId: string | null = null) {
  if (!d.matches.length) throw new CloudError("The text was not found in the scanned files" + (d.truncated ? " (narrow the search with a path)" : "") + ".", 404);
  const total = d.matches.reduce((s, m) => s + m.occurrences, 0);
  if (d.matches.length > limits.files || total > limits.replacements) throw new CloudError("The change would touch " + d.matches.length + " files and " + total + " places; VisTa limits a pull request to " + limits.files + " files and " + limits.replacements + " replacements. Make the text more specific.", 400);
  return { provider: "github", action: "github.pull-request.open", target: d.repo, request: { repo: d.repo, base: d.base, baseSha: d.baseSha, rule: rule.slice(0, 80), find, replace, interventionId, files: d.matches.map(m => ({ path: m.path, sha: m.sha, mode: m.mode, occurrences: m.occurrences })) } };
}
export const branchFor = (rule: string, approvalId: string) => "vista/" + (rule.replace(/[^a-z0-9-]/gi, "-").slice(0, 40) || "fix") + "-" + approvalId.slice(0, 8);

type Proposal = ReturnType<typeof remediationProposal>;
/**
 * Deliver the approved change as one commit on a new `vista/...` branch and a pull request against the
 * default branch, only if the default branch and every file are unchanged since the preview. Reads the
 * pull request and the changed content back before reporting success.
 */
export async function openRemediationPr(g: GitHubCall, p: Proposal, branch: string, title: string, body: string) {
  const { repo, base, baseSha, find, replace, files } = p.request;
  const ref = await g("/repos/" + repo + "/git/ref/heads/" + encodeURIComponent(base)) as { object: { sha: string } };
  if (ref.object.sha !== baseSha) throw new CloudError("The default branch changed since the preview. Preview again.", 409);
  const baseCommit = await g("/repos/" + repo + "/git/commits/" + baseSha) as { tree: { sha: string } };
  const entries: { path: string; mode: string; type: "blob"; sha: string }[] = [];
  for (const f of files) {
    const blob = await g("/repos/" + repo + "/git/blobs/" + f.sha) as { content: string; encoding: string };
    const text = Buffer.from(blob.content, blob.encoding === "base64" ? "base64" : "utf8").toString("utf8");
    if (text.split(find).length - 1 !== f.occurrences) throw new CloudError(f.path + " changed since the preview. Preview again.", 409);
    const created = await g("/repos/" + repo + "/git/blobs", { method: "POST", body: JSON.stringify({ content: text.split(find).join(replace), encoding: "utf-8" }) }) as { sha: string };
    entries.push({ path: f.path, mode: f.mode || "100644", type: "blob", sha: created.sha });
  }
  const tree = await g("/repos/" + repo + "/git/trees", { method: "POST", body: JSON.stringify({ base_tree: baseCommit.tree.sha, tree: entries }) }) as { sha: string };
  const commit = await g("/repos/" + repo + "/git/commits", { method: "POST", body: JSON.stringify({ message: title + "\n\nProposed by VisTa after approval. Merge only after the repository's tests and preview deployment.", tree: tree.sha, parents: [baseSha] }) }) as { sha: string };
  if (branch === base || !branch.startsWith("vista/")) throw new CloudError("VisTa writes only to its own vista/ branches.", 400);
  await g("/repos/" + repo + "/git/refs", { method: "POST", body: JSON.stringify({ ref: "refs/heads/" + branch, sha: commit.sha }) });
  const pr = await g("/repos/" + repo + "/pulls", { method: "POST", body: JSON.stringify({ title, head: branch, base, body }) }) as { number: number; html_url: string };
  const back = await g("/repos/" + repo + "/pulls/" + pr.number) as { state: string; head: { sha: string; ref: string }; base: { ref: string } };
  const content = await g("/repos/" + repo + "/contents/" + files[0].path.split("/").map(encodeURIComponent).join("/") + "?ref=" + encodeURIComponent(branch)) as { content?: string; encoding?: string };
  const changed = content.content ? Buffer.from(content.content, "base64").toString("utf8") : "";
  const ok = back.state === "open" && back.head.sha === commit.sha && back.base.ref === base && changed.includes(replace) && !changed.includes(find);
  return { outcome: ok ? "succeeded" as const : "unverified" as const, detail: (ok ? "Pull request read back from GitHub" : "GitHub accepted the pull request, but the read-back differed") + ": #" + pr.number + " " + pr.html_url + " (" + files.length + " files, branch " + branch + "). Not merged: merge in GitHub after tests and the preview deployment.", reversible: ok, undo: "Close pull request #" + pr.number + " and delete the branch " + branch + "; after a merge, revert it through GitHub.", number: pr.number, url: pr.html_url, commit: commit.sha };
}

/** Pull request state, checks and deployments, read from GitHub (merge and production verification). */
export async function pullStatus(g: GitHubCall, repo: string, number: number) {
  const pr = await g("/repos/" + repo + "/pulls/" + number) as { state: string; merged: boolean; merge_commit_sha: string | null; head: { sha: string }; html_url: string; merged_at: string | null };
  const sha = pr.merged && pr.merge_commit_sha ? pr.merge_commit_sha : pr.head.sha;
  const runs = await g("/repos/" + repo + "/commits/" + sha + "/check-runs?per_page=100").catch(() => ({ check_runs: [] })) as { check_runs?: { conclusion: string | null; status: string }[] };
  const checks = (runs.check_runs || []).reduce((s, c) => ({ total: s.total + 1, passed: s.passed + (c.conclusion === "success" || c.conclusion === "neutral" || c.conclusion === "skipped" ? 1 : 0), failed: s.failed + (c.conclusion && !["success", "neutral", "skipped"].includes(c.conclusion) ? 1 : 0), pending: s.pending + (c.status !== "completed" ? 1 : 0) }), { total: 0, passed: 0, failed: 0, pending: 0 });
  const deployments = await g("/repos/" + repo + "/deployments?sha=" + sha + "&per_page=10").catch(() => []) as { id: number; environment: string }[];
  const states = [];
  for (const d of (deployments || []).slice(0, 5)) {
    const s = await g("/repos/" + repo + "/deployments/" + d.id + "/statuses?per_page=1").catch(() => []) as { state: string; environment_url?: string }[];
    states.push({ environment: d.environment, state: s[0]?.state || "pending", url: s[0]?.environment_url || null });
  }
  const production = states.find(s => /production/i.test(s.environment));
  return { number, url: pr.html_url, state: pr.state, merged: pr.merged, mergedAt: pr.merged_at, sha, checks, deployments: states, productionVerified: Boolean(pr.merged && production?.state === "success") };
}

/** Reconciliation: the pull request VisTa opened from its deterministic branch, if any. */
export async function prForBranch(g: GitHubCall, repo: string, branch: string) {
  const owner = repo.split("/")[0];
  const list = await g("/repos/" + repo + "/pulls?state=all&head=" + encodeURIComponent(owner + ":" + branch)) as { number: number; html_url: string }[];
  if (list?.[0]) return { pr: list[0] };
  const ref = await g("/repos/" + repo + "/git/ref/heads/" + encodeURIComponent(branch)).catch(() => null);
  return { pr: null, branchExists: Boolean(ref) };
}
