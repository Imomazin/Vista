# Commercial launch safeguards

## Production database (29 November 2026)

Migrations 10–14 were applied in sequence and the existing verification script passed all 17 checks. Do not apply them again. The remaining three authenticated security-definer RPC warnings are the documented membership-checked functions; password leak detection is a separate Auth setting.

## Native durable request protection (no separate Redis subscription required)

Migration 15 (`database/rate-limits.sql`) creates a service-only hashed counter table. Apply it only once after CI validation. Set the server-only `VISTA_SUPABASE_SERVICE_ROLE_KEY` using Vercel's sensitive environment settings. Then set `VISTA_RATE_LIMIT_MODE=supabase` and `VISTA_REQUIRE_DURABLE_LIMITS=1` for production after the migration is verified. The counter uses an optional dedicated `VISTA_RATE_LIMIT_SALT` of at least 32 characters; otherwise a purpose-derived HMAC key is used. Existing Redis configuration remains supported when native mode is not selected. Raw addresses are not stored; expired rows are opportunistically removed in bounded batches. Key rotation resets counter identities.

Test a bounded read-only request repeatedly across separate deployment instances, verify 429 at the configured limit and 503 if the counter backend is unavailable. Do not enable the mode on a database missing the RPC. The deployment health panel reports configuration, not live acceptance. This is a fixed-window counter, not a load test or a substitute for a hosting plan and abuse monitoring.

## Cost control

An explicit `VISTA_DISCOVERY_DAILY_AI_CALLS=0` now disables paid discovery calls. Invalid budget values fail closed. Configure the approved daily budget, use members-only discovery during controlled access if desired, and verify the provider account's expenditure controls. The daily discovery budget is shared only when durable request protection is active. Provider retries may add requests; a count is not a monetary ceiling.

Once the service role and usage ledger have been tested, set `VISTA_REQUIRE_USAGE_LEDGER=1` to refuse metered operations if the ledger cannot be read. Choose actual monthly allowances with the owner; no limits are invented. Existing monthly checks are preflight checks, not atomic reservations. Commercial launch still requires atomic reservations and cost monitoring, real customer onboarding, isolation and live provider tests, subscriptions, legal terms and commercially permitted hosting.

No external subscriptions, payments or provider credentials are created by this change.

## Verified production updates (30 November 2026)
Vercel Pro is active under ViVa Projects. All 15 migrations and the three production safeguards are configured. PR #68 passed CI and preview and was merged as a disabled, test-only Stripe adapter. Its production build is READY. No Stripe live checkout is exposed. A live HTML audit succeeded on 29 November after enabling native request protection, and the database had an active counter. On 30 November, a production catalogue query counted 24 VisTa tables with row-level security enabled and zero without; anonymous workspace reads, direct membership self-grants, credential column reads and browser entitlement changes were denied by grants. This is not a two-tenant browser test: the production database currently has one organisation and one membership. Complete controlled customer onboarding and two-tenant tests before public registration.
