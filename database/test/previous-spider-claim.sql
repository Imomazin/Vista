-- Evidence fixture for Issue #46: the previous VisTa Spider claim design, kept only so the validation
-- suite can show that PostgreSQL rejects it (SQLSTATE 0A000: FOR UPDATE is not allowed with DISTINCT
-- clause). It is created under a different name in throwaway test databases and is never a migration.
create function public.vista_spider_claim_previous(batch integer default 4) returns setof public.vista_spider_queue language plpgsql security definer set search_path = '' as $$
begin
 update public.vista_spider_queue set status = 'failed', last_error = 'Worker lease expired after the final attempt', lease_token = null, lease_until = null, updated_at = now()
  where status = 'running' and lease_until < now() and attempts >= 3;
 return query
 with picked as (
  select distinct on (q.host) q.id, q.host from public.vista_spider_queue q
  left join public.vista_spider_hosts h on h.host = q.host
  where ((q.status = 'queued' and q.run_after <= now()) or (q.status = 'running' and q.lease_until < now())) and q.attempts < 3
   and (h.last_fetch is null or h.last_fetch < now() - make_interval(secs => h.crawl_delay_seconds))
  order by q.host, q.priority desc, q.run_after
  for update of q skip locked),
 limited as (select p.id, p.host from picked p join public.vista_spider_queue q2 on q2.id = p.id order by q2.priority desc, q2.run_after limit greatest(1, least(batch, 10))),
 touched as (insert into public.vista_spider_hosts(host, last_fetch) select l.host, now() from limited l on conflict (host) do update set last_fetch = now() returning 1)
 update public.vista_spider_queue q set status = 'running', attempts = q.attempts + 1, lease_until = now() + interval '2 minutes', lease_token = gen_random_uuid(), updated_at = now()
 from limited l where q.id = l.id returning q.*;
end; $$;
