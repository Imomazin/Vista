-- Durable execution attempts (Activation, mandate WS03). Apply once, after advisories.sql. Validated on
-- PostgreSQL 16 by src/lib/database.test.ts; see docs/database-migrations.md.
--
-- Every approved external action (sitemap submission, WordPress edit, later CRM and campaign writes)
-- is recorded as an attempt before anything is sent to the provider, so it cannot be lost:
-- * begin: the approval is bound to its approving member (owner or editor, checked here), the hash of
--   the exact proposal they saw, its target, an expiry and the approval ID (idempotency key). A
--   repeated approval returns the existing attempt; one reused for a different proposal is refused.
-- * finish: the provider's verified outcome creates the immutable receipt and closes the attempt in
--   one transaction.
-- * If finishing fails (for example, storage is unavailable after the provider has acted), the attempt
--   stays "executing" and reconciliation later reads the provider's state and finishes it. It is never
--   blindly retried.
-- Only the server (service role) begins and finishes attempts; members read their organisation's.
begin;

-- Receipts can also record that the provider accepted a change that could not be read back.
alter table public.vista_action_receipts drop constraint vista_action_receipts_outcome_check;
alter table public.vista_action_receipts add constraint vista_action_receipts_outcome_check check (outcome in ('succeeded','failed','unverified'));

create table public.vista_action_attempts(
 id uuid primary key default gen_random_uuid(),
 organisation_id uuid not null references public.vista_organisations(id) on delete cascade,
 approval_id uuid not null,
 proposal_hash text not null check(proposal_hash ~ '^[0-9a-f]{64}$'),
 provider text not null check(provider ~ '^[a-z][a-z0-9-]{1,39}$'),
 action text not null check(action ~ '^[a-z][a-z0-9.-]{2,79}$'),
 target text not null check(length(target) between 1 and 2048),
 request jsonb not null default '{}' check(jsonb_typeof(request) = 'object' and octet_length(request::text) <= 4000
  and not jsonb_path_exists(request, '$.** ? (@.type() == "object").keyvalue() ? (@.key like_regex "token|secret|password|passwd|authori[sz]ation|api.?key|cookie|credential|e.?mail|phone" flag "i")')),
 approved_by uuid not null references auth.users(id),
 approved_at timestamptz not null,
 expires_at timestamptz not null,
 status text not null default 'executing' check(status in ('executing','succeeded','failed','unverified')),
 receipt_id uuid references public.vista_action_receipts(id),
 detail text check(length(detail) <= 500),
 reconcile_attempts integer not null default 0 check(reconcile_attempts between 0 and 50),
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now(),
 unique(organisation_id, approval_id),
 check(approved_at < expires_at),
 check((status = 'executing') = (receipt_id is null))
);
create index vista_action_attempts_open on public.vista_action_attempts(created_at) where status = 'executing';
create index vista_action_attempts_org on public.vista_action_attempts(organisation_id, created_at desc);
alter table public.vista_action_attempts enable row level security;
revoke all on public.vista_action_attempts from public, anon, authenticated, service_role;
grant select on public.vista_action_attempts to authenticated, service_role;
create policy attempts_read on public.vista_action_attempts for select to authenticated using (exists(select 1 from public.vista_memberships m where m.organisation_id = vista_action_attempts.organisation_id and m.user_id = (select auth.uid())));

-- Begin an approved action (server, service role). Returns the attempt and whether this call created
-- it; only a created attempt may be executed.
create function public.vista_begin_attempt(org uuid, approver uuid, approval uuid, approved timestamptz, proposal text, prov text, act text, tgt text, req jsonb, valid_minutes integer default 15)
returns table(attempt_id uuid, attempt_status text, receipt uuid, created boolean) language plpgsql security definer set search_path = '' as $$
declare
 prior public.vista_action_attempts;
 new_id uuid;
