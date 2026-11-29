-- Supabase's default privileges in the public schema: every new table, sequence and function is
-- granted to anon, authenticated and service_role unless a migration revokes it. Validating with
-- these defaults proves the migrations' revocations close what Supabase opens by default; validating
-- without them proves the explicit grants are sufficient.
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
