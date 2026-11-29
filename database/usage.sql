-- Usage metering and entitlements (mandate P4, migration 14). Apply after interventions.sql, in an
-- isolated or preview database first (validated on PostgreSQL 16 by src/lib/database.test.ts).
--
-- Trust model:
-- * Usage events are recorded only by the server (service role) through vista_record_usage, after the
--   metered operation has run. Browser roles cannot write, alter or delete them; members read their
--   organisation's own events.
-- * Entitlements (a plan label and monthly limits per kind of usage) are set only by the service role
--   on the owner's instruction; members read their organisation's. With no row, or no limit for a kind,
--   usage is metered but not limited: VisTa never invents commercial limits.
-- * No personal data or secrets: detail is a small object of non-secret parameters.
-- * Retention: events older than 25 months are removed by vista_usage_retention (service role).
begin;
create table public.vista_usage_events(
 id bigserial primary key,
 organisation_id uuid not null references public.vista_organisations(id) on delete cascade,
 kind text not null check(kind in ('ai.sampling','discovery.ai','provider.write','search-console.request','pagespeed','export')),
 units integer not null check(units between 1 and 100000),
 occurred_at timestamptz not null default now(),
 detail jsonb not null default '{}' check(jsonb_typeof(detail) = 'object' and octet_length(detail::text) <= 1000
  and not jsonb_path_exists(detail, '$.** ? (@.type() == "object").keyvalue() ? (@.key like_regex "token|secret|password|passwd|authori[sz]ation|api.?key|cookie|credential|e.?mail|phone" flag "i")'))
);
create index vista_usage_events_org on public.vista_usage_events(organisation_id, occurred_at desc);

create table public.vista_entitlements(
 organisation_id uuid primary key references public.vista_organisations(id) on delete cascade,
 plan text not null default 'trial' check(plan ~ '^[a-z][a-z0-9-]{1,39}$'),
 limits jsonb not null default '{}' check(jsonb_typeof(limits) = 'object' and octet_length(limits::text) <= 2000),
 updated_at timestamptz not null default now()
);

alter table public.vista_usage_events enable row level security;
alter table public.vista_entitlements enable row level security;
revoke all on public.vista_usage_events, public.vista_entitlements from public, anon, authenticated, service_role;
revoke all on sequence public.vista_usage_events_id_seq from public, anon, authenticated, service_role;
grant select on public.vista_usage_events, public.vista_entitlements to authenticated, service_role;
grant insert, update on public.vista_entitlements to service_role;
create policy usage_read on public.vista_usage_events for select to authenticated using (exists(select 1 from public.vista_memberships m where m.organisation_id = vista_usage_events.organisation_id and m.user_id = (select auth.uid())));
create policy entitlements_read on public.vista_entitlements for select to authenticated using (exists(select 1 from public.vista_memberships m where m.organisation_id = vista_entitlements.organisation_id and m.user_id = (select auth.uid())));

-- The only writer of usage events (server, after the metered operation).
create function public.vista_record_usage(org uuid, what text, amount integer, info jsonb default '{}') returns bigint
language sql security definer set search_path = '' as $$
  insert into public.vista_usage_events(organisation_id, kind, units, detail) values (org, what, amount, coalesce(info, '{}'::jsonb)) returning id
$$;
-- This calendar month's usage by kind (UTC), under the caller's own row-level security.
create function public.vista_usage_month(org uuid) returns table(kind text, units bigint)
language sql stable security invoker set search_path = '' as $$
  select e.kind, sum(e.units)::bigint from public.vista_usage_events e
  where e.organisation_id = org and e.occurred_at >= date_trunc('month', now() at time zone 'utc') at time zone 'utc' group by e.kind
$$;
create function public.vista_usage_retention() returns integer
language sql security definer set search_path = '' as $$
  with gone as (delete from public.vista_usage_events where occurred_at < now() - interval '25 months' returning 1) select count(*)::int from gone
$$;
revoke all on function public.vista_record_usage(uuid, text, integer, jsonb), public.vista_usage_month(uuid), public.vista_usage_retention() from public, anon, authenticated;
grant execute on function public.vista_record_usage(uuid, text, integer, jsonb), public.vista_usage_retention() to service_role;
grant execute on function public.vista_usage_month(uuid) to authenticated, service_role;
commit;
