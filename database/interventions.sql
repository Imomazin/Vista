-- Activation Studio: the tenant-scoped intervention register (mandate WS03 and WS07). Apply once,
-- after attempts.sql. Validated on PostgreSQL 16 by src/lib/database.test.ts; see
-- docs/database-migrations.md.
--
-- An intervention comes from a finding of an investigation. It keeps a snapshot of the originating
-- evidence and the affected targets, an owner, due date, priority and dependencies, and moves through
-- a lifecycle. Members read it; owners and editors create it and plan it. Outcomes that require proof
-- are server-only:
-- * "executed": a provider receipt exists (WordPress, Search Console);
-- * "measuring" and "measured": the baseline and post-change measurement taken by the server.
-- A manual action can only be reported done by a person ("reported_done"); it is never "executed".
-- Every change is appended to an immutable event history.
begin;

create table public.vista_interventions(
 id uuid primary key default gen_random_uuid(),
 organisation_id uuid not null references public.vista_organisations(id) on delete cascade,
 project_id text not null check(length(project_id) between 1 and 80),
 investigation_id text check(length(investigation_id) <= 80),
 finding_rule text not null check(finding_rule ~ '^[a-z0-9][a-z0-9:._-]{1,79}$'),
 evidence_id text check(length(evidence_id) <= 120),
 engine smallint not null check(engine between 1 and 9),
 title text not null check(length(title) between 3 and 300),
 action_type text not null check(action_type in ('wordpress.title','wordpress.excerpt','wordpress.alt-text','search-console.sitemap','manual')),
 targets jsonb not null default '[]' check(jsonb_typeof(targets) = 'array' and jsonb_array_length(targets) <= 50 and octet_length(targets::text) <= 20000),
 evidence jsonb not null default '{}' check(jsonb_typeof(evidence) = 'object' and octet_length(evidence::text) <= 20000
  and not jsonb_path_exists(evidence, '$.** ? (@.type() == "object").keyvalue() ? (@.key like_regex "token|secret|password|passwd|authori[sz]ation|api.?key|cookie|credential|e.?mail|phone" flag "i")')),
 hypothesis text check(length(hypothesis) <= 1000),
 success_metric text check(length(success_metric) <= 300),
 instructions text check(length(instructions) <= 4000),
 priority smallint not null default 50 check(priority between 1 and 100),
 owner_label text check(length(owner_label) <= 120),
 owner_id uuid references auth.users(id),
 due date,
 depends_on uuid[] not null default '{}' check(cardinality(depends_on) <= 20),
 status text not null default 'proposed' check(status in ('proposed','approved','in_progress','reported_done','executed','measuring','measured','deferred','rejected','reverted')),
 created_by uuid not null references auth.users(id),
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now()
);
-- One open intervention per finding and project; a finding can be raised again once closed.
create unique index vista_interventions_open on public.vista_interventions(organisation_id, project_id, finding_rule) where status not in ('measured','deferred','rejected','reverted');
create index vista_interventions_org on public.vista_interventions(organisation_id, project_id, priority desc);

create table public.vista_intervention_events(
 id bigserial primary key,
 intervention_id uuid not null references public.vista_interventions(id) on delete cascade,
 organisation_id uuid not null references public.vista_organisations(id) on delete cascade,
 at timestamptz not null default now(),
 actor uuid,
 kind text not null check(kind in ('created','status','planned','note','executed','baseline','measured')),
 detail jsonb not null default '{}' check(jsonb_typeof(detail) = 'object' and octet_length(detail::text) <= 4000)
);
create index vista_intervention_events_by on public.vista_intervention_events(intervention_id, at);

