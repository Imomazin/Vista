-- Action receipts (R1+): an immutable record of every approved change VisTa makes in a client's
-- systems (sitemap submissions, CMS edits, CRM writes, campaign changes). Apply after foundation.sql,
-- in an isolated or preview database first (validated on PostgreSQL 16 by src/lib/database.test.ts;
-- see docs/database-migrations.md).
--
-- Trust model:
-- * Receipts are written only by the server, with the service role, after the provider has answered.
--   Browser roles (anon, authenticated) cannot insert, update or delete receipts or call the writer,
--   so a member cannot forge a provider, target, outcome or time.
-- * The server passes the approving user it authenticated; the writer checks that the user is an
--   owner or editor of the organisation at the time of recording.
-- * Each approval has an approval ID (idempotency key): one receipt per approval, a repeated call
--   returns the same receipt, and reusing an approval for a different action is refused.
-- * Times come from the server: executed_at is the database time of recording and approved_at (the
--   server's time when it accepted the approval) must lie within the 15 minutes before it.
-- * No secrets or personal data: the request is a small JSON object of non-secret parameters (keys
--   that look like credentials or contact details are refused), and email addresses and OAuth tokens
--   in provider messages are redacted.
-- Members read their organisation's receipts. Nobody updates or deletes them through the API.
begin;
create table public.vista_action_receipts(
 id uuid primary key default gen_random_uuid(),
 organisation_id uuid not null references public.vista_organisations(id) on delete cascade,
 approval_id uuid not null,
 provider text not null check(provider ~ '^[a-z][a-z0-9-]{1,39}$'),
 action text not null check(action ~ '^[a-z][a-z0-9.-]{2,79}$'),
 target text not null check(length(target) between 1 and 2048),
 request jsonb not null default '{}' check(jsonb_typeof(request) = 'object' and octet_length(request::text) <= 4000
  and not jsonb_path_exists(request, '$.** ? (@.type() == "object").keyvalue() ? (@.key like_regex "token|secret|password|passwd|authori[sz]ation|api.?key|cookie|credential|e.?mail|phone" flag "i")')),
 outcome text not null check(outcome in ('succeeded','failed')),
 detail text check(length(detail) <= 500),
 approved_by uuid not null references auth.users(id),
 approved_at timestamptz not null,
 executed_at timestamptz not null default now(),
 reversible boolean not null default false,
 undo text check(length(undo) <= 500),
 unique(organisation_id, approval_id),
 check(approved_at <= executed_at)
);
create index vista_action_receipts_org on public.vista_action_receipts(organisation_id, executed_at desc);
alter table public.vista_action_receipts enable row level security;
revoke all on public.vista_action_receipts from public, anon, authenticated, service_role;
grant select on public.vista_action_receipts to authenticated;
-- The server looks receipts up by approval ID (idempotent replays); it writes only through the function.
grant select on public.vista_action_receipts to service_role;
create policy receipts_read on public.vista_action_receipts for select to authenticated using (exists(select 1 from public.vista_memberships m where m.organisation_id = vista_action_receipts.organisation_id and m.user_id = (select auth.uid())));

-- Redact email addresses and Google OAuth tokens from provider messages.
create function public.vista_redact(message text) returns text language sql immutable set search_path = '' as $$
 select regexp_replace(regexp_replace(message, '[^\s@<>"'']+@[^\s@<>"'']+\.[A-Za-z]{2,}', '[email redacted]', 'g'), '(ya29\.|1//)[A-Za-z0-9._/-]{8,}', '[token redacted]', 'g')
$$;
revoke all on function public.vista_redact(text) from public, anon, authenticated, service_role;

-- Record the receipt for an approved action after the provider answered (server, service role only).
create function public.vista_record_receipt(org uuid, approver uuid, approval uuid, approved timestamptz, prov text, act text, tgt text, req jsonb, result text, info text, can_undo boolean, undo_note text) returns uuid language plpgsql security definer set search_path = '' as $$
declare
 rid uuid;
 prior public.vista_action_receipts;
begin
 if org is null or approver is null or approval is null then raise exception 'Organisation, approving user and approval ID are required' using errcode = '22004'; end if;
 if not exists(select 1 from public.vista_memberships where organisation_id = org and user_id = approver and role in ('owner','editor')) then
  raise exception 'The approving user may not authorise actions for this organisation' using errcode = '42501';
 end if;
 if approved is null or approved > now() + interval '1 minute' or approved < now() - interval '15 minutes' then raise exception 'Approval time is not valid' using errcode = '22023'; end if;
 insert into public.vista_action_receipts(organisation_id, approval_id, provider, action, target, request, outcome, detail, approved_by, approved_at, reversible, undo)
 values (org, approval, prov, act, tgt, coalesce(req, '{}'), result, left(public.vista_redact(info), 500), approver, least(approved, now()), coalesce(can_undo, false), left(public.vista_redact(undo_note), 500))
 on conflict (organisation_id, approval_id) do nothing
 returning id into rid;
 if rid is null then
  select * into prior from public.vista_action_receipts where organisation_id = org and approval_id = approval;
  if prior.approved_by <> approver or prior.provider <> prov or prior.action <> act or prior.target <> tgt then
   raise exception 'This approval was already used for a different action' using errcode = '23505';
  end if;
  rid := prior.id;
 end if;
 return rid;
end; $$;
revoke all on function public.vista_record_receipt(uuid, uuid, uuid, timestamptz, text, text, text, jsonb, text, text, boolean, text) from public, anon, authenticated;
grant execute on function public.vista_record_receipt(uuid, uuid, uuid, timestamptz, text, text, text, jsonb, text, text, boolean, text) to service_role;
commit;
