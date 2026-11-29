/**
 * Provider reconcilers for interrupted attempts (src/lib/attempts.ts): each reads the provider's actual
 * state and decides the outcome. They only read; they never repeat a change.
 */
import { googleOAuthConfig, sealingKey } from "./connections";
import { accessToken, wordpressCredentials } from "./connections-store";
import type { Reconciler } from "./attempts";
import { googleCaller, sitemapStatus, sitemapUndo } from "./search-console";
import { currentValue, fieldLabels, type ChangeField, type WpKind } from "./wordpress";

export function reconcilers(): Record<string, Reconciler> {
  return {
    wordpress: async a => {
      const key = sealingKey();
      if (!key) return { inconclusive: "The credential key is not configured." };
      const req = a.request as { kind?: WpKind; id?: number; field?: ChangeField; before?: string; after?: string };
      if (!req.kind || !req.id || !req.field || typeof req.after !== "string" || typeof req.before !== "string") return { inconclusive: "The attempt does not describe a WordPress change." };
      const { credentials } = await wordpressCredentials(key, a.organisation_id);
      const now = await currentValue(credentials, req.kind, req.id, req.field);
      const label = fieldLabels[req.field].toLowerCase();
      if (now === req.after) return { outcome: "succeeded", detail: "WordPress holds the new " + label + ".", reversible: true, undo: "Revert from this receipt: VisTa restores the previous " + label + " if it has not changed since." };
      if (now === req.before) return { outcome: "failed", detail: "WordPress still holds the previous " + label + "; the change did not take effect.", reversible: false, undo: "Nothing to undo." };
      return { outcome: "unverified", detail: "WordPress now holds a different " + label + " from both the previous and the approved value.", reversible: false, undo: "Check the item in WordPress." };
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
