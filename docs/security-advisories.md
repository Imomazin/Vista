# Supabase advisor review (29 November 2026)

This page covers the findings the Supabase advisor raised after migrations 5–9 were applied. Each finding was re-checked against the actual privileges on PostgreSQL 16, in the validation suite's *strict* and *Supabase default-privileges* modes (`src/lib/database.test.ts`). Nothing was removed blindly, and nothing needs a paid upgrade.

## 1. Table with row-level security but no policy: `vista_spider_hosts`

- **Intentional.** The host politeness table is service-only. Only the security-definer worker functions (`vista_spider_claim`, `vista_spider_schedule`), which only the service role can execute, read or write it. Browser roles have no table privileges. With RLS on and no policy, they would be denied anyway.
- **Remediation** (`database/advisories.sql`): an explicit restrictive policy, `spider_hosts_no_api_access`, which denies `anon` and `authenticated` for every command. It records the intent and clears the advisor finding without changing behaviour.
- **Test:** browser roles cannot read or update the table. The concurrent-claim tests still pass.

## 2. Security-definer functions executable by signed-in users

Every function that `authenticated` can execute was tested for anonymous callers, a viewer, an editor of another organisation, and a non-member:

| Function | Before | After `advisories.sql` | Why |
|---|---|---|---|
| `vista_select_property` | Definer | **Security invoker** | It needs no elevated rights. It now runs with the caller's rights, limited by a column grant (`update(property, analytics_property)`) and an owner/editor update policy. The secret, scopes and account stay non-updatable |
| `vista_select_analytics_property` | Definer | **Security invoker** | As above |
| `vista_delete_connection` | Definer | Definer (kept) | Deleting a connection must not need a table-wide `delete` grant to browsers. The function checks owner/editor membership; other callers get `42501`. The server revokes at Google or WordPress before calling it |
| `vista_enqueue_audit` | Definer | Definer (kept) | It sets server-controlled fields (creator, schedule bounds, quotas, a per-organisation lock) that a browser must not write directly. It checks owner/editor membership; others get `42501` |
| `vista_cancel_audit` | Definer | Definer (kept) | It filters by membership inside the update. Another organisation's job is left untouched (returns `false`) |

Also found in Supabase mode and fixed: `vista_capture_revision`, the workspace-history trigger function, had been revoked from `PUBLIC` only. Supabase's default privileges therefore left it executable by `anon` and `authenticated`. A direct call fails, because trigger functions only run as triggers, and firing a trigger doesn't need `EXECUTE`. `advisories.sql` revokes it. The suite confirms history is still captured.

**Test:** with `advisories.sql` applied, the only definer functions `authenticated` can execute are `vista_cancel_audit`, `vista_delete_connection` and `vista_enqueue_audit`, in both privilege modes.

## 3. Leaked-password protection disabled

- **Context.** VisTa signs users in with **passwordless email codes** (`/auth/v1/otp` and `/auth/v1/verify`). It never asks for or stores a password, so leaked-password protection does not affect VisTa's own sign-in flow.
- **Residual risk.** Someone could create a password-based account directly through Supabase's public Auth API. That account would still need a confirmed email, and would have no organisation membership, so it could read nothing under row-level security.
- **Recommendation (free):** in Supabase → Authentication, set a minimum password length and character requirements. If the project's plan includes leaked-password protection, turn it on: it changes nothing for VisTa users. If it requires an upgrade, leave it off; no paid upgrade is authorised.

## Verification

After applying `database/advisories.sql` (once, after `search-history.sql`), run `database/verify-new-migrations.sql`. The *advisor follow-up* row must be `true`.