create table public.vista_measurements(
 id uuid primary key default gen_random_uuid(),
 intervention_id uuid not null references public.vista_interventions(id) on delete cascade,
 organisation_id uuid not null references public.vista_organisations(id) on delete cascade,
 source text not null check(source in ('search-console','ga4','crawl')),
 metric text not null check(length(metric) between 2 and 120),
 scope jsonb not null default '{}' check(jsonb_typeof(scope) = 'object' and octet_length(scope::text) <= 8000),
 baseline jsonb not null check(jsonb_typeof(baseline) = 'object' and octet_length(baseline::text) <= 20000),
 receipt_id uuid references public.vista_action_receipts(id),
 window_start date,
 window_end date,
 outcome jsonb check(outcome is null or (jsonb_typeof(outcome) = 'object' and octet_length(outcome::text) <= 20000)),
 -- baseline: captured before the change; scheduled: the change happened and the window is set.
 status text not null default 'baseline' check(status in ('baseline','scheduled','measured','insufficient')),
 created_at timestamptz not null default now(),
 measured_at timestamptz,
 unique(intervention_id, source),
 check((window_start is null) = (window_end is null) and (window_start is null or window_start <= window_end)),
 check(status = 'baseline' or window_start is not null)
);
create index vista_measurements_due on public.vista_measurements(window_end) where status = 'scheduled';

alter table public.vista_interventions enable row level security;
alter table public.vista_intervention_events enable row level security;
alter table public.vista_measurements enable row level security;
revoke all on public.vista_interventions, public.vista_intervention_events, public.vista_measurements from public, anon, authenticated, service_role;
revoke all on sequence public.vista_intervention_events_id_seq from public, anon, authenticated, service_role;

grant select on public.vista_interventions, public.vista_intervention_events, public.vista_measurements to authenticated;
grant insert(organisation_id, project_id, investigation_id, finding_rule, evidence_id, engine, title, action_type, targets, evidence, hypothesis, success_metric, instructions, priority, owner_label, owner_id, due, depends_on, created_by) on public.vista_interventions to authenticated;
grant update(title, action_type, hypothesis, success_metric, instructions, priority, owner_label, owner_id, due, depends_on, status) on public.vista_interventions to authenticated;
-- The server records execution, baselines and measurements.
grant select, update on public.vista_interventions to service_role;
grant select, insert on public.vista_intervention_events to service_role;
grant usage on sequence public.vista_intervention_events_id_seq to service_role;
grant select, insert, update on public.vista_measurements to service_role;

create policy interventions_read on public.vista_interventions for select to authenticated using (exists(select 1 from public.vista_memberships m where m.organisation_id = vista_interventions.organisation_id and m.user_id = (select auth.uid())));
create policy interventions_insert on public.vista_interventions for insert to authenticated with check (created_by = (select auth.uid()) and status = 'proposed' and exists(select 1 from public.vista_memberships m where m.organisation_id = vista_interventions.organisation_id and m.user_id = (select auth.uid()) and m.role in ('owner','editor')));
create policy interventions_update on public.vista_interventions for update to authenticated
 using (exists(select 1 from public.vista_memberships m where m.organisation_id = vista_interventions.organisation_id and m.user_id = (select auth.uid()) and m.role in ('owner','editor')))
 with check (exists(select 1 from public.vista_memberships m where m.organisation_id = vista_interventions.organisation_id and m.user_id = (select auth.uid()) and m.role in ('owner','editor')));
create policy intervention_events_read on public.vista_intervention_events for select to authenticated using (exists(select 1 from public.vista_memberships m where m.organisation_id = vista_intervention_events.organisation_id and m.user_id = (select auth.uid())));
create policy measurements_read on public.vista_measurements for select to authenticated using (exists(select 1 from public.vista_memberships m where m.organisation_id = vista_measurements.organisation_id and m.user_id = (select auth.uid())));

-- Lifecycle rules and the event history (runs for every role; browser roles are anon and authenticated).
create function public.vista_intervention_guard() returns trigger language plpgsql security definer set search_path = '' as $$
declare
 -- The API role that made the change (SET ROLE survives security definer); anything else is the server.
 server boolean := coalesce(nullif(current_setting('role', true), ''), 'none') not in ('anon', 'authenticated');
 who uuid := auth.uid();
 allowed text[];
