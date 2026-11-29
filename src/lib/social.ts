/**
 * Social Studio (mandate §7, organic): posts drafted from the organisation's own pages, validated per
 * channel, approved by a named member, scheduled on a calendar and exported (ICS, CSV) for publishing.
 * Pure and browser-safe. Copy comes only from the site's titles, descriptions and Open Graph text in
 * whole sentences; hashtags only from the investigation's keywords; links only to the organisation's
 * own site, tagged for analytics. Nothing is published without an approval recorded on that post,
 * and nothing is ever sent to people (no messages, mentions of private individuals or outreach).
 */
export type Channel = "linkedin" | "facebook" | "instagram" | "x";
export type PostStatus = "draft" | "approved" | "published";
export type SocialPost = {
  id: string; channel: Channel; text: string; link: string; image: string | null; hashtags: string[]; scheduledFor: string | null;
  status: PostStatus; approval: { by: string; at: string; textHash: string } | null; source: { page: string; basis: string };
  createdAt: string; updatedAt: string; published?: { at: string; id: string; url: string | null; outcome: string } | null;
};
export type Profile = { channel: Channel | "youtube" | "tiktok"; url: string; handle: string };
export const channelLabels: Record<Channel, string> = { linkedin: "LinkedIn", facebook: "Facebook", instagram: "Instagram", x: "X" };
/** Platform text limits (X counts every link as 23 characters). */
export const channelLimits: Record<Channel, { text: number; hashtags: number; recommended: number; needsImage: boolean; clickableLinks: boolean }> = {
  linkedin: { text: 3000, hashtags: 5, recommended: 1300, needsImage: false, clickableLinks: true },
  facebook: { text: 63206, hashtags: 5, recommended: 500, needsImage: false, clickableLinks: true },
  instagram: { text: 2200, hashtags: 30, recommended: 500, needsImage: true, clickableLinks: false },
  x: { text: 280, hashtags: 3, recommended: 280, needsImage: false, clickableLinks: true },
};

