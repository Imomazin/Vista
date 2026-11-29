-- Read-only check after applying index.sql, spider.sql, connections.sql, receipts.sql (Issue #46) and
-- connections-analytics.sql, search-history.sql, advisories.sql, attempts.sql, interventions.sql and usage.sql.
-- 17 checks: the rows for migrations not yet applied read false (not an error).
-- Run it in the Supabase SQL editor: every row must show ok = true. It reads only the catalogue and
-- changes nothing. The same script runs in src/lib/database.test.ts against both validation databases.
with checks(check_name, ok) as (values
 ('all eight new tables exist with row-level security',
  (select count(*) = 8 and bool_and(relrowsecurity) from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r'
    and relname in ('vista_index_pages','vista_index_observations','vista_index_watches','vista_spider_queue','vista_spider_hosts','vista_spider_schedules','vista_connections','vista_action_receipts'))),
 ('spider claim locks host rows (no DISTINCT ON with FOR UPDATE)',
  (select prosrc !~* 'distinct\s+on' and prosrc ~* 'for update of h skip locked' and prosrc ~* 'for update of q skip locked' from pg_proc where oid = 'public.vista_spider_claim(integer)'::regprocedure)),
 ('browser roles cannot execute worker, retention or connection-store functions',
  not (has_function_privilege('anon', 'public.vista_spider_claim(integer)', 'execute') or has_function_privilege('authenticated', 'public.vista_spider_claim(integer)', 'execute')
    or has_function_privilege('authenticated', 'public.vista_spider_finish(bigint,uuid,text)', 'execute') or has_function_privilege('authenticated', 'public.vista_spider_schedule()', 'execute')
    or has_function_privilege('authenticated', 'public.vista_index_retention()', 'execute') or has_function_privilege('authenticated', 'public.vista_store_connection(uuid,text,text,text[],text,uuid)', 'execute'))),
 ('browser roles cannot write or alter action receipts',
  not (has_function_privilege('authenticated', 'public.vista_record_receipt(uuid,uuid,uuid,timestamptz,text,text,text,jsonb,text,text,boolean,text)', 'execute')
    or has_function_privilege('anon', 'public.vista_record_receipt(uuid,uuid,uuid,timestamptz,text,text,text,jsonb,text,text,boolean,text)', 'execute')
    or has_table_privilege('authenticated', 'public.vista_action_receipts', 'insert,update,delete,truncate') or has_table_privilege('anon', 'public.vista_action_receipts', 'select,insert,update,delete'))),
 ('receipts are unique per approval and immutable for the service role',
  exists(select 1 from pg_constraint where conrelid = 'public.vista_action_receipts'::regclass and contype = 'u' and pg_get_constraintdef(oid) = 'UNIQUE (organisation_id, approval_id)')
    and not has_table_privilege('service_role', 'public.vista_action_receipts', 'insert,update,delete,truncate')),
 ('service role can run the worker, retention and receipt functions',
  has_function_privilege('service_role', 'public.vista_spider_claim(integer)', 'execute') and has_function_privilege('service_role', 'public.vista_spider_finish(bigint,uuid,text)', 'execute')
    and has_function_privilege('service_role', 'public.vista_spider_schedule()', 'execute') and has_function_privilege('service_role', 'public.vista_index_retention()', 'execute')
    and has_function_privilege('service_role', 'public.vista_store_connection(uuid,text,text,text[],text,uuid)', 'execute')
    and has_function_privilege('service_role', 'public.vista_record_receipt(uuid,uuid,uuid,timestamptz,text,text,text,jsonb,text,text,boolean,text)', 'execute')),
 ('service role can write the shared index (tables and sequence)',
  has_table_privilege('service_role', 'public.vista_index_pages', 'insert') and has_table_privilege('service_role', 'public.vista_index_pages', 'update')
    and has_table_privilege('service_role', 'public.vista_index_observations', 'insert') and has_sequence_privilege('service_role', 'public.vista_index_observations_id_seq', 'usage')),
 ('browser roles cannot write the shared index',
  not (has_table_privilege('authenticated', 'public.vista_index_pages', 'insert,update,delete') or has_table_privilege('authenticated', 'public.vista_index_observations', 'insert,update,delete')
    or has_table_privilege('anon', 'public.vista_index_observations', 'select'))),
 ('only the service role reads connection secrets',
  has_column_privilege('service_role', 'public.vista_connections', 'secret', 'select') and not has_column_privilege('authenticated', 'public.vista_connections', 'secret', 'select')
    and not has_column_privilege('anon', 'public.vista_connections', 'secret', 'select')),
 ('schedules and queue refuse URLs with query strings or fragments',
  (select count(*) = 2 from pg_constraint where contype = 'c' and conrelid in ('public.vista_spider_schedules'::regclass, 'public.vista_spider_queue'::regclass) and pg_get_constraintdef(oid) like '%[?#]%')),
 ('MinHash signatures are stored as bigint[] (unsigned 32-bit values)',
  (select format_type(atttypid, atttypmod) = 'bigint[]' from pg_attribute where attrelid = 'public.vista_index_observations'::regclass and attname = 'signature')),
 ('GA4 property: members read it, owners and editors choose it, the store function stays server-only',
  has_column_privilege('authenticated', 'public.vista_connections', 'analytics_property', 'select') and has_function_privilege('authenticated', 'public.vista_select_analytics_property(uuid,text)', 'execute')
    and not has_function_privilege('anon', 'public.vista_select_analytics_property(uuid,text)', 'execute')
    and not has_function_privilege('authenticated', 'public.vista_store_connection(uuid,text,text,text[],text,uuid)', 'execute')
    and has_function_privilege('service_role', 'public.vista_store_connection(uuid,text,text,text[],text,uuid)', 'execute')),
 ('search history (search-history.sql): tenant-private, written only by the service role, read with the caller''s rights',
  case when to_regclass('public.vista_search_history') is null or to_regclass('public.vista_search_history_sync') is null
    or to_regprocedure('public.vista_search_movers(uuid,text,integer,integer,integer)') is null or to_regprocedure('public.vista_search_history_retention()') is null then false
  else (select count(*) = 2 and bool_and(relrowsecurity) from pg_class where relnamespace = 'public'::regnamespace and relname in ('vista_search_history', 'vista_search_history_sync'))
    and not has_table_privilege('authenticated', 'public.vista_search_history', 'insert,update,delete') and not has_table_privilege('anon', 'public.vista_search_history', 'select')
    and has_table_privilege('service_role', 'public.vista_search_history', 'insert') and has_table_privilege('service_role', 'public.vista_search_history', 'update')
    and not (select prosecdef from pg_proc where oid = to_regprocedure('public.vista_search_movers(uuid,text,integer,integer,integer)'))
    and not has_function_privilege('authenticated', to_regprocedure('public.vista_search_history_retention()'), 'execute') end),
 ('advisor follow-up (advisories.sql): explicit deny on the service-only host table, property selection without security definer',
  exists(select 1 from pg_policies where schemaname = 'public' and tablename = 'vista_spider_hosts' and policyname = 'spider_hosts_no_api_access')
    and not (select prosecdef from pg_proc where oid = 'public.vista_select_property(uuid,text,text)'::regprocedure)
    and coalesce((select not prosecdef from pg_proc where oid = to_regprocedure('public.vista_select_analytics_property(uuid,text)')), false)
    and not has_column_privilege('authenticated', 'public.vista_connections', 'secret', 'update')
    and not has_function_privilege('authenticated', 'public.vista_capture_revision()', 'execute') and not has_function_privilege('anon', 'public.vista_capture_revision()', 'execute')),
 ('durable attempts (attempts.sql): server-only begin and finish, unique per approval, members read their own',
  case when to_regclass('public.vista_action_attempts') is null or to_regprocedure('public.vista_begin_attempt(uuid,uuid,uuid,timestamptz,text,text,text,text,jsonb,integer)') is null
    or to_regprocedure('public.vista_finish_attempt(uuid,text,text,boolean,text,boolean)') is null then false
  else (select relrowsecurity from pg_class where oid = 'public.vista_action_attempts'::regclass)
    and has_function_privilege('service_role', to_regprocedure('public.vista_begin_attempt(uuid,uuid,uuid,timestamptz,text,text,text,text,jsonb,integer)'), 'execute')
    and not has_function_privilege('authenticated', to_regprocedure('public.vista_begin_attempt(uuid,uuid,uuid,timestamptz,text,text,text,text,jsonb,integer)'), 'execute')
    and not has_function_privilege('authenticated', to_regprocedure('public.vista_finish_attempt(uuid,text,text,boolean,text,boolean)'), 'execute')
    and not has_table_privilege('authenticated', 'public.vista_action_attempts', 'insert,update,delete') and not has_table_privilege('anon', 'public.vista_action_attempts', 'select')
    and exists(select 1 from pg_constraint where conrelid = 'public.vista_action_attempts'::regclass and contype = 'u' and pg_get_constraintdef(oid) = 'UNIQUE (organisation_id, approval_id)') end),
 ('intervention register (interventions.sql): tenant-scoped, server-only execution and measurement, append-only history',
  case when to_regclass('public.vista_interventions') is null or to_regclass('public.vista_intervention_events') is null or to_regclass('public.vista_measurements') is null then false
  else (select count(*) = 3 and bool_and(relrowsecurity) from pg_class where relnamespace = 'public'::regnamespace and relname in ('vista_interventions', 'vista_intervention_events', 'vista_measurements'))
    and exists(select 1 from pg_trigger where tgrelid = 'public.vista_interventions'::regclass and tgname = 'vista_intervention_guard')
    and not has_table_privilege('authenticated', 'public.vista_intervention_events', 'insert,update,delete') and not has_table_privilege('authenticated', 'public.vista_measurements', 'insert,update,delete')
    and not has_column_privilege('authenticated', 'public.vista_interventions', 'evidence', 'update') and not has_column_privilege('authenticated', 'public.vista_interventions', 'targets', 'update')
    and not has_function_privilege('authenticated', to_regprocedure('public.vista_append_event(uuid,uuid,uuid,text,jsonb)'), 'execute') and not has_table_privilege('anon', 'public.vista_interventions', 'select') end),
 ('usage ledger (usage.sql): tenant-private, written only by the server, entitlements set only by the service role',
  case when to_regclass('public.vista_usage_events') is null or to_regclass('public.vista_entitlements') is null then false
  else (select count(*) = 2 and bool_and(relrowsecurity) from pg_class where relnamespace = 'public'::regnamespace and relname in ('vista_usage_events', 'vista_entitlements'))
    and not has_table_privilege('authenticated', 'public.vista_usage_events', 'insert,update,delete,truncate') and not has_table_privilege('authenticated', 'public.vista_entitlements', 'insert,update,delete,truncate')
    and not has_table_privilege('anon', 'public.vista_usage_events', 'select,insert') and not has_table_privilege('service_role', 'public.vista_usage_events', 'insert,update,delete')
    and not has_function_privilege('authenticated', to_regprocedure('public.vista_record_usage(uuid,text,integer,jsonb)'), 'execute') and not has_function_privilege('anon', to_regprocedure('public.vista_record_usage(uuid,text,integer,jsonb)'), 'execute')
    and has_function_privilege('service_role', to_regprocedure('public.vista_record_usage(uuid,text,integer,jsonb)'), 'execute') and has_function_privilege('authenticated', to_regprocedure('public.vista_usage_month(uuid)'), 'execute')
  end)
)
select check_name, coalesce(ok, false) as ok from checks;
