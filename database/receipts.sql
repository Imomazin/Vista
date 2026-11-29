-- Action receipts (R1+): an immutable record of every approved change VisTa makes in a client's
-- systems (sitemap submissions, CMS edits, CRM writes, campaign changes). Apply after foundation.sql.
-- Members read their organisation's receipts; owners and editors record them through an RPC that
-- stamps the approving user; receipts are never updated or deleted by browser roles.
begin;
create table public.vista_action_receipts(
 id uuid primary key default gen_random_uuid(),
 organisation_id uuid not null references public.vista_organisations(id) on delete cascade,
 provider text not null check(length(provider) between 2 and 40),
 action text not null check(length(action) between 3 and 80),
 target text not null check(length(target) <= 2048),
 request jsonb not null default '{}' check(octet_length(request::text) <= 20000),
 outcome text not null check(outcome in ('succeeded','failed')),
 detail text check(length(detail) <= 500),
 approved_by uuid not null references auth.users(id),
 approved_at timestamptz not null,
 executed_at timestamptz not null default now(),
 reversible boolean not null default false,
 undo text check(length(undo) <= 500)
);
create index vista_action_receipts_org on public.vista_action_receipts(organisation_id, executed_at desc);
alter table public.vista_action_receipts enable row level security;
revoke all on public.vista_action_receipts from public, anon, authenticated;
grant select on public.vista_action_receipts to authenticated;
create policy receipts_read on public.vista_action_receipts for select to authenticated using (exists(select 1 from public.vista_memberships m where m.organisation_id = vista_action_receipts.organisation_id and m.user_id = (select auth.uid())));

create function public.vista_record_receipt(org uuid, prov text, act text, tgt text, req jsonb, result text, info text, approved timestamptz, can_undo boolean, undo_note text) returns uuid language plpgsql security definer set search_path = '' as $$
declare rid uuid;
begin
 if not exists(select 1 from public.vista_memberships where organisation_id = org and user_id = auth.uid() and role in ('owner','editor')) then raise exception 'Membership does not permit recording actions' using errcode = '42501'; end if;
 if approved is null or approved > now() + interval '1 minute' or approved < now() - interval '1 day' then raise exception 'Approval time is not valid'; end if;
 insert into public.vista_action_receipts(organisation_id, provider, action, target, request, outcome, detail, approved_by, approved_at, reversible, undo)
 values (org, prov, act, tgt, coalesce(req, '{}'), result, left(info, 500), auth.uid(), approved, coalesce(can_undo, false), left(undo_note, 500)) returning id into rid;
 return rid;
end; $$;
revoke all on function public.vista_record_receipt(uuid, text, text, text, jsonb, text, text, timestamptz, boolean, text) from public, anon, authenticated;
grant execute on function public.vista_record_receipt(uuid, text, text, text, jsonb, text, text, timestamptz, boolean, text) to authenticated;
commit;
