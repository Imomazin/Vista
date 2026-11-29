-- Optional native durable request protection (migration 15).
-- No new paid provider; service-role-only, hashed identifiers, fixed windows.
begin;
create table public.vista_request_limits(
 key_hash text primary key check(key_hash ~ '^[a-f0-9]{64}$'),
 hits integer not null check(hits between 1 and 1000000000),
 expires_at timestamptz not null
);
create index vista_request_limits_expiry on public.vista_request_limits(expires_at);
alter table public.vista_request_limits enable row level security;
revoke all on public.vista_request_limits from public, anon, authenticated, service_role;
grant select, insert, update, delete on public.vista_request_limits to service_role;
create policy request_limits_no_browser_access on public.vista_request_limits as restrictive for all to anon, authenticated using (false) with check (false);

-- Row-level atomic increment across all application instances. No raw IP is persisted.
create function public.vista_take_request_limit(p_key text, p_window_seconds integer)
returns table(hits integer, retry_after integer)
language plpgsql security invoker set search_path = '' as $$
declare
 stamp timestamptz := clock_timestamp();
 total integer;
 expiry timestamptz;
begin
 if p_key is null or p_key !~ '^[a-f0-9]{64}$' or p_window_seconds is null or p_window_seconds not between 1 and 86400 then
  raise exception 'Invalid request counter' using errcode = '22023';
 end if;
 insert into public.vista_request_limits as c(key_hash,hits,expires_at)
 values(p_key,1,stamp+make_interval(secs => p_window_seconds))
 on conflict(key_hash) do update set
   hits=case when c.expires_at <= stamp then 1 else least(c.hits+1,1000000000) end,
   expires_at=case when c.expires_at <= stamp then stamp+make_interval(secs => p_window_seconds) else c.expires_at end
 returning c.hits,c.expires_at into total,expiry;
 -- Opportunistic, bounded expiry cleanup; avoid waiting for concurrent counters.
 delete from public.vista_request_limits as c
 where c.key_hash in (select x.key_hash from public.vista_request_limits x
  where x.expires_at <= stamp and x.key_hash <> p_key order by x.expires_at limit 32 for update skip locked);
 return query select total,greatest(1,ceil(extract(epoch from expiry-clock_timestamp()))::integer);
end;
$$;
revoke all on function public.vista_take_request_limit(text,integer) from public, anon, authenticated, service_role;
grant execute on function public.vista_take_request_limit(text,integer) to service_role;
commit;
