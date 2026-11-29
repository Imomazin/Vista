import test from "node:test";
import assert from "node:assert/strict";
import { approvalValid, calendarIcs, composed, draftPost, planCsv, profilesFromSite, shareablePages, textHash, validatePost, withUtm, type SocialPost } from "./social";

const site = "https://www.labmedexpert.example/";
const page = { url: site + "courses/histology/", title: "Histology courses – LabMedExpert", description: "Practical histology CPD for biomedical scientists. Learn staining, cut-up and reporting from experienced scientists.", og: { image: "https://www.labmedexpert.example/og/histology.jpg" }, status: 200, indexable: true, depth: 1 };
const now = new Date("2026-11-29T12:00:00Z");
const draft = (channel: SocialPost["channel"], p = page) => draftPost(p, channel, { id: "p-" + channel, now, keywords: ["histology training", "IBMS portfolio", "a keyword that is far too long"], campaign: "Histology launch" });

test("Social: profiles come only from links the organisation declares", () => {
  assert.deepEqual(profilesFromSite(["https://www.linkedin.com/company/labmedexpert/", "https://facebook.com/sharer.php?u=x", "https://x.com/labmed", "https://www.instagram.com/labmedexpert", "https://example.com/about"]).map(p => [p.channel, p.handle]),
    [["linkedin", "company/labmedexpert"], ["x", "labmed"], ["instagram", "labmedexpert"]]);
});

test("Social: drafts use the page's own text in whole sentences, tagged links and keyword hashtags", () => {
  const d = draft("linkedin");
  assert.equal(d.text, "Histology courses – LabMedExpert\n\nPractical histology CPD for biomedical scientists. Learn staining, cut-up and reporting from experienced scientists.");
  assert.equal(d.link, "https://www.labmedexpert.example/courses/histology/?utm_source=linkedin&utm_medium=organic_social&utm_campaign=histology-launch");
  assert.deepEqual(d.hashtags, ["#HistologyTraining", "#IBMSPortfolio"]);
  assert.equal(d.status, "draft"); assert.equal(d.approval, null); assert.equal(d.scheduledFor, null);
  assert.equal(withUtm("not a url", "x", "c"), "not a url");
  const x = draft("x");
  assert.ok(x.text.length <= 240, "X drafts leave room for the link");
});

test("Social: validation enforces channel limits, own-site links, images for Instagram and future schedules", () => {
  assert.equal(validatePost(draft("linkedin"), site, now).ok, true, validatePost(draft("linkedin"), site, now).errors.join());
  assert.match(validatePost({ ...draft("x"), text: "x".repeat(300) }, site, now).errors.join(), /X allows 280/);
  assert.equal(validatePost({ ...draft("x"), text: "y".repeat(230), hashtags: [] }, site, now).ok, true, "links count as 23 characters on X");
  assert.match(validatePost({ ...draft("facebook"), link: "https://elsewhere.example/" }, site, now).errors.join(), /own website/);
  assert.match(validatePost(draft("instagram", { ...page, og: {} as { image: string } }), site, now).errors.join(), /need an image/);
  assert.match(validatePost({ ...draft("linkedin"), scheduledFor: "2026-11-29T12:05:00Z" }, site, now).errors.join(), /10 minutes ahead/);
  assert.match(validatePost({ ...draft("linkedin"), hashtags: ["#bad tag"] }, site, now).errors.join(), /Hashtags must be/);
  assert.ok(validatePost({ ...draft("linkedin"), text: "The best histology course, guaranteed." }, site, now).warnings.some(w => /claim/.test(w)));
  assert.ok(validatePost({ ...draft("linkedin"), text: "Thanks @someone" }, site, now).warnings.some(w => /Mentions notify/.test(w)));
});

test("Social: an approval is bound to the exact post; any edit withdraws it", () => {
  const d = draft("linkedin");
  const approved: SocialPost = { ...d, status: "approved", approval: { by: "Head of Digital", at: now.toISOString(), textHash: textHash(d) } };
  assert.equal(approvalValid(approved), true);
  assert.equal(validatePost(approved, site, now).ok, true);
  const edited = { ...approved, text: approved.text + " Book now." };
  assert.equal(approvalValid(edited), false);
  assert.match(validatePost(edited, site, now).errors.join(), /changed after approval/);
  assert.match(planCsv([edited]), /changed after approval/);
});

test("Social: shareable pages exclude utility pages; exports carry the plan", () => {
  const pages = shareablePages([page, { ...page, url: site + "contact/", depth: 1 }, { ...page, url: site + "draft/", indexable: false }, { ...page, url: site, depth: 0 }]);
  assert.deepEqual(pages.map(p => p.url), [site, site + "courses/histology/"]);
  const scheduled = { ...draft("linkedin"), scheduledFor: "2026-12-01T09:00:00.000Z" };
  const cal = calendarIcs([scheduled, draft("x")], "LabMedExpert", now);
  assert.equal(cal.match(/BEGIN:VEVENT/g)?.length, 1, "only scheduled posts become events");
  assert.ok(cal.includes("DTSTART:20261201T090000Z") && cal.includes("SUMMARY:LinkedIn post · not approved"));
  assert.ok(cal.startsWith("BEGIN:VCALENDAR\r\n") && cal.endsWith("END:VCALENDAR\r\n"));
  assert.ok(composed(draft("instagram")).indexOf("utm_source") === -1, "Instagram captions omit unclickable links");
  assert.ok(planCsv([scheduled]).split("\n")[1].startsWith("LinkedIn,2026-12-01T09:00:00.000Z,draft,"));
});