begin
 if org is null or approver is null or approval is null or proposal is null then raise exception 'Organisation, approving user, approval ID and proposal are required' using errcode = '22004'; end if;
 if not exists(select 1 from public.vista_memberships where organisation_id = org and user_id = approver and role in ('owner','editor')) then
  raise exception 'The approving user may not authorise actions for this organisation' using errcode = '42501';
 end if;
 if approved is null or approved > now() + interval '1 minute' or approved < now() - make_interval(mins => greatest(1, least(coalesce(valid_minutes, 15), 60))) then
  raise exception 'The approval has expired; approve the action again' using errcode = '22023';
 end if;
 insert into public.vista_action_attempts(organisation_id, approval_id, proposal_hash, provider, action, target, request, approved_by, approved_at, expires_at)
 values (org, approval, proposal, prov, act, tgt, coalesce(req, '{}'), approver, least(approved, now()), least(approved, now()) + make_interval(mins => greatest(1, least(coalesce(valid_minutes, 15), 60))))
 on conflict (organisation_id, approval_id) do nothing
 returning id into new_id;
 if new_id is not null then return query select new_id, 'executing'::text, null::uuid, true; return; end if;
 select * into prior from public.vista_action_attempts a where a.organisation_id = org and a.approval_id = approval;
 if prior.proposal_hash <> proposal or prior.approved_by <> approver or prior.provider <> prov or prior.action <> act or prior.target <> tgt then
  raise exception 'This approval was already used for a different proposal' using errcode = '23505';
 end if;
 return query select prior.id, prior.status, prior.receipt_id, false;
end; $$;

-- Finish an executing attempt with the provider's verified outcome: creates the receipt and closes the
-- attempt atomically (server, service role). Used both right after execution and by reconciliation.
create function public.vista_finish_attempt(attempt uuid, result text, info text, can_undo boolean, undo_note text, reconciled boolean default false)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
 a public.vista_action_attempts;
 rid uuid;
begin
 if result not in ('succeeded','failed','unverified') then raise exception 'Unknown outcome' using errcode = '22023'; end if;
 select * into a from public.vista_action_attempts where id = attempt for update;
 if not found then raise exception 'Unknown attempt' using errcode = 'P0002'; end if;
 if a.status <> 'executing' then raise exception 'This attempt is already finished' using errcode = '55000'; end if;
 insert into public.vista_action_receipts(organisation_id, approval_id, provider, action, target, request, outcome, detail, approved_by, approved_at, reversible, undo)
 values (a.organisation_id, a.approval_id, a.provider, a.action, a.target, a.request, result,
  left((case when reconciled then 'Reconciled from the provider''s state: ' else '' end) || public.vista_redact(coalesce(info, '')), 500),
  a.approved_by, a.approved_at, coalesce(can_undo, false) and result = 'succeeded', left(public.vista_redact(undo_note), 500))
 returning id into rid;
 update public.vista_action_attempts set status = result, receipt_id = rid, detail = left(public.vista_redact(coalesce(info, '')), 500), updated_at = now(),
  reconcile_attempts = reconcile_attempts + (case when reconciled then 1 else 0 end) where id = attempt;
 return rid;
end; $$;

-- Record an inconclusive reconciliation try (the provider's state could not be read); after 10 tries
-- the attempt is closed as unverified so it is never retried blindly.
create function public.vista_note_reconcile(attempt uuid, info text) returns text language plpgsql security definer set search_path = '' as $$
declare a public.vista_action_attempts;
begin
 select * into a from public.vista_action_attempts where id = attempt for update;
 if not found or a.status <> 'executing' then return coalesce(a.status, 'unknown'); end if;
 if a.reconcile_attempts + 1 >= 10 then
  perform public.vista_finish_attempt(attempt, 'unverified', 'The provider''s state could not be confirmed after repeated checks: ' || coalesce(info, ''), false, 'Check the target in the provider and record the outcome manually.', true);
  return 'unverified';
 end if;
 update public.vista_action_attempts set reconcile_attempts = reconcile_attempts + 1, detail = left(public.vista_redact(coalesce(info, '')), 500), updated_at = now() where id = attempt;
 return 'executing';
end; $$;

revoke all on function public.vista_begin_attempt(uuid, uuid, uuid, timestamptz, text, text, text, text, jsonb, integer), public.vista_finish_attempt(uuid, text, text, boolean, text, boolean), public.vista_note_reconcile(uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.vista_begin_attempt(uuid, uuid, uuid, timestamptz, text, text, text, text, jsonb, integer), public.vista_finish_attempt(uuid, text, text, boolean, text, boolean), public.vista_note_reconcile(uuid, text) to service_role;
commit;
