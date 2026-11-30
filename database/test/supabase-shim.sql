-- Minimal Supabase-equivalent environment for validating VisTa migrations on plain PostgreSQL
-- (local or CI; no paid resources). It mirrors what the migrations rely on: the anon, authenticated
-- and service_role roles (service_role bypasses row-level security, as in Supabase), the
-- authenticator login role PostgREST switches from, the auth schema with auth.users, and auth.uid()
-- read from the request JWT claims exactly as Supabase defines it. It grants no default privileges;
-- supabase-default-privileges.sql adds Supabase's defaults for the second validation mode.
do $$ begin
 if not exists(select 1 from pg_roles where rolname = 'anon') then create role anon nologin noinherit; end if;
 if not exists(select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin noinherit; end if;
 if not exists(select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin noinherit bypassrls; end if;
 if not exists(select 1 from pg_roles where rolname = 'authenticator') then create role authenticator login noinherit; end if;
end $$;
grant anon, authenticated, service_role to authenticator;
create schema auth;
create table auth.users(id uuid primary key, email text, email_confirmed_at timestamptz);
create function auth.uid() returns uuid language sql stable as $$
 select coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''), (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'))::uuid
$$;
grant usage on schema auth to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;
grant usage on schema public to anon, authenticated, service_role;
create extension if not exists pgcrypto;
