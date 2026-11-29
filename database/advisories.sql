-- Supabase advisor follow-up (Issue #35, 29 Nov 2026). Apply once, after search-history.sql. It was
-- validated on PostgreSQL 16 by src/lib/database.test.ts, and docs/security-advisories.md explains
-- every finding. Nothing is removed blindly: each change keeps the behaviour the server relies on.
begin;

-- 1. vista_spider_hosts is service-only by design (only the security-definer worker functions touch
--    it). Make the denial explicit for the API roles instead of relying on "RLS on, no policy".
create policy spider_hosts_no_api_access on public.vista_spider_hosts as restrictive for all to anon, authenticated using (false) with check (false);

-- 2. Property selection no longer needs security definer: it runs with the caller's rights, limited
--    by a column grant (the two property columns only) and an owner/editor update policy.
grant update(property, analytics_property) on public.vista_connections to authenticated;
create policy connections_select_property on public.vista_connections for update to authenticated
 using (exists(select 1 from public.vista_memberships m where m.organisation_id = vista_connections.organisation_id and m.user_id = (select auth.uid()) and m.role in ('owner','editor')))
 with check (exists(select 1 from public.vista_memberships m where m.organisation_id = vista_connections.organisation_id and m.user_id = (select auth.uid()) and m.role in ('owner','editor')));

create or replace function public.vista_select_property(org uuid, prov text, prop text) returns boolean language plpgsql security invoker set search_path = '' as $$
declare changed integer;
begin
 if not exists(select 1 from public.vista_memberships where organisation_id = org and user_id = auth.uid() and role in ('owner','editor')) then raise exception 'Membership does not permit this change' using errcode = '42501'; end if;
 update public.vista_connections set property = left(prop, 300) where organisation_id = org and provider = prov;
 get diagnostics changed = row_count; return changed = 1;
end; $$;

create or replace function public.vista_select_analytics_property(org uuid, prop text) returns boolean language plpgsql security invoker set search_path = '' as $$
declare changed integer;
begin
 if not exists(select 1 from public.vista_memberships where organisation_id = org and user_id = auth.uid() and role in ('owner','editor')) then raise exception 'Membership does not permit this change' using errcode = '42501'; end if;
 update public.vista_connections set analytics_property = prop where organisation_id = org and provider = 'google';
 get diagnostics changed = row_count; return changed = 1;
end; $$;

-- 3. The workspace-history trigger function was revoked from PUBLIC only, so Supabase's default
--    privileges left it executable by anon and authenticated. Calling it directly fails (trigger
--    functions run only as triggers), and triggers do not need EXECUTE when they fire, so revoking it
--    removes the exposure without changing behaviour.
revoke all on function public.vista_capture_revision() from public, anon, authenticated;

commit;
