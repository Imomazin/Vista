# Provider setup contracts

This is the setup VisTa needs from the owner for each activation provider, delivered before any credentials are requested (Issue #35). **Redirect URIs are listed only for flows VisTa has implemented.** A provider whose callback is not yet built says so; no callback path is guessed. All providers below have free developer access. Advertising spend, paid plans and publication always require the owner's explicit approval. Confirm names and steps on each official page, because consoles change.

Common prerequisites for every OAuth provider:
1. Database: `connections.sql`, `receipts.sql` and `connections-analytics.sql` were applied on 29 November 2026 and verified 12/12. Do not run them again. For stored history, apply `database/search-history.sql` once, then re-run `database/verify-new-migrations.sql` (13 rows, all `ok = true`). See [database-migrations.md](database-migrations.md).
2. In Vercel, set `VISTA_SUPABASE_SERVICE_ROLE_KEY`.
3. In Vercel, set `VISTA_TOKEN_ENCRYPTION_KEY`, a 32-byte key generated with `openssl rand -base64 32` and stored only in Vercel.
4. Set `VISTA_PUBLIC_ORIGIN` only for a non-production origin; the default is `https://vista.ambidexters.com`.

Refresh tokens are sealed with AES-256-GCM, bound to the organisation and provider, and never readable by browser roles.

## Google: Search Console and GA4 (R1, implemented)

| Item | Contract |
|---|---|
| Official setup | [Google Cloud credentials](https://console.cloud.google.com/apis/credentials) and [Google Auth Platform](https://console.cloud.google.com/auth/overview). Enable the **Google Search Console API**, the **Google Analytics Data API** and the **Google Analytics Admin API** (used only to list the GA4 properties the account can read) for the project |
| App type | OAuth 2.0 Client ID, **Web application** |
| Authorised redirect URI (implemented, exact) | `https://vista.ambidexters.com/api/connections/google/callback` (for another origin: `<VISTA_PUBLIC_ORIGIN>/api/connections/google/callback`) |
| Authorised JavaScript origin | `https://vista.ambidexters.com` |
| Scopes | `openid`, `email`, `https://www.googleapis.com/auth/webmasters.readonly`, `https://www.googleapis.com/auth/analytics.readonly` (read-only). Optional, only when the owner ticks *Also allow sitemap submission*: `https://www.googleapis.com/auth/webmasters` |
| Flow | Authorization code with PKCE (S256), random state in a sealed 10-minute HttpOnly cookie, `access_type=offline`, `prompt=consent`. Disconnect revokes the grant at `oauth2.googleapis.com/revoke` |
| Environment variables | `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `VISTA_TOKEN_ENCRYPTION_KEY`, `VISTA_SUPABASE_SERVICE_ROLE_KEY` (optional: `VISTA_PUBLIC_ORIGIN`) |
| Eligibility | A Google account with access to at least one Search Console property (and a GA4 property for analytics) |
| Test accounts | While the consent screen is in **Testing**, add each Google account as a test user. Google expires refresh tokens issued in Testing after 7 days, so publish (and complete verification for the sensitive scopes) before relying on long-lived connections |
| Expected cost | None. The APIs are free within Google's quotas |
| Smoke test | 1. Sign in to VisTa as an organisation owner. 2. Studio → *Search & analytics* → **Connect Google**. 3. Approve. VisTa returns with `connection=connected`. 4. Choose a property; VisTa lists the last 28 days of queries and pages labelled *Measured* (source: Google Search Console API). 5. **Disconnect**: the response reports `revokedAtGoogle: true` |
| Also built | URL Inspection (read-only, at most 200 a day per organisation); daily average-position trends for chosen queries with VisTa Pulse anomalies; sitemap listing; sitemap submission with the optional write scope, an explicit approval for each submission (an approval ID generated at confirmation) and an action receipt (`database/receipts.sql`) written by the server only after Google answers and confirmed by reading the sitemap back; repeating a confirmation returns the same receipt (`replayed: true`) without resubmitting |
| GA4 (built) | Studio → *Search & analytics* → **Load GA4 data**. VisTa lists the account's GA4 properties; if the Admin API is not enabled, the property ID can be entered. An owner or editor chooses the property, which is saved only after a report from it succeeds (`database/connections-analytics.sql`). The report, labelled *Measured*, covers the last 28 complete days and shows sessions, engaged sessions, engagement rate, users and key events by default channel group, plus organic-search landing pages as paths without query strings. It also shows 90 days of daily sessions and organic sessions with VisTa Pulse anomalies. Smoke test: load the report for a property you own and compare the channel totals with GA4 → Reports → Acquisition → Traffic acquisition for the same dates |
| Stored history and rank tracking (built) | `database/search-history.sql`. Studio → *Search & analytics* → **Store Search Console history** (owners and editors). It copies the selected property's daily rows: the top 250 queries by clicks per day, web search, final data. The first run covers the last 90 days, 31 days per run; later runs continue and re-read the last three days. **Stored rank tracking** shows queries whose impression-weighted average position moved between the latest 7 stored days and the 28 before them, with stored daily trends and VisTa Pulse. Rows are tenant-private: members read them under RLS, and only the server writes them. Retention is 5 years. Optional daily copying: set `VISTA_SEARCH_HISTORY_ENABLED=1`; it runs in the existing daily worker, independently of crawling. Smoke test: store history and check the first run reports 31 days, then compare one query's stored positions with Search Console → Performance for the same dates |
| Not yet built | Stored GA4 history (R1 continues) |

## WordPress: approved website changes (R1, implemented)

| Item | Contract |
|---|---|
| Official setup | [Application Passwords](https://make.wordpress.org/core/2020/11/05/application-passwords-integration-guide/) (WordPress 5.6+). The site must use HTTPS |
| Account | A **dedicated WordPress user with the Editor role** for VisTa. VisTa checks the account's capabilities when connecting: it refuses administrator accounts (`manage_options`) and accounts without Editor rights |
| Credential | In WordPress: Users → Profile (the VisTa user) → Application Passwords → add one named "VisTa". In VisTa: Studio → *Search & analytics* → *Website changes (WordPress)* → site address, username and the Application Password. It is sealed with AES-256-GCM (`VISTA_TOKEN_ENCRYPTION_KEY`), bound to the organisation, stored through the server-only connection function and never readable by browser roles. Disconnecting deletes it and revokes the Application Password at the site |
| What VisTa can change | Page and post titles, post excerpts, and image alternative text (media library). **Meta descriptions and SEO titles** of Yoast SEO, Rank Math, SEOPress or The SEO Framework are changed only when the site exposes that field through the core WordPress REST API (`show_in_rest`). *Check SEO plugin compatibility* shows the detected plugins and, where a field is not exposed, says so and points to the plugin's own panel; VisTa never calls plugin-private endpoints. Nothing else: no publishing, deleting, slugs, plugins, themes or users |
| Flow | 1. **Preview:** VisTa finds the published page, post or image at the address, on the connected site only, and shows the current value next to the proposed one. 2. **Approval:** an owner or editor confirms; each confirmation has an approval ID. 3. **Apply:** only if WordPress still holds the previewed value, otherwise nothing changes. 4. **Verify:** VisTa reads the value back. 5. **Receipt:** an action receipt records the previous and new value. 6. **Revert:** from the receipt, only if the value has not changed since. Investigations suggest pages whose titles fall outside 15–60 characters, and pages with images missing alternative text |
| Network | Requests go only to the public address the site's hostname resolves to (private and reserved addresses are refused), over HTTPS, without following redirects |
| Durability | Each approved change is recorded as an attempt before WordPress is called. The preview's proposal hash must match what is applied. If the receipt cannot be stored, VisTa completes it later from WordPress's actual value; it never repeats the change (`database/attempts.sql`) |
| Environment variables | `VISTA_TOKEN_ENCRYPTION_KEY` (set) and `VISTA_SUPABASE_SERVICE_ROLE_KEY`. Migrations: `attempts.sql` (12). It uses `vista_connections` (provider `wordpress`), `vista_action_attempts` and `vista_action_receipts` |
| Expected cost | None |
| Smoke test (owned test site) | 1. Connect with the Editor account; VisTa reports `Connected as <user> @ <host>`. 2. Preview a title change on a test page; the current title is shown. 3. Approve. The receipt reads "WordPress now holds the new title (read back)". 4. Edit the title in WordPress, then try to approve the old preview again: VisTa refuses with "changed in WordPress since the preview". 5. Revert from the receipt and confirm the original title is back. 6. Disconnect; the response reports `revokedAtWordPress: true` and the Application Password is gone from the user's profile |

## HubSpot: CRM and revenue (R2, implemented)

| Item | Contract |
|---|---|
| Official setup | A free HubSpot developer account and a public app using OAuth. For testing, use a HubSpot developer **test account**: never a customer's portal, and never real customer records for test data |
| Redirect URI (implemented, exact) | `https://vista.ambidexters.com/api/connections/hubspot/callback` (for another origin: `<VISTA_PUBLIC_ORIGIN>/api/connections/hubspot/callback`) |
| Scopes (required) | `oauth`, `crm.objects.contacts.read`, `crm.objects.contacts.write`, `crm.objects.companies.read`, `crm.objects.companies.write`, `crm.objects.deals.read`, `crm.objects.deals.write`, `crm.objects.owners.read`. Task writes use the contacts write scope on HubSpot's v3 task endpoints. VisTa asks for no email, workflow or marketing scopes |
| Flow | Authorisation at `app.hubspot.com/oauth/authorize` with a random state, sealed in a 10-minute HttpOnly cookie. Code exchange and refresh at `api.hubapi.com/oauth/v1/token`. HubSpot also documents a date-versioned `/oauth/2026-03/token`; confirm against the test account. The refresh token is sealed with AES-256-GCM per organisation; access tokens (30 minutes) are never stored. Disconnect revokes the refresh token (`DELETE /oauth/v1/refresh-tokens/{token}`) |
| Environment variables | `HUBSPOT_CLIENT_ID`, `HUBSPOT_CLIENT_SECRET` (Vercel, Production, sensitive), with `VISTA_TOKEN_ENCRYPTION_KEY` (set) and `VISTA_SUPABASE_SERVICE_ROLE_KEY`. The existing `HUBSPOT_PRIVATE_APP_TOKEN` stays limited to the provider organisation and is never used for tenants |
| What VisTa does | **Read:** a capability manifest from the granted scopes; lifecycle stages; lead sources; open and weighted pipeline by stage; won, lost and win rate over the last 90 days; median sales cycle. Each read covers up to 1,000 records per object, with coverage shown. **Write (each previewed, approved, deduplicated and read back):** record a qualified lead (contact by email, company by domain, association, optional follow-up task; existing values are never overwritten); create a deal (validated against pipelines and stages, matched by name in the pipeline); move a deal's stage (only from the stage the approver saw). VisTa never sends email or enrols contacts in workflows |
| Receipts and recovery | Every write runs as a durable attempt (`attempts.sql`). Receipts hold HubSpot IDs, field names and keyed digests (HMAC with the server key), never contact details. If the receipt write fails, reconciliation reads HubSpot and never repeats the write |
| Expected cost | No API fee. Available objects and limits depend on the customer's HubSpot plan; VisTa reports plan or permission refusals as errors |
| Smoke test (Scenario B) | In a HubSpot developer test account: 1. Connect; the manifest lists the granted capabilities. 2. Record a synthetic lead (a test email at a domain you own), with a company and a task, and check each record in HubSpot. 3. Repeat it: nothing new is created. 4. Create a deal in a test pipeline, then move its stage. 5. Reload the receipts: IDs are present and contact details absent. 6. Disconnect: `revokedAtHubSpot: true` |

## GitHub: website remediation through pull requests (implemented)

| Item | Contract |
|---|---|
| Official setup | [Register a GitHub App](https://docs.github.com/apps/creating-github-apps/registering-a-github-app/registering-a-github-app) (free), owned by the VisTa owner's account |
| Permissions (repository) | Contents: read and write. Pull requests: read and write. Checks: read. Deployments: read. Commit statuses: read. Metadata: read (mandatory). Nothing else |
| User authorisation | Turn on **Request user authorization (OAuth) during installation**. VisTa uses the installing user's code only to confirm, with `GET /user/installations`, that the installation belongs to them, then revokes that user token at once |
| Callback URL (implemented, exact) | `https://vista.ambidexters.com/api/connections/github/callback`, also used as the Setup URL. Webhooks: not required (turn off) |
| Environment variables | `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET` and `GITHUB_APP_PRIVATE_KEY` (the app's PEM private key; Vercel, sensitive). Also needs `VISTA_TOKEN_ENCRYPTION_KEY` (set), `VISTA_SUPABASE_SERVICE_ROLE_KEY` and `attempts.sql` |
| What VisTa does | 1. Install on the client's own repository, then choose it. 2. **Preview:** exact-text discovery on the default branch, in at most 150 text files (skipping `node_modules`, builds and binaries), with line-by-line before and after. 3. **Bounded change:** at most 10 files and 50 replacements. 4. **Approve:** one commit on a new `vista/<rule>-<id>` branch and a pull request against the default branch, only if the branch and every file are unchanged since the preview. The pull request and changed content are read back. 5. **Follow:** merge state, check runs and deployment statuses are read from GitHub. A linked Activation intervention counts as executed only once the pull request is merged. |
| Never | Writes to the default branch, merges, force-pushes, changes settings or workflows, or uninstalls the app. Rollback is through GitHub: close the pull request, or revert the merge |
| Tokens | The app JWT lives at most 10 minutes. Installation tokens last one hour, are narrowed to the selected repository, and are never stored; only the installation ID is kept, sealed per organisation |
| Expected cost | None (GitHub Apps and API access are free; Actions minutes and preview deployments follow the repository's own plan) |
| Smoke test (owned repository only) | On an owned staging repository: 1. Install and choose the repository. 2. Preview a title change found by an investigation. 3. Approve: a pull request opens from `vista/…`, and the default branch is unchanged. 4. Let the checks and Vercel preview run, then merge in GitHub. 5. **Check status:** merged, checks passed, production deployment verified; a linked intervention becomes executed and starts measuring. 6. Re-run the investigation to confirm the fix on the live page |

## Shopify: store SEO changes (implemented)

1. In the [Shopify Dev Dashboard](https://shopify.dev/docs/apps/build/dev-dashboard), create an app owned by the VisTa owner (new admin-created custom apps cannot be made after 1 January 2026).
2. Set the app URL to `https://vista.ambidexters.com` and the allowed redirection URL to exactly `https://vista.ambidexters.com/api/connections/shopify/callback`.
3. Request the scopes `read_products,write_products` only.
4. Set `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET` in Vercel (sensitive). `SHOPIFY_API_VERSION` is optional (default `2026-10`, a quarterly version such as `2027-01`). `VISTA_TOKEN_ENCRYPTION_KEY` and the service role are already required.
5. **Smoke test** on a Shopify development store you own (free in the Partner or Dev Dashboard), never a client's live store:
   1. In *Search & analytics → Store changes (Shopify)*, connect `your-dev-store.myshopify.com` and approve the install.
   2. Preview a product's SEO title, approve it, and check the receipt reads *succeeded* and the title shows in Shopify admin.
   3. Revert from the receipt, then disconnect and check VisTa no longer appears in the store's installed apps.

## Planned providers (callbacks not yet implemented)

| Provider | Release | Official setup | App type and access | Scopes or permissions (planned, read-only first) | Eligibility, test accounts and cost |
|---|---|---|---|---|---|
| Google Ads | Campaign Studio (paused-only adapter fixture-tested; connection next) | [Google Ads API access](https://developers.google.com/google-ads/api/docs/access-levels) | Same Google Cloud OAuth client plus a developer token from a Google Ads manager account | `https://www.googleapis.com/auth/adwords` | A test-account developer token works with test accounts only; Basic or Standard access needs an application. No API fee; media spend only with explicit approval; campaigns are created paused |
| Meta (Facebook, Instagram) | Campaign Studio (paused-only adapter fixture-tested; connection next), organic R4 | [Meta for Developers](https://developers.facebook.com/) | Business app; Marketing API | `ads_read`, `ads_management`, `business_management`; Instagram and Pages publishing permissions for organic content | App Review and business verification for advanced access; no API fee |
| LinkedIn | R3–R4 | [LinkedIn Developers](https://www.linkedin.com/developers/) | Developer app; Advertising API access request (Development tier first) | `r_ads`, `r_ads_reporting`, `rw_ads`; Community Management API for organic posts | Access approval per tier; no API fee |
| Microsoft Advertising | R4 | [Microsoft Advertising API](https://learn.microsoft.com/advertising/guides/get-started) | Microsoft Entra app registration plus a developer token | `https://ads.microsoft.com/msads.manage` | Sandbox available; no API fee |
| TikTok | R4 | [TikTok API for Business](https://business-api.tiktok.com/) | Marketing API developer app | Ads management and reporting scopes granted at app approval | App approval; no API fee |
| YouTube | R4 | [YouTube Data API](https://developers.google.com/youtube/v3) | Google Cloud OAuth client (as above) | `https://www.googleapis.com/auth/youtube.readonly` (uploads need `youtube.upload` and an audit) | Free within quota |
| Stripe | R5 | [Stripe Dashboard](https://dashboard.stripe.com/) | Test-mode keys and a webhook endpoint | Products, prices, subscriptions, usage records | Test mode is free; live mode charges per transaction and requires owner approval |
