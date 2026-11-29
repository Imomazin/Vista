# Dependency register

This page lists every owner dependency for capabilities VisTa has **implemented**. Each entry gives the exact account, callback, scopes, environment variables, owner action and a reproducible smoke test. Credentials are not requested for endpoints that are not built. Secrets go only into Vercel as sensitive server variables, or into VisTa's encrypted connection store; never into GitHub, chat or exports.

**Status values** (shared with the [capability register](capability-register.md)):
- *implemented*: code exists.
- *fixture-tested*: verified against fixtures or simulated providers.
- *sandbox-tested*: verified against a provider's official sandbox or test account.
- *deployed*: in production.
- *live-tested*: exercised against the real provider in production, with evidence.
- *blocked*: an owner dependency is missing.

A configured credential is not proof of provider access: only a passing smoke test is.

**Baseline (29 Nov 2026):** `main` at `127758379cc38dcb6264398ec3e80bf9fe393486` (#50). Production reports its deployed commit at `https://vista.ambidexters.com/api/version`. Migrations 1–9 are applied, and `verify-new-migrations.sql` returned 12/12 when those were the only checks. Applying `search-history.sql`, `advisories.sql`, `attempts.sql` and `interventions.sql` brings the total to 16.

**Configuration health.** The deployment owner can see, in Studio → Portfolio → *Deployment health* (`/api/health`), what each capability still needs on the running deployment: missing environment variables (presence only, never values), migrations not applied (tables probed with the service role), scheduling flags still off, and adapters not built. *Ready* means configured, not live-tested. The per-engine view is in [engine-matrix.md](engine-matrix.md).

## Platform

| Dependency | Status | Where | Environment variable | Owner action | Smoke test |
|---|---|---|---|---|---|
| Supabase service role (server-only writes: connections, receipts, worker, history) | **blocked** | Supabase → Project settings → API keys → `service_role` | `VISTA_SUPABASE_SERVICE_ROLE_KEY` (Vercel, Production, sensitive) | Add the key, redeploy | `POST /api/connections/wordpress {organisationId, action:"status"}` as a member returns 200 instead of 503 "not configured" |
| Migration 10: `database/search-history.sql` | **blocked** (not applied) | Supabase SQL editor | — | Apply once; it was validated on PostgreSQL 16 in both privilege modes | `verify-new-migrations.sql`: the search-history row is `true` |
| Migration 11: `database/advisories.sql` | **blocked** (not applied) | Supabase SQL editor | — | Apply once, after migration 10. See [security-advisories.md](security-advisories.md) | `verify-new-migrations.sql`: 14/14 `true`. The Supabase advisor no longer lists the host-table or property-selection findings |
| Migration 12: `database/attempts.sql` | **blocked** (not applied) | Supabase SQL editor | — | Apply once, after migration 11. Sitemap submission and WordPress changes need it | `verify-new-migrations.sql`: 15/15 `true` |
| Migration 13: `database/interventions.sql` | **blocked** (not applied) | Supabase SQL editor | — | Apply once, after migration 12. The Activation Studio needs it | `verify-new-migrations.sql`: 16/16 `true`. Studio → *Activation Studio* lists the register |
| Migration 14: `database/usage.sql` | **blocked** (not applied) | Supabase SQL editor | `VISTA_DEFAULT_MONTHLY_LIMITS` (optional JSON, e.g. `{"ai.sampling": 200}`; unset means metered, not limited) | Apply once, after migration 13. Usage metering and the *Usage and plan* panel need it; per-organisation limits are rows in `vista_entitlements`, set with the service role | `verify-new-migrations.sql`: 17/17 `true`. Portfolio → *Usage and plan* shows this month's usage |
| Cron secret | deployed | Vercel | `CRON_SECRET` (set) | — | `GET /api/spider/worker` without a bearer token, with a switch on, returns 401 |
| Credential encryption key | deployed | Vercel | `VISTA_TOKEN_ENCRYPTION_KEY` (set) | — | Covered by the connection smoke tests |
| Deployed commit | implemented | — | `VERCEL_GIT_COMMIT_SHA` (provided by Vercel) | — | `GET /api/version` returns the merged SHA |

## Google: Search Console and GA4 (tenant OAuth)

| Item | Value |
|---|---|
| Status | Implemented and fixture-tested; **blocked** on the OAuth client |
| Account | Google Cloud project *VisTa Intelligence*. Enabled APIs: Search Console API, Google Analytics Data API, Google Analytics Admin API (enabled 29 Nov 2026) |
| OAuth client | Web application. Authorised redirect URI, exact: `https://vista.ambidexters.com/api/connections/google/callback`. Authorised JavaScript origin: `https://vista.ambidexters.com` |
| Scopes | `openid`, `email`, `https://www.googleapis.com/auth/webmasters.readonly`, `https://www.googleapis.com/auth/analytics.readonly`. Optional, when the owner ticks sitemap submission: `https://www.googleapis.com/auth/webmasters` |
| Environment variables | `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` (Vercel, Production, sensitive). Optional: `VISTA_PUBLIC_ORIGIN` for a non-production origin |
| Consent screen | While in **Testing**, add each Google account as a test user. Google expires refresh tokens issued in Testing after 7 days, so a connection must be renewed weekly until the app is published. Publishing with these sensitive scopes may require Google's verification. Testing is not production-ready |
| Owner action | Create the client, add the two variables, redeploy, add test users |
| Smoke tests | 1. Connect: returns `connection=connected`. 2. Choose a property: shows 28 days of queries and pages, labelled *Measured*. Compare clicks and impressions with Search Console → Performance for the same dates and filters (web, final data). 3. **Load GA4 data**: choose a property, then compare sessions by channel with GA4 → Traffic acquisition for the same dates. 4. URL Inspection on one page. 5. Disconnect: `revokedAtGoogle: true` |
| Sitemap submission | Needs the optional write scope. Each submission needs an explicit approval (approval ID), Google read-back and an immutable receipt. A repeated confirmation returns `replayed: true` |
| Existing service-account connection | Owner-only, for the provider organisation (`VISTA_PROVIDER_ORGANISATION_ID`). Keyless workload identity (`GCP_PROJECT_NUMBER`, `GCP_WORKLOAD_IDENTITY_POOL_ID`, `GCP_WORKLOAD_IDENTITY_PROVIDER_ID`, `GOOGLE_SERVICE_ACCOUNT_EMAIL`) or `GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY`, plus `GOOGLE_SEARCH_CONSOLE_SITE_URL` and `GOOGLE_ANALYTICS_PROPERTY_ID`. It is never shared across tenants |

## Scheduled work (feature flags, off until verified)

| Flag | Prerequisites | Owner action | Smoke test |
|---|---|---|---|
| `VISTA_SPIDER_ENABLED=1` | Service role key; migrations applied and verified | Set the flag and redeploy | 1. `curl -H "Authorization: Bearer $CRON_SECRET" https://vista.ambidexters.com/api/spider/worker` returns `configured: true` and `claimed: 0`. 2. Schedule one owned public page from *Monitoring* and call the worker again: `claimed: 1`, `observations: 1`. 3. Inspect the row in `vista_index_observations`. To undo, remove the flag |
| `VISTA_SEARCH_HISTORY_ENABLED=1` | Google OAuth live; migration 10; one successful manual **Store Search Console history** | Set the flag after the manual sync matches Search Console | The worker response includes `history: { organisations, synced, rows, failed }` |

## WordPress (website change flow)

| Item | Value |
|---|---|
| Status | Implemented and fixture-tested; **blocked** on an owned staging site and the service role key |
| Account | An owned WordPress 5.6+ **staging** site on HTTPS (never a prospect's website), with a dedicated user with the **Editor** role. VisTa refuses administrators |
| Credential | An Application Password for that user, entered in Studio → *Search & analytics* → *Website changes (WordPress)*. It is sealed in the connection store, not in an environment variable, and revoked at the site on disconnect |
| Smoke test | 1. Connect. 2. Preview and approve a title change, then check the read-back receipt. 3. Edit the title in WordPress, then re-approve the old preview: VisTa refuses with "changed since the preview". 4. Revert from the receipt. 5. Repeat for an excerpt and an image's alternative text. 6. Disconnect: `revokedAtWordPress: true` |

## HubSpot (CRM and revenue, R2)

| Item | Value |
|---|---|
| Status | Implemented and fixture-tested; **blocked** on the HubSpot app and a developer test account |
| Account | A HubSpot developer account with a public app, plus a developer **test account** for Scenario B |
| Redirect URI (implemented, exact) | `https://vista.ambidexters.com/api/connections/hubspot/callback` |
| Scopes | `oauth crm.objects.contacts.read crm.objects.contacts.write crm.objects.companies.read crm.objects.companies.write crm.objects.deals.read crm.objects.deals.write crm.objects.owners.read` |
| Environment variables | `HUBSPOT_CLIENT_ID`, `HUBSPOT_CLIENT_SECRET` (Vercel, Production, sensitive); needs `VISTA_SUPABASE_SERVICE_ROLE_KEY` and migration 12 (`attempts.sql`) for writes |
| Smoke test | Scenario B in [provider-setup.md](provider-setup.md): connect, then record a synthetic lead with company and task, repeat with no duplicates, create a deal, move its stage, check the receipts, and disconnect with revocation |

## GitHub App (repository remediation)

| Item | Value |
|---|---|
| Status | Implemented and fixture-tested; **blocked** on the GitHub App registration and an owned repository |
| Account | A GitHub App owned by the VisTa owner, installed on an owned (staging) website repository |
| Callback and Setup URL (implemented, exact) | `https://vista.ambidexters.com/api/connections/github/callback`, with **Request user authorization during installation** turned on |
| Permissions | Contents RW, Pull requests RW, Checks R, Deployments R, Commit statuses R, Metadata R |
| Environment variables | `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_PRIVATE_KEY` (Vercel, sensitive) |
| Smoke test | The GitHub smoke test in [provider-setup.md](provider-setup.md): install, preview, open a pull request (the default branch is unchanged), merge in GitHub, then check status (merged, checks, production deployment verified) |

## Shopify (store SEO changes)

| Item | Value |
|---|---|
| Status | Implemented and fixture-tested; **blocked** on the Shopify app registration and an owned development store |
| Account | A Shopify Dev Dashboard app owned by the VisTa owner |
| Redirect URL (implemented, exact) | `https://vista.ambidexters.com/api/connections/shopify/callback` |
| Scopes | `read_products`, `write_products` |
| Environment variables | `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET` (Vercel, sensitive); optional `SHOPIFY_API_VERSION` (default `2026-10`) |
| Smoke test | The Shopify smoke test in [provider-setup.md](provider-setup.md) on a development store: connect, preview, apply, revert, disconnect |

## Google Ads and Meta (Campaign Studio, paused only)

| Item | Value |
|---|---|
| Status | Campaign Studio drafting, validation, previews and paused exports are implemented. The paused-only Google Ads and Meta adapters are implemented and fixture-tested. **Not active:** no account connection is built, and nothing can be created in an ad account yet |
| What VisTa will never do | Enable a campaign, ad group, ad set or ad; raise a budget; change live targeting; create political or issue advertising. Launching and spend happen in the ad platform after the owner's specific authorisation |
| Google Ads, when the connection is built | A developer token from a Google Ads manager account (`GOOGLE_ADS_DEVELOPER_TOKEN`; a test-account token works only with test accounts), the `https://www.googleapis.com/auth/adwords` scope on the existing Google OAuth client, the client account ID. API version `GOOGLE_ADS_API_VERSION` (default `v26`) |
| Meta, when the connection is built | A Meta business app with `ads_management` (App Review and business verification), the ad account and the Facebook Page. API version `META_GRAPH_API_VERSION` (default `v26.0`) |
| Spend cap | `VISTA_ADS_MAX_DAILY_BUDGET` (default 100 in the account currency): drafts above it are refused. Campaigns are still created paused |
| Smoke test (later) | A Google Ads **test account** and a Meta sandbox or test ad account only: dry run (validate-only), create paused, read back, undo while paused. No real customer account until spend and launch are authorised in writing |

## Other configured services (existing)

| Service | Environment variables | Notes |
|---|---|---|
| PageSpeed Insights | `PAGESPEED_API_KEY` (set) | Live-tested |
| OpenAI (discovery assistance, AI sampling) | `OPENAI_API_KEY`, `OPENAI_DISCOVERY_MODEL`, `OPENAI_SAMPLING_MODEL`, `VISTA_DISCOVERY_AI`, `VISTA_DISCOVERY_DAILY_AI_CALLS`, `VISTA_AI_SAMPLING_*` | Metered usage with daily allowances. Usage has a cost |
| Rate limiting | `VISTA_RATE_LIMIT_URL`, `VISTA_RATE_LIMIT_TOKEN`, `VISTA_RATE_LIMIT_SALT` | Existing |
| HubSpot (shared, read-only sample) | `HUBSPOT_PRIVATE_APP_TOKEN` | Provider organisation only. Never used for tenants |

## Not requested yet (not implemented)

LinkedIn, Microsoft Advertising, TikTok, YouTube publishing (R3–R4), and Stripe (R5), plus the Google Ads and Meta account connections above. Their setup contracts are in [provider-setup.md](provider-setup.md). Callback URIs will be listed here once each callback is built. No credentials should be created for them before then.
