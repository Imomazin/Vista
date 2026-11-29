/**
 * Provider reconcilers for interrupted attempts (src/lib/attempts.ts): each reads the provider's actual
 * state and decides the outcome. They only read; they never repeat a change.
 */
import { googleOAuthConfig, sealingKey } from "./connections";
import { accessToken, githubInstallation, hubspotAccess, shopifyAccess, wordpressCredentials } from "./connections-store";
import { shopifyCaller, shopifyConfig, shopifyCurrent, shopifyFieldLabels, type ShopifyField } from "./shopify";
import { branchFor, githubCaller, githubConfig, installationToken, prForBranch } from "./github-app";
import { findCreatedSince, hubspotConfig } from "./hubspot";
import type { Reconciler } from "./attempts";
import { googleCaller, sitemapStatus, sitemapUndo } from "./search-console";
import { currentValue, fieldLabels, type ChangeField, type WpKind } from "./wordpress";

export function reconcilers(): Record<string, Reconciler> {
  return {
    wordpress: async a => {
      const key = sealingKey();
      if (!key) return { inconclusive: "The credential key is not configured." };
      const req = a.request as { kind?: WpKind; id?: number; field?: ChangeField; before?: string; after?: string; metaKey?: string };
      if (!req.kind || !req.id || !req.field || typeof req.after !== "string" || typeof req.before !== "string") return { inconclusive: "The attempt does not describe a WordPress change." };
      const { credentials } = await wordpressCredentials(key, a.organisation_id);
      const now = await currentValue(credentials, req.kind, req.id, req.field, undefined, req.metaKey);
      const label = fieldLabels[req.field].toLowerCase();
      if (now === req.after) return { outcome: "succeeded", detail: "WordPress holds the new " + label + ".", reversible: true, undo: "Revert from this receipt: VisTa restores the previous " + label + " if it has not changed since." };
      if (now === req.before) return { outcome: "failed", detail: "WordPress still holds the previous " + label + "; the change did not take effect.", reversible: false, undo: "Nothing to undo." };
      return { outcome: "unverified", detail: "WordPress now holds a different " + label + " from both the previous and the approved value.", reversible: false, undo: "Check the item in WordPress." };
    },
    shopify: async a => {
      const cfg = shopifyConfig();
      if (!cfg) return { inconclusive: "Shopify connections are not configured." };
      const req = a.request as { id?: string; field?: ShopifyField; before?: string; after?: string };
      if (!req.id || !req.field || typeof req.after !== "string" || typeof req.before !== "string") return { inconclusive: "The attempt does not describe a Shopify change." };
      const { shop, token } = await shopifyAccess(cfg.key, a.organisation_id);
      const now = (await shopifyCurrent(shopifyCaller(shop, token, cfg.version), req.id, req.field)).value;
      const label = shopifyFieldLabels[req.field].toLowerCase();
      if (now === req.after) return { outcome: "succeeded", detail: "Shopify holds the new " + label + ".", reversible: true, undo: "Revert from this receipt: VisTa restores the previous " + label + " if it has not changed since." };
      if (now === req.before) return { outcome: "failed", detail: "Shopify still holds the previous " + label + "; the change did not take effect.", reversible: false, undo: "Nothing to undo." };
      return { outcome: "unverified", detail: "Shopify now holds a different " + label + " from both the previous and the approved value.", reversible: false, undo: "Check the item in Shopify." };
    },
    hubspot: async a => {
      const cfg = hubspotConfig();
      if (!cfg) return { inconclusive: "HubSpot connections are not configured." };
      const req = a.request as { contactKey?: string; dealKey?: string; pipelineId?: string; dealId?: string; fromStageId?: string; toStageId?: string };
      const { h } = await hubspotAccess(cfg, a.organisation_id);
      if (a.action === "hubspot.deal.stage" && req.dealId) {
        const d = await h("/crm/v3/objects/deals/" + req.dealId + "?properties=dealstage") as { properties: { dealstage?: string } };
        if (d.properties.dealstage === req.toStageId) return { outcome: "succeeded", detail: "HubSpot holds the new stage.", reversible: true, undo: "Move the deal back to its previous stage." };
        if (d.properties.dealstage === req.fromStageId) return { outcome: "failed", detail: "The deal is still in its previous stage; the change did not take effect.", reversible: false, undo: "Nothing to undo." };
        return { outcome: "unverified", detail: "The deal is now in a different stage from both.", reversible: false, undo: "Check the deal in HubSpot." };
      }
      const object = a.action === "hubspot.deal.create" ? "deals" : "contacts", digest = object === "deals" ? req.dealKey : req.contactKey;
      if (!digest) return { inconclusive: "The attempt holds no record key." };
      const id = await findCreatedSince(h, cfg.key, object, digest, a.created_at, object === "deals" ? req.pipelineId : undefined);
      if (id) return { outcome: "unverified", detail: "A matching " + object.slice(0, -1) + " (HubSpot ID " + id + ") was created after the approval; the remaining steps could not be confirmed.", reversible: false, undo: "Check the record in HubSpot." };
      return { inconclusive: "No matching new record yet; an existing record may have been used." };
    },
    github: async a => {
      const cfg = githubConfig();
      if (!cfg) return { inconclusive: "GitHub is not configured." };
      const req = a.request as { repo?: string; rule?: string };
      if (!req.repo || !a.approval_id) return { inconclusive: "The attempt does not describe a pull request." };
      const inst = await githubInstallation(cfg.key, a.organisation_id);
      const g = githubCaller(await installationToken(cfg, inst.installationId, req.repo));
      const branch = branchFor(req.rule || "fix", a.approval_id), found = await prForBranch(g, req.repo, branch);
      if (found.pr) return { outcome: "succeeded", detail: "GitHub has pull request #" + found.pr.number + " " + found.pr.html_url + " from " + branch + ". Not merged by VisTa.", reversible: true, undo: "Close the pull request and delete the branch " + branch + "." };
      if (found.branchExists) return { outcome: "unverified", detail: "The branch " + branch + " exists but no pull request was opened.", reversible: false, undo: "Delete the branch " + branch + " in GitHub." };
      return { outcome: "failed", detail: "No branch or pull request exists; nothing was changed in the repository.", reversible: false, undo: "Nothing to undo." };
    },
    google: async a => {
      const cfg = googleOAuthConfig();
      if (!cfg) return { inconclusive: "Google connections are not configured." };
      const req = a.request as { property?: string; sitemap?: string };
      if (a.action !== "search-console.sitemap.submit" || !req.property || !req.sitemap) return { inconclusive: "The attempt does not describe a sitemap submission." };
      const { token } = await accessToken(cfg, a.organisation_id);
      const s = await sitemapStatus(googleCaller(token), req.property, req.sitemap);
      return s.listed ? { outcome: "succeeded", detail: "Google lists the sitemap for the property.", reversible: true, undo: sitemapUndo }
        : { outcome: "failed", detail: "Google does not list the sitemap; the submission did not take effect.", reversible: false, undo: "Nothing to undo." };
    },
  };
}
