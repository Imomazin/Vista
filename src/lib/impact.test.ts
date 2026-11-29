import test from "node:test";
import assert from "node:assert/strict";
import { controlComparison, valueRegister } from "./impact";

const site = "https://lab.example";
/** Twenty control pages; each grows by `growth` (with a little spread), plus the changed pages. */
function rows(growth: number, target: { before: number; after: number }, spread = 0.1) {
  const before = [{ page: site + "/target/", clicks: target.before, impressions: target.before * 20 }];
  const after = [{ page: site + "/target", clicks: target.after, impressions: target.after * 20 }];
  for (let i = 0; i < 20; i++) {
    const b = 40 + i * 3, factor = growth * (1 + spread * ((i % 5) - 2) / 2);
    before.push({ page: site + "/p" + i + "/", clicks: b, impressions: b * 25 });
    after.push({ page: site + "/p" + i + "/", clicks: Math.round(b * factor), impressions: Math.round(b * factor * 25) });
  }
  return { before, after };
}

test("Impact: a change well beyond the site trend is graded stronger, with the lift over the expected result", () => {
  const r = controlComparison({ targets: [site + "/target/#top"], ...rows(1.05, { before: 100, after: 160 }) });
  assert.equal(r.grade, "outperformed");
  assert.equal(r.target.before, 100); assert.equal(r.target.after, 160, "URLs match without trailing slash or fragment");
  assert.equal(r.control.pages, 20);
  assert.ok(r.expected! >= 103 && r.expected! <= 107, String(r.expected));
  assert.ok(r.lift! > 50 && r.percentile === 100);
  assert.match(r.statement, /consistent with the intervention helping, though it does not prove it/);
  assert.match(r.limitations[0], /does not prove the intervention caused it/);
});

test("Impact: a rise that merely follows a rising site is in line, not credited", () => {
  const r = controlComparison({ targets: [site + "/target/"], ...rows(1.3, { before: 100, after: 132 }) });
  assert.equal(r.grade, "in-line", r.statement);
  assert.match(r.statement, /within the range of the site's normal movement/);
});

test("Impact: falling behind the site trend is flagged; thin data is insufficient", () => {
  assert.equal(controlComparison({ targets: [site + "/target/"], ...rows(1.1, { before: 100, after: 60 }) }).grade, "underperformed");
  const thin = controlComparison({ targets: [site + "/target/"], ...rows(1.1, { before: 3, after: 9 }) });
  assert.equal(thin.grade, "insufficient"); assert.equal(thin.lift, null);
  const noControl = controlComparison({ targets: [site + "/target/"], before: [{ page: site + "/target/", clicks: 100, impressions: 3000 }], after: [{ page: site + "/target/", clicks: 200, impressions: 4000 }] });
  assert.equal(noControl.grade, "insufficient"); assert.match(noControl.statement, /too few comparable pages/);
});

test("Impact: the value register counts only lift beyond the trend from outperforming interventions", () => {
  const strong = controlComparison({ targets: [site + "/target/"], ...rows(1.05, { before: 100, after: 160 }) });
  const inLine = controlComparison({ targets: [site + "/target/"], ...rows(1.3, { before: 100, after: 132 }) });
  const v = valueRegister([{ impact: strong }, { impact: inLine }, { impact: null }], 2.5);
  assert.deepEqual([v.measured, v.outperformed, v.inLine], [2, 1, 1]);
  assert.equal(v.liftClicks, strong.lift);
  assert.equal(v.scenarioValue, strong.lift! * 2.5);
  assert.equal(valueRegister([{ impact: strong }], null).scenarioValue, null, "no value without the owner's value per click");
  assert.match(v.note, /not realised revenue/);
});
