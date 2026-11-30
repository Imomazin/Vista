/**
 * Validation of every VisTa migration on real PostgreSQL (Issue #46), with no paid resources: a local
 * throwaway cluster (scripts/validate-database.sh) or the CI service container. Skipped unless
 * VISTA_TEST_DATABASE_URL names a superuser connection.
 *
 * Each run creates two isolated databases and runs the same checks against both:
 * - "strict": no default privileges, so only the migrations' explicit grants count;
 * - "supabase": Supabase's default privileges (everything granted to anon, authenticated and
 *   service_role), so the migrations' revocations must close them.
 * Both apply database/test/supabase-shim.sql and then the migrations in production order.
 */
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import type { provider } from "./cloud";
import { googleOAuthConfig, credentialAad, seal } from "./connections";
import { accessToken, storeConnection } from "./connections-store";
import { analysePage } from "./intel/page";
import { runSpider } from "./intel/spider";
import { findReceipt, recordReceipt } from "./receipts";
import type { GoogleCall } from "./search-console";
import type { ActionReceipt as Receipt } from "./receipts";
import { searchMovers, storedTrends, syncSearchHistory } from "./search-history";
import { executeApproved, proposalHash, reconcileAttempts, type Proposal } from "./attempts";
import { interventionRow } from "./activation";
import { leadProposal } from "./hubspot";
import { captureBaseline, measureDue, recordExecution, scheduleAfterReport } from "./activation-store";

const adminUrl = process.env.VISTA_TEST_DATABASE_URL || "";
const skip = adminUrl ? false : "set VISTA_TEST_DATABASE_URL (scripts/validate-database.sh starts an isolated PostgreSQL)";
/** Production order: the four already applied, then the four new migrations. */
export const existingMigrations = ["foundation.sql", "jobs.sql", "ai-exposure.sql", "google-reports.sql"];
export const newMigrations = ["index.sql", "spider.sql", "connections.sql", "receipts.sql", "connections-analytics.sql", "search-history.sql", "advisories.sql", "attempts.sql", "interventions.sql", "usage.sql", "rate-limits.sql", "customer-invitations.sql"];
const sqlFile = (name: string) => readFile(new URL("../../database/" + name, import.meta.url), "utf8");
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

type Who = { role: "anon" | "authenticated" | "service_role"; sub?: string };
type Job = { id: string; url: string; host: string; status: string; attempts: number; lease_token: string; priority: number; us: string };
const anon: Who = { role: "anon" }, service: Who = { role: "service_role" };
const ids = {
  orgA: "a0000000-0000-4000-8000-000000000001", orgB: "b0000000-0000-4000-8000-000000000002",
  ownerA: "a1000000-0000-4000-8000-000000000001", editorA: "a2000000-0000-4000-8000-000000000002", viewerA: "a3000000-0000-4000-8000-000000000003",
  editorB: "b1000000-0000-4000-8000-000000000001", outsider: "c1000000-0000-4000-8000-000000000001",
};
const user = (sub: string): Who => ({ role: "authenticated", sub });

async function createDatabase(mode: "strict" | "supabase") {
  const name = "vista_validate_" + mode + "_" + randomBytes(4).toString("hex");
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect(); await admin.query("create database " + name); await admin.end();
  const url = new URL(adminUrl); url.pathname = "/" + name;
  const pool = new pg.Pool({ connectionString: url.href, max: 24 });
  // Idle connections are terminated when the throwaway database is dropped.
  pool.on("error", e => { if ((e as { code?: string }).code !== "57P01") throw e; });
  await pool.query(await sqlFile("test/supabase-shim.sql"));
  if (mode === "supabase") await pool.query(await sqlFile("test/supabase-default-privileges.sql"));
  for (const file of [...existingMigrations, ...newMigrations]) await pool.query(await sqlFile(file));
  await pool.query(`insert into auth.users(id) values ('${ids.ownerA}'),('${ids.editorA}'),('${ids.viewerA}'),('${ids.editorB}'),('${ids.outsider}');
   insert into vista_organisations(id, name) values ('${ids.orgA}', 'A'), ('${ids.orgB}', 'B');
   insert into vista_memberships(organisation_id, user_id, role) values ('${ids.orgA}','${ids.ownerA}','owner'),('${ids.orgA}','${ids.editorA}','editor'),('${ids.orgA}','${ids.viewerA}','viewer'),('${ids.orgB}','${ids.editorB}','editor');`);
  return {
    pool,
    async drop() {
      await pool.end();
      const a = new pg.Client({ connectionString: adminUrl });
      await a.connect(); await a.query("drop database if exists " + name + " with (force)"); await a.end();
    },
  };
}

/** One statement in its own transaction as a Supabase role with request JWT claims (as PostgREST runs it). */
async function as(pool: pg.Pool, who: Who, sql: string, params: unknown[] = []) {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("set local role " + who.role);
    await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ role: who.role, ...(who.sub ? { sub: who.sub } : {}) })]);
    const r = await c.query(sql, params);
    await c.query("commit");
    return r;
  } catch (e) { await c.query("rollback").catch(() => undefined); throw e; } finally { c.release(); }
}
async function rejects(p: Promise<unknown>, code: string, label: string) {
  await assert.rejects(p, (e: { code?: string; message?: string }) => { assert.equal(e.code, code, label + " → " + e.message); return true; }, label);
}

/**
 * The REST calls VisTa's server code makes, executed with PostgREST's semantics (role and claims from
 * the token, RPC named arguments, upserts, eq filters) against the test database. This is an
 * equivalent adapter, not PostgREST itself.
 */
function restAdapter(pool: pg.Pool, tokens: Record<string, Who>) {
  const param = (v: unknown) => (v !== null && typeof v === "object" && !(Array.isArray(v) && v.every(x => typeof x !== "object")) ? JSON.stringify(v) : v);
  const ident = (s: string) => { assert.match(s, /^[a-z_][a-z0-9_]*$/); return s; };
  return (async (path: string, init: RequestInit = {}, token?: string) => {
    const who = (token && tokens[token]) || anon;
    const u = new URL(path, "http://rest.local");
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (u.pathname.startsWith("/rest/v1/rpc/")) {
      const fn = ident(u.pathname.slice(13)), keys = Object.keys(body).map(ident);
      const meta = (await pool.query("select p.proretset as set, p.prorettype::regtype::text as type from pg_proc p where p.proname = $1 and p.pronamespace = 'public'::regnamespace", [fn])).rows[0];
      const args = keys.map((k, i) => k + " => $" + (i + 1)).join(", "), values = keys.map(k => param(body[k]));
      if (meta.type === "void") { await as(pool, who, `select public.${fn}(${args})`, values); return null; }
      const r = await as(pool, who, `select to_jsonb(x) as v from public.${fn}(${args}) as x`, values);
      return meta.set ? r.rows.map(x => x.v) : r.rows[0]?.v ?? null;
    }
    const table = ident(u.pathname.slice(9));
    if ((init.method || "GET") === "GET") {
      const cols = (u.searchParams.get("select") || "*").split(",").map(c => c === "*" ? c : ident(c));
      const filters = [...u.searchParams].filter(([k]) => !["select", "order", "limit"].includes(k)).map(([k, v]) => { assert.ok(v.startsWith("eq.")); return [ident(k), v.slice(3)]; });
      // Rows are serialised to JSON as PostgREST does (dates as strings, numerics as numbers).
      return (await as(pool, who, `select to_jsonb(x) as v from (select ${cols.join(", ")} from public.${table}` + (filters.length ? " where " + filters.map(([k], i) => k + " = $" + (i + 1)).join(" and ") : "") + ") x", filters.map(f => f[1]))).rows.map(r => r.v);
    }
    if (init.method === "PATCH") {
      const sets = Object.keys(body).map(ident), filters = [...u.searchParams].filter(([k]) => !["select", "order", "limit"].includes(k)).map(([k, v]) => { assert.ok(v.startsWith("eq.")); return [ident(k), v.slice(3)]; });
      const r = await as(pool, who, `update public.${table} set ${sets.map((c, i) => c + " = $" + (i + 1)).join(", ")} where ${filters.map(([k], i) => k + " = $" + (sets.length + i + 1)).join(" and ")} returning to_jsonb(${table}.*) as v`, [...sets.map(c => param(body[c])), ...filters.map(f => f[1])]);
      return r.rows.map(x => x.v);
    }
    const rows = (Array.isArray(body) ? body : [body]) as Record<string, unknown>[], cols = Object.keys(rows[0]).map(ident);
    const conflict = u.searchParams.get("on_conflict"), prefer = new Headers(init.headers).get("prefer") || "";
    const onConflict = !conflict ? "" : " on conflict (" + conflict.split(",").map(ident).join(", ") + ")" + (prefer.includes("ignore-duplicates") ? " do nothing" : " do update set " + cols.map(c => c + " = excluded." + c).join(", "));
    const values = rows.map((_, i) => "(" + cols.map((__, j) => "$" + (i * cols.length + j + 1)).join(", ") + ")").join(", ");
    await as(pool, who, `insert into public.${table}(${cols.join(", ")}) values ${values}${onConflict}`, rows.flatMap(r => cols.map(c => param(r[c]))));
    return null;
  }) as typeof provider;
}

