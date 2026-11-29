import test from "node:test";
import assert from "node:assert/strict";
import { draftFromInvestigation, editorCsv, fit, geoTargetConstant, googleAdsOperations, marketsToLocations, metaRequests, pausedOnly, validateDraft, type CampaignDraft } from "./campaigns";

const site = "https://www.labmedexpert.example/";
const src = {
  brief: { website: site, brand: "LabMedExpert", offerings: ["IBMS portfolio training", "Histology CPD courses", "A very long offering name that cannot fit a headline"], markets: ["United Kingdom", "Ireland", "Atlantis"], keywords: ["IBMS portfolio help", "biomedical scientist training", "a keyword phrase that is far too long to be accepted as a google ads keyword ever"] },
  pages: [
    { url: site, title: "LabMedExpert | Biomedical Science Training", description: "Training and portfolio support for biomedical scientists working towards IBMS registration.", h1: ["Biomedical science training"], status: 200, indexable: true },
    { url: site + "courses/histology/", title: "Histology courses – LabMedExpert", description: "Practical histology CPD. Learn staining, cut-up and reporting from experienced scientists. Book a place today!", h1: ["Histology"], status: 200, indexable: true },
    { url: site + "old/", title: "Moved", description: null, h1: [], status: 301 },
  ],
};
const now = new Date("2026-11-29T12:00:00Z");
const ready = (d: CampaignDraft): CampaignDraft => ({ ...d, dailyBudget: 20, maxCpc: 1.5, specialCategory: "none" });

test("Campaigns: drafts use only the site's own text, fit platform limits and propose no budget", () => {
  const d = draftFromInvestigation(src, "google-ads", { id: "11111111-2222-4333-8444-555555555555", now });
  assert.equal(d.landingPage, site);
  assert.equal(d.dailyBudget, null, "VisTa never proposes spend on its own");
  assert.equal(d.specialCategory, null, "the special category must be declared by a person");
  assert.deepEqual(d.locations, ["GB", "IE"], "unknown markets are dropped, not guessed");
  assert.ok(d.headlines.includes("LabMedExpert") && d.headlines.includes("Biomedical Science Training") && d.headlines.includes("IBMS portfolio training"));
  assert.ok(d.headlines.every(h => h.length <= 30 && !h.includes("!")));
  assert.ok(d.descriptions.every(x => x.length <= 90), "every description fits");
  assert.ok(d.descriptions.includes("Practical histology CPD."), "long descriptions contribute whole sentences, never cut-off text");
  assert.deepEqual(d.keywords.map(k => k.text), ["ibms portfolio help", "biomedical scientist training"]);
  const m = draftFromInvestigation(src, "meta", { id: "x", now });
  assert.equal(m.keywords.length, 0); assert.equal(m.headline, "LabMedExpert"); assert.ok(m.primaryText.startsWith("Training and portfolio support"));
});

