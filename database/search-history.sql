-- Stored Search Console history for rank tracking (R1). Apply after connections.sql (and the other
-- migrations in docs/database-migrations.md), in an isolated or preview database first (validated on
-- PostgreSQL 16 by src/lib/database.test.ts). Additive: new tables and functions only.
--
-- Google keeps Search Console data for 16 months; VisTa keeps each organisation's own daily rows so
-- position trends continue beyond that. Rows are measured by Google (clicks, impressions, CTR and
-- average position per query and day, web search, final data) and are tenant-private: members read
-- their organisation's rows; only the server, with the service role, writes them. Storage is bounded:
-- at most the top 250 queries by clicks per property and day are kept, for at most 5 years.
begin;

create table public.vista_search_history(
 organisation_id uuid not null references public.vista_organisations(id) on delete cascade,
 property text not null check(length(property) between 3 and 300),
 day date not null,
 query text not null check(length(query) between 1 and 500),
 clicks integer not null check(clicks >= 0),
 impressions integer not null check(impressions >= 0),
 ctr real not null check(ctr between 0 and 1),
 position real not null check(position >= 1),
 recorded_at timestamptz not null default now(),
 primary key(organisation_id, property, day, query)
);
create index vista_search_history_query on public.vista_search_history(organisation_id, property, query, day);

create table public.vista_search_history_sync(
 organisation_id uuid not null references public.vista_organisations(id) on delete cascade,
 property text not null check(length(property) between 3 and 300),
 synced_through date,
 rows_written bigint not null default 0 check(rows_written >= 0),
 last_run timestamptz,
 last_error text check(length(last_error) <= 300),
 primary key(organisation_id, property)
);

alter table public.vista_search_history enable row level security;
alter table public.vista_search_history_sync enable row level security;
revoke all on public.vista_search_history, public.vista_search_history_sync from public, anon, authenticated, service_role;
grant select on public.vista_search_history, public.vista_search_history_sync to authenticated;
create policy search_history_read on public.vista_search_history for select to authenticated using (exists(select 1 from public.vista_memberships m where m.organisation_id = vista_search_history.organisation_id and m.user_id = (select auth.uid())));
create policy search_history_sync_read on public.vista_search_history_sync for select to authenticated using (exists(select 1 from public.vista_memberships m where m.organisation_id = vista_search_history_sync.organisation_id and m.user_id = (select auth.uid())));
-- The server (service role) upserts rows and sync state and applies retention.
grant select, insert, update on public.vista_search_history, public.vista_search_history_sync to service_role;
grant delete on public.vista_search_history to service_role;

-- Movers: average position over the latest `recent_days` stored days against the `base_days` before
-- them, per query, with impressions as weight. Runs with the caller's rights, so row-level security
-- limits it to the caller's own organisations.
create function public.vista_search_movers(org uuid, prop text, recent_days integer default 7, base_days integer default 28, max_rows integer default 50)
returns table(query text, impressions bigint, clicks bigint, recent_position real, base_position real, change real, recent_days_observed integer, base_days_observed integer)
language sql stable security invoker set search_path = '' as $$
 with bounds as (
  select max(h.day) as latest from public.vista_search_history h where h.organisation_id = org and h.property = prop
 ), win as (
  select h.query, h.day, h.impressions, h.clicks, h.position,
   h.day > b.latest - greatest(1, least(recent_days, 90)) as recent
  from public.vista_search_history h, bounds b
  where h.organisation_id = org and h.property = prop
   and h.day > b.latest - greatest(1, least(recent_days, 90)) - greatest(7, least(base_days, 365))
 ), agg as (
  select w.query,
   sum(w.impressions)::bigint as impressions, sum(w.clicks)::bigint as clicks,
   (sum(w.position * w.impressions) filter (where w.recent) / nullif(sum(w.impressions) filter (where w.recent), 0))::real as recent_position,
   (sum(w.position * w.impressions) filter (where not w.recent) / nullif(sum(w.impressions) filter (where not w.recent), 0))::real as base_position,
   (count(*) filter (where w.recent))::integer as recent_days_observed,
   (count(*) filter (where not w.recent))::integer as base_days_observed
  from win w group by w.query
 )
 select a.query, a.impressions, a.clicks, round(a.recent_position::numeric, 1)::real, round(a.base_position::numeric, 1)::real,
  round((a.recent_position - a.base_position)::numeric, 1)::real, a.recent_days_observed, a.base_days_observed
 from agg a
 where a.recent_position is not null and a.base_position is not null
 order by a.impressions desc, a.query
 limit greatest(1, least(max_rows, 200));
$$;

-- Daily series for chosen queries since a date (caller's rights; row-level security applies).
create function public.vista_search_series(org uuid, prop text, queries text[], since date)
returns table(day date, query text, clicks integer, impressions integer, "position" real)
language sql stable security invoker set search_path = '' as $$
 select h.day, h.query, h.clicks, h.impressions, h.position from public.vista_search_history h
 where h.organisation_id = org and h.property = prop and h.query = any(queries[1:20]) and h.day >= since
 order by h.query, h.day;
$$;

-- Retention: rows older than 5 years are removed (server, service role).
create function public.vista_search_history_retention() returns integer language sql security definer set search_path = '' as $$
 with gone as (delete from public.vista_search_history where day < current_date - interval '5 years' returning 1)
 select count(*)::integer from gone;
$$;

revoke all on function public.vista_search_movers(uuid, text, integer, integer, integer), public.vista_search_series(uuid, text, text[], date), public.vista_search_history_retention() from public, anon, authenticated, service_role;
grant execute on function public.vista_search_movers(uuid, text, integer, integer, integer), public.vista_search_series(uuid, text, text[], date) to authenticated;
grant execute on function public.vista_search_history_retention() to service_role;
commit;
