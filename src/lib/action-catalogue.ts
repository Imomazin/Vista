/**
 * The unified action catalogue and provider capability matrix (mandate §3 and §12). Every action VisTa
 * can propose declares its execution mechanism, required connection and permissions, approval rule,
 * verification method, rollback and risk. Interventions are classified against what the organisation
 * has actually connected:
 *   A: directly executable by VisTa (no external account needed);
 *   B: executable through an authorised platform connection (Search Console, HubSpot, ad platforms);
 *   C: executable through an approved CMS or repository change (WordPress, GitHub, Shopify);
 *   D: requires external human implementation (instructions are exported; never "executed");
 *   E: blocked by evidence, permissions or a missing technical dependency.
 */
export type ExecutionClass = "A" | "B" | "C" | "D" | "E";
export const classLabels: Record<ExecutionClass, string> = {
  A: "A · Directly executable by VisTa", B: "B · Executable through a platform connection", C: "C · Executable as an approved CMS or repository change",
  D: "D · External human implementation", E: "E · Blocked",
};
export type Connection = "wordpress" | "google" | "google-write" | "hubspot" | "github" | "shopify" | "google-ads" | "meta" | "linkedin";
export type CatalogueAction = {
  key: string; label: string; engines: number[]; class: Exclude<ExecutionClass, "D" | "E">; mechanism: string; connection: Connection | null; built: boolean;
  permissions: string; approval: string; verification: string; rollback: string; risk: "low" | "medium" | "high";
};

export const catalogue: CatalogueAction[] = [
  { key: "wordpress.title", label: "Change a page or post title", engines: [1, 3], class: "C", mechanism: "WordPress REST API (Application Password)", connection: "wordpress", built: true, permissions: "WordPress Editor role", approval: "Each change approved after a before/after preview", verification: "Read back from WordPress, then re-crawl the page", rollback: "Revert from the receipt (restores the previous title if unchanged since)", risk: "low" },
  { key: "wordpress.excerpt", label: "Change a post excerpt", engines: [1, 4], class: "C", mechanism: "WordPress REST API (Application Password)", connection: "wordpress", built: true, permissions: "WordPress Editor role", approval: "Each change approved after a before/after preview", verification: "Read back from WordPress", rollback: "Revert from the receipt", risk: "low" },
  { key: "wordpress.meta-description", label: "Change a meta description (SEO plugin field)", engines: [1, 4], class: "C", mechanism: "WordPress REST API, SEO plugin field exposed to the API (Yoast, Rank Math, SEOPress or The SEO Framework)", connection: "wordpress", built: true, permissions: "WordPress Editor role; the plugin's description field registered for the REST API", approval: "Each change approved after a before/after preview", verification: "Read back from WordPress, then re-crawl the page", rollback: "Revert from the receipt", risk: "low" },
  { key: "wordpress.seo-title", label: "Change an SEO title (SEO plugin field)", engines: [1], class: "C", mechanism: "WordPress REST API, SEO plugin field exposed to the API", connection: "wordpress", built: true, permissions: "WordPress Editor role; the plugin's title field registered for the REST API", approval: "Each change approved after a before/after preview", verification: "Read back from WordPress, then re-crawl the page", rollback: "Revert from the receipt", risk: "low" },
  { key: "wordpress.alt-text", label: "Add image alternative text", engines: [3], class: "C", mechanism: "WordPress REST API, media library", connection: "wordpress", built: true, permissions: "WordPress Editor role", approval: "Each image approved after a preview", verification: "Read back from WordPress, then re-crawl the page", rollback: "Revert from the receipt", risk: "low" },
  { key: "search-console.sitemap", label: "Submit a sitemap", engines: [1, 3], class: "B", mechanism: "Search Console API (optional write scope)", connection: "google-write", built: true, permissions: "Search Console owner or full user; VisTa's optional write scope", approval: "Each submission approved", verification: "Google lists the sitemap after submission", rollback: "Remove the sitemap in Search Console", risk: "low" },
  { key: "hubspot.lead.record", label: "Record a qualified lead (contact, company, task)", engines: [2, 7], class: "B", mechanism: "HubSpot CRM API (OAuth)", connection: "hubspot", built: true, permissions: "HubSpot contacts and companies write scopes", approval: "Each lead approved after a deduplication preview", verification: "Each record read back from HubSpot", rollback: "Delete or merge the created records in HubSpot", risk: "medium" },
  { key: "hubspot.deal.create", label: "Create a deal", engines: [2], class: "B", mechanism: "HubSpot CRM API (OAuth)", connection: "hubspot", built: true, permissions: "HubSpot deals write scope", approval: "Each deal approved after validation against pipelines", verification: "Read back from HubSpot", rollback: "Delete the deal in HubSpot", risk: "medium" },
  { key: "hubspot.deal.stage", label: "Move a deal to an approved stage", engines: [2], class: "B", mechanism: "HubSpot CRM API (OAuth)", connection: "hubspot", built: true, permissions: "HubSpot deals write scope", approval: "Each move approved; only from the stage the approver saw", verification: "Read back from HubSpot", rollback: "Move the deal back from the receipt", risk: "medium" },
  { key: "vista.recrawl", label: "Re-crawl affected pages to verify a fix", engines: [3], class: "A", mechanism: "VisTa Spider", connection: null, built: true, permissions: "Organisation owner or editor", approval: "Scheduling is approved by the member", verification: "New observation in the VisTa Index", rollback: "Stop the schedule", risk: "low" },
  { key: "github.pull-request", label: "Open a remediation pull request", engines: [3, 4], class: "C", mechanism: "GitHub App on the client's repository (branch and pull request only)", connection: "github", built: true, permissions: "GitHub App with contents and pull requests write on the selected repository", approval: "Merge is approved in GitHub after tests and preview", verification: "Merged commit and production deployment checked", rollback: "Revert pull request", risk: "medium" },
  { key: "shopify.seo", label: "Change a product or collection SEO title or meta description", engines: [1, 4], class: "C", mechanism: "Shopify Admin GraphQL API (OAuth app)", connection: "shopify", built: true, permissions: "Shopify read_products and write_products scopes", approval: "Each change approved after a before/after preview", verification: "Read back from Shopify, then re-crawl the page", rollback: "Revert from the receipt", risk: "low" },
  { key: "google-ads.campaign.paused", label: "Create a paused campaign draft", engines: [2], class: "B", mechanism: "Google Ads API (paused-only adapter built and fixture-tested; the account connection is pending)", connection: "google-ads", built: false, permissions: "Google Ads account access and a developer token", approval: "Creation approved; enabling spend approved separately", verification: "Campaign read back in paused state", rollback: "Remove the paused campaign", risk: "high" },
  { key: "meta.campaign.paused", label: "Create a paused Meta campaign", engines: [2], class: "B", mechanism: "Meta Marketing API (paused-only adapter built and fixture-tested; the account connection is pending)", connection: "meta", built: false, permissions: "Ad account access through an approved Meta app", approval: "Creation approved; enabling spend approved separately", verification: "Campaign read back in paused state", rollback: "Delete the paused campaign", risk: "high" },
];

