import test from "node:test";
import assert from "node:assert/strict";
import { catalogue, classify, ruleActions } from "./action-catalogue";

test("Action catalogue: every action declares mechanism, permissions, approval, verification, rollback and risk", () => {
  const keys = new Set<string>();
  for (const a of catalogue) {
    assert.ok(!keys.has(a.key), "unique key " + a.key); keys.add(a.key);
    for (const field of ["label", "mechanism", "permissions", "approval", "verification", "rollback"] as const) assert.ok(a[field].length > 5, a.key + " has " + field);
    assert.ok(a.engines.every(e => e >= 1 && e <= 9));
  }
  for (const key of Object.values(ruleActions)) assert.ok(keys.has(key), "rule maps to a catalogued action: " + key);
});

test("Action catalogue: classification follows real connections and evidence, and unbuilt adapters are never offered as executable", () => {
  assert.equal(classify({ rule: "title-length", connected: { wordpress: true } }).class, "C");
  const blocked = classify({ rule: "title-length", connected: {} });
  assert.equal(blocked.class, "E");
  assert.match(blocked.reason, /connects WordPress/);
  assert.match(String(blocked.fallback), /manually/);
  assert.equal(classify({ rule: "sitemap-missing", connected: { "google-write": true } }).class, "B");
  assert.equal(classify({ rule: "broken-internal-links", connected: { github: true } }).class, "C", "an approved repository change through a pull request");
  assert.equal(classify({ rule: "broken-internal-links", connected: {} }).class, "E");
  assert.equal(classify({ rule: "thin-content", connected: { wordpress: true } }).class, "D", "no adapter: external implementation");
  assert.equal(classify({ rule: "x", actionType: "google-ads.campaign.paused", connected: { "google-ads": true } }).class, "D", "an unbuilt adapter is never offered as executable");
  assert.equal(classify({ rule: "title-length", confidence: "low", connected: { wordpress: true } }).class, "E", "low-confidence evidence blocks execution");
  assert.equal(classify({ rule: "title-length", actionType: "manual", connected: { wordpress: true } }).class, "C", "a manual intervention that has an adapter can be switched to it");
});
