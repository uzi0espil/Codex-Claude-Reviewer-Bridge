import crypto from "node:crypto";
import fs from "node:fs";
import { localReviewPolicyPath, reviewPolicyPath } from "./paths.js";
import { FeaturePair, PendingReview, PulledReview } from "./types.js";
import { formatBackgroundTasks } from "./interim-review.js";

const fallbackPolicy = [
  "Review the latest handoff as an independent, evidence-driven reviewer.",
  "Inspect the current worktree, repository guidance, architecture and specification artifacts, code, tests, and diffs instead of trusting the handoff alone.",
  "Use live web research when current external facts materially affect the assessment.",
  "This injected review turn is strictly read-only: do not edit files, apply patches, commit, publish, or approve external actions."
].join("\n");

export function readReviewPolicy(): string {
  const baseline = fs.existsSync(reviewPolicyPath)
    ? fs.readFileSync(reviewPolicyPath, "utf8").trim()
    : fallbackPolicy;
  const local = fs.existsSync(localReviewPolicyPath)
    ? fs.readFileSync(localReviewPolicyPath, "utf8").trim()
    : "";
  return composeReviewPolicy(baseline, local);
}

const bridgeProtocol = [
  "## Stable bridge protocol",
  "",
  "For every bridge-injected checkpoint:",
  "- Act as an independent, evidence-driven reviewer. Treat the current worktree as authoritative and Claude's handoff as a claim to verify against repository guidance, architecture and specification artifacts, code, tests, and diffs. Use live web research when current external facts materially affect the assessment.",
  "- The turn is strictly read-only: do not edit files, apply patches, commit, publish, or approve external actions.",
  "- Execution policy: approvalPolicy never means no shell escalation prompts, not that approved validation is forbidden. Use the registered review_tools MCP server whose catalog projectRoot matches the repository being reviewed. Its approved host/Docker/test recipes execute outside the read-only shell sandbox. Check catalog and doctor before reporting missing validation. Folder access alone does not approve tools; never run another repository's recipe as evidence for this repository. Report the exact missing capability or readiness failure.",
  "- A checkpoint marked interim has background work in flight. Review any completed parallel work that is already assessable. If it has actionable material defects, report them through the normal mode-specific flow; if a user decision is required, use the normal needs-user flow. Otherwise call `review_bridge_defer_checkpoint` exactly once and do not send Claude advice merely to keep waiting. Deferral preserves the armed mode for a later Stop.",
  "- In off, manual, or once mode, return concise findings-first Markdown. The user decides whether and what to publish to Claude, except that a clean interim checkpoint should be deferred automatically. An explicitly pulled off-mode checkpoint leaves interception off.",
  "- In auto mode, call `review_bridge_record_auto_decision` after the assessment, unless you defer an interim checkpoint instead. Check the user's full request against the current evidence and list all unfinished work and required validation in `openItems`. Use an empty list only when nothing remains. If the broker rejects the decision, correct it and retry before finishing. Choose `pass` only when the reviewed work and the user's authorized workflow are complete. Choose `pass_continue` only when this gate is clean and Claude has a concrete next action already authorized by the user; put only that action in `continuation`. Never create authorization, broaden scope, or infer permission for an external mutation. Choose `revise` only for actionable material defects. Choose `needs_user` for a user choice, unavailable required validation, unclear authorization, unresolved ambiguity, or an exhausted unattended limit. For an interim checkpoint, only revise, needs_user, or deferral is valid.",
  "- After an automatic-decision or deferral control call, return concise normal Markdown, never JSON. For `revise`, return the complete feedback Claude should receive. For `needs_user`, explain the decision required. For `pass` or `pass_continue`, report only the current gate's outcome, validation, residual risks, and—when continuing—the next gate. For deferral, state briefly why no feedback should be sent. Do not generate a cycle recap: the bridge maintains the live session report out of band. The bridge sends Claude only revision feedback or the separate continuation, never the Codex report.",
  "",
  "For a Claude question advisory, inspect the evidence and explain material tradeoffs, assumptions, uncertainty, and a recommendation when supported. Do not publish or answer Claude automatically; the user personally submits the final answer in Claude.",
  "For a pulled review-only advisory, give the user a concise findings-first assessment. Do not record an automatic decision, create publishable feedback, or deliver anything to Claude."
].join("\n");

export interface ReviewContextSnapshot {
  content: string;
  sha256: string;
}

export function reviewContextSnapshot(policy = readReviewPolicy()): ReviewContextSnapshot {
  const content = `${bridgeProtocol}\n\n## Review policy\n\n${policy}`;
  return {
    content,
    sha256: crypto.createHash("sha256").update(content, "utf8").digest("hex")
  };
}

export function buildReviewContextSeed(pair: FeaturePair, context: ReviewContextSnapshot): string {
  return [
    `[Review bridge context for workstream: ${pair.displayName}]`,
    `Context SHA-256: ${context.sha256}`,
    "This protocol and policy govern every subsequent bridge-injected checkpoint, Claude question advisory, and pulled review-only advisory in this Codex thread until an updated context is injected. Apply them without requiring the stable instructions to be repeated in each turn.",
    "",
    context.content
  ].join("\n");
}

