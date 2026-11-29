-- GA4 property for an organisation's Google connection (R1). Apply after connections.sql, in an
-- isolated or preview database first (validated on PostgreSQL 16 by src/lib/database.test.ts; see
-- docs/database-migrations.md). Additive: one column and one function, nothing existing changes.
-- Members read which GA4 property is selected; owners and editors choose it with their own session,
-- and the server saves it only after a report from that property succeeded with the connection.
begin;
alter table public.vista_connections add column analytics_property text check(analytics_property ~ '^properties/[0-9]{4,25}$');
grant select(analytics_property) on public.vista_connections to authenticated;

create function public.vista_select_analytics_property(org uuid, prop text) returns boolean language plpgsql security definer set search_path = '' as $$
declare changed integer;
begin
 if not exists(select 1 from public.vista_memberships where organisation_id = org and user_id = auth.uid() and role in ('owner','editor')) then raise exception 'Membership does not permit this change' using errcode = '42501'; end if;
 update public.vista_connections set analytics_property = prop where organisation_id = org and provider = 'google';
 get diagnostics changed = row_count; return changed = 1;
end; $$;
revoke all on function public.vista_select_analytics_property(uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.vista_select_analytics_property(uuid, text) to authenticated;

-- Reconnecting may use another Google account, so it clears both selected properties.
create or replace function public.vista_store_connection(org uuid, prov text, acct text, scope_list text[], sealed text, by_user uuid) returns void language plpgsql security definer set search_path = '' as $$
begin
 if not exists(select 1 from public.vista_memberships where organisation_id = org and user_id = by_user and role in ('owner','editor')) then raise exception 'Membership does not permit connecting providers' using errcode = '42501'; end if;
 insert into public.vista_connections(organisation_id, provider, account, scopes, secret, connected_by)
 values (org, prov, left(acct, 320), coalesce(scope_list, '{}'), sealed, by_user)
 on conflict (organisation_id, provider) do update set account = excluded.account, scopes = excluded.scopes, secret = excluded.secret, connected_by = excluded.connected_by, connected_at = now(), property = null, analytics_property = null;
end; $$;
commit;
