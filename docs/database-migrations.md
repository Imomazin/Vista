# Database migrations: order, validation and production application

This page covers the migrations that production Supabase does not have yet. Four of them (`index.sql`, `spider.sql`, `connections.sql`, `receipts.sql`) were corrected and validated for [Issue #46](https://github.com/imomazin/vista/issues/46). The fifth, `connections-analytics.sql`, is an additive migration for GA4 tenant reports. Validation used isolated PostgreSQL only, with no paid resources.

## Exact order

| # | File | Production state (29 Nov 2026) | Depends on |
|---|---|---|---|
| 1 | `database/foundation.sql` | Applied | Supabase `auth` |
| 2 | `database/jobs.sql` | Applied | 1 |
| 3 | `database/ai-exposure.sql` | Applied | 1 |
| 4 | `database/google-reports.sql` | Applied | 1 |
| 5 | `database/index.sql` | **Not applied** | 1 |
| 6 | `database/spider.sql` | **Not applied** | 1, 5 |
| 7 | `database/connections.sql` | **Not applied** | 1 |
| 8 | `database/receipts.sql` | **Not applied** | 1 |
| 9 | `database/connections-analytics.sql` | **Not applied** | 7 |
| check | `database/verify-new-migrations.sql` | Read-only | 5–9 |

Each migration runs in one transaction (`begin … commit`). It either applies completely or not at all. Each one creates only new objects, so it changes nothing that already exists.

## What Issue #46 changed

1. **Spider claim (`spider.sql`).** The old claim used `SELECT DISTINCT ON (host) … FOR UPDATE SKIP LOCKED`, which PostgreSQL rejects with `0A000: FOR UPDATE is not allowed with DISTINCT clause`. The validation suite reproduces that error from the old design, kept in `database/test/previous-spider-claim.sql`. The new claim works in four steps:
   - It locks the politeness row of each eligible host with `FOR UPDATE SKIP LOCKED`.
   - For each locked host, it locks that host's best ready job with a separate `FOR UPDATE SKIP LOCKED`.
   - It stamps the host's `last_fetch` and leases the job, all in the same transaction.
   - A worker whose snapshot is older than that commit re-reads the locked host row, sees the new `last_fetch` and skips the host.

   The result:
   - A host is never fetched twice within its crawl delay.
   - A host never has two unexpired leases.
   - No job is claimed twice.
   - Completions are fenced by the lease token.
   - Expired leases are reclaimed, failures back off, and an expired lease on the third attempt is a final failure.
2. **Shared index boundary.**
   - Schedules and the queue refuse URLs with query strings or fragments, so tokenised or preview links cannot be queued.
   - The worker writes to the shared index only pages that are publicly indexable: 2xx, no `noindex`, no query string and no credentials. Other pages complete their job but are counted as `withheld`.
   - A URL is queued once across all organisations. The observation carries no organisation, and each queue row is visible only to the organisation that queued it.
3. **Receipts (`receipts.sql`).**
   - `vista_record_receipt` runs only with the service role. Browser roles cannot execute it, and cannot insert, update or delete receipts.
   - The server passes the approving member it authenticated, and the function checks that this member is an owner or editor.
   - Each approval carries an approval ID, an idempotency key unique per organisation. A repeated call returns the same receipt; reusing an approval ID for a different action is refused.
   - `approved_at` is the server's time and must fall within the 15 minutes before recording. `executed_at` is the database's time.
   - Requests whose keys look like credentials or contact details are refused, and email addresses and OAuth tokens in provider messages are redacted.
   - The sitemap route records the receipt only after Google has answered. It confirms a success by reading the sitemap back. A repeated approval ID returns the existing receipt without resubmitting.
4. **Explicit grants.**
   - Each new table and sequence revokes all privileges from `public`, `anon`, `authenticated` and `service_role`, then grants only what the server uses.
   - The service role gets:
     - upsert on `vista_index_pages`;
     - insert on `vista_index_observations`, plus usage of its sequence;
     - select on `vista_index_watches`;
     - read on `vista_connections`, including the sealed secret;
     - select on receipts;
     - execute on the worker, retention, connection-store and receipt functions, including `vista_index_retention`.
   - Receipts are immutable even for the service role.
5. **Column type fix found by the validation.** `vista_index_observations.signature` is now `bigint[]`. VisTa's MinHash values are unsigned 32-bit numbers, for example 2184411901, which overflow `integer[]`. The worker's first insert would have failed in production.
6. **Scheduled monitoring stays off.** The worker and the scheduling endpoint require `VISTA_SPIDER_ENABLED=1` in addition to the Supabase service role and `CRON_SECRET`. The secrets already set in Vercel do not start scheduled monitoring.

## Validation (no paid resources)

```bash
npm run test:database
```

`scripts/validate-database.sh` starts a private PostgreSQL cluster in a temporary directory. The cluster uses a Unix socket only and no TCP. The script runs `src/lib/database.test.ts` and then deletes the cluster. CI runs the same suite on every pull request, against a `postgres:16` service container in GitHub Actions.

The suite builds two throwaway databases:

- **strict:** no default privileges, so only the migrations' explicit grants count;
- **supabase:** Supabase's default privileges, which grant everything to `anon`, `authenticated` and `service_role`, so the migrations' revocations must close them.

Both databases get `database/test/supabase-shim.sql`, which provides the Supabase roles, `auth.users` and `auth.uid()` from the request JWT claims. Then all nine migrations are applied in the order above. The same twelve checks run against both:

| Check | Result on PostgreSQL 16.15 (29 Nov 2026) |
|---|---|
| All nine migrations apply in order; RLS on every new table | Pass (both modes) |
| `verify-new-migrations.sql` reports all 12 checks as passed | Pass |
| Previous claim design fails with SQLSTATE 0A000 | Reproduced |
| One job per host, highest priority first, crawl delay (including a 600-second delay), one lease in flight per host, batch clamped to 1–10 | Pass |
| Expired leases reclaimed and fenced, back-off of `attempts × 300` seconds, third attempt final, a job completes once | Pass |
| An open claim's host is skipped, not waited for. 12 simultaneous claims never share a host or a job. 12 workers claiming and finishing for 3.2 seconds claimed 120 jobs on 30 hosts with no job twice; the smallest gap between two fetches of one host was 1.000 s against a 1-second delay | Pass (both modes) |
| Schedules: editors only, within their organisation; `created_by` cannot be forged; query strings and fragments refused; one queued job for a URL scheduled by two organisations; queue row visible only to its organisation; lease tokens unreadable; shared index has no organisation column | Pass |
| `anon` and `authenticated` (as an owner) are refused 18 operations each: worker RPCs, retention, receipt and connection writers, receipt insert/update/delete, shared-index writes, queue and host access, the connection secret, and connection writes | Pass (both modes) |
| The service role can do what the server needs (index upserts with the sequence, retention, secrets, receipts read), but cannot insert, update or delete receipts directly or alter connections | Pass (both modes) |
| Receipts: viewers, other organisations and non-members cannot approve; stale or future approvals refused; credential or contact keys refused, even nested; idempotent per approval; reuse for a different action refused; email and token redacted; members read only their own organisation's receipts | Pass |
| GA4 property selection (`connections-analytics.sql`): only owners and editors of the organisation; only `properties/<digits>`; members read the selection; reconnecting clears both selections; the replaced store function stays server-only | Pass (both modes) |
| End to end (see the note below): the schedule upsert with the editor's session, then `runSpider`. Result: 3 scheduled, 3 claimed, 2 done, 1 failed and queued for retry, 1 observation, 1 noindex page withheld, nothing due on the next run. Also: `storeConnection` and `accessToken` with the service role; members cannot read the secret; `recordReceipt` and `findReceipt` work; browser sessions cannot write receipts | Pass (both modes) |

**About the end-to-end check.** It runs VisTa's server code (`runSpider`, `storeConnection`, `accessToken`, `recordReceipt` and `findReceipt`) against the database through a PostgREST-equivalent adapter that reproduces PostgREST's behaviour:

- the database role and JWT claims taken from the token;
- RPC named arguments;
- `on_conflict` upserts;
- `eq` filters.

It is not PostgREST itself, so the Supabase API path is confirmed by the production smoke test below.

## Applying to production

Do these steps in order. Until step 6, nothing turns on scheduled monitoring.

1. **Optional preview.** Supabase branching is a paid feature and is not used. The isolated validation above replaces it.
2. **Apply the migrations.** In the Supabase SQL editor, run `index.sql`, `spider.sql`, `connections.sql`, `receipts.sql` and `connections-analytics.sql`, one at a time, in that order. Each must end with `COMMIT`. If one fails, it rolls back by itself: stop and report the error.
3. **Verify.** Run `database/verify-new-migrations.sql`. All 12 rows must show `ok = true`.
4. **Check the service role key.** Confirm that `VISTA_SUPABASE_SERVICE_ROLE_KEY` is set in Vercel (Production). `CRON_SECRET` and `VISTA_TOKEN_ENCRYPTION_KEY` are already set.
5. **Connection smoke test.** This needs the Google OAuth client. Follow the R1 smoke test in [provider-setup.md](provider-setup.md): connect, choose a property, then disconnect. A sitemap submission must return a receipt with an approval ID, and submitting the same confirmation again must return `replayed: true`.
6. **Worker smoke test.** This turns scheduled monitoring on:
   1. Set `VISTA_SPIDER_ENABLED=1` in Vercel and redeploy.
   2. Call the worker once with the cron secret:
      ```bash
      curl -s -H "Authorization: Bearer $CRON_SECRET" https://vista.ambidexters.com/api/spider/worker
      ```
      Expect `configured: true` and `claimed: 0`.
   3. Schedule one public page from *Monitoring*, then call the worker again. Expect `claimed: 1` and `observations: 1`.
   4. Confirm the row in `vista_index_observations`.

   If any step fails, remove `VISTA_SPIDER_ENABLED` and redeploy; the daily cron then reports `configured: false`.

## Rollback

The new migrations only add objects. Before any data matters, run this to undo them, in reverse order:

```sql
begin;
drop function if exists public.vista_select_analytics_property(uuid, text);
drop function if exists public.vista_record_receipt(uuid, uuid, uuid, timestamptz, text, text, text, jsonb, text, text, boolean, text), public.vista_redact(text);
drop table if exists public.vista_action_receipts;
drop function if exists public.vista_store_connection(uuid, text, text, text[], text, uuid), public.vista_select_property(uuid, text, text), public.vista_delete_connection(uuid, text);
drop table if exists public.vista_connections;
drop function if exists public.vista_spider_schedule(), public.vista_spider_claim(integer), public.vista_spider_finish(bigint, uuid, text);
drop table if exists public.vista_spider_schedules, public.vista_spider_hosts, public.vista_spider_queue;
drop function if exists public.vista_index_retention();
drop table if exists public.vista_index_watches, public.vista_index_observations, public.vista_index_pages;
commit;
```
