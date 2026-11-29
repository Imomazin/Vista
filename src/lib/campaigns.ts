/**
 * Campaign Studio (mandate §6): platform-neutral campaign drafts, validation and the exact paused-only
 * requests VisTa would send to Google Ads and Meta. Pure and browser-safe so the Studio previews what
 * the server sends. VisTa never enables a campaign, ad group, ad set or ad, never raises a budget and
 * never changes live targeting: drafts are created paused, and launching happens in the ad platform
 * after the owner authorises spend. Generated copy comes only from the organisation's own website text
 * and brief; keywords carry no invented search volume.
 */
export type Platform = "google-ads" | "meta";
export type SpecialCategory = "none" | "EMPLOYMENT" | "HOUSING" | "FINANCIAL_PRODUCTS_SERVICES" | "ISSUES_ELECTIONS_POLITICS";
export type CampaignDraft = {
  id: string; platform: Platform; name: string; objective: "traffic";
  landingPage: string; currency: string; dailyBudget: number | null; locations: string[]; language: string;
  keywords: { text: string; match: "PHRASE" | "EXACT" }[]; headlines: string[]; descriptions: string[]; path1: string; path2: string;
  primaryText: string; headline: string; specialCategory: SpecialCategory | null; maxCpc: number | null;
  createdAt: string; updatedAt: string;
  submitted?: { at: string; receiptId: string; resource: string; outcome: string } | null;
};
export type Validation = { errors: string[]; warnings: string[]; ok: boolean };

/** ISO 3166 alpha-2 → numeric for supported markets; Google's country criterion ID is 2000 + the numeric code. */
const isoNumeric: Record<string, number> = { GB: 826, US: 840, IE: 372, CA: 124, AU: 36, NZ: 554, DE: 276, FR: 250, ES: 724, IT: 380, NL: 528, BE: 56, SE: 752, DK: 208, NO: 578, CH: 756, AT: 40, PT: 620, PL: 616, NG: 566, GH: 288, KE: 404, ZA: 710, EG: 818, AE: 784, SA: 682, QA: 634, IN: 356, PK: 586, SG: 702, MY: 458, HK: 344, JP: 392 };
export const supportedLocations = Object.keys(isoNumeric);
export const geoTargetConstant = (iso: string) => isoNumeric[iso] ? "geoTargetConstants/" + (2000 + isoNumeric[iso]) : null;
/** Google Ads language criterion IDs. */
export const languageConstants: Record<string, string> = { en: "languageConstants/1000", de: "languageConstants/1001", fr: "languageConstants/1002", es: "languageConstants/1003", it: "languageConstants/1004", nl: "languageConstants/1010", pt: "languageConstants/1014" };
const marketNames: Record<string, string> = { "united kingdom": "GB", uk: "GB", "great britain": "GB", england: "GB", scotland: "GB", wales: "GB", "northern ireland": "GB", "united states": "US", usa: "US", us: "US", ireland: "IE", canada: "CA", australia: "AU", "new zealand": "NZ", germany: "DE", france: "FR", spain: "ES", italy: "IT", netherlands: "NL", belgium: "BE", nigeria: "NG", ghana: "GH", kenya: "KE", "south africa": "ZA", egypt: "EG", "united arab emirates": "AE", uae: "AE", "saudi arabia": "SA", qatar: "QA", india: "IN", pakistan: "PK", singapore: "SG", malaysia: "MY", "hong kong": "HK", japan: "JP" };
export function marketsToLocations(markets: string[]): string[] {
  return [...new Set(markets.map(m => m.trim().toUpperCase().length === 2 && isoNumeric[m.trim().toUpperCase()] ? m.trim().toUpperCase() : marketNames[m.trim().toLowerCase()]).filter((x): x is string => !!x))];
}