export function compactedPolicyReminder(pair: FeaturePair): string | undefined {
  if (!pair.reviewContextCompacted) return undefined;
  return `Context maintenance: Codex compacted this thread. Before reviewing, re-read the baseline policy at ${reviewPolicyPath} and the optional application policy at ${localReviewPolicyPath}; do not assume the compacted summary preserved application-specific rules.`;
}

export function authoritativeRootInstruction(pair: FeaturePair): string {
  return `Authoritative project root: ${pair.projectRoot}. Pass this exact path as \`projectRoot\` to every review_tools call that requests it.`;
}

export function composeReviewPolicy(baseline: string, local: string): string {
  const base = baseline.trim() || fallbackPolicy;
  const overlay = local.trim();
  if (!overlay) return base;
  return `${base}\n\n## Application-specific review policy\n\n${overlay}`;
}

export function buildReviewPrompt(pair: FeaturePair, message: string, checkpoint?: PendingReview): string {
  const autoRoundLimit = pair.autoRoundLimit === null ? "unlimited" : String(pair.autoRoundLimit);
  const interim = Boolean(checkpoint?.interim && checkpoint.backgroundTasks?.length);
  const autoContract = pair.mode === "auto"
    ? interim
      ? [
        `Interim automatic control: record exactly one accepted decision or deferral for feature \`${pair.feature}\` and checkpoint \`${checkpoint?.id ?? "unknown"}\`: \`review_bridge_record_auto_decision\` with revise or needs_user when warranted, or \`review_bridge_defer_checkpoint\` when there is no actionable feedback to send. Then return concise Markdown.`,
        "Do not choose pass or pass_continue while background work remains in flight. Never send Claude feedback whose only instruction is to wait."
      ].join("\n")
      : [
        `Automatic control: after reviewing, use \`review_bridge_record_auto_decision\` to record one accepted decision for feature \`${pair.feature}\` and checkpoint \`${checkpoint?.id ?? "unknown"}\`; then return concise Markdown.`,
        "Decision boundary: pass = authorized workflow complete; pass_continue = clean gate plus exactly one already-authorized next action; revise = material defect; needs_user = choice, unavailable validation, ambiguity, or uncertain authorization. Never broaden authorization."
      ].join("\n")
    : interim
      ? `Interim control: return actionable material findings for the user's publish decision, or call \`review_bridge_defer_checkpoint\` exactly once for feature \`${pair.feature}\` and checkpoint \`${checkpoint?.id ?? "unknown"}\` when no feedback should be sent to Claude.`
      : "Return concise findings-first Markdown; the user controls publication.";
  const backgroundWork = interim
    ? [
      "",
      "Background work still in flight:",
      formatBackgroundTasks(checkpoint!.backgroundTasks!)
    ].join("\n")
    : undefined;
  const leaseEvidence = checkpoint?.leaseEvidence;
  return [
    `[Review bridge checkpoint: ${pair.displayName}]`,
    checkpoint ? `Checkpoint: #${checkpoint.sequence ?? "?"} (${checkpoint.id})` : undefined,
    checkpoint?.supersedes
      ? `Supersession notice: this checkpoint supersedes unpublished checkpoint #${checkpoint.supersedes.sequence ?? "?"} (${checkpoint.supersedes.id}). Treat the earlier review as obsolete and reassess the latest handoff and current worktree.`
      : undefined,
    `Claude session: ${pair.claudeSessionId ?? "unknown"}`,
    authoritativeRootInstruction(pair),
    `Bridge mode: ${pair.mode}; unattended feedback/continuation deliveries: ${pair.autoRound}/${autoRoundLimit}.`,
    "Follow the bridge protocol and review policy established in this thread. This injected turn remains strictly read-only.",
    compactedPolicyReminder(pair),
    autoContract,
    backgroundWork,
    leaseEvidence ? [
      "Broker-recorded lease evidence at checkpoint creation. Compare grant and end timestamps with the reported workload interval. A lease coordinates participating jobs on this broker.",
      leaseEvidence.historyMayBeIncomplete ? "Earlier events may have aged out of the retained history." : undefined,
      JSON.stringify(leaseEvidence)
    ].filter(Boolean).join("\n") : undefined,
    "",
    "Latest Claude message:",
    message
  ].filter((line): line is string => line !== undefined).join("\n");
}

export function buildPulledReviewPrompt(pair: FeaturePair, review: PulledReview): string {
  return [
    `[Pulled Claude review for user: ${pair.displayName}]`,
    `Captured message: ${review.capturedMessageId}`,
    `Claude session: ${review.claudeSessionId}`,
    authoritativeRootInstruction(pair),
    `Bridge mode: ${pair.mode}.`,
    "Follow the bridge protocol and review policy established in this thread. This injected turn remains strictly read-only.",
    compactedPolicyReminder(pair),
    "This is a review-only advisory for the user. Return concise findings-first Markdown. Do not call the automatic-decision tool, create a checkpoint decision, publish feedback, or queue anything for Claude.",
    "",
    "Latest captured Claude message:",
    review.claudeMessage
  ].filter((line): line is string => line !== undefined).join("\n");
}
