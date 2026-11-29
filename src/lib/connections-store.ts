/**
 * Server-side access to tenant connections (database/connections.sql). Secrets are read only with the
 * service role and are unsealed in memory to obtain short-lived access tokens; they are never returned.
 */
import { CloudError, provider } from "./cloud";
import { credentialAad, refreshAccess, seal, unseal, type OAuthConfig } from "./connections";
import type { WpCredentials } from "./wordpress";
import { hubspotCaller, refreshHubSpot, type HubSpotConfig } from "./hubspot";
import { serviceKey } from "./intel/spider";

type Call = typeof provider;
export function connectionsConfigured(env: Record<string, string | undefined> = process.env) { return Boolean(serviceKey(env)); }

export async function storeConnection(input: { organisationId: string; provider: string; account: string; scopes: string[]; sealed: string; userId: string }, call: Call = provider) {
  const key = serviceKey();
  if (!key) throw new CloudError("Connections are not configured on this deployment.", 503);
  await call("/rest/v1/rpc/vista_store_connection", { method: "POST", body: JSON.stringify({ org: input.organisationId, prov: input.provider, acct: input.account, scope_list: input.scopes, sealed: input.sealed, by_user: input.userId }) }, key);
}

/** A fresh access token for the organisation's connection (refresh token unsealed in memory only). */
export async function accessToken(cfg: OAuthConfig, organisationId: string, prov = "google", call: Call = provider, fetcher: typeof fetch = fetch) {
  const key = serviceKey();
  if (!key) throw new CloudError("Connections are not configured on this deployment.", 503);
  const rows = await call("/rest/v1/vista_connections?select=secret,property,account,scopes&organisation_id=eq." + organisationId + "&provider=eq." + prov, {}, key) as { secret: string; property: string | null; account: string | null; scopes: string[] }[] | null;
  const row = rows?.[0];
  if (!row) throw new CloudError("This organisation has not connected Google yet.", 404);
  const refresh = unseal(row.secret, cfg.key, credentialAad(organisationId, prov));
  const token = await refreshAccess(cfg, refresh, fetcher);
  return { token: token.accessToken, property: row.property, account: row.account, scopes: row.scopes || [], refresh };
}

/** The organisation's WordPress credentials, unsealed in memory on the server only (service role). */
export async function wordpressCredentials(sealKey: Buffer, organisationId: string, call: Call = provider): Promise<{ credentials: WpCredentials; account: string | null }> {
  const key = serviceKey();
  if (!key) throw new CloudError("Connections are not configured on this deployment.", 503);
  const rows = await call("/rest/v1/vista_connections?select=secret,account&organisation_id=eq." + organisationId + "&provider=eq.wordpress", {}, key) as { secret: string; account: string | null }[] | null;
  const row = rows?.[0];
  if (!row) throw new CloudError("This organisation has not connected WordPress yet.", 404);
  const credentials = JSON.parse(unseal(row.secret, sealKey, credentialAad(organisationId, "wordpress"))) as WpCredentials;
  return { credentials, account: row.account };
}

/** A fresh HubSpot access token for the organisation (refresh token unsealed in memory; re-sealed if HubSpot rotates it). */
export async function hubspotAccess(cfg: HubSpotConfig, organisationId: string, call: Call = provider, fetcher: typeof fetch = fetch) {
  const key = serviceKey();
  if (!key) throw new CloudError("Connections are not configured on this deployment.", 503);
  const rows = await call("/rest/v1/vista_connections?select=secret,account,scopes,connected_by&organisation_id=eq." + organisationId + "&provider=eq.hubspot", {}, key) as { secret: string; account: string | null; scopes: string[]; connected_by: string }[] | null;
  const row = rows?.[0];
  if (!row) throw new CloudError("This organisation has not connected HubSpot yet.", 404);
  const refresh = unseal(row.secret, cfg.key, credentialAad(organisationId, "hubspot"));
  const t = await refreshHubSpot(cfg, refresh, fetcher);
  if (t.refreshToken !== refresh) await storeConnection({ organisationId, provider: "hubspot", account: row.account || "", scopes: row.scopes || [], sealed: seal(t.refreshToken, cfg.key, credentialAad(organisationId, "hubspot")), userId: row.connected_by }, call);
  return { h: hubspotCaller(t.accessToken, fetcher), scopes: row.scopes || [], account: row.account, refresh: t.refreshToken };
}

/** The organisation's GitHub App installation and selected repository (service role; the installation ID is sealed). */
export async function githubInstallation(sealKey: Buffer, organisationId: string, call: Call = provider) {
  const key = serviceKey();
  if (!key) throw new CloudError("Connections are not configured on this deployment.", 503);
  const rows = await call("/rest/v1/vista_connections?select=secret,account,property&organisation_id=eq." + organisationId + "&provider=eq.github", {}, key) as { secret: string; account: string | null; property: string | null }[] | null;
  const row = rows?.[0];
  if (!row) throw new CloudError("This organisation has not connected GitHub yet.", 404);
  const { installationId } = JSON.parse(unseal(row.secret, sealKey, credentialAad(organisationId, "github"))) as { installationId: string };
  return { installationId, account: row.account, repo: row.property };
}

/** The organisation's Shopify store and access token, unsealed in memory on the server only (service role). */
export async function shopifyAccess(sealKey: Buffer, organisationId: string, call: Call = provider): Promise<{ shop: string; token: string; account: string | null }> {
  const key = serviceKey();
  if (!key) throw new CloudError("Connections are not configured on this deployment.", 503);
  const row = ((await call("/rest/v1/vista_connections?select=secret,account&organisation_id=eq." + organisationId + "&provider=eq.shopify", {}, key)) as { secret: string; account: string | null }[] | null)?.[0];
  if (!row) throw new CloudError("This organisation has not connected Shopify yet.", 404);
  const { shop, token } = JSON.parse(unseal(row.secret, sealKey, credentialAad(organisationId, "shopify"))) as { shop: string; token: string };
  return { shop, token, account: row.account };
}