async function suite(t: TestContext, mode: "strict" | "supabase") {
  const db = await createDatabase(mode);
  const { pool } = db;
  const claim = async (batch: number) => (await as(pool, service, "select id, url, host, status, attempts, lease_token, priority, (extract(epoch from updated_at) * 1000000)::bigint::text as us from vista_spider_claim($1)", [batch])).rows as Job[];
  const finish = async (id: string, fence: string, failure: string | null) => (await as(pool, service, "select vista_spider_finish($1, $2, $3) as ok", [id, fence, failure])).rows[0].ok as boolean;
  const reset = () => pool.query("delete from vista_spider_queue; delete from vista_spider_hosts; delete from vista_spider_schedules;");
  const hostsReady = () => pool.query("update vista_spider_hosts set last_fetch = now() - interval '1 hour'");
  try {
    await t.test("all sixteen migrations apply in production order; every new table has row-level security", async () => {
      const r = await pool.query("select c.relname, c.relrowsecurity from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and c.relname = any($1) order by 1", [["vista_index_pages", "vista_index_observations", "vista_index_watches", "vista_spider_queue", "vista_spider_hosts", "vista_spider_schedules", "vista_connections", "vista_action_receipts"]]);
      assert.equal(r.rows.length, 8);
      assert.ok(r.rows.every(x => x.relrowsecurity), "RLS enabled on " + r.rows.filter(x => !x.relrowsecurity).map(x => x.relname));
    });

    await t.test("native request counters are atomic, expire, and are not callable by browser roles",async()=>{
      const key="a".repeat(64);
      const take=()=>as(pool,service,"select * from public.vista_take_request_limit($1,$2)",[key,600]);
      const values=await Promise.all(Array.from({length:12},take));
      assert.deepEqual(values.map(v=>v.rows[0].hits).sort((a,b)=>a-b),Array.from({length:12},(_,i)=>i+1));
      await rejects(as(pool,anon,"select * from public.vista_take_request_limit($1,600)",[key]),"42501","anon counter");
      await rejects(as(pool,user(ids.ownerA),"select * from public.vista_take_request_limit($1,600)",[key]),"42501","member counter");
      await rejects(as(pool,user(ids.ownerA),"select * from public.vista_request_limits"),"42501","member table");
      await pool.query("update public.vista_request_limits set expires_at=now()-interval '1 second' where key_hash=$1",[key]);
      assert.equal((await take()).rows[0].hits,1);
      await rejects(as(pool,service,"select * from public.vista_take_request_limit($1,600)",["raw-address"]),"22023","raw identifier");
    });
    await t.test("customer invitations create exactly one isolated organisation after email verification",async()=>{
      const candidate=randomUUID(), email="founder@example.test";
      await pool.query("insert into auth.users(id,email) values($1,$2)",[candidate,email]);
      await as(pool,service,"insert into public.vista_customer_invitations(email,organisation_name,invited_by) values($1,'Founding test',$2)",[email,ids.ownerA]);
      await rejects(as(pool,user(candidate),"select * from public.vista_customer_invitations"),"42501","invitation addresses are private");
      await rejects(as(pool,anon,"select public.vista_claim_customer_invitation($1)",[candidate]),"42501","anon cannot claim");
      await rejects(as(pool,user(candidate),"select public.vista_claim_customer_invitation($1)",[candidate]),"42501","browser cannot claim");
      const claim=()=>as(pool,service,"select public.vista_claim_customer_invitation($1) as org",[candidate]).then(r=>r.rows[0].org);
      assert.equal(await claim(),null,"unverified email cannot claim");
      await pool.query("update auth.users set email_confirmed_at=now() where id=$1",[candidate]);
      const claims=await Promise.all(Array.from({length:6},claim));assert.ok(claims[0]);assert.equal(new Set(claims).size,1,"concurrent sign-in creates one organisation");
      const org=claims[0];assert.notEqual(org,ids.orgA);assert.notEqual(org,ids.orgB);
      assert.equal((await as(pool,user(candidate),"select role from public.vista_memberships")).rows[0].role,"owner");
      assert.equal((await as(pool,user(candidate),"select id from public.vista_organisations")).rows[0].id,org);
      assert.equal((await as(pool,user(ids.ownerA),"select id from public.vista_organisations where id=$1",[org])).rows.length,0);
      assert.equal((await as(pool,user(candidate),"select plan from public.vista_entitlements")).rows[0].plan,"founding");
      await rejects(as(pool,user(candidate),"update public.vista_entitlements set plan='platinum'"),"42501","customer cannot upgrade plan");
      await pool.query("delete from public.vista_customer_invitations where email=$1",[email]);
      await pool.query("delete from public.vista_entitlements where organisation_id=$1",[org]);
      await pool.query("delete from public.vista_memberships where organisation_id=$1",[org]);
      await pool.query("delete from public.vista_organisations where id=$1",[org]);
      await pool.query("delete from auth.users where id=$1",[candidate]);
    });
    await t.test("the read-only post-application check (database/verify-new-migrations.sql) reports every check as passed", async () => {
      const rows = (await pool.query(await sqlFile("verify-new-migrations.sql"))).rows as { check_name: string; ok: boolean }[];
      assert.equal(rows.length, 17);
      assert.deepEqual(rows.filter(r => !r.ok).map(r => r.check_name), []);
    });

    await t.test("the previous DISTINCT ON … FOR UPDATE claim is rejected by PostgreSQL (SQLSTATE 0A000)", async () => {
      await pool.query(await sqlFile("test/previous-spider-claim.sql"));
      await pool.query("insert into vista_spider_queue(url, host) values ('https://old.example/', 'old.example')");
      await rejects(pool.query("select * from vista_spider_claim_previous(4)"), "0A000", "previous claim design");
      await pool.query("drop function vista_spider_claim_previous(integer)");
      await reset();
    });

    await t.test("claim: one job per host, highest priority first, crawl delay respected, one lease in flight per host", async () => {
      await reset();
      await pool.query(`insert into vista_spider_queue(url, host, priority) values
        ('https://a.example/1','a.example',10),('https://a.example/2','a.example',90),('https://a.example/3','a.example',50),
        ('https://b.example/1','b.example',40),('https://b.example/2','b.example',70),('https://c.example/1','c.example',20)`);
      const first = await claim(10);
      assert.deepEqual(first.map(j => j.url), ["https://a.example/2", "https://b.example/2", "https://c.example/1"], "one job per host, the host's best job, hosts by priority");
      assert.ok(first.every(j => j.status === "running" && j.attempts === 1 && j.lease_token));
      assert.equal((await claim(10)).length, 0, "no host is fetched again within its crawl delay");
      await hostsReady();
      assert.equal((await claim(10)).length, 0, "a host with an unexpired lease is not claimed again");
      assert.equal(await finish(first[0].id, first[0].lease_token, null), true);
      assert.deepEqual((await claim(10)).map(j => j.url), ["https://a.example/3"], "after finishing, the host's next job by priority");
      await pool.query("update vista_spider_hosts set crawl_delay_seconds = 600, last_fetch = now() - interval '300 seconds' where host = 'c.example'");
      assert.equal(await finish(first[2].id, first[2].lease_token, null), true);
      await pool.query("insert into vista_spider_queue(url, host) values ('https://c.example/2', 'c.example')");
      assert.equal((await claim(10)).length, 0, "a per-host crawl delay of 600 seconds holds");
      await pool.query("update vista_spider_hosts set last_fetch = now() - interval '601 seconds' where host = 'c.example'");
      assert.deepEqual((await claim(0)).map(j => j.url), ["https://c.example/2"], "batch sizes are clamped to 1–10");
    });

    await t.test("claim: expired leases are reclaimed and fenced, failures back off, the third attempt is final", async () => {
      await reset();
      await pool.query("insert into vista_spider_queue(url, host) values ('https://lease.example/', 'lease.example')");
      const [one] = await claim(1);
      await pool.query("update vista_spider_queue set lease_until = now() - interval '1 second' where id = $1", [one.id]);
      assert.equal(await finish(one.id, one.lease_token, null), false, "an expired lease cannot complete");
      await hostsReady();
      const [two] = await claim(1);
      assert.equal(two.id, one.id); assert.equal(two.attempts, 2); assert.notEqual(two.lease_token, one.lease_token);
      assert.equal(await finish(one.id, one.lease_token, null), false, "the earlier lease is fenced out");
      assert.equal(await finish(two.id, two.lease_token, "Timed out"), true);
      const queued = (await pool.query("select status, last_error, run_after > now() + interval '590 seconds' as backed_off from vista_spider_queue where id = $1", [one.id])).rows[0];
      assert.deepEqual(queued, { status: "queued", last_error: "Timed out", backed_off: true });
      await hostsReady();
      assert.equal((await claim(1)).length, 0, "a retry waits for its back-off");
      await pool.query("update vista_spider_queue set run_after = now() where id = $1", [one.id]); await hostsReady();
      const [three] = await claim(1);
      assert.equal(three.attempts, 3);
      assert.equal(await finish(three.id, three.lease_token, null), true);
      assert.equal(await finish(three.id, three.lease_token, null), false, "a job completes once");
      await pool.query("insert into vista_spider_queue(url, host, attempts) values ('https://final.example/', 'final.example', 2), ('https://lost.example/', 'lost.example', 2)");
      const finals = await claim(10);
      assert.equal(finals.length, 2); assert.ok(finals.every(j => j.attempts === 3));
      const fail = finals.find(j => j.host === "final.example")!, lost = finals.find(j => j.host === "lost.example")!;
      assert.equal(await finish(fail.id, fail.lease_token, "HTTP 500"), true);
      await pool.query("update vista_spider_queue set lease_until = now() - interval '1 second' where id = $1", [lost.id]); await hostsReady();
      assert.equal((await claim(10)).length, 0, "a lease that expires on the final attempt is not reclaimed");
      const states = (await pool.query("select host, status, last_error from vista_spider_queue where host in ('final.example','lost.example') order by host")).rows;
      assert.deepEqual(states, [{ host: "final.example", status: "failed", last_error: "HTTP 500" }, { host: "lost.example", status: "failed", last_error: "Worker lease expired after the final attempt" }]);
    });

    await t.test("claim: concurrent workers never double-claim a job, never share a host and never break the crawl delay", async () => {
      await reset();
      const hosts = 30, perHost = 6, workers = 12;
      await pool.query(`insert into vista_spider_queue(url, host, priority) select 'https://h' || h || '.load.example/p' || p, 'h' || h || '.load.example', (h * 7 + p * 13) % 100 from generate_series(1, ${hosts}) h, generate_series(1, ${perHost}) p;
        insert into vista_spider_hosts(host, crawl_delay_seconds) select 'h' || h || '.load.example', 1 from generate_series(1, ${hosts}) h;`);
      // A claim that is still open holds its host: a parallel claim skips it instead of waiting.
      const held = await pool.connect();
      try {
        await held.query("begin"); await held.query("set local role service_role");
        const mine = (await held.query("select host from vista_spider_claim(1)")).rows;
        assert.equal(mine.length, 1);
        const others = await claim(10);
        assert.ok(others.length > 0 && others.every(j => j.host !== mine[0].host), "the locked host is skipped, not waited for");
        await held.query("rollback");
        await pool.query("update vista_spider_queue set status = 'queued', attempts = 0, lease_until = null, lease_token = null; update vista_spider_hosts set last_fetch = null;");
      } finally { held.release(); }
      // Simultaneous claims.
      const burst = (await Promise.all(Array.from({ length: workers }, () => claim(4)))).flat();
      assert.ok(burst.length > 0 && burst.length <= hosts);
      assert.equal(new Set(burst.map(j => j.id)).size, burst.length, "no job is claimed twice");
      assert.equal(new Set(burst.map(j => j.host)).size, burst.length, "no host is claimed twice");
      for (const j of burst) assert.equal(await finish(j.id, j.lease_token, null), true);
      // Sustained claiming and finishing by many workers.
      const log = [...burst], until = Date.now() + 3200;
      await Promise.all(Array.from({ length: workers }, async (_, w) => {
        while (Date.now() < until) {
          const jobs = await claim(4);
          for (const j of jobs) { log.push(j); assert.equal(await finish(j.id, j.lease_token, null), true); }
          if (!jobs.length) await sleep(15 + (w * 7) % 30);
        }
      }));
      assert.equal(new Set(log.map(j => j.id)).size, log.length, "no job is claimed twice under sustained load");
      assert.ok(log.length >= hosts * 2, "several rounds were claimed (" + log.length + ")");
      const byHost = new Map<string, bigint[]>();
      for (const j of log) byHost.set(j.host, [...(byHost.get(j.host) || []), BigInt(j.us)]);
      let minGap = BigInt(Number.MAX_SAFE_INTEGER);
      for (const times of byHost.values()) { times.sort((a, b) => (a < b ? -1 : 1)); for (let i = 1; i < times.length; i += 1) if (times[i] - times[i - 1] < minGap) minGap = times[i] - times[i - 1]; }
      assert.ok(minGap >= BigInt(1_000_000), "consecutive fetches of a host are at least 1 s apart (smallest gap " + minGap + " µs)");
      const done = (await pool.query("select count(*)::int as n from vista_spider_queue where status = 'done'")).rows[0].n;
      assert.equal(done, log.length);
      t.diagnostic(mode + ": " + workers + " workers claimed " + log.length + " jobs on " + hosts + " hosts; smallest same-host gap " + (Number(minGap) / 1e6).toFixed(3) + " s");
    });

    await t.test("schedules: tenant boundaries, public URLs only, one queued job across organisations, shared index carries no organisation", async () => {
      await reset();
      const schedule = (who: Who, org: string, url: string, by = who.sub) => as(pool, who, "insert into vista_spider_schedules(organisation_id, url, created_by) values ($1, $2, $3)", [org, url, by]);
      const page = "https://shared.example/pricing";
      await schedule(user(ids.editorA), ids.orgA, page);
      await schedule(user(ids.editorB), ids.orgB, page);
      await rejects(schedule(user(ids.editorA), ids.orgB, "https://x.example/"), "42501", "an editor cannot schedule for another organisation");
      await rejects(schedule(user(ids.viewerA), ids.orgA, "https://x.example/"), "42501", "a viewer cannot schedule");
      await rejects(schedule(user(ids.editorA), ids.orgA, "https://x.example/", ids.ownerA), "42501", "created_by cannot be forged");
      await rejects(schedule(user(ids.editorA), ids.orgA, "https://x.example/preview?token=secret"), "23514", "URLs with query strings are refused");
      await rejects(schedule(user(ids.editorA), ids.orgA, "https://x.example/page#private"), "23514", "URLs with fragments are refused");
      await rejects(pool.query("insert into vista_spider_queue(url, host) values ('https://x.example/?a=1', 'x.example')"), "23514", "the queue refuses query strings too");
      assert.equal((await as(pool, user(ids.editorB), "select * from vista_spider_schedules")).rows.length, 1, "each organisation sees only its schedules");
      assert.equal((await as(pool, service, "select vista_spider_schedule() as n")).rows[0].n, 1, "the same URL is queued once across organisations");
      assert.equal((await as(pool, service, "select vista_spider_schedule() as n")).rows[0].n, 0, "schedules are not due twice");
      const owner = (await pool.query("select organisation_id from vista_spider_queue")).rows[0].organisation_id;
      const seenA = (await as(pool, user(ids.ownerA), "select id from vista_spider_queue")).rows.length, seenB = (await as(pool, user(ids.editorB), "select id from vista_spider_queue")).rows.length;
      assert.deepEqual([seenA, seenB], owner === ids.orgA ? [1, 0] : [0, 1], "the queue row is visible only to the organisation that queued it");
      await rejects(as(pool, user(ids.ownerA), "select lease_token from vista_spider_queue"), "42501", "lease tokens are not readable by members");
      const cols = (await pool.query("select column_name from information_schema.columns where table_name in ('vista_index_pages','vista_index_observations')")).rows.map(r => r.column_name);
      assert.ok(!cols.includes("organisation_id"), "shared index rows carry no organisation");
      await as(pool, service, "insert into vista_index_pages(key, host) values ('shared.example/pricing', 'shared.example')");
      await as(pool, service, "insert into vista_index_observations(key, observed_at, source, status, title, indexable) values ('shared.example/pricing', now(), 'vista', 200, 'Pricing', true)");
      assert.equal((await as(pool, user(ids.outsider), "select title from vista_index_observations")).rows[0].title, "Pricing", "signed-in users read the shared public index");
      await rejects(as(pool, anon, "select * from vista_index_observations"), "42501", "anonymous visitors cannot read the index");
      await rejects(as(pool, user(ids.editorB), "insert into vista_index_watches(organisation_id, host, created_by) values ($1, 'shared.example', $2)", [ids.orgA, ids.editorB]), "42501", "watches stay within the organisation");
      await as(pool, user(ids.editorA), "insert into vista_index_watches(organisation_id, host, created_by) values ($1, 'shared.example', $2)", [ids.orgA, ids.editorA]);
      assert.equal((await as(pool, user(ids.editorB), "select * from vista_index_watches")).rows.length, 0);
    });

    await t.test("browser roles cannot run worker functions, write shared data, read secrets or forge receipts", async () => {
      await pool.query("insert into vista_connections(organisation_id, provider, scopes, secret, connected_by) values ($1, 'google', '{}', 'v1.aaaaaaaaaaaaaaaaaaaa', $2) on conflict do nothing", [ids.orgA, ids.ownerA]);
      const forged = [ids.orgA, ids.ownerA, randomUUID(), new Date().toISOString(), "google", "search-console.sitemap.submit", "https://a.example/sitemap.xml", "{}", "succeeded", "Forged", true, "None"];
      const denied: [string, unknown[]][] = [
        ["select * from vista_spider_claim(1)", []], ["select vista_spider_schedule()", []], ["select vista_spider_finish(1, gen_random_uuid(), null)", []],
        ["select vista_index_retention()", []], ["select public.vista_redact('x')", []],
        ["select vista_record_receipt($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)", forged],
        ["select vista_store_connection($1, 'google', 'x', '{}', 'v1.aaaaaaaaaaaaaaaaaaaa', $2)", [ids.orgA, ids.ownerA]],
        ["insert into vista_action_receipts(organisation_id, approval_id, provider, action, target, outcome, approved_by, approved_at) values ($1, gen_random_uuid(), 'google', 'forged.action', 't', 'succeeded', $2, now())", [ids.orgA, ids.ownerA]],
        ["update vista_action_receipts set outcome = 'succeeded'", []], ["delete from vista_action_receipts", []],
        ["insert into vista_index_pages(key, host) values ('x.example', 'x.example')", []],
        ["insert into vista_index_observations(key, observed_at, source) values ('shared.example/pricing', now(), 'vista')", []],
        ["insert into vista_spider_queue(url, host) values ('https://x.example/', 'x.example')", []],
        ["select * from vista_spider_hosts", []], ["update vista_spider_hosts set last_fetch = null", []],
        ["select secret from vista_connections", []],
        ["insert into vista_connections(organisation_id, provider, secret, connected_by) values ($1, 'hubspot', 'v1.aaaaaaaaaaaaaaaaaaaa', $2)", [ids.orgA, ids.ownerA]],
        ["update vista_connections set scopes = '{}'", []],
      ];
      for (const who of [anon, user(ids.ownerA)]) for (const [sql, params] of denied) await rejects(as(pool, who, sql, params), "42501", who.role + ": " + sql.slice(0, 70));
      for (const table of ["vista_action_receipts", "vista_index_pages", "vista_spider_schedules", "vista_index_watches", "vista_spider_queue"]) await rejects(as(pool, anon, "select * from " + table), "42501", "anon: " + table);
      await rejects(as(pool, anon, "select account from vista_connections"), "42501", "anon: connection metadata");
      await rejects(as(pool, user(ids.editorB), "select vista_select_property($1, 'google', 'sc-domain:a.example')", [ids.orgA]), "42501", "another organisation's property");
      await rejects(as(pool, user(ids.viewerA), "select vista_delete_connection($1, 'google')", [ids.orgA]), "42501", "a viewer cannot disconnect");
      assert.equal((await as(pool, user(ids.editorB), "select account from vista_connections")).rows.length, 0, "connection metadata is tenant-scoped");
      assert.equal((await as(pool, user(ids.viewerA), "select provider from vista_connections")).rows.length, 1);
    });

    await t.test("every function callable by signed-in users enforces membership and role; property selection runs with the caller's rights", async () => {
      const definers = (await pool.query("select p.proname from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prosecdef and has_function_privilege('authenticated', p.oid, 'execute') order by 1")).rows.map(r => r.proname);
      assert.deepEqual(definers, ["vista_cancel_audit", "vista_delete_connection", "vista_enqueue_audit"], "only these definer functions remain callable by signed-in users, each documented in docs/security-advisories.md");
      assert.deepEqual((await pool.query("select p.proname, p.prosecdef from pg_proc p where p.proname in ('vista_select_property', 'vista_select_analytics_property') order by 1")).rows, [{ proname: "vista_select_analytics_property", prosecdef: false }, { proname: "vista_select_property", prosecdef: false }]);
      assert.equal((await pool.query("select count(*)::int as n from pg_policies where tablename = 'vista_spider_hosts'")).rows[0].n, 1, "the service-only host table has an explicit deny policy");
      await pool.query("insert into vista_connections(organisation_id, provider, scopes, secret, connected_by) values ($1, 'google', '{}', 'v1.dddddddddddddddddddd', $2) on conflict do nothing", [ids.orgB, ids.editorB]);
      const callers: [string, Who][] = [["anon", anon], ["viewer of A", user(ids.viewerA)], ["editor of B", user(ids.editorB)], ["non-member", user(ids.outsider)]];
      for (const [label, who] of callers) {
        await rejects(as(pool, who, "select vista_select_property($1, 'google', 'sc-domain:x.example')", [ids.orgA]), "42501", label + ": select property of A");
        await rejects(as(pool, who, "select vista_select_analytics_property($1, 'properties/123456')", [ids.orgA]), "42501", label + ": select GA4 property of A");
        await rejects(as(pool, who, "select vista_delete_connection($1, 'google')", [ids.orgA]), "42501", label + ": disconnect A");
        await rejects(as(pool, who, "select vista_enqueue_audit($1, 'p', 'https://a.example/', gen_random_uuid())", [ids.orgA]), "42501", label + ": enqueue for A");
        assert.equal((await as(pool, who.role === "anon" ? user(ids.outsider) : who, "update vista_connections set property = 'x' where organisation_id = $1 returning 1", [ids.orgA])).rows.length, 0, label + ": direct update reaches no row of A");
      }
      await rejects(as(pool, user(ids.editorA), "update vista_connections set secret = 'v1.eeeeeeeeeeeeeeeeeeee'"), "42501", "only the two property columns are updatable");
      await rejects(as(pool, user(ids.editorA), "update vista_connections set scopes = '{}'"), "42501", "scopes are not updatable");
      assert.equal((await as(pool, user(ids.editorA), "select vista_select_property($1, 'google', 'sc-domain:a.example') as ok", [ids.orgA])).rows[0].ok, true, "an editor of A selects A's property");
      assert.equal((await pool.query("select property from vista_connections where organisation_id = $1 and provider = 'google'", [ids.orgB])).rows[0].property, null, "B is untouched");
      assert.equal((await as(pool, user(ids.editorB), "update vista_connections set property = 'sc-domain:b.example' where organisation_id = $1 returning 1", [ids.orgB])).rows.length, 1, "an editor updates their own organisation's property column directly, as the function does");
      // The history trigger still records revisions after its EXECUTE privilege was revoked from the API roles.
      await as(pool, user(ids.ownerA), "insert into vista_workspaces(organisation_id, payload, updated_by) values ($1, $2, $3)", [ids.orgA, JSON.stringify({ version: 1 }), ids.ownerA]);
      await as(pool, user(ids.editorA), "update vista_workspaces set revision = 2, payload = $1 where organisation_id = $2 and revision = 1", [JSON.stringify({ version: 2 }), ids.orgA]);
      assert.equal((await pool.query("select count(*)::int as n from vista_history where organisation_id = $1", [ids.orgA])).rows[0].n, 2, "history captured for both revisions");
      for (const who of [anon, user(ids.ownerA)]) await rejects(as(pool, who, "select vista_capture_revision()"), "42501", who.role + ": trigger function not executable");
      // Cancelling another organisation's job is a no-op, not an error: the function filters by membership.
      const job = (await pool.query("insert into vista_jobs(organisation_id, created_by, project_id, url, idempotency_key) values ($1, $2, 'p', 'https://a.example/', gen_random_uuid()) returning id", [ids.orgA, ids.ownerA])).rows[0].id;
      for (const who of [user(ids.viewerA), user(ids.editorB), user(ids.outsider)]) assert.equal((await as(pool, who, "select vista_cancel_audit($1) as ok", [job])).rows[0].ok, false);
      assert.equal((await as(pool, user(ids.editorA), "select vista_cancel_audit($1) as ok", [job])).rows[0].ok, true);
    });

    await t.test("GA4 property selection: owners and editors of the organisation only, valid IDs only, cleared on reconnect", async () => {
      const select = (who: Who, org: string, prop: string) => as(pool, who, "select vista_select_analytics_property($1, $2) as ok", [org, prop]).then(r => r.rows[0].ok as boolean);
      await rejects(select(user(ids.viewerA), ids.orgA, "properties/123456"), "42501", "a viewer cannot choose the GA4 property");
      await rejects(select(user(ids.editorB), ids.orgA, "properties/123456"), "42501", "another organisation cannot choose it");
      await rejects(select(anon, ids.orgA, "properties/123456"), "42501", "anonymous visitors cannot call it");
      await rejects(select(user(ids.editorA), ids.orgA, "properties/../x"), "23514", "only GA4 property IDs are stored");
      assert.equal(await select(user(ids.editorA), ids.orgA, "properties/560772567"), true);
      assert.equal((await as(pool, user(ids.viewerA), "select analytics_property from vista_connections where organisation_id = $1", [ids.orgA])).rows[0].analytics_property, "properties/560772567", "members read the selected property");
      assert.equal((await as(pool, user(ids.editorB), "select analytics_property from vista_connections where organisation_id = $1", [ids.orgA])).rows.length, 0);
      await as(pool, service, "select vista_store_connection($1, 'google', 'other@a.example', '{}', 'v1.cccccccccccccccccccc', $2)", [ids.orgA, ids.ownerA]);
      assert.deepEqual((await pool.query("select property, analytics_property from vista_connections where organisation_id = $1 and provider = 'google'", [ids.orgA])).rows[0], { property: null, analytics_property: null }, "reconnecting clears both selections");
      await rejects(as(pool, user(ids.ownerA), "select vista_store_connection($1, 'google', 'x', '{}', 'v1.cccccccccccccccccccc', $2)", [ids.orgA, ids.ownerA]), "42501", "the replaced store function stays server-only");
    });

    await t.test("service role has the privileges the server uses, and receipts stay immutable even for it", async () => {
      for (let i = 0; i < 2; i += 1) {
        await as(pool, service, "insert into vista_index_pages(key, host, last_seen) values ('svc.example', 'svc.example', now()) on conflict (key) do update set last_seen = excluded.last_seen");
        await as(pool, service, "insert into vista_index_observations(key, observed_at, source, status) values ('svc.example', '2026-11-29T03:23:00Z', 'vista', 200) on conflict (key, observed_at, source) do nothing");
      }
      assert.equal((await as(pool, service, "select count(*)::int as n from vista_index_observations where key = 'svc.example'")).rows[0].n, 1);
      assert.equal(typeof (await as(pool, service, "select vista_index_retention() as n")).rows[0].n, "number");
      await as(pool, service, "select * from vista_index_watches");
      assert.equal((await as(pool, service, "select secret from vista_connections where organisation_id = $1", [ids.orgA])).rows.length, 1);
      await as(pool, service, "select * from vista_action_receipts");
      await as(pool, service, "select vista_spider_schedule()");
      await rejects(as(pool, service, "update vista_action_receipts set outcome = 'failed'"), "42501", "service role: update receipts");
      await rejects(as(pool, service, "delete from vista_action_receipts"), "42501", "service role: delete receipts");
      await rejects(as(pool, service, "insert into vista_action_receipts(organisation_id, approval_id, provider, action, target, outcome, approved_by, approved_at) values ($1, gen_random_uuid(), 'google', 'direct.insert', 't', 'succeeded', $2, now())", [ids.orgA, ids.ownerA]), "42501", "service role: receipts only through the recording function");
      await rejects(as(pool, service, "update vista_connections set secret = 'v1.bbbbbbbbbbbbbbbbbbbb'"), "42501", "service role: connections only through their functions");
    });

    await t.test("receipts: approver membership, server times, idempotent approvals, no secrets or contact details", async () => {
      const record = (o: { approver?: string; approval?: string; approved?: string; target?: string; req?: unknown; info?: string } = {}) => as(pool, service,
        "select vista_record_receipt($1, $2, $3, $4, 'google', 'search-console.sitemap.submit', $5, $6, 'succeeded', $7, true, 'Remove the sitemap') as id",
        [ids.orgA, o.approver ?? ids.ownerA, o.approval ?? randomUUID(), o.approved ?? new Date().toISOString(), o.target ?? "https://a.example/sitemap.xml", JSON.stringify(o.req ?? { property: "sc-domain:a.example", sitemap: "https://a.example/sitemap.xml" }), o.info ?? "Google accepted the submission."]).then(r => r.rows[0].id as string);
      await rejects(record({ approver: ids.viewerA }), "42501", "a viewer cannot approve");
      await rejects(record({ approver: ids.editorB }), "42501", "a member of another organisation cannot approve");
      await rejects(record({ approver: ids.outsider }), "42501", "a non-member cannot approve");
      await rejects(record({ approved: new Date(Date.now() - 3600_000).toISOString() }), "22023", "stale approvals are refused");
      await rejects(record({ approved: new Date(Date.now() + 600_000).toISOString() }), "22023", "future approvals are refused");
      await rejects(record({ req: { property: "p", access_token: "ya29.x" } }), "23514", "tokens cannot enter the request");
      await rejects(record({ req: { property: "p", meta: { contactEmail: "a@b.example" } } }), "23514", "contact details cannot enter the request, even nested");
      const approval = randomUUID();
      const id = await record({ approval, approver: ids.editorA, info: "User owner@a.example lacked access; token ya29.abcdefghijklmnop" });
      assert.equal(await record({ approval, approver: ids.editorA }), id, "a repeated approval returns the same receipt");
      await rejects(record({ approval, approver: ids.editorA, target: "https://a.example/other.xml" }), "23505", "an approval cannot be reused for a different action");
      const row = (await pool.query("select approved_by, detail, approved_at <= executed_at as ordered, executed_at > now() - interval '1 minute' as server_time from vista_action_receipts where id = $1", [id])).rows[0];
      assert.deepEqual(row, { approved_by: ids.editorA, detail: "User [email redacted] lacked access; token [token redacted]", ordered: true, server_time: true });
      assert.equal((await pool.query("select count(*)::int as n from vista_action_receipts where approval_id = $1", [approval])).rows[0].n, 1);
      assert.equal((await as(pool, user(ids.viewerA), "select id from vista_action_receipts where id = $1", [id])).rows.length, 1, "members read their organisation's receipts");
      assert.equal((await as(pool, user(ids.editorB), "select id from vista_action_receipts")).rows.length, 0, "other organisations cannot");
      const wp = await as(pool, service, "select vista_record_receipt($1, $2, $3, now(), 'wordpress', 'wordpress.page.title', 'https://a.example/about/', $4, 'succeeded', 'WordPress now holds the new title (read back).', true, 'Revert from this receipt') as id",
        [ids.orgA, ids.ownerA, randomUUID(), JSON.stringify({ site: "https://a.example", kind: "page", id: 7, field: "title", before: "About", after: "About A", revertOf: randomUUID() })]);
      assert.equal(typeof wp.rows[0].id, "string", "WordPress receipts keep the previous value for reverting");
      // HubSpot proposals carry field names and keyed digests, never contact details: accepted by the constraints.
      const lead = leadProposal({ email: "ada@example.org", firstName: "Ada", companyDomain: "example.org", taskSubject: "Call" }, randomBytes(32)).proposal;
      const begun = await as(pool, service, "select * from vista_begin_attempt($1, $2, gen_random_uuid(), now(), $3, $4, $5, $6, $7)", [ids.orgA, ids.ownerA, proposalHash(lead), lead.provider, lead.action, lead.target, JSON.stringify(lead.request)]);
      assert.equal(begun.rows[0].created, true);
      assert.ok(!JSON.stringify((await pool.query("select request from vista_action_attempts where id = $1", [begun.rows[0].attempt_id])).rows[0].request).includes("ada@example.org"));
    });

    await t.test("search history: tenant-private rows written only by the server; movers and series under row-level security", async () => {
      const prop = "sc-domain:shop.example", now = new Date("2026-11-29T10:00:00Z");
      const env = { ...process.env };
      process.env.VISTA_SUPABASE_SERVICE_ROLE_KEY = "service-token";
      const call = restAdapter(pool, { "service-token": service, ["user:" + ids.viewerA]: user(ids.viewerA), ["user:" + ids.editorB]: user(ids.editorB) });
      try {
        // "ibms portfolio" moves from position 9 to 4 in the latest stored week; "lab training" holds at 6.
        const g: GoogleCall = async (_u, init) => {
          const recent = String(JSON.parse(String(init?.body)).startDate) >= "2026-11-20";
          return { rows: [{ keys: ["ibms portfolio"], clicks: recent ? 5 : 1, impressions: 100, ctr: recent ? 0.05 : 0.01, position: recent ? 4 : 9 }, { keys: ["lab training"], clicks: 2, impressions: 50, ctr: 0.04, position: 6 }] };
        };
        const first = await syncSearchHistory({ g, organisationId: ids.orgA, property: prop, call, now, backfillDays: 35 });
        assert.deepEqual([first.from, first.through, first.days, first.rows, first.remaining], ["2026-10-23", "2026-11-22", 31, 62, 4]);
        const second = await syncSearchHistory({ g, organisationId: ids.orgA, property: prop, call, now, backfillDays: 35 });
        assert.deepEqual([second.from, second.through, second.upToDate], ["2026-11-20", "2026-11-26", true], "continues with a three-day overlap");
        assert.equal((await pool.query("select count(*)::int as n from vista_search_history where organisation_id = $1", [ids.orgA])).rows[0].n, 70, "upserts never duplicate a day");
        const movers = await searchMovers("user:" + ids.viewerA, ids.orgA, prop, call);
        assert.deepEqual(movers.map(m => [m.query, Number(m.impressions), m.recent_position, m.base_position, m.change, m.recent_days_observed, m.base_days_observed]), [["ibms portfolio", 3500, 4, 9, -5, 7, 28], ["lab training", 1750, 6, 6, 0, 7, 28]]);
        assert.deepEqual(await searchMovers("user:" + ids.editorB, ids.orgA, prop, call), [], "another organisation sees nothing (caller's rights)");
        await assert.rejects(searchMovers("", ids.orgA, prop, call), (e: { code?: string }) => e.code === "42501", "anonymous visitors cannot call it");
        const trends = await storedTrends("user:" + ids.viewerA, ids.orgA, prop, ["ibms portfolio", "lab training"], 30, call, now);
        assert.equal(trends.since, "2026-10-30");
        assert.deepEqual(trends.trends.map(t => t.points.length), [28, 28]);
        assert.equal(trends.trends[0].signal.basis, "measured"); assert.equal(trends.trends[0].signal.direction, "better");
        assert.deepEqual((await storedTrends("user:" + ids.editorB, ids.orgA, prop, ["ibms portfolio"], 30, call, now)).trends[0].points, []);
        for (const sql of ["insert into vista_search_history(organisation_id, property, day, query, clicks, impressions, ctr, position) values ('" + ids.orgA + "', 'p', current_date, 'q', 1, 1, 0.5, 2)", "update vista_search_history set position = 1", "delete from vista_search_history", "update vista_search_history_sync set synced_through = null", "select vista_search_history_retention()"])
          await rejects(as(pool, user(ids.ownerA), sql), "42501", "owner session: " + sql.slice(0, 40));
        await rejects(as(pool, anon, "select * from vista_search_history"), "42501", "anon: search history");
        assert.equal((await as(pool, user(ids.editorB), "select * from vista_search_history_sync")).rows.length, 0);
        assert.equal((await as(pool, user(ids.viewerA), "select synced_through::text as d from vista_search_history_sync")).rows[0].d, "2026-11-26");
        assert.equal(typeof (await as(pool, service, "select vista_search_history_retention() as n")).rows[0].n, "number");
      } finally { process.env = env; }
    });

    await t.test("attempts: approvals bound to member, proposal, target and expiry; receipts created atomically; never lost when the receipt write fails", async () => {
      const proposal: Proposal = { provider: "wordpress", action: "wordpress.page.title", target: "https://a.example/about/", request: { site: "https://a.example", kind: "page", id: 7, field: "title", before: "About", after: "About A" } };
      const hash = proposalHash(proposal);
      const begin = (o: { approver?: string; approval?: string; approved?: string; hash?: string; target?: string } = {}) => as(pool, service, "select * from vista_begin_attempt($1, $2, $3, $4, $5, $6, $7, $8, $9)",
        [ids.orgA, o.approver ?? ids.editorA, o.approval ?? randomUUID(), o.approved ?? new Date().toISOString(), o.hash ?? hash, proposal.provider, proposal.action, o.target ?? proposal.target, JSON.stringify(proposal.request)]).then(r => r.rows[0] as { attempt_id: string; attempt_status: string; receipt: string | null; created: boolean });
      await rejects(begin({ approver: ids.viewerA }), "42501", "a viewer cannot approve");
      await rejects(begin({ approver: ids.editorB }), "42501", "another organisation cannot approve");
      await rejects(begin({ approved: new Date(Date.now() - 20 * 60_000).toISOString() }), "22023", "an expired approval is refused");
      await rejects(as(pool, service, "select * from vista_begin_attempt($1, $2, gen_random_uuid(), now(), $3, 'wordpress', 'wordpress.page.title', 't', $4)", [ids.orgA, ids.editorA, "f".repeat(64), JSON.stringify({ token: "x" })]), "23514", "no secrets in the request");
      const approval = randomUUID();
      const first = await begin({ approval });
      assert.deepEqual([first.attempt_status, first.created, first.receipt], ["executing", true, null]);
      const again = await begin({ approval });
      assert.deepEqual([again.attempt_id, again.created], [first.attempt_id, false], "the same approval returns the same attempt and must not execute again");
      await rejects(begin({ approval, hash: "e".repeat(64) }), "23505", "an approval cannot be reused for a different proposal");
      await rejects(begin({ approval, target: "https://a.example/other/" }), "23505", "or a different target");
      for (const who of [anon, user(ids.ownerA)]) {
        await rejects(as(pool, who, "select * from vista_begin_attempt($1, $2, gen_random_uuid(), now(), $3, 'wordpress', 'x.y.z', 't', '{}')", [ids.orgA, ids.ownerA, hash]), "42501", who.role + ": begin");
        await rejects(as(pool, who, "select vista_finish_attempt($1, 'succeeded', 'forged', true, 'x')", [first.attempt_id]), "42501", who.role + ": finish");
        await rejects(as(pool, who, "select vista_note_reconcile($1, 'x')", [first.attempt_id]), "42501", who.role + ": note");
        await rejects(as(pool, who, "update vista_action_attempts set status = 'succeeded'"), "42501", who.role + ": direct update");
      }
      // The approval window has long passed when reconciliation finishes: still allowed, and the receipt keeps the original approval.
      await pool.query("update vista_action_attempts set approved_at = now() - interval '3 hours', expires_at = now() - interval '165 minutes' where id = $1", [first.attempt_id]);
      const rid = (await as(pool, service, "select vista_finish_attempt($1, 'succeeded', 'WordPress holds the new title. Contact owner@a.example', true, 'Revert from this receipt', true) as id", [first.attempt_id])).rows[0].id as string;
      const receipt = (await pool.query("select outcome, approved_by, approval_id, detail, reversible, request->>'after' as after from vista_action_receipts where id = $1", [rid])).rows[0];
      assert.deepEqual(receipt, { outcome: "succeeded", approved_by: ids.editorA, approval_id: approval, detail: "Reconciled from the provider's state: WordPress holds the new title. Contact [email redacted]", reversible: true, after: "About A" });
      assert.deepEqual((await pool.query("select status, receipt_id from vista_action_attempts where id = $1", [first.attempt_id])).rows[0], { status: "succeeded", receipt_id: rid });
      await rejects(as(pool, service, "select vista_finish_attempt($1, 'failed', 'x', false, 'x')", [first.attempt_id]), "55000", "an attempt finishes once");
      const replayed = await begin({ approval });
      assert.deepEqual([replayed.attempt_status, replayed.receipt, replayed.created], ["succeeded", rid, false], "a later replay returns the receipt");
      // Ten inconclusive checks close the attempt as unverified, never retried blindly.
      const stuck = await begin();
      for (let i = 0; i < 9; i += 1) assert.equal((await as(pool, service, "select vista_note_reconcile($1, 'WordPress timed out') as s", [stuck.attempt_id])).rows[0].s, "executing");
      assert.equal((await as(pool, service, "select vista_note_reconcile($1, 'WordPress timed out') as s", [stuck.attempt_id])).rows[0].s, "unverified");
      assert.equal((await pool.query("select r.outcome from vista_action_attempts a join vista_action_receipts r on r.id = a.receipt_id where a.id = $1", [stuck.attempt_id])).rows[0].outcome, "unverified");
      assert.equal((await as(pool, user(ids.viewerA), "select count(*)::int as n from vista_action_attempts")).rows[0].n >= 2, true, "members read their organisation's attempts");
      assert.equal((await as(pool, user(ids.editorB), "select count(*)::int as n from vista_action_attempts")).rows[0].n, 0, "other organisations read none");
      // End to end through the server code: the receipt write fails after the provider acted; reconciliation completes it.
      const env = { ...process.env };
      process.env.VISTA_SUPABASE_SERVICE_ROLE_KEY = "service-token";
      try {
        const base = restAdapter(pool, { "service-token": service });
        let failFinish = true;
        const flaky = (async (path: string, init?: RequestInit, token?: string) => { if (failFinish && path.endsWith("vista_finish_attempt")) throw new Error("storage unavailable"); return base(path, init, token); }) as typeof base;
        let providerCalls = 0;
        const outcome = { outcome: "succeeded" as const, detail: "WordPress now holds the new title (read back).", reversible: true, undo: "Revert from this receipt." };
        const lostApproval = randomUUID();
        const run = await executeApproved({ organisationId: ids.orgA, approvalId: lostApproval, approvedBy: ids.ownerA, approvedAt: new Date().toISOString(), proposal, expectedHash: hash }, async () => { providerCalls += 1; return outcome; }, flaky);
        assert.equal(run.state, "pending");
        failFinish = false;
        const repeat = await executeApproved({ organisationId: ids.orgA, approvalId: lostApproval, approvedBy: ids.ownerA, approvedAt: new Date().toISOString(), proposal }, async () => { providerCalls += 1; return outcome; }, flaky);
        assert.equal(repeat.state, "pending", "a repeated request does not execute while the attempt is open");
        assert.equal(providerCalls, 1);
        const rec = await reconcileAttempts({ wordpress: async () => outcome }, { call: base, minutes: 0, organisationId: ids.orgA });
        assert.equal(rec.finished, 1);
        assert.equal((await pool.query("select r.outcome from vista_action_attempts a join vista_action_receipts r on r.id = a.receipt_id where a.approval_id = $1", [lostApproval])).rows[0].outcome, "succeeded", "the executed change is receipted, not lost");
      } finally { process.env = env; }
    });

    await t.test("usage ledger: written only by the server, read by members of the organisation, limits set only by the service role", async () => {
      await rejects(as(pool, user(ids.editorA), "select vista_record_usage($1, 'ai.sampling', 1, '{}')", [ids.orgA]), "42501", "a member cannot record usage");
      await rejects(as(pool, user(ids.ownerA), "insert into vista_usage_events(organisation_id, kind, units) values ($1, 'ai.sampling', 1)", [ids.orgA]), "42501", "or insert it directly");
      await rejects(as(pool, user(ids.ownerA), "insert into vista_entitlements(organisation_id, plan, limits) values ($1, 'enterprise', '{}')", [ids.orgA]), "42501", "or grant its organisation a plan");
      await rejects(as(pool, anon, "select vista_usage_month($1)", [ids.orgA]), "42501", "anonymous callers read nothing");
      await as(pool, service, "select vista_record_usage($1, 'ai.sampling', 3, '{\"model\": \"m\"}')", [ids.orgA]);
      await as(pool, service, "select vista_record_usage($1, 'provider.write', 1, '{}')", [ids.orgB]);
      await rejects(as(pool, service, "select vista_record_usage($1, 'ai.sampling', 1, '{\"email\": \"x\"}')", [ids.orgA]), "23514", "no personal data in the detail");
      await rejects(as(pool, service, "select vista_record_usage($1, 'made.up', 1, '{}')", [ids.orgA]), "23514", "unknown kinds are refused");
      await rejects(as(pool, service, "update vista_usage_events set units = 1"), "42501", "even the service role cannot rewrite the ledger");
      const month = (await as(pool, user(ids.viewerA), "select kind, units::int as units from vista_usage_month($1) order by kind", [ids.orgA])).rows as { kind: string; units: number }[];
      assert.equal(month.find(r => r.kind === "ai.sampling")?.units, 3);
      assert.ok((month.find(r => r.kind === "provider.write")?.units || 0) >= 1, "approved changes made by the earlier server paths (executeApproved) were metered");
      assert.deepEqual((await as(pool, user(ids.editorB), "select kind, units::int as units from vista_usage_month($1)", [ids.orgA])).rows, [], "another organisation's usage is invisible");
      assert.equal((await as(pool, user(ids.editorB), "select count(*)::int as n from vista_usage_events where organisation_id = $1", [ids.orgA])).rows[0].n, 0);
      assert.ok((await as(pool, user(ids.editorB), "select count(*)::int as n from vista_usage_events")).rows[0].n >= 1, "members still read their own organisation's usage");
      await as(pool, service, "insert into vista_entitlements(organisation_id, plan, limits) values ($1, 'starter', '{\"ai.sampling\": 3}')", [ids.orgA]);
      assert.deepEqual((await as(pool, user(ids.viewerA), "select plan, limits from vista_entitlements")).rows, [{ plan: "starter", limits: { "ai.sampling": 3 } }]);
      // The server's view (usage.ts through the PostgREST-equivalent adapter): the owner's limit is reached.
      const env = { ...process.env };
      process.env.VISTA_SUPABASE_SERVICE_ROLE_KEY = "service-token";
      try {
        const { usageState, assertAllowance } = await import("./usage");
        const call = restAdapter(pool, { "service-token": service });
        const state = await usageState(ids.orgA, call);
        assert.deepEqual([state?.plan, state?.limits, state?.used["ai.sampling"]], ["starter", { "ai.sampling": 3 }, 3]);
        await assert.rejects(assertAllowance(ids.orgA, "ai.sampling", 1, call), /3 of 3 answers/);
        assert.equal((await assertAllowance(ids.orgB, "ai.sampling", 1, call))?.limited, false, "no limit set: metered, not limited");
      } finally { process.env = env; }
    });

    await t.test("interventions: owners and editors plan, people cannot record execution or measurement, history is append-only, tenants are isolated", async () => {
      const finding = { id: "title-length", evidenceId: "A-TITLE", engine: 1 as const, title: "Titles are too long", severity: "medium" as const, confidence: "high" as const, evidenceClass: "observed" as const, summary: "Truncated titles.", evidence: ["/about: 78 characters"], recommendation: "Shorten titles.", metric: "Titles within 15–60 characters.", source: "VisTa crawl", collectedAt: "2026-11-28T10:00:00Z", affected: [{ url: "https://a.example/about/", detail: "78" }, { url: "https://a.example/courses/", detail: "91" }], affectedCount: 2, module: "on-page" as const, impact: 3 as const, effort: "low" as const };
      const row = (who: string, org = ids.orgA, f = finding) => interventionRow(f, { organisationId: org, projectId: "p1", investigationId: "inv-1", userId: who, wordpress: true });
      const insert = (who: Who, r: Record<string, unknown>) => as(pool, who, "insert into vista_interventions(" + Object.keys(r).join(", ") + ") values (" + Object.keys(r).map((_, i) => "$" + (i + 1)).join(", ") + ") returning id, status", Object.values(r).map(v => v !== null && typeof v === "object" ? JSON.stringify(v) : v)).then(x => x.rows[0] as { id: string; status: string });
      await rejects(insert(user(ids.viewerA), row(ids.viewerA)), "42501", "a viewer cannot create");
      await rejects(insert(user(ids.editorB), row(ids.editorB)), "42501", "another organisation cannot create in A");
      await rejects(insert(user(ids.editorA), row(ids.ownerA)), "42501", "created_by cannot be forged");
      await rejects(insert(user(ids.editorA), { ...row(ids.editorA), status: "executed" }), "42501", "a new intervention starts as proposed");
      await rejects(insert(user(ids.editorA), { ...row(ids.editorA), evidence: { note: "contact me@a.example", email: "x" } }), "23514", "no contact details in the evidence snapshot");
      const a = await insert(user(ids.editorA), row(ids.editorA));
      await rejects(insert(user(ids.ownerA), row(ids.ownerA)), "23505", "one open intervention per finding and project");
      const b = await insert(user(ids.editorA), row(ids.editorA, ids.orgA, { ...finding, id: "image-alt", title: "Images lack alternative text" }));
      const setStatus = (who: Who, id: string, status: string) => as(pool, who, "update vista_interventions set status = $1 where id = $2 returning status", [status, id]).then(x => x.rows[0]?.status);
      for (const forbidden of ["executed", "measuring", "measured", "in_progress"]) await rejects(setStatus(user(ids.editorA), a.id, forbidden), "42501", "editor: proposed → " + forbidden);
      assert.equal(await setStatus(user(ids.viewerA), a.id, "approved"), undefined, "a viewer's update reaches no row");
      assert.equal(await setStatus(user(ids.editorB), a.id, "approved"), undefined, "nor does another organisation's");
      assert.equal(await setStatus(user(ids.editorA), a.id, "approved"), "approved");
      await rejects(as(pool, user(ids.editorA), "update vista_interventions set targets = '[]' where id = $1", [a.id]), "42501", "targets are not updatable");
      await rejects(as(pool, user(ids.editorA), "update vista_interventions set evidence = '{}' where id = $1", [a.id]), "42501", "evidence is not updatable");
      assert.equal((await as(pool, user(ids.editorA), "update vista_interventions set action_type = 'manual' where id = $1 returning action_type", [a.id])).rows[0].action_type, "manual", "the execution path can change before work starts");
      await as(pool, user(ids.editorA), "update vista_interventions set action_type = 'wordpress.title' where id = $1", [a.id]);
      // Dependencies: same organisation only, and work waits for them.
      await rejects(as(pool, user(ids.editorA), "update vista_interventions set depends_on = array[$1::uuid] where id = $2", [a.id, a.id]), "23503", "an intervention cannot depend on itself");
      await as(pool, user(ids.editorA), "update vista_interventions set depends_on = array[$1::uuid], owner_label = 'Web team', due = '2026-12-15', priority = 80 where id = $2", [a.id, b.id]);
      await setStatus(user(ids.editorA), b.id, "approved");
      await rejects(setStatus(user(ids.editorA), b.id, "in_progress"), "55000", "work waits for the dependency");
      const events = (await pool.query("select kind, detail from vista_intervention_events where intervention_id = $1 order by id", [b.id])).rows;
      assert.deepEqual(events.map(e => e.kind), ["created", "planned", "status"]);
      assert.equal(events[1].detail.owner, "Web team");
      for (const sql of ["insert into vista_intervention_events(intervention_id, organisation_id, kind) values ('" + a.id + "', '" + ids.orgA + "', 'note')", "update vista_intervention_events set kind = 'note'", "delete from vista_intervention_events", "insert into vista_measurements(intervention_id, organisation_id, source, metric, baseline) values ('" + a.id + "', '" + ids.orgA + "', 'crawl', 'xx', '{}')", "select vista_append_event('" + a.id + "', '" + ids.orgA + "', null, 'note', '{}')"])
        await rejects(as(pool, user(ids.ownerA), sql), "42501", "owner session: " + sql.slice(0, 50));
      assert.equal((await as(pool, user(ids.editorB), "select count(*)::int as n from vista_interventions")).rows[0].n, 0, "another organisation sees no interventions");
      assert.equal((await as(pool, user(ids.editorB), "select count(*)::int as n from vista_intervention_events")).rows[0].n, 0, "or their history");
      assert.equal((await as(pool, user(ids.viewerA), "select count(*)::int as n from vista_interventions")).rows[0].n, 2, "members read their organisation's register");
      // The server path: baseline before the change, execution from a receipt, measurement after the window.
      const env = { ...process.env };
      process.env.VISTA_SUPABASE_SERVICE_ROLE_KEY = "service-token";
      try {
        const call = restAdapter(pool, { "service-token": service });
        // The rest of the site (20 unchanged pages, +5%) is the control group for the impact comparison.
        const control = (factor: number) => Array.from({ length: 20 }, (_, i) => ({ keys: ["https://a.example/p" + i + "/"], clicks: Math.round((40 + i * 3) * factor), impressions: Math.round((40 + i * 3) * 25 * factor), position: 12 }));
        const before = { rows: [{ keys: ["https://a.example/about/"], clicks: 100, impressions: 5000, position: 9 }, { keys: ["https://a.example/courses/"], clicks: 50, impressions: 2500, position: 7 }, ...control(1)] };
        const after = { rows: [{ keys: ["https://a.example/about/"], clicks: 160, impressions: 5200, position: 6 }, { keys: ["https://a.example/courses/"], clicks: 60, impressions: 2600, position: 6 }, ...control(1.05)] };
        // Rows by the requested period: the measurement window (from December) or the baseline period before it.
        const g: GoogleCall = async (_url, init) => (String(JSON.parse(String(init?.body)).startDate) >= "2026-12-01" ? after : before);
        const t0 = new Date("2026-11-29T10:00:00Z");
        const base = await captureBaseline({ organisationId: ids.orgA, interventionId: a.id, g, property: "sc-domain:a.example", actor: ids.editorA, call, now: t0 });
        assert.deepEqual(base?.metrics, { clicks: 150, impressions: 7500, ctr: 0.02, position: 8.3, pagesWithData: 2, pages: 2 });
        assert.equal(await captureBaseline({ organisationId: ids.orgA, interventionId: a.id, g, property: "sc-domain:a.example", actor: ids.editorA, call, now: t0 }), null, "one baseline per intervention");
        await rejects(recordExecution({ organisationId: ids.orgB, interventionId: a.id, receiptId: randomUUID(), actor: ids.editorA, call }).catch(e => { throw Object.assign(e, { code: e.status === 404 ? "404" : e.code }); }), "404", "an intervention of another organisation cannot be linked");
        const receipt = (await as(pool, service, "select vista_record_receipt($1, $2, gen_random_uuid(), now(), 'wordpress', 'wordpress.page.title', 'https://a.example/about/', '{}', 'succeeded', 'read back', true, 'revert') as id", [ids.orgA, ids.editorA])).rows[0].id as string;
        assert.deepEqual(await recordExecution({ organisationId: ids.orgA, interventionId: a.id, receiptId: receipt, actor: ids.editorA, call, now: t0 }), { measuring: true });
        const m = (await pool.query("select status, window_start::text, window_end::text, receipt_id from vista_measurements where intervention_id = $1", [a.id])).rows[0];
        assert.deepEqual(m, { status: "scheduled", window_start: "2026-12-02", window_end: "2026-12-29", receipt_id: receipt });
        assert.deepEqual(await measureDue({ organisationId: ids.orgA, g, call, now: new Date("2026-12-20T00:00:00Z") }), { due: 0, measured: 0, insufficient: 0, waiting: 1 }, "not before the window's data is final");
        assert.deepEqual(await measureDue({ organisationId: ids.orgA, g, call, now: new Date("2027-01-02T00:00:00Z") }), { due: 1, measured: 1, insufficient: 0, waiting: 0 });
        const outcome = (await pool.query("select outcome->>'direction' as direction, (outcome->'change'->>'clicks')::int as clicks, outcome->'impact'->>'grade' as grade, (outcome->'impact'->>'lift')::int as lift, (outcome->'impact'->'control'->>'pages')::int as control from vista_measurements where intervention_id = $1", [a.id])).rows[0];
        assert.deepEqual(outcome, { direction: "improved", clicks: 70, grade: "outperformed", lift: 62, control: 20 }, "220 clicks against about 158 expected at the rest of the site's +5%");
        assert.equal((await pool.query("select status from vista_interventions where id = $1", [a.id])).rows[0].status, "measured");
        assert.deepEqual((await pool.query("select kind from vista_intervention_events where intervention_id = $1 order by id", [a.id])).rows.map(r => r.kind), ["created", "status", "baseline", "status", "executed", "status", "status", "measured"], "created, approved, baseline, executed (status and event), measuring, measured (status and outcome event)");
        // A manual action is reported done by a person, then measured; it is never marked executed.
        const manual = await insert(user(ids.editorA), interventionRow({ ...finding, id: "thin-content", title: "Thin content" }, { organisationId: ids.orgA, projectId: "p1", investigationId: null, userId: ids.editorA, wordpress: false }));
        await setStatus(user(ids.editorA), manual.id, "approved");
        await captureBaseline({ organisationId: ids.orgA, interventionId: manual.id, g, property: "sc-domain:a.example", actor: ids.editorA, call, now: t0 });
        assert.equal(await setStatus(user(ids.editorA), manual.id, "reported_done"), "reported_done");
        assert.deepEqual(await scheduleAfterReport({ organisationId: ids.orgA, interventionId: manual.id, call, now: t0 }), { measuring: true });
        assert.equal((await pool.query("select status from vista_interventions where id = $1", [manual.id])).rows[0].status, "measuring");
        assert.equal((await pool.query("select count(*)::int as n from vista_intervention_events where intervention_id = $1 and kind = 'executed'", [manual.id])).rows[0].n, 0, "no execution event for a manual action");
      } finally { process.env = env; }
    });

    await t.test("server code end to end through a PostgREST-equivalent adapter: worker, connection store and receipts", async () => {
      await reset();
      const env = { ...process.env };
      process.env.VISTA_SUPABASE_SERVICE_ROLE_KEY = "service-token";
      const call = restAdapter(pool, { "service-token": service, ["user:" + ids.editorA]: user(ids.editorA), ["user:" + ids.ownerA]: user(ids.ownerA), ["user:" + ids.editorB]: user(ids.editorB) });
      try {
        // The schedule route's upsert, with the editor's own session.
        const rows = ["https://shop.example/pricing", "https://private.example/draft", "https://down.example/"].map(url => ({ organisation_id: ids.orgA, url, every: "7 days", priority: 60, render: false, next_run_at: new Date().toISOString(), created_by: ids.editorA }));
        for (let i = 0; i < 2; i += 1) await call("/rest/v1/vista_spider_schedules?on_conflict=organisation_id,url", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify(rows) }, "user:" + ids.editorA);
        await assert.rejects(call("/rest/v1/vista_spider_schedules?on_conflict=organisation_id,url", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify(rows.map(r => ({ ...r, organisation_id: ids.orgB }))) }, "user:" + ids.editorA), (e: { code?: string }) => e.code === "42501");
        const html = (title: string, extra = "") => "<html><head><title>" + title + "</title>" + extra + "</head><body><h1>" + title + "</h1><p>Plans and prices for teams.</p><a href='https://partner.example/'>Partner</a></body></html>";
        const crawl = (async (url: string) => url.includes("down.example") ? { failure: { url, depth: 1, kind: "dns", message: "The hostname did not resolve.", chain: [] } }
          : { page: analysePage({ url, finalUrl: url, status: 200, chain: [], headers: {}, html: url.includes("private") ? html("Draft", "<meta name='robots' content='noindex'>") : html("Pricing"), fetchedAt: new Date().toISOString(), durationMs: 1, depth: 1 }) }) as never;
        const run = await runSpider({ call, crawl, batch: 4 });
        assert.deepEqual(run, { scheduled: 3, claimed: 3, done: 2, failed: 1, lost: 0, observations: 1, withheld: 1, expired: 0 });
        const index = (await pool.query("select p.key, p.host, o.title, o.links_out from vista_index_pages p join vista_index_observations o using (key) where p.host in ('shop.example', 'private.example', 'down.example')")).rows;
        assert.deepEqual(index.map(r => [r.key, r.host, r.title]), [["shop.example/pricing", "shop.example", "Pricing"]], "only the public, indexable page entered the shared index");
        assert.deepEqual(index[0].links_out, { external: ["https://partner.example/"] });
        assert.deepEqual((await pool.query("select host, status, attempts from vista_spider_queue order by host")).rows, [{ host: "down.example", status: "queued", attempts: 1 }, { host: "private.example", status: "done", attempts: 1 }, { host: "shop.example", status: "done", attempts: 1 }]);
        assert.deepEqual(await runSpider({ call, crawl }), { scheduled: 0, claimed: 0, done: 0, failed: 0, lost: 0, observations: 0, withheld: 0, expired: 0 }, "nothing is due on the next run");

        // Connection store: secrets are written and read only with the service role.
        const cfg = googleOAuthConfig({ GOOGLE_OAUTH_CLIENT_ID: "client", GOOGLE_OAUTH_CLIENT_SECRET: "secret", VISTA_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64") })!;
        const sealed = seal("refresh-token-for-a", cfg.key, credentialAad(ids.orgA, "google"));
        const input = { organisationId: ids.orgA, provider: "google", account: "owner@a.example", scopes: ["openid", "https://www.googleapis.com/auth/webmasters"], sealed };
        await assert.rejects(storeConnection({ ...input, userId: ids.viewerA }, call), (e: { code?: string }) => e.code === "42501", "a viewer cannot connect");
        await storeConnection({ ...input, userId: ids.ownerA }, call);
        const fetcher = (async (_u: string, init: RequestInit) => { assert.match(String(init.body), /refresh_token=refresh-token-for-a/); return new Response(JSON.stringify({ access_token: "ya29.access", expires_in: 3600, scope: input.scopes.join(" ") }), { status: 200 }); }) as typeof fetch;
        const access = await accessToken(cfg, ids.orgA, "google", call, fetcher);
        assert.equal(access.token, "ya29.access"); assert.deepEqual(access.scopes, input.scopes);
        await assert.rejects(call("/rest/v1/vista_connections?select=secret&organisation_id=eq." + ids.orgA, {}, "user:" + ids.ownerA), (e: { code?: string }) => e.code === "42501", "members cannot read the sealed secret");
        assert.equal((await call("/rest/v1/vista_connections?select=provider,account,scopes,property,connected_at&organisation_id=eq." + ids.orgA, {}, "user:" + ids.ownerA) as unknown[]).length, 1);
        assert.equal((await call("/rest/v1/vista_connections?select=provider,account&organisation_id=eq." + ids.orgA, {}, "user:" + ids.editorB) as unknown[]).length, 0);

        // Receipts: recorded by the server after the provider's outcome; members cannot call the writer.
        const receipt: Receipt = { organisationId: ids.orgA, approvalId: randomUUID(), provider: "google", action: "search-console.sitemap.submit", target: "https://shop.example/sitemap.xml", request: { property: "sc-domain:shop.example", sitemap: "https://shop.example/sitemap.xml" }, outcome: "failed", detail: "Google Search Console: User owner@a.example does not have sufficient permission", approvedBy: ids.ownerA, approvedAt: new Date().toISOString(), reversible: true, undo: "Remove the sitemap from the property (Search Console sitemaps.delete)." };
        const id = await recordReceipt(receipt, call);
        assert.equal(await recordReceipt(receipt, call), id, "idempotent per approval");
        const stored = await findReceipt(ids.orgA, receipt.approvalId, call);
        assert.equal(stored?.id, id); assert.equal(stored?.approved_by, ids.ownerA); assert.match(String(stored?.detail), /User \[email redacted\] does not have/);
        assert.equal(await findReceipt(ids.orgA, randomUUID(), call), null);
        const direct = { org: ids.orgA, approver: ids.ownerA, approval: randomUUID(), approved: new Date().toISOString(), prov: "google", act: "search-console.sitemap.submit", tgt: "https://shop.example/sitemap.xml", req: {}, result: "succeeded", info: "Forged", can_undo: true, undo_note: "x" };
        for (const token of ["user:" + ids.ownerA, undefined]) await assert.rejects(call("/rest/v1/rpc/vista_record_receipt", { method: "POST", body: JSON.stringify(direct) }, token), (e: { code?: string }) => e.code === "42501", "a browser session cannot write a receipt");
        await assert.rejects(recordReceipt({ ...receipt, approvalId: randomUUID(), approvedBy: ids.viewerA }, call), (e: { code?: string }) => e.code === "42501", "the approving member must be an owner or editor");
      } finally { process.env = env; }
    });
  } finally { await db.drop(); }
}

for (const mode of ["strict", "supabase"] as const) {
  test("PostgreSQL migration validation (" + (mode === "strict" ? "explicit grants only" : "Supabase default privileges") + ")", { skip, timeout: 120_000 }, t => suite(t, mode));
}