const clean = (s: string) => s.replace(/\s+/g, " ").trim();
const sentences = (t: string) => t.split(/(?<=[.?!])\s+/).map(clean).filter(Boolean);
const hostOf = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, "").toLowerCase(); } catch { return ""; } };
/** Profiles the organisation declares on its own site (schema.org sameAs and links), never guessed. */
export function profilesFromSite(urls: string[]): Profile[] {
  const out = new Map<string, Profile>();
  for (const raw of urls) {
    let u: URL; try { u = new URL(raw); } catch { continue; }
    const h = u.hostname.replace(/^www\.|^m\./, "").toLowerCase(), seg = u.pathname.split("/").filter(Boolean);
    const channel = h === "linkedin.com" ? "linkedin" : h === "facebook.com" || h === "fb.com" ? "facebook" : h === "instagram.com" ? "instagram" : h === "x.com" || h === "twitter.com" ? "x" : h === "youtube.com" ? "youtube" : h === "tiktok.com" ? "tiktok" : null;
    if (!channel || !seg.length || ["sharer", "share", "intent", "sharer.php", "shareArticle"].includes(seg[0])) continue;
    const handle = channel === "linkedin" ? seg.slice(0, 2).join("/") : seg[0];
    if (!out.has(channel)) out.set(channel, { channel, url: u.origin + "/" + seg.join("/"), handle });
  }
  return [...out.values()];
}
/** Analytics tags so GA4 attributes visits to the channel and post. */
export function withUtm(link: string, channel: Channel, campaign: string): string {
  try { const u = new URL(link); u.searchParams.set("utm_source", channel); u.searchParams.set("utm_medium", "organic_social"); u.searchParams.set("utm_campaign", campaign.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "vista"); return u.toString(); } catch { return link; }
}
/** PascalCase hashtags (screen readers read them word by word); acronyms keep their capitals. */
const tag = (k: string) => "#" + k.split(/\s+/).map(w => w.length > 1 && w === w.toUpperCase() ? w : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join("").replace(/[^\p{L}\p{N}]/gu, "");
const utility = /\/(terms|privacy|cookies?|contact(-us)?|login|sign-?in|account|cart|basket|checkout|legal|sitemap|search|tag|author|feed)(\/|$)/i;

type Page = { url: string; finalUrl?: string; title: string | null; description: string | null; og?: { title?: string; description?: string; image?: string }; status?: number; indexable?: boolean; depth?: number };
/** Draft one post per channel for a page, from that page's own text. */
export function draftPost(page: Page, channel: Channel, input: { id: string; now: Date; keywords: string[]; campaign: string }): SocialPost {
  const url = page.finalUrl || page.url, title = clean(page.og?.title || page.title || ""), body = clean(page.og?.description || page.description || "");
  const limit = channelLimits[channel];
  const lead = sentences(body).reduce((acc, s) => { const next = acc ? acc + " " + s : s; return next.length <= Math.min(limit.recommended, channel === "x" ? 200 : 600) ? next : acc; }, "");
  const seen = new Set<string>();
  const hashtags = input.keywords.map(clean).filter(k => k && k.split(" ").length <= 3).map(tag).filter(t => t.length > 2 && t.length <= 30 && !seen.has(t.toLowerCase()) && !!seen.add(t.toLowerCase())).slice(0, Math.min(3, limit.hashtags));
  const text = [title && lead && !lead.toLowerCase().startsWith(title.toLowerCase()) ? title + "\n\n" + lead : lead || title].join("");
  const now = input.now.toISOString();
  return { id: input.id, channel, text, link: withUtm(url, channel, input.campaign), image: page.og?.image || null, hashtags, scheduledFor: null, status: "draft", approval: null, source: { page: url, basis: "Text from this page's " + (page.og?.description ? "Open Graph" : "meta") + " title and description" }, createdAt: now, updatedAt: now, published: null };
}
/** Pages worth sharing: published, indexable, not utility pages, with a title and description. */
export function shareablePages<T extends Page>(pages: T[]): T[] {
  return pages.filter(p => (p.status ?? 200) < 300 && p.indexable !== false && !utility.test((() => { try { return new URL(p.finalUrl || p.url).pathname; } catch { return ""; } })()) && (p.og?.title || p.title) && (p.og?.description || p.description))
    .sort((a, b) => (a.depth ?? 9) - (b.depth ?? 9));
}

/** The text as it will appear: copy, hashtags and (where clickable) the link. */
export function composed(p: SocialPost): string {
  return [p.text, p.hashtags.join(" "), channelLimits[p.channel].clickableLinks ? p.link : ""].filter(Boolean).join("\n\n");
}
const xLength = (s: string) => s.replace(/https?:\/\/\S+/g, "x".repeat(23)).length;
const riskyClaims = /\b(guarantee[sd]?|best|number one|no\.? ?1|#1|cheapest|cure[sd]?|risk[- ]free|100% ?(success|pass)|miracle)\b/i;
/** A short, stable hash of the approved text: editing an approved post withdraws the approval. */
export function textHash(p: Pick<SocialPost, "text" | "hashtags" | "link" | "image" | "channel">): string {
  let h = 2166136261; for (const c of JSON.stringify([p.channel, p.text, p.hashtags, p.link, p.image])) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return (h >>> 0).toString(16).padStart(8, "0");
}
export function approvalValid(p: SocialPost): boolean { return !!p.approval && p.approval.textHash === textHash(p); }

export function validatePost(p: SocialPost, site: string, now = new Date()): { errors: string[]; warnings: string[]; ok: boolean } {
  const errors: string[] = [], warnings: string[] = [], lim = channelLimits[p.channel], full = composed(p);
  const length = p.channel === "x" ? xLength(full) : full.length;
  if (!clean(p.text)) errors.push("Write the post text.");
  if (length > lim.text) errors.push(channelLabels[p.channel] + " allows " + lim.text + " characters; this post has " + length + ".");
  else if (length > lim.recommended && p.channel !== "x") warnings.push("Posts over " + lim.recommended + " characters are truncated behind “see more”.");
  if (p.hashtags.length > lim.hashtags) errors.push("Use at most " + lim.hashtags + " hashtags on " + channelLabels[p.channel] + ".");
  if (p.hashtags.some(h => !/^#[\p{L}\p{N}_]{2,40}$/u.test(h))) errors.push("Hashtags must be # followed by letters or numbers, without spaces.");
  if (hostOf(p.link) !== hostOf(site)) errors.push("Link only to the organisation's own website (" + hostOf(site) + ").");
  if (lim.needsImage && !p.image) errors.push("Instagram posts need an image; this page has no Open Graph image.");
  if (!lim.clickableLinks) warnings.push("Instagram captions do not make links clickable; point to the profile link instead.");
  if (p.image && !/^https:\/\//.test(p.image)) errors.push("The image must be served over HTTPS.");
  if (p.scheduledFor) { const t = Date.parse(p.scheduledFor); if (!Number.isFinite(t)) errors.push("The scheduled time is not valid."); else if (t < now.getTime() + 10 * 60_000) errors.push("Schedule at least 10 minutes ahead."); }
  if (riskyClaims.test(p.text)) warnings.push("The text makes a claim that needs evidence on the linked page.");
  if (/(^|\s)@\w/.test(p.text)) warnings.push("Mentions notify the people or organisations named; tag only with their agreement.");
  if (p.status === "approved" && !approvalValid(p)) errors.push("The post changed after approval; approve it again.");
  return { errors, warnings, ok: errors.length === 0 };
}

const ics = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\n/g, "\\n");
const stamp = (iso: string) => iso.replace(/[-:]/g, "").replace(/\.\d{3}/, "");
/** An iCalendar file of scheduled posts for the team's calendar (each event is a reminder to publish). */
export function calendarIcs(posts: SocialPost[], brand: string, now = new Date()): string {
  const events = posts.filter(p => p.scheduledFor).map(p => ["BEGIN:VEVENT", "UID:" + p.id + "@vista", "DTSTAMP:" + stamp(now.toISOString()), "DTSTART:" + stamp(new Date(p.scheduledFor!).toISOString()), "DURATION:PT15M",
    "SUMMARY:" + ics(channelLabels[p.channel] + " post · " + (p.status === "approved" && approvalValid(p) ? "approved" : "not approved")), "DESCRIPTION:" + ics(composed(p)), "URL:" + p.link, "END:VEVENT"].join("\r\n"));
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Ambidexters//VisTa Social Studio//EN", "X-WR-CALNAME:" + ics(brand + " social calendar"), ...events, "END:VCALENDAR"].join("\r\n") + "\r\n";
}
/** A CSV of the plan (for review or a scheduling tool's import, after checking its column names). */
export function planCsv(posts: SocialPost[]): string {
  const q = (s: string) => /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  return [["Channel", "Scheduled (UTC)", "Status", "Approved by", "Text", "Hashtags", "Link", "Image", "Source page"], ...posts.map(p => [channelLabels[p.channel], p.scheduledFor || "", p.status === "approved" && !approvalValid(p) ? "changed after approval" : p.status, p.approval?.by || "", p.text, p.hashtags.join(" "), p.link, p.image || "", p.source.page])]
    .map(r => r.map(q).join(",")).join("\n") + "\n";
}