/** Which catalogue action resolves a finding rule (others are manual, class D). */
export const ruleActions: Record<string, string> = {
  "missing-titles": "wordpress.title", "title-length": "wordpress.title", "duplicate-titles": "wordpress.title", "image-alt": "wordpress.alt-text",
  "missing-descriptions": "wordpress.meta-description", "duplicate-descriptions": "wordpress.meta-description",
  "sitemap-missing": "search-console.sitemap", "sitemap-conflicts": "search-console.sitemap",
  "broken-internal-links": "github.pull-request", "redirect-chains": "github.pull-request", "canonical-conflicts": "github.pull-request", "structured-data-errors": "github.pull-request", "heading-hierarchy": "github.pull-request",
};

export type Classification = { class: ExecutionClass; action: CatalogueAction | null; reason: string; fallback: string | null };
/** Classify an intervention against the organisation's actual connections and the evidence's confidence. */
export function classify(input: { rule: string; actionType?: string; confidence?: string; connected: Partial<Record<Connection, boolean>> }): Classification {
  if (input.confidence === "low") return { class: "E", action: null, reason: "The evidence has low confidence; confirm it (re-run the investigation or connect first-party data) before acting.", fallback: null };
  const key = input.actionType && input.actionType !== "manual" ? input.actionType : ruleActions[input.rule];
  const action = catalogue.find(a => a.key === key) || null;
  if (!action) return { class: "D", action: null, reason: "No VisTa adapter performs this change: follow the exported instructions and report it done.", fallback: null };
  if (!action.built) return { class: "D", action, reason: action.label + " through " + action.mechanism + " is planned but not built yet; implement it manually for now.", fallback: "Implement manually with the exported instructions." };
  if (action.connection && !input.connected[action.connection]) return { class: "E", action, reason: "Blocked until the organisation connects " + connectionLabels[action.connection] + " (" + action.permissions + ").", fallback: "Or implement manually with the exported instructions (class D)." };
  return { class: action.class, action, reason: action.mechanism + ". " + action.approval + "; " + action.verification.toLowerCase() + ".", fallback: null };
}
export const connectionLabels: Record<Connection, string> = { wordpress: "WordPress", google: "Google (Search Console)", "google-write": "Google with sitemap submission", hubspot: "HubSpot", github: "a GitHub repository", shopify: "Shopify", "google-ads": "Google Ads", meta: "Meta", linkedin: "LinkedIn" };