/** Limits from Google Ads responsive search ads and Meta's recommended link-ad text lengths. */
export const limits = { headline: 30, headlines: [3, 15], description: 90, descriptions: [2, 4], path: 15, keyword: 80, keywordWords: 10, keywords: 50, metaPrimary: 125, metaHeadline: 40 } as const;
export const maxDailyBudget = (env: Record<string, string | undefined> = {}) => { const n = Number(env.VISTA_ADS_MAX_DAILY_BUDGET); return Number.isFinite(n) && n > 0 ? n : 100; };
const clean = (s: string) => s.replace(/\s+/g, " ").trim();
const words = (s: string) => clean(s).split(" ").filter(Boolean);
/** Fit text into a limit at a word boundary; never cut a word in half. */
export function fit(text: string, max: number): string | null {
  const t = clean(text); if (!t) return null; if (t.length <= max) return t;
  let out = ""; for (const w of words(t)) { if ((out ? out.length + 1 : 0) + w.length > max) break; out = out ? out + " " + w : w; }
  return out.length >= Math.min(12, max) ? out.replace(/[,;:–-]+$/, "").trim() : null;
}
const whole = (text: string, max: number) => { const t = clean(text); return t && t.length <= max ? t : null; };
/** As many leading whole sentences as fit. */
const leadSentences = (text: string, max: number) => { let out = ""; for (const x of sentences(text)) { const next = out ? out + " " + x : x; if (next.length > max) break; out = next; } return out; };
const titleParts = (t: string | null) => (t || "").split(/\s[|–—-]\s|\s·\s/).map(clean).filter(Boolean);
const uniq = (xs: (string | null)[]) => { const seen = new Set<string>(); return xs.filter((x): x is string => !!x && !seen.has(x.toLowerCase()) && !!seen.add(x.toLowerCase())); };
const sentences = (t: string | null) => (t || "").split(/(?<=[.?])\s+/).map(clean).filter(Boolean);

