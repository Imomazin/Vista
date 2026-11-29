import { NextResponse } from "next/server";
import { authenticated, CloudError, membership, organisationId, provider, readJson, requireSameOrigin } from "@/lib/cloud";
import { connectionsConfigured, githubInstallation } from "@/lib/connections-store";
import { executeApproved, proposalHash, reconcileAttempts } from "@/lib/attempts";
import { reconcilers } from "@/lib/reconcile";
import { approvalId, receiptById } from "@/lib/receipts";
import { recordExecution } from "@/lib/activation-store";
import { branchFor, discover, githubCaller, githubConfig, installationToken, listRepositories, openRemediationPr, pullStatus, remediationProposal, repoName } from "@/lib/github-app";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
const headers = { "Cache-Control": "no-store" };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GitHub remediation (mandate §4). Members: "status", "receipts", "pr-status". Owners and editors:
 * "repositories", "select-repository", "preview" (bounded exact-text discovery) and "open-pr" (the
 * previewed change as one commit on a vista/ branch with a pull request; durable, approved, read back).
 * VisTa never writes to the default branch; a linked intervention counts as executed once merged.
 */
export async function POST(request: Request) {
  try {
    requireSameOrigin(request);
    const cfg = githubConfig();
    if (!cfg || !connectionsConfigured()) throw new CloudError("GitHub remediation is not configured on this deployment.", 503);
    const { token: session, user } = await authenticated(request);
    const body = await readJson(request, 16_000);
    const org = organisationId(body.organisationId);
    const role = await membership(session, user.id, org);
    const manage = ["owner", "editor"].includes(role);
    if (body.action === "status" || !body.action) {
      const rows = await provider("/rest/v1/vista_connections?select=account,property,scopes,connected_at&organisation_id=eq." + org + "&provider=eq.github", {}, session) as unknown[] | null;
      return NextResponse.json({ connection: rows?.[0] || null, canManage: manage }, { headers });
    }
    if (body.action === "receipts") {
      await reconcileAttempts(reconcilers(), { organisationId: org }).catch(() => undefined);
      return NextResponse.json({ receipts: await provider("/rest/v1/vista_action_receipts?select=id,action,target,request,outcome,detail,executed_at&organisation_id=eq." + org + "&provider=eq.github&order=executed_at.desc&limit=30", {}, session) || [] }, { headers });
    }
    const inst = await githubInstallation(cfg.key, org);
    if (body.action === "pr-status") {
      const receipt = await receiptById(org, String(body.receiptId || ""));
      const req = receipt?.request as { repo?: string; interventionId?: string | null } | undefined;
      const number = Number(/#(\d+)/.exec(receipt?.detail || "")?.[1]);
      if (!receipt || receipt.provider !== "github" || !req?.repo || !number) throw new CloudError("Choose a pull request receipt.", 400);
      const status = await pullStatus(githubCaller(await installationToken(cfg, inst.installationId, req.repo)), req.repo, number);
      let linked: { measuring: boolean } | null = null;
      if (status.merged && req.interventionId && manage) linked = await recordExecution({ organisationId: org, interventionId: req.interventionId, receiptId: receipt.id, actor: user.id }).catch(() => null);
      return NextResponse.json({ ...status, intervention: linked }, { headers });
    }
    if (!manage) throw new CloudError("Only owners and editors can change repositories.", 403);
    if (body.action === "repositories") return NextResponse.json({ repositories: await listRepositories(githubCaller(await installationToken(cfg, inst.installationId, null))) }, { headers });
    if (body.action === "select-repository") {
      const repo = repoName(body.repo);
      const all = await listRepositories(githubCaller(await installationToken(cfg, inst.installationId, null)));
      if (!all.some(r => r.repo === repo)) throw new CloudError("The app is not installed on that repository.", 403);
      await provider("/rest/v1/rpc/vista_select_property", { method: "POST", body: JSON.stringify({ org, prov: "github", prop: repo }) }, session);
      return NextResponse.json({ repo }, { headers });
    }
    if (!inst.repo) throw new CloudError("Choose a repository first.", 400);
    const g = githubCaller(await installationToken(cfg, inst.installationId, inst.repo));
    const find = typeof body.find === "string" ? body.find : "", replace = typeof body.replace === "string" ? body.replace : "", rule = typeof body.rule === "string" && /^[a-z0-9-]{2,60}$/.test(body.rule) ? body.rule : "fix";
    const interventionId = typeof body.interventionId === "string" && uuid.test(body.interventionId) ? body.interventionId : null;
    const found = await discover(g, inst.repo, find, replace, { pathPrefix: typeof body.pathPrefix === "string" ? body.pathPrefix.slice(0, 200) : "" });
    if (body.action === "preview") {
      if (!found.matches.length) return NextResponse.json({ ...found, proposalHash: null }, { headers });
      return NextResponse.json({ ...found, proposalHash: proposalHash(remediationProposal(found, find, replace, rule, interventionId)) }, { headers });
    }
    if (body.action !== "open-pr") throw new CloudError("Choose a supported action.", 400);
    if (body.approve !== true || typeof body.proposalHash !== "string") throw new CloudError("Preview and approve the change first.", 400);
    const proposal = remediationProposal(found, find, replace, rule, interventionId);
    const approval = approvalId(body.approvalId);
    const title = (typeof body.title === "string" && body.title.trim() ? body.title.trim() : "VisTa: " + rule.replace(/-/g, " ")).slice(0, 120);
    const prBody = "Proposed by VisTa after approval by an organisation " + role + ".\n\n- Finding: `" + rule + "`\n- Change: replace the exact text below in " + found.matches.length + " file(s), " + found.matches.reduce((s, m) => s + m.occurrences, 0) + " place(s)\n\n```\n- " + find + "\n+ " + replace + "\n```\n\nVisTa does not merge. Merge after the repository's checks and the preview deployment; VisTa then reads the merge and production deployment back.";
    const run = await executeApproved({ organisationId: org, approvalId: approval, approvedBy: user.id, approvedAt: new Date().toISOString(), proposal, expectedHash: body.proposalHash }, () => openRemediationPr(g, proposal, branchFor(rule, approval), title, prBody));
    if (run.state === "pending") return NextResponse.json({ pending: true, message: "GitHub received the change; VisTa is completing the receipt from the repository. Do not repeat it." }, { status: 202, headers });
    return NextResponse.json({ receipt: await receiptById(org, run.receiptId), replayed: run.state === "replayed" }, { headers });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message.slice(0, 220) : "Remediation request failed." }, { status: e instanceof CloudError ? e.status : 502, headers });
  }
}
