/**
 * Onboarding (mandate P4): the organisation's first-run path, computed from what it has actually done
 * and connected, never assumed. A step that this deployment cannot offer yet is shown as waiting on the
 * owner (with the reason), not as the organisation's task.
 */
export type OnboardingInput = {
  signedIn: boolean; hasInvestigation: boolean; hasDiscovery: boolean; valuePerClick: number | null;
  available: Partial<Record<"google" | "wordpress" | "shopify" | "github" | "hubspot", boolean>>;
  connections: { provider: string; property: string | null }[];
  progress: { interventions: number; approved: number; executed: number; measured: number } | null;
};
export type Step = { id: string; label: string; detail: string; state: "done" | "todo" | "waiting" | "optional"; tab: string };

export function onboardingSteps(i: OnboardingInput): Step[] {
  const has = (p: string) => i.connections.some(c => c.provider === p);
  const google = i.connections.find(c => c.provider === "google");
  const change = ["wordpress", "shopify", "github"].filter(p => i.available[p as keyof OnboardingInput["available"]]);
  const steps: Step[] = [
    { id: "discover", label: "Run Intelligent Discovery and an investigation", tab: "brief", state: i.hasInvestigation && i.hasDiscovery ? "done" : "todo",
      detail: i.hasInvestigation ? (i.hasDiscovery ? "Your website has been profiled and investigated." : "Run Intelligent Discovery to profile the business, competitors and keywords.") : "Give VisTa your website address; you approve the scope before it runs." },
    { id: "search-console", label: "Connect Search Console and choose a property", tab: "search",
      state: google?.property ? "done" : i.available.google ? "todo" : "waiting",
      detail: google?.property ? "Measured clicks, impressions and positions are available." : !i.available.google ? "Waiting on the owner: the Google connection is not configured on this deployment." : !i.signedIn ? "Sign in to an organisation, then connect its own Search Console (read-only)." : google ? "Choose the Search Console property for this website." : "Read-only access to your own Search Console: the basis for measuring every change." },
    { id: "change-path", label: "Connect a way to make approved changes (WordPress, Shopify or GitHub)", tab: "search",
      state: has("wordpress") || has("shopify") || has("github") ? "done" : !change.length ? "waiting" : "todo",
      detail: has("wordpress") || has("shopify") || has("github") ? "Approved changes can be applied, read back and reverted." : change.length ? "Available here: " + change.map(p => p === "github" ? "GitHub" : p.charAt(0).toUpperCase() + p.slice(1)).join(", ") + ". Without one, changes are exported as instructions." : "Waiting on the owner: no website connection is configured on this deployment. Changes are exported as instructions meanwhile." },
    { id: "approve", label: "Approve your first intervention", tab: "activation",
      state: i.progress === null ? "waiting" : i.progress.approved > 0 ? "done" : "todo",
      detail: i.progress === null ? "Waiting on the owner: the intervention register is not active on this deployment yet." : i.progress.approved > 0 ? i.progress.approved + " approved, " + i.progress.executed + " executed with a provider receipt." : "Turn a finding into an intervention in Activation Studio and approve it; its baseline is captured at approval." },
    { id: "value", label: "Set your value per organic click", tab: "decisions", state: i.valuePerClick ? "done" : "optional",
      detail: i.valuePerClick ? "Value scenarios use your own figure." : "Optional. Without it VisTa shows clicks, never invented revenue." },
    { id: "measure", label: "See your first measured outcome", tab: "activation",
      state: i.progress && i.progress.measured > 0 ? "done" : i.progress === null || !google?.property ? "waiting" : "todo",
      detail: i.progress && i.progress.measured > 0 ? "Outcomes are compared with the rest of your site, not credited by default." : "Measured 28 days after a change, once Google's data is final, against the rest of your site." },
    { id: "crm", label: "Connect HubSpot for revenue intelligence", tab: "crm", state: has("hubspot") ? "done" : i.available.hubspot ? "optional" : "waiting",
      detail: has("hubspot") ? "Pipeline and lead outcomes are available." : i.available.hubspot ? "Optional: connects marketing work to pipeline and revenue." : "Waiting on the owner: HubSpot is not configured on this deployment." },
  ];
  return steps;
}
const optionalSteps = new Set(["value", "crm"]);
/** Progress over the required steps, plus optional steps once they are done (an optional step never counts against). */
export const completion = (steps: Step[]) => { const counted = steps.filter(s => !optionalSteps.has(s.id) || s.state === "done"); return { done: counted.filter(s => s.state === "done").length, total: counted.length }; };
