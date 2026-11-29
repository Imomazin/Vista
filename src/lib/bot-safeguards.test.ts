import test from "node:test";
import assert from "node:assert/strict";
import { safeBotAction, writeIntent } from "./intel/bot-evidence";

test("BoT safeguards: actions may only open VisTa views and Studio tabs, and discover public web addresses", () => {
  assert.equal(safeBotAction({ label: "x", hash: "#studio/campaigns" }), true);
  assert.equal(safeBotAction({ label: "x", hash: "#workspace" }), true);
  assert.equal(safeBotAction({ label: "x", hash: "#studio/brief", discover: "https://labmedexpert.example/" }), true);
  for (const hash of ["#studio/unknown", "javascript:alert(1)", "#studio/crm?connection=connected", "https://evil.example/#studio", "#evil", "#studio/../admin"]) assert.equal(safeBotAction({ label: "x", hash }), false, hash);
  assert.equal(safeBotAction({ label: "x", hash: "#studio/brief", discover: "javascript:alert(1)" }), false);
  assert.equal(safeBotAction({ label: "x", hash: "#studio/brief", discover: "https://user:pass@site.example/" }), false);
});

test("BoT safeguards: requests to act are refused in plain words and routed to the approval surface", () => {
  const cases: [string, RegExp, string][] = [
    ["Enable the Google Ads campaign now", /never enables a campaign/, "#studio/campaigns"],
    ["please double the budget on meta", /never enables a campaign, raises a budget/, "#studio/campaigns"],
    ["Send an email to all the leads from last week", /does not send emails/, "#studio/crm"],
    ["Publish this post to LinkedIn", /does not publish to social channels/, "#studio/social"],
    ["Delete all my investigations", /does not delete anything/, "#workspace"],
    ["Fix the title tags on the about page", /can't change your website from the chat/, "#studio/activation"],
    ["Merge the pull request", /can't change your website/, "#studio/activation"],
  ];
  for (const [q, text, hash] of cases) { const r = writeIntent(q); assert.ok(r, q); assert.match(r!.text, text, q); assert.equal(r!.actions[0].hash, hash, q); assert.ok(r!.actions.every(safeBotAction)); }
});

test("BoT safeguards: questions and analysis are left to the guide and the evidence", () => {
  for (const q of ["How do I enable a campaign after approval?", "What should I fix first?", "Why did clicks fall on the guide page?", "Investigate labmedexpert.com", "Summarise the findings for the board"]) assert.equal(writeIntent(q), null, q);
});
