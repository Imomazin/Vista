import test from "node:test";
import assert from "node:assert/strict";
import { completion, onboardingSteps, type OnboardingInput } from "./onboarding";

const base: OnboardingInput = { signedIn: true, hasInvestigation: true, hasDiscovery: true, valuePerClick: null, available: {}, connections: [], progress: null };
const state = (i: OnboardingInput) => Object.fromEntries(onboardingSteps(i).map(s => [s.id, s.state]));

test("Onboarding: an unconfigured deployment shows owner dependencies as waiting, not as the organisation's tasks", () => {
  assert.deepEqual(state(base), { discover: "done", "search-console": "waiting", "change-path": "waiting", approve: "waiting", value: "optional", measure: "waiting", crm: "waiting" });
  assert.match(onboardingSteps(base).find(s => s.id === "search-console")!.detail, /Waiting on the owner/);
  assert.equal(state({ ...base, signedIn: false })["search-console"], "waiting", "the state and its explanation always agree");
  const anon = onboardingSteps({ ...base, signedIn: false, available: { google: true } }).find(s => s.id === "search-console")!;
  assert.deepEqual([anon.state, /Sign in to an organisation/.test(anon.detail)], ["todo", true]);
});

test("Onboarding: progress follows real connections and the intervention register", () => {
  const s = state({ ...base, available: { google: true, wordpress: true, hubspot: true }, connections: [{ provider: "google", property: "sc-domain:lab.example" }], progress: { interventions: 3, approved: 1, executed: 0, measured: 0 }, valuePerClick: 2 });
  assert.deepEqual(s, { discover: "done", "search-console": "done", "change-path": "todo", approve: "done", value: "done", measure: "todo", crm: "optional" });
  const google = onboardingSteps({ ...base, available: { google: true }, connections: [{ provider: "google", property: null }] }).find(x => x.id === "search-console")!;
  assert.equal(google.state, "todo"); assert.match(google.detail, /Choose the Search Console property/);
  const all = onboardingSteps({ ...base, available: { google: true, shopify: true, hubspot: true }, connections: [{ provider: "google", property: "p" }, { provider: "shopify", property: null }, { provider: "hubspot", property: null }], progress: { interventions: 2, approved: 2, executed: 1, measured: 1 }, valuePerClick: 3 });
  assert.ok(all.every(x => x.state === "done"));
  assert.deepEqual(completion(all), { done: 7, total: 7 });
  assert.deepEqual(completion(onboardingSteps(base)), { done: 1, total: 5 }, "optional steps (value per click, HubSpot) never count against the organisation");
});