test("Campaigns: validation blocks missing budgets, off-site landing pages, political ads and Google policy breaches", () => {
  const d = draftFromInvestigation(src, "google-ads", { id: "x", now });
  const first = validateDraft(d, site);
  assert.equal(first.ok, false);
  assert.ok(first.errors.some(e => /proposed daily budget/.test(e)) && first.errors.some(e => /Declare whether/.test(e)) && first.errors.some(e => /maximum cost per click/.test(e)));
  assert.equal(validateDraft(ready(d), site).ok, true, validateDraft(ready(d), site).errors.join("; "));
  assert.match(validateDraft({ ...ready(d), landingPage: "https://elsewhere.example/" }, site).errors.join(), /organisation's own website/);
  assert.match(validateDraft({ ...ready(d), dailyBudget: 500 }, site).errors.join(), /cap of 100 GBP/);
  assert.equal(validateDraft({ ...ready(d), dailyBudget: 500 }, site, { VISTA_ADS_MAX_DAILY_BUDGET: "1000" }).ok, true);
  assert.match(validateDraft({ ...ready(d), specialCategory: "ISSUES_ELECTIONS_POLITICS" }, site).errors.join(), /does not create political/);
  assert.match(validateDraft({ ...ready(d), headlines: ["Book now!", "Two", "Three"] }, site).errors.join(), /exclamation mark/);
  assert.match(validateDraft({ ...ready(d), headlines: ["One", "Two"] }, site).errors.join(), /3 to 15 headlines/);
  assert.match(validateDraft({ ...ready(d), headlines: [...d.headlines.slice(0, 2), d.headlines[0].toUpperCase()] }, site).errors.join(), /different from each other/);
  assert.match(validateDraft({ ...ready(d), path1: "has space" }, site).errors.join(), /Display path/);
  assert.ok(validateDraft({ ...ready(d), headlines: [...d.headlines.slice(0, 3), "Guaranteed results"] }, site).warnings.some(w => /claim the platforms may restrict/.test(w)));
});

test("Campaigns: the Google Ads request is one atomic create with every serving entity paused", () => {
  const d = ready(draftFromInvestigation(src, "google-ads", { id: "abcdef12-0000-4000-8000-000000000000", now }));
  const ops = googleAdsOperations("123-456-7890", d);
  assert.equal(pausedOnly(ops), true);
  const campaign = ops.find(o => "campaignOperation" in o) as { campaignOperation: { create: Record<string, unknown> } };
  assert.equal(campaign.campaignOperation.create.status, "PAUSED");
  assert.equal(campaign.campaignOperation.create.resourceName, "customers/1234567890/campaigns/-2");
  assert.equal(campaign.campaignOperation.create.containsEuPoliticalAdvertising, "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING");
  assert.deepEqual((ops[0] as { campaignBudgetOperation: { create: { amountMicros: string } } }).campaignBudgetOperation.create.amountMicros, "20000000");
  assert.equal(geoTargetConstant("GB"), "geoTargetConstants/2826"); assert.equal(geoTargetConstant("US"), "geoTargetConstants/2840");
  assert.equal(ops.filter(o => "adGroupCriterionOperation" in o).length, 2);
  assert.ok(!JSON.stringify(ops).includes("ENABLED"));
  assert.equal(pausedOnly([{ campaignOperation: { create: { status: "ENABLED" } } }]), false, "an enabled entity is refused");
  assert.equal(pausedOnly([{ campaignOperation: { update: { status: "PAUSED" }, updateMask: "status" } }]), false, "updates to existing entities are refused");
});

test("Campaigns: Meta requests are paused, declare special categories, and use minor currency units", () => {
  const d = { ...ready(draftFromInvestigation(src, "meta", { id: "x", now })), dailyBudget: 12.5 };
  const r = metaRequests("act_98765", "112233", d);
  assert.equal(r.campaign.path, "act_98765/campaigns");
  assert.deepEqual([r.campaign.body.status, r.campaign.body.objective, r.campaign.body.special_ad_categories, r.campaign.body.is_adset_budget_sharing_enabled], ["PAUSED", "OUTCOME_TRAFFIC", [], false]);
  assert.equal(r.adset("1").body.daily_budget, "1250");
  assert.equal(metaRequests("1", "2", { ...d, currency: "JPY", dailyBudget: 2000 }).adset("1").body.daily_budget, "2000");
  assert.deepEqual(metaRequests("1", "2", { ...d, specialCategory: "EMPLOYMENT" }).campaign.body.special_ad_categories, ["EMPLOYMENT"]);
  assert.ok([r.campaign.body, r.adset("1").body, r.creative.body, r.ad("1", "2").body].every(pausedOnly));
});

test("Campaigns: helpers and the Google Ads Editor export", () => {
  assert.equal(fit("Biomedical science training and portfolio support", 30), "Biomedical science training");
  assert.equal(fit("Supercalifragilisticexpialidocious-and-more-words", 30), null, "a word is never cut in half");
  assert.deepEqual(marketsToLocations(["uk", "US", "United States", "Mars"]), ["GB", "US"]);
  const csv = editorCsv(ready(draftFromInvestigation(src, "google-ads", { id: "x", now })));
  const [head, campaign] = csv.split("\n");
  assert.ok(head.startsWith("Campaign,Campaign Type,Campaign Status,Budget"));
  assert.match(campaign, /,Search,Paused,20,Manual CPC,/);
  assert.ok(csv.includes("Responsive search ad,Paused,https://www.labmedexpert.example/"));
  assert.ok(!/,Enabled,/i.test(csv));
});

test("Campaigns: utility pages and bare navigation words never become ad copy", () => {
  const withUtility = { ...src, pages: [...src.pages,
    { url: site + "terms/", title: "Terms", description: "These terms govern your use of this website and our services.", h1: [], status: 200, indexable: true },
    { url: site + "contact/", title: "Contact LabMedExpert", description: "Contact our team by email or phone during office hours.", h1: [], status: 200, indexable: true },
    { url: site + "journal/", title: "Journal", description: null, h1: [], status: 200, indexable: true },
  ] };
  const d = draftFromInvestigation(withUtility, "google-ads", { id: "x", now });
  assert.ok(!d.headlines.some(h => /^(Terms|Journal|Contact LabMedExpert)$/.test(h)), d.headlines.join(" | "));
  assert.ok(!d.descriptions.some(x => /These terms govern|Contact our team/.test(x)), d.descriptions.join(" | "));
  assert.ok(d.headlines.includes("IBMS portfolio training"), "real offerings remain");
});
