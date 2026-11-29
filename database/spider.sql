-- VisTa Spider: persistent crawl queue, scheduled recrawling and per-host politeness.
-- Apply after foundation.sql and index.sql, in an isolated or preview database first, then production
-- (validated on PostgreSQL 16 by src/lib/database.test.ts; see docs/database-migrations.md).
-- Workers (the cron-invoked /api/spider/worker route, any number in parallel) claim work per host:
-- each claim locks the host's politeness row with FOR UPDATE SKIP LOCKED, then the host's best ready
-- job with FOR UPDATE SKIP LOCKED, stamps the host's last fetch and leases the job. A host is
-- therefore never fetched twice within its crawl delay, never has two unexpired leases, and no job is
-- claimed twice. Finishing is fenced by the lease token; expired leases are reclaimed and the third
-- failed attempt is final. Only public page URLs without query strings or fragments are queued, so
-- tenant-private links (tokens, previews) cannot reach the shared index. Claiming, finishing and
-- scheduling require the server-only service role.
begin;

create table public.vista_spider_queue(
 id bigserial primary key,
 url text not null check(url ~ '^https?://[^/@:?#]+\.[^/@?#]+' and url !~ '[?#]' and length(url) <= 2048),
 host text not null check(length(host) between 3 and 253),
 organisation_id uuid references public.vista_organisations(id) on delete cascade,
 priority integer not null default 50 check(priority between 0 and 100),
 render boolean not null default false,
 status text not null default 'queued' check(status in ('queued','running','done','failed')),
 attempts integer not null default 0 check(attempts between 0 and 3),
 run_after timestamptz not null default now(),
 lease_until timestamptz, lease_token uuid, last_error text,
 created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
-- A URL is pending at most once across all organisations (deduplicated queue). The fetch result is
-- a public-web observation keyed by URL in the shared index and carries no organisation; the queue
-- row's organisation_id only records who first asked, and is visible to that organisation alone.
create unique index vista_spider_pending on public.vista_spider_queue(url) where status in ('queued','running');
create index vista_spider_ready on public.vista_spider_queue(priority desc, run_after) where status = 'queued';
create index vista_spider_org on public.vista_spider_queue(organisation_id, created_at desc);

create table public.vista_spider_hosts(
 host text primary key,
 last_fetch timestamptz,
 crawl_delay_seconds integer not null default 5 check(crawl_delay_seconds between 1 and 600)
);

create table public.vista_spider_schedules(
 organisation_id uuid not null references public.vista_organisations(id) on delete cascade,
 url text not null check(url ~ '^https?://[^/@:?#]+\.[^/@?#]+' and url !~ '[?#]' and length(url) <= 2048),
 every interval not null default interval '7 days' check(every between interval '1 day' and interval '90 days'),
 priority integer not null default 60 check(priority between 0 and 100),
 render boolean not null default false,
 next_run_at timestamptz not null default now(),
 created_by uuid not null references auth.users(id),
 created_at timestamptz not null default now(),
 primary key(organisation_id, url)
);

alter table public.vista_spider_queue enable row level security;
alter table public.vista_spider_hosts enable row level security;
alter table public.vista_spider_schedules enable row level security;
revoke all on public.vista_spider_queue, public.vista_spider_hosts, public.vista_spider_schedules from public, anon, authenticated, service_role;
revoke all on sequence public.vista_spider_queue_id_seq from public, anon, authenticated, service_role;
grant select(id, url, host, organisation_id, priority, render, status, attempts, run_after, last_error, created_at, updated_at) on public.vista_spider_queue to authenticated;
create policy spider_queue_read on public.vista_spider_queue for select to authenticated using (organisation_id is not null and exists(select 1 from public.vista_memberships m where m.organisation_id = vista_spider_queue.organisation_id and m.user_id = (select auth.uid())));
grant select, insert, update, delete on public.vista_spider_schedules to authenticated;
create policy spider_schedules_read on public.vista_spider_schedules for select to authenticated using (exists(select 1 from public.vista_memberships m where m.organisation_id = vista_spider_schedules.organisation_id and m.user_id = (select auth.uid())));
create policy spider_schedules_write on public.vista_spider_schedules for all to authenticated
 using (exists(select 1 from public.vista_memberships m where m.organisation_id = vista_spider_schedules.organisation_id and m.user_id = (select auth.uid()) and m.role in ('owner','editor')))
 with check (created_by = (select auth.uid()) and exists(select 1 from public.vista_memberships m where m.organisation_id = vista_spider_schedules.organisation_id and m.user_id = (select auth.uid()) and m.role in ('owner','editor')));

-- Enqueue due scheduled recrawls (deduplicated against pending jobs); returns how many were queued.
create function public.vista_spider_schedule() returns integer language plpgsql security definer set search_path = '' as $$
declare queued integer;
begin
 with due as (
  update public.vista_spider_schedules s set next_run_at = now() + s.every
  where s.next_run_at <= now()
  returning s.organisation_id, s.url, s.priority, s.render)
 insert into public.vista_spider_queue(url, host, organisation_id, priority, render)
 select d.url, lower(split_part(split_part(d.url, '://', 2), '/', 1)), d.organisation_id, d.priority, d.render from due d
 on conflict do nothing;
 get diagnostics queued = row_count;
 return queued;
end; $$;

-- Claim up to `batch` jobs (1-10), each from a different host, highest priority first.
-- Host rows are the serialisation point: a claim locks the host row (SKIP LOCKED, so parallel workers
-- take different hosts), re-checks the crawl delay on the locked row, locks one ready job of that host
-- (SKIP LOCKED) and stamps last_fetch in the same transaction. A concurrent worker whose snapshot
-- predates that commit re-evaluates the locked host row and sees the new last_fetch, so it skips the
-- host. Hosts with an unexpired lease are not claimed again (one job in flight per host).
create function public.vista_spider_claim(batch integer default 4) returns setof public.vista_spider_queue language plpgsql security definer set search_path = '' as $$
declare
 wanted integer := greatest(1, least(coalesce(batch, 4), 10));
 candidate text;
 job public.vista_spider_queue;
begin
 -- Leases that expired on the final attempt are final failures.
 update public.vista_spider_queue set status = 'failed', last_error = 'Worker lease expired after the final attempt', lease_token = null, lease_until = null, updated_at = now()
  where status = 'running' and lease_until < now() and attempts >= 3;
 -- Every host with work has a politeness row.
 insert into public.vista_spider_hosts(host)
  select distinct q.host from public.vista_spider_queue q
  where q.status in ('queued','running') and not exists(select 1 from public.vista_spider_hosts h where h.host = q.host)
  on conflict (host) do nothing;
 foreach candidate in array array(
  select h.host from public.vista_spider_hosts h
  where (h.last_fetch is null or h.last_fetch <= now() - make_interval(secs => h.crawl_delay_seconds))
   and exists(select 1 from public.vista_spider_queue q where q.host = h.host and q.attempts < 3
    and ((q.status = 'queued' and q.run_after <= now()) or (q.status = 'running' and q.lease_until < now())))
   and not exists(select 1 from public.vista_spider_queue r where r.host = h.host and r.status = 'running' and r.lease_until >= now())
  order by (select max(q.priority) from public.vista_spider_queue q where q.host = h.host and q.status in ('queued','running')) desc nulls last, h.last_fetch nulls first, h.host
  limit wanted
  for update of h skip locked)
 loop
  select q.* into job from public.vista_spider_queue q
   where q.host = candidate and q.attempts < 3
    and ((q.status = 'queued' and q.run_after <= now()) or (q.status = 'running' and q.lease_until < now()))
   order by q.priority desc, q.run_after, q.id
   limit 1
   for update of q skip locked;
  continue when not found;
  update public.vista_spider_hosts set last_fetch = now() where host = candidate;
  update public.vista_spider_queue set status = 'running', attempts = attempts + 1, lease_until = now() + interval '2 minutes', lease_token = gen_random_uuid(), updated_at = now()
   where id = job.id returning * into job;
  return next job;
 end loop;
end; $$;

-- Finish a claimed job; failures retry with back-off until the third attempt.
create function public.vista_spider_finish(job bigint, fence uuid, failure text) returns boolean language plpgsql security definer set search_path = '' as $$
declare changed integer;
begin
 update public.vista_spider_queue set
  status = case when failure is null then 'done' when attempts >= 3 then 'failed' else 'queued' end,
  last_error = left(failure, 300),
  run_after = case when failure is not null then now() + make_interval(secs => attempts * 300) else run_after end,
  lease_until = null, lease_token = null, updated_at = now()
 where id = job and status = 'running' and lease_token = fence and lease_until > now();
 get diagnostics changed = row_count;
 return changed = 1;
end; $$;

revoke all on function public.vista_spider_schedule(), public.vista_spider_claim(integer), public.vista_spider_finish(bigint, uuid, text) from public, anon, authenticated;
grant execute on function public.vista_spider_schedule(), public.vista_spider_claim(integer), public.vista_spider_finish(bigint, uuid, text) to service_role;

commit;