begin
 if tg_op = 'INSERT' then
  if exists(select 1 from unnest(new.depends_on) d where not exists(select 1 from public.vista_interventions i where i.id = d and i.organisation_id = new.organisation_id)) then raise exception 'Dependencies must be interventions of the same organisation' using errcode = '23503'; end if;
  return new;
 end if;
 if new.organisation_id <> old.organisation_id or new.project_id <> old.project_id or new.finding_rule <> old.finding_rule or new.created_by <> old.created_by or new.evidence <> old.evidence or new.targets <> old.targets then
  raise exception 'The originating finding, evidence and targets of an intervention are immutable' using errcode = '42501';
 end if;
 -- The execution path (an adapter or manual) can change only before work starts.
 if new.action_type <> old.action_type and old.status not in ('proposed','approved') then raise exception 'The execution path cannot change once work has started' using errcode = '42501'; end if;
 if exists(select 1 from unnest(new.depends_on) d where d = new.id or not exists(select 1 from public.vista_interventions i where i.id = d and i.organisation_id = new.organisation_id)) then raise exception 'Dependencies must be other interventions of the same organisation' using errcode = '23503'; end if;
 if new.status <> old.status then
  -- People plan and report; only the server records execution and measurement.
  allowed := case old.status
   when 'proposed' then array['approved','deferred','rejected']
   when 'approved' then array['in_progress','reported_done','deferred','rejected'] || (case when server then array['executed'] else array[]::text[] end)
   when 'in_progress' then array['reported_done','deferred','approved'] || (case when server then array['executed'] else array[]::text[] end)
   when 'reported_done' then array['in_progress'] || (case when server then array['measuring'] else array[]::text[] end)
   when 'executed' then (case when server then array['measuring','reverted'] else array[]::text[] end)
   when 'measuring' then (case when server then array['measured','reverted'] else array[]::text[] end)
   when 'deferred' then array['proposed']
   else array[]::text[] end;
  if not new.status = any(allowed) then raise exception 'An intervention cannot move from % to %', old.status, new.status using errcode = '42501'; end if;
  if new.status in ('in_progress','reported_done','executed') and exists(select 1 from unnest(new.depends_on) d join public.vista_interventions i on i.id = d where i.status not in ('executed','measuring','measured','reported_done')) then
   raise exception 'Complete the dependencies first' using errcode = '55000';
  end if;
  insert into public.vista_intervention_events(intervention_id, organisation_id, actor, kind, detail) values (new.id, new.organisation_id, who, 'status', jsonb_build_object('from', old.status, 'to', new.status));
 end if;
 if (new.owner_label, new.owner_id, new.due, new.priority, new.depends_on) is distinct from (old.owner_label, old.owner_id, old.due, old.priority, old.depends_on) then
  insert into public.vista_intervention_events(intervention_id, organisation_id, actor, kind, detail) values (new.id, new.organisation_id, who, 'planned', jsonb_build_object('owner', new.owner_label, 'due', new.due, 'priority', new.priority, 'dependencies', cardinality(new.depends_on)));
 end if;
 new.updated_at := now();
 return new;
end; $$;
revoke all on function public.vista_intervention_guard() from public, anon, authenticated, service_role;
create trigger vista_intervention_guard before insert or update on public.vista_interventions for each row execute function public.vista_intervention_guard();

-- The creation event is written after the row exists (and after row-level security accepted it).
create function public.vista_intervention_created() returns trigger language plpgsql security definer set search_path = '' as $$
begin
 insert into public.vista_intervention_events(intervention_id, organisation_id, actor, kind, detail) values (new.id, new.organisation_id, auth.uid(), 'created', jsonb_build_object('status', new.status, 'action', new.action_type));
 return null;
end; $$;
revoke all on function public.vista_intervention_created() from public, anon, authenticated, service_role;
create trigger vista_intervention_created after insert on public.vista_interventions for each row execute function public.vista_intervention_created();

-- Appending events outside the trigger (notes, execution, baselines, measurements) is done by the server
-- after it has checked the member's role; browsers cannot write history directly.
create function public.vista_append_event(intervention uuid, org uuid, actor uuid, what text, info jsonb) returns bigint language sql security definer set search_path = '' as $$
 insert into public.vista_intervention_events(intervention_id, organisation_id, actor, kind, detail)
 select i.id, i.organisation_id, actor, what, coalesce(info, '{}') from public.vista_interventions i where i.id = intervention and i.organisation_id = org
 returning id;
$$;
revoke all on function public.vista_append_event(uuid, uuid, uuid, text, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.vista_append_event(uuid, uuid, uuid, text, jsonb) to service_role;
commit;