type Source = { brief: { website: string; brand: string; offerings: string[]; markets: string[]; keywords: string[] }; pages: { url: string; finalUrl?: string; title: string | null; description: string | null; h1: string[]; status?: number; indexable?: boolean }[]; currency?: string };
/** A suggested draft from the investigation: copy comes only from the site's own titles, headings, descriptions and brief. */
export function draftFromInvestigation(src: Source, platform: Platform, input: { landingPage?: string; id: string; now: Date }): CampaignDraft {
  const site = src.brief.website;
  const pages = src.pages.filter(p => (p.status ?? 200) < 300 && p.indexable !== false);
  // Utility and navigation pages (terms, contact, cart, about…) are not ad copy; neither are bare navigation words.
  const copyPages = pages.filter(p => !utilityPath(p.finalUrl || p.url));
  const landing = pages.find(p => (p.finalUrl || p.url) === input.landingPage) || pages.find(p => samePath(p.finalUrl || p.url, site)) || pages[0];
  const landingUrl = input.landingPage || landing?.finalUrl || landing?.url || site;
  const brand = clean(src.brief.brand);
  // Whole phrases and whole sentences only: generated ad copy is never cut mid-phrase.
  const headlines = uniq([
    whole(brand, limits.headline), ...titleParts(landing?.title || null).map(t => whole(t, limits.headline)), ...(landing?.h1 || []).map(h => whole(h, limits.headline)),
    ...src.brief.offerings.map(o => whole(o, limits.headline)), ...copyPages.slice(0, 20).flatMap(p => titleParts(p.title).map(t => whole(t, limits.headline))),
  ].filter(h => !h || (!h.includes("!") && !navigationWord.test(h) && !utilityTitle.test(h)))).slice(0, 15);
  const descriptions = uniq([landing?.description || null, ...copyPages.slice(0, 20).map(p => p.description)].flatMap(d => whole(d || "", limits.description) ? [whole(d || "", limits.description)] : sentences(d).map(x => x.length >= 15 ? whole(x, limits.description) : null))
    .filter(d => !d || (d.match(/!/g) || []).length <= 1)).slice(0, 4);
  const keywords = uniq(src.brief.keywords.map(k => clean(k).toLowerCase()).filter(k => k.length <= limits.keyword && words(k).length <= limits.keywordWords)).slice(0, 20).map(text => ({ text, match: "PHRASE" as const }));
  const path = (() => { try { return new URL(landingUrl).pathname.split("/").filter(Boolean).map(s => s.replace(/[^a-z0-9-]/gi, "")).filter(Boolean); } catch { return []; } })();
  const now = input.now.toISOString();
  return {
    id: input.id, platform, name: fit((brand || "Website") + " · " + (platform === "google-ads" ? "Search" : "Traffic") + " · " + now.slice(0, 10), 120) || "VisTa draft", objective: "traffic",
    landingPage: landingUrl, currency: src.currency || "GBP", dailyBudget: null, locations: marketsToLocations(src.brief.markets), language: "en",
    keywords: platform === "google-ads" ? keywords : [], headlines: platform === "google-ads" ? headlines : [], descriptions: platform === "google-ads" ? descriptions : [],
    path1: (path[0] || "").slice(0, limits.path), path2: (path[1] || "").slice(0, limits.path),
    primaryText: platform === "meta" ? leadSentences(landing?.description || "", limits.metaPrimary) : "", headline: platform === "meta" ? whole(titleParts(landing?.title || null)[0] || "", limits.metaHeadline) || whole(brand, limits.metaHeadline) || "" : "",
    specialCategory: null, maxCpc: null, createdAt: now, updatedAt: now, submitted: null,
  };
}
const utilityPath = (u: string) => { try { return /\/(terms|privacy|cookies?|contact(-us)?|about(-us)?|login|log-in|sign-?in|sign-?up|register|account|my-account|cart|basket|checkout|legal|sitemap|accessibility|careers?|jobs|search|tag|author|feed)(\/|$)/i.test(new URL(u).pathname); } catch { return false; } };
const navigationWord = /^(home|homepage|products?|shop|store|services?|blog|journal|news|articles?|resources?|faqs?|help|support|terms|privacy|cookies|contact|about|login|account|cart|basket|checkout|menu|search|events|gallery|team|careers|page not found|untitled)$/i;
const utilityTitle = /^(contact|about|terms|privacy|cookie|log ?in|sign ?in|my account|your cart|checkout)\b/i;
function samePath(a: string, b: string) { try { const x = new URL(a), y = new URL(b); return x.host === y.host && x.pathname.replace(/\/+$/, "") === y.pathname.replace(/\/+$/, ""); } catch { return false; } }
const hostOf = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, "").toLowerCase(); } catch { return ""; } };
/** Claims that ad platforms commonly restrict or that VisTa cannot substantiate from evidence. */
const riskyClaims = /\b(guarantee[sd]?|guaranteed results|best|number one|no\.? ?1|#1|cheapest|cure[sd]?|risk[- ]free|100% ?(success|pass)|free money|miracle)\b/i;

/** Validate a draft before any platform request. Errors block preview and submission; warnings are shown. */
export function validateDraft(d: CampaignDraft, site: string, env: Record<string, string | undefined> = {}): Validation {
  const errors: string[] = [], warnings: string[] = [];
  if (!clean(d.name) || d.name.length > 120) errors.push("Give the campaign a name of at most 120 characters.");
  let landing: URL | null = null; try { landing = new URL(d.landingPage); } catch { errors.push("The landing page is not a valid address."); }
  if (landing && landing.protocol !== "https:") errors.push("The landing page must use HTTPS.");
  if (landing && hostOf(d.landingPage) !== hostOf(site)) errors.push("The landing page must be on the organisation's own website (" + hostOf(site) + ").");
  if (!/^[A-Z]{3}$/.test(d.currency)) errors.push("Choose the ad account's currency (three-letter code).");
  const cap = maxDailyBudget(env);
  if (d.dailyBudget === null || !Number.isFinite(d.dailyBudget) || d.dailyBudget <= 0) errors.push("Enter a proposed daily budget. Nothing is spent: the campaign is created paused.");
  else if (d.dailyBudget > cap) errors.push("The proposed daily budget exceeds this deployment's cap of " + cap + " " + d.currency + " a day.");
  if (!d.locations.length) errors.push("Choose at least one location.");
  for (const l of d.locations) if (!geoTargetConstant(l)) errors.push("Location " + l + " is not supported yet.");
  if (!languageConstants[d.language]) errors.push("Language " + d.language + " is not supported yet.");
  if (d.specialCategory === null) errors.push("Declare whether the ads concern employment, housing, financial products, or social issues, elections or politics (or none).");
  if (d.specialCategory === "ISSUES_ELECTIONS_POLITICS") errors.push("VisTa does not create political or issue advertising.");
  else if (d.specialCategory && d.specialCategory !== "none") warnings.push("Special ad category " + d.specialCategory.replace(/_/g, " ").toLowerCase() + ": the platforms restrict targeting, and some markets require extra authorisation.");
  const copy = d.platform === "google-ads" ? [...d.headlines, ...d.descriptions] : [d.primaryText, d.headline];
  for (const c of copy) if (riskyClaims.test(c)) warnings.push("“" + c + "” makes a claim the platforms may restrict or that needs evidence on the landing page.");
  if (d.platform === "google-ads") {
    const h = d.headlines.map(clean).filter(Boolean), ds = d.descriptions.map(clean).filter(Boolean);
    if (h.length < limits.headlines[0] || h.length > limits.headlines[1]) errors.push("A responsive search ad needs 3 to 15 headlines (" + h.length + " given).");
    for (const x of h) { if (x.length > limits.headline) errors.push("Headline “" + x + "” is " + x.length + " characters (at most 30)."); if (x.includes("!")) errors.push("Headline “" + x + "” contains an exclamation mark, which Google Ads does not allow in headlines."); }
    if (new Set(h.map(x => x.toLowerCase())).size !== h.length) errors.push("Headlines must be different from each other.");
    if (ds.length < limits.descriptions[0] || ds.length > limits.descriptions[1]) errors.push("A responsive search ad needs 2 to 4 descriptions (" + ds.length + " given).");
    for (const x of ds) { if (x.length > limits.description) errors.push("Description “" + x.slice(0, 40) + "…” is " + x.length + " characters (at most 90)."); if ((x.match(/!/g) || []).length > 1) errors.push("A description may contain at most one exclamation mark."); }
    for (const x of [...h, ...ds]) if (/[!?.]{2,}/.test(x) || /\b[A-Z]{5,}\b/.test(x) && !/^[A-Z0-9 &-]+$/.test(x)) warnings.push("“" + x + "” may break Google's punctuation or capitalisation rules (acronyms are fine).");
    for (const p of [d.path1, d.path2]) if (p && (p.length > limits.path || /[\s/]/.test(p))) errors.push("Display path “" + p + "” must be at most 15 characters without spaces or slashes.");
    if (d.path2 && !d.path1) errors.push("Display path 2 needs path 1.");
    if (!d.keywords.length || d.keywords.length > limits.keywords) errors.push("Add 1 to 50 keywords (" + d.keywords.length + " given).");
    for (const k of d.keywords) if (!k.text || k.text.length > limits.keyword || words(k.text).length > limits.keywordWords || /[!@%,*]/.test(k.text)) errors.push("Keyword “" + k.text + "” must be at most 80 characters and 10 words, without ! @ % , or *.");
    if (d.maxCpc !== null && (!(d.maxCpc > 0) || d.maxCpc > (d.dailyBudget || 0))) errors.push("The maximum cost per click must be above zero and no more than the daily budget.");
    if (d.maxCpc === null) errors.push("Enter a maximum cost per click for the ad group (manual bidding keeps cost per click under your control).");
  } else {
    if (!clean(d.primaryText)) errors.push("Enter the primary text."); else if (d.primaryText.length > limits.metaPrimary) warnings.push("Primary text over 125 characters is truncated on most placements.");
    if (!clean(d.headline)) errors.push("Enter the headline."); else if (d.headline.length > limits.metaHeadline) warnings.push("Headlines over 40 characters are truncated on most placements.");
  }
  return { errors, warnings, ok: errors.length === 0 };
}

const micros = (major: number) => String(Math.round(major * 1_000_000));
const minor = (major: number, currency: string) => String(Math.round(major * (["JPY", "KRW", "VND", "CLP", "ISK", "HUF", "TWD"].includes(currency) ? 1 : 100)));
const digits = (id: string) => id.replace(/\D/g, "");
/** Google Ads mutate operations: one atomic request, every serving entity created PAUSED, creates only. */
export function googleAdsOperations(customerId: string, d: CampaignDraft) {
  const cid = digits(customerId), budget = "customers/" + cid + "/campaignBudgets/-1", campaign = "customers/" + cid + "/campaigns/-2", adGroup = "customers/" + cid + "/adGroups/-3";
  return [
    { campaignBudgetOperation: { create: { resourceName: budget, name: d.name + " budget (" + d.id.slice(0, 8) + ")", amountMicros: micros(d.dailyBudget || 0), deliveryMethod: "STANDARD", explicitlyShared: false } } },
    { campaignOperation: { create: { resourceName: campaign, name: d.name, status: "PAUSED", advertisingChannelType: "SEARCH", campaignBudget: budget, manualCpc: {},
      networkSettings: { targetGoogleSearch: true, targetSearchNetwork: false, targetContentNetwork: false, targetPartnerSearchNetwork: false },
      containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING" } } },
    ...d.locations.map(l => ({ campaignCriterionOperation: { create: { campaign, location: { geoTargetConstant: geoTargetConstant(l) } } } })),
    { campaignCriterionOperation: { create: { campaign, language: { languageConstant: languageConstants[d.language] } } } },
    { adGroupOperation: { create: { resourceName: adGroup, name: d.name + " · ad group", campaign, status: "PAUSED", type: "SEARCH_STANDARD", cpcBidMicros: micros(d.maxCpc || 0) } } },
    ...d.keywords.map(k => ({ adGroupCriterionOperation: { create: { adGroup, keyword: { text: k.text, matchType: k.match } } } })),
    { adGroupAdOperation: { create: { adGroup, status: "PAUSED", ad: { finalUrls: [d.landingPage], responsiveSearchAd: { headlines: d.headlines.map(text => ({ text })), descriptions: d.descriptions.map(text => ({ text })), ...(d.path1 ? { path1: d.path1 } : {}), ...(d.path2 ? { path2: d.path2 } : {}) } } } } },
  ];
}
/** Meta requests in order (campaign, ad set, creative, ad), each created PAUSED. */
export function metaRequests(adAccountId: string, pageId: string, d: CampaignDraft) {
  const act = "act_" + digits(adAccountId);
  return {
    campaign: { path: act + "/campaigns", body: { name: d.name, objective: "OUTCOME_TRAFFIC", status: "PAUSED", buying_type: "AUCTION", special_ad_categories: d.specialCategory && d.specialCategory !== "none" ? [d.specialCategory] : [], is_adset_budget_sharing_enabled: false } },
    adset: (campaignId: string) => ({ path: act + "/adsets", body: { name: d.name + " · ad set", campaign_id: campaignId, status: "PAUSED", daily_budget: minor(d.dailyBudget || 0, d.currency), billing_event: "IMPRESSIONS", optimization_goal: "LINK_CLICKS", bid_strategy: "LOWEST_COST_WITHOUT_CAP", destination_type: "WEBSITE", targeting: { geo_locations: { countries: d.locations }, age_min: 18, targeting_automation: { advantage_audience: 0 } } } }),
    creative: { path: act + "/adcreatives", body: { name: d.name + " · creative", object_story_spec: { page_id: digits(pageId), link_data: { link: d.landingPage, message: d.primaryText, name: d.headline, call_to_action: { type: "LEARN_MORE", value: { link: d.landingPage } } } } } },
    ad: (adsetId: string, creativeId: string) => ({ path: act + "/ads", body: { name: d.name + " · ad", adset_id: adsetId, creative: { creative_id: creativeId }, status: "PAUSED" } }),
  };
}
/** True only if every status in a request is PAUSED and nothing updates or removes existing entities. */
export function pausedOnly(payload: unknown): boolean {
  let ok = true;
  const walk = (v: unknown, key = "") => {
    if (!ok) return;
    if (Array.isArray(v)) return v.forEach(x => walk(x, key));
    if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { if (k === "update" || k === "remove" || k === "updateMask") ok = false; walk(x, k); }
    else if ((key === "status" || key === "configured_status") && v !== "PAUSED") ok = false;
  };
  walk(payload); return ok;
}

/** Google Ads Editor-style CSV for manual import (class D): every row paused; review the column mapping on import. */
export function editorCsv(d: CampaignDraft): string {
  const q = (s: string | number) => { const t = String(s); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
  const head = ["Campaign", "Campaign Type", "Campaign Status", "Budget", "Bid Strategy Type", "Networks", "Location", "Language", "Ad Group", "Ad Group Status", "Max CPC", "Keyword", "Criterion Type", "Ad type", "Status", "Final URL", "Path 1", "Path 2", ...Array.from({ length: 15 }, (_, i) => "Headline " + (i + 1)), ...Array.from({ length: 4 }, (_, i) => "Description " + (i + 1))];
  const blank = () => head.map(() => "");
  const at = (r: string[], col: string, v: string | number) => { r[head.indexOf(col)] = String(v); return r; };
  const rows: string[][] = [];
  const c = blank(); at(c, "Campaign", d.name); at(c, "Campaign Type", "Search"); at(c, "Campaign Status", "Paused"); at(c, "Budget", d.dailyBudget || 0); at(c, "Bid Strategy Type", "Manual CPC"); at(c, "Networks", "Google search"); at(c, "Language", d.language); rows.push(c);
  for (const l of d.locations) rows.push(at(at(blank(), "Campaign", d.name), "Location", l));
  rows.push(at(at(at(at(blank(), "Campaign", d.name), "Ad Group", d.name + " · ad group"), "Ad Group Status", "Paused"), "Max CPC", d.maxCpc || 0));
  for (const k of d.keywords) rows.push(at(at(at(at(blank(), "Campaign", d.name), "Ad Group", d.name + " · ad group"), "Keyword", k.text), "Criterion Type", k.match === "EXACT" ? "Exact" : "Phrase"));
  const ad = at(at(at(at(at(at(at(blank(), "Campaign", d.name), "Ad Group", d.name + " · ad group"), "Ad type", "Responsive search ad"), "Status", "Paused"), "Final URL", d.landingPage), "Path 1", d.path1), "Path 2", d.path2);
  d.headlines.forEach((h, i) => at(ad, "Headline " + (i + 1), h)); d.descriptions.forEach((x, i) => at(ad, "Description " + (i + 1), x)); rows.push(ad);
  return [head, ...rows].map(r => r.map(q).join(",")).join("\n") + "\n";
}
