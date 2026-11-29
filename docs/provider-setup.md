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
| What VisTa can change | Page and post titles, post excerpts, and image alternative text (media library). Nothing else: no publishing, deleting, slugs, plugins, themes or users |
| Flow | 1. **Preview:** VisTa finds the published page, post or image at the address, on the connected site only, and shows the current value next to the proposed one. 2. **Approval:** an owner or editor confirms; each confirmation has an approval ID. 3. **Apply:** only if WordPress still holds the previewed value, otherwise nothing changes. 4. **Verify:** VisTa reads the value back. 5. **Receipt:** an action receipt records the previous and new value. 6. **Revert:** from the receipt, only if the value has not changed since. Investigations suggest pages whose titles fall outside 15–60 characters, and pages with images missing alternative text |
| Network | Requests go only to the public address the site's hostname resolves to (private and reserved addresses are refused), over HTTPS, without following redirects |
| Durability | Each approved change is recorded as an attempt before WordPress is called. The preview's proposal hash must match what is applied. If the receipt cannot be stored, VisTa completes it later from WordPress's actual value; it never repeats the change (`database/attempts.sql`) |
| Environment variables | `VISTA_TOKEN_ENCRYPTION_KEY` (set) and `VISTA_SUPABASE_SERVICE_ROLE_KEY`. Migrations: `attempts.sql` (12). It uses `vista_connections` (provider `wordpress`), `vista_action_attempts` and `vista_action_receipts` |
| Expected cost | None |
| Smoke test (owned test site) | 1. Connect with the Editor account; VisTa reports `Connected as <user> @ <host>`. 2. Preview a title change on a test page; the current title is shown. 3. Approve. The receipt reads "WordPress now holds the new title (read back)". 4. Edit the title in WordPress, then try to approve the old preview again: VisTa refuses with "changed in WordPress since the preview". 5. Revert from the receipt and confirm the original title is back. 6. Disconnect; the response reports `revokedAtWordPress: true` and the Application Password is gone from the user's profile |

## Planned providers (callbacks not yet implemented)

| Provider | Release | Official setup | App type and access | Scopes or permissions (planned, read-only first) | Eligibility, test accounts and cost |
|---|---|---|---|---|---|
| HubSpot | R2 | [developers.hubspot.com](https://developers.hubspot.com/) | Developer account; public app with OAuth | CRM contacts, companies, deals and tasks (read; write only after approval, with dry-run and receipts) | Free developer account and test portal; available APIs depend on the customer's HubSpot plan |
| Google Ads | R3 | [Google Ads API access](https://developers.google.com/google-ads/api/docs/access-levels) | Same Google Cloud OAuth client plus a developer token from a Google Ads manager account | `https://www.googleapis.com/auth/adwords` | A test-account developer token works with test accounts only; Basic or Standard access needs an application. No API fee; media spend only with explicit approval; campaigns are created paused |
| Meta (Facebook, Instagram) | R3–R4 | [Meta for Developers](https://developers.facebook.com/) | Business app; Marketing API | `ads_read`, `ads_management`, `business_management`; Instagram and Pages publishing permissions for organic content | App Review and business verification for advanced access; no API fee |
| LinkedIn | R3–R4 | [LinkedIn Developers](https://www.linkedin.com/developers/) | Developer app; Advertising API access request (Development tier first) | `r_ads`, `r_ads_reporting`, `rw_ads`; Community Management API for organic posts | Access approval per tier; no API fee |
| Microsoft Advertising | R4 | [Microsoft Advertising API](https://learn.microsoft.com/advertising/guides/get-started) | Microsoft Entra app registration plus a developer token | `https://ads.microsoft.com/msads.manage` | Sandbox available; no API fee |
| TikTok | R4 | [TikTok API for Business](https://business-api.tiktok.com/) | Marketing API developer app | Ads management and reporting scopes granted at app approval | App approval; no API fee |
| YouTube | R4 | [YouTube Data API](https://developers.google.com/youtube/v3) | Google Cloud OAuth client (as above) | `https://www.googleapis.com/auth/youtube.readonly` (uploads need `youtube.upload` and an audit) | Free within quota |
| Shopify | R1–R2 | [Shopify Partners](https://www.shopify.com/partners) | App in the Partner Dashboard (OAuth) or a store's custom app | `read_products`, `read_content`; `write_content` only for approved remediation | Free development store for testing |
| GitHub | R1 | [GitHub Apps](https://docs.github.com/apps) | GitHub App installed on the target repository | `contents: write`, `pull_requests: write` (pull requests only, never direct pushes to the default branch) | Free |
| Stripe | R5 | [Stripe Dashboard](https://dashboard.stripe.com/) | Test-mode keys and a webhook endpoint | Products, prices, subscriptions, usage records | Test mode is free; live mode charges per transaction and requires owner approval |
