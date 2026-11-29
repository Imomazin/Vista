/**
 * Impact Intelligence (mandate §8): how the changed pages moved against the rest of the same site over
 * the same two windows. The rest of the site is the control: it shares the season, algorithm updates
 * and demand shifts, so the changed pages' expected result is their baseline scaled by the control's
 * change. The difference is the lift beyond the site trend, and the changed pages' own ratio is ranked
 * among comparable pages. This is still observational evidence: it can show a change was stronger
 * than the site's normal movement, never prove that the intervention caused it.
 */
export type PageRow = { page: string; clicks: number; impressions: number };
export type ImpactGrade = "outperformed" | "in-line" | "underperformed" | "insufficient";
export type Impact = {
  method: string; grade: ImpactGrade; statement: string;
  target: { before: number; after: number; pages: number }; control: { before: number; after: number; pages: number; change: number | null };
  expected: number | null; lift: number | null; liftRelative: number | null; percentile: number | null; comparablePages: number; limitations: string[];
};
export const gradeLabels: Record<ImpactGrade, string> = { outperformed: "Stronger than the site trend", "in-line": "In line with the site trend", underperformed: "Weaker than the site trend", insufficient: "Too little data to compare" };
const norm = (u: string) => u.replace(/#.*$/, "").replace(/\/+$/, "").toLowerCase();
const r1 = (n: number) => Math.round(n * 10) / 10;

/** Compare the changed pages with every other page of the property over the same baseline and measurement windows. */
export function controlComparison(input: { targets: string[]; before: PageRow[]; after: PageRow[] }): Impact {
  const targets = new Set(input.targets.map(norm));
  const after = new Map(input.after.map(r => [norm(r.page), r]));
  const isTarget = (p: string) => targets.has(norm(p));
  const sum = (rows: PageRow[], f: (r: PageRow) => boolean) => rows.filter(f).reduce((s, r) => ({ clicks: s.clicks + r.clicks, impressions: s.impressions + r.impressions, pages: s.pages + 1 }), { clicks: 0, impressions: 0, pages: 0 });
  const tb = sum(input.before, r => isTarget(r.page)), ta = sum(input.after, r => isTarget(r.page));
  // Control pages: not changed, with a stable baseline (at least 50 impressions) so their ratio means something.
  const controlRows = input.before.filter(r => !isTarget(r.page) && r.impressions >= 50);
  const cb = controlRows.reduce((s, r) => s + r.clicks, 0), ca = controlRows.reduce((s, r) => s + (after.get(norm(r.page))?.clicks || 0), 0);
  const limitations = [
    "Observational: the rest of the site is the comparison group. Other changes to these pages, demand specific to their topics or uneven algorithm effects can still explain a difference. It does not prove the intervention caused it.",
    "Search Console clicks for the same filters (web search, final data) over two equal 28-day windows; rare queries are omitted for privacy.",
  ];
  const base = { method: "Changed pages against the rest of the site over the same windows (control comparison)", target: { before: tb.clicks, after: ta.clicks, pages: tb.pages }, control: { before: cb, after: ca, pages: controlRows.length, change: cb ? r1((ca - cb) / cb * 100) : null }, limitations };
  // Smoothed per-page ratios, so a page going from 0 to 1 click is not an infinite change.
  const ratio = (b: number, a: number) => (a + 1) / (b + 1);
  const comparable = controlRows.filter(r => r.clicks >= 5).map(r => ratio(r.clicks, after.get(norm(r.page))?.clicks || 0)).sort((x, y) => x - y);
  if (tb.impressions < 100 || controlRows.length < 10 || cb < 50 || comparable.length < 10) {
    const why = tb.impressions < 100 ? "the changed pages had fewer than 100 impressions before the change" : "the rest of the site has too few comparable pages with traffic";
    return { ...base, grade: "insufficient", statement: "Too little data for a control comparison: " + why + ".", expected: null, lift: null, liftRelative: null, percentile: null, comparablePages: comparable.length };
  }
  const expected = tb.clicks * (ca / cb), lift = ta.clicks - expected, liftRelative = expected ? lift / expected * 100 : null;
  const own = ratio(tb.clicks, ta.clicks);
  const percentile = Math.round(comparable.filter(x => x < own).length / comparable.length * 100);
  const material = Math.abs(lift) >= 10 && liftRelative !== null && Math.abs(liftRelative) >= 10;
  const grade: ImpactGrade = material && lift > 0 && percentile >= 90 ? "outperformed" : material && lift < 0 && percentile <= 10 ? "underperformed" : "in-line";
  const signed = (n: number, unit = "") => (n >= 0 ? "+" : "") + Math.round(n).toLocaleString("en-GB") + unit;
  const statement = "The changed pages went from " + tb.clicks.toLocaleString("en-GB") + " to " + ta.clicks.toLocaleString("en-GB") + " clicks while the rest of the site moved " + (base.control.change === null ? "by an unknown amount" : signed(base.control.change, "%")) +
    ". At the site's rate they would have had about " + Math.round(expected).toLocaleString("en-GB") + ", so the difference is " + signed(lift) + " clicks" + (liftRelative !== null ? " (" + signed(liftRelative, "%") + ")" : "") + ". Their change ranks above " + percentile + "% of " + comparable.length + " comparable pages. " +
    (grade === "outperformed" ? "This is consistent with the intervention helping, though it does not prove it." : grade === "underperformed" ? "The pages did worse than the site's normal movement: review the change." : "This is within the range of the site's normal movement, so no effect can be distinguished.");
  return { ...base, grade, statement, expected: Math.round(expected), lift: Math.round(lift), liftRelative: liftRelative === null ? null : r1(liftRelative), percentile, comparablePages: comparable.length };
}

/** Value only what outperformed the site trend, at the owner's own value per click; everything else is shown but not valued. */
export function valueRegister(items: { impact: Impact | null }[], valuePerClick: number | null) {
  const graded = items.map(i => i.impact).filter((x): x is Impact => !!x);
  const outperformed = graded.filter(x => x.grade === "outperformed");
  const liftClicks = outperformed.reduce((s, x) => s + (x.lift || 0), 0);
  return {
    measured: graded.length, outperformed: outperformed.length, inLine: graded.filter(x => x.grade === "in-line").length, underperformed: graded.filter(x => x.grade === "underperformed").length, insufficient: graded.filter(x => x.grade === "insufficient").length,
    liftClicks, scenarioValue: valuePerClick ? Math.round(liftClicks * valuePerClick * 100) / 100 : null,
    note: "Only interventions whose pages outperformed the rest of the site are counted, using the lift beyond the site trend, not the raw change. The value is a scenario at your own value per click, not realised revenue, and the lift is observed, not proven to be caused by the change.",
  };
}
