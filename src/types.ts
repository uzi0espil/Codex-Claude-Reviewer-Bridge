import type { PairBrowserOptions } from "./pair-browser.js";

export type BridgeMode = "off" | "manual" | "once" | "auto";
export type DefaultBridgeMode = Exclude<BridgeMode, "once">;
export type PairStatus =
  | "idle"
  | "reviewing"
  | "waiting-user"
  | "waiting-claude"
  | "passed"
  | "failed";

export interface PendingReview {
  approvalWait?: import("./approval-reminders.js").ApprovalWait;
  leaseEvidence?: { active: WorkLease[]; history: PairEvent[]; historyMayBeIncomplete: boolean };
  contextSequence?: number;
  id: string;
  sequence?: number;
  supersedes?: {
    id: string;
    sequence?: number;
  };
  claudeMessage: string;
  codexTurnId?: string;
  codexResponse?: string;
  autoDecision?: AutoReviewDecision;
  autoContinuation?: string;
  interim?: boolean;
  backgroundTasks?: ClaudeBackgroundTask[];
  deferDecision?: boolean;
  deliveryKind?: "feedback" | "continuation";
  source?: "stop" | "pull-queue";
  createdAt: string;
}

export interface ClaudeBackgroundTask {
  id: string;
  type: string;
  status: string;
  description?: string;
  command?: string;
  agentType?: string;
  server?: string;
  tool?: string;
  name?: string;
}

export interface InterimSkipSummary {
  count: number;
  since: string;
  tasks: string[];
}

export interface CapturedClaudeMessage {
  id: string;
  claudeSessionId: string;
  message: string;
  capturedAt: string;
  reviewRequestedAt?: string;
  reviewedAt?: string;
  queueRequestedAt?: string;
  queueCheckpointId?: string;
}

export interface PulledReview {
  id: string;
  capturedMessageId: string;
  claudeSessionId: string;
  claudeMessage: string;
  createdAt: string;
  codexTurnId?: string;
}

export type AutoReviewDecision = "pass" | "pass_continue" | "revise" | "needs_user";

export type StandbyReason = "user-requested" | "usage-limit" | "capture-gap" | "recovery-failed" | "broker-restart";

export interface WorkLease {
  id: string;
  name: string;
  feature?: string;
  holder?: "reviewer" | `solo:${string}`;
  mode: "exclusive" | "shared";
  grantedAt: string;
  expiresAt: string;
  releasedAt?: string;
  managed?: boolean;
  draining?: "expired" | "owner-exited";
}

export interface StoredWorkLease extends WorkLease {
  generation: string;
  requestId: string;
}

export interface PairTransition {
  type: "broker-restarted" | "checkpoint-created" | "checkpoint-superseded" | "interim-skipped" | "interim-stalled" | "pair-idle"
    | "review-started" | "review-finished" | "paused" | "published" | "cancelled"
    | "feedback-queued" | "feedback-dispatch-claimed" | "feedback-delivered" | "standby-entered" | "standby-left" | "standby-retry-scheduled"
    | "lease-granted" | "lease-released" | "lease-expired" | "lease-owner-exited" | "lease-restored" | "lease-draining" | "lease-armed";
  lease?: WorkLease;
  checkpointId?: string;
  messageId?: string;
  decision?: AutoReviewDecision;
  reason?: string;
  outcome?: string;
  delivery?: "next-prompt" | "stop-hook" | "claude-channel";
  nextRetryAt?: string;
  idleSince?: string;
  interimSkips?: InterimSkipSummary;
}

export interface PairEvent extends PairTransition {
  sequence: number;
  at: string;
  feature: string;
}

export interface ClaudeQuestionOption {
  label: string;
  description?: string;
}

export interface ClaudeQuestion {
  question: string;
  header: string;
  options: ClaudeQuestionOption[];
  multiSelect?: boolean;
}

export interface QuestionAdvisory {
  id: string;
  claudeSessionId: string;
  questions: ClaudeQuestion[];
  createdAt: string;
  codexTurnId?: string;
}

export interface FeaturePair {
  browserOptions?: PairBrowserOptions;
  events?: PairEvent[];
  workLeases?: StoredWorkLease[];
  skipInterimReviews?: boolean;
  interimStallSkips?: number;
  interimStallMinutes?: number;
  interimSkips?: InterimSkipSummary & { sessionId: string; noticePending: boolean; stalledAt?: string };
  idleMinutes?: number;
  idleWait?: {
    since: string;
    reason: "interim-skipped" | "awaiting-claude-handoff";
    reportedAt?: string;
  };
  activity?: "active" | "standby" | "catching-up";
  standby?: {
    reason: StandbyReason;
    enteredAt: string;
    generation: number;
    attempts: number;
    nextRetryAt?: string;
  };
  contextCursor?: number;
  contextSequence?: number;
  contextThreadId?: string;
  contextGap?: boolean;
  recoveryHandoffSequence?: number;
  recoveryNeeded?: boolean;
  feature: string;
  displayName: string;
  repositoryRoot?: string;
  projectRoot: string;
  worktreeName?: string;
  worktreePending?: boolean;
  claudeSessionId?: string;
  claudeSessionStarted?: boolean;
  claudeSessionLifecycleVersion?: number;
  codexThreadId?: string;
  reviewContextSha256?: string;
  reviewContextCompacted?: boolean;
  mode: BridgeMode;
  status: PairStatus;
  checkpointSequence?: number;
  autoRound: number;
  autoRoundLimit: number | null;
  pmSeeded: boolean;
  initialPrompt?: string;
  workstreamContext?: string;
  workstreamContextThreadId?: string;
  pending?: PendingReview;
  queuedClaudeContext?: string;
  queuedClaudeCheckpointId?: string;
  queuedClaudeRevisionSessionId?: string;
  claudeChannel?: { sessionId: string; tokenHash: string; ready: boolean };
  claudeChannelAttempt?: { checkpointId: string; sessionId: string; receiptId: string };
  explicitClaudeMessage?: {
    id: string;
    feedback: string;
    publishedAt: string;
    codexThreadId: string;
  };
  questionAdvisoryQueue?: QuestionAdvisory[];
  activeQuestionAdvisory?: QuestionAdvisory;
  pulledReview?: PulledReview;
  capturedClaudeMessage?: CapturedClaudeMessage;
  seenQuestionAdvisoryIds?: string[];
  lastCodexResponse?: string;
  lastForcedPublishAt?: string;
  lastForcedPublishThreadId?: string;
  updatedAt: string;
}

export interface BridgeState {
  version: 1;
  pairs: Record<string, FeaturePair>;
  soloWorkLeases?: StoredWorkLease[];
}

export interface EndpointFile {
  url: string;
  token: string;
  appServerUrl: string;
  pid: number;
  startedAt: string;
  herdrTerminal?: string;
}

export interface ClaudeHookInput {
  tool_response?: unknown;
  session_id: string;
  transcript_path?: string;
  cwd: string;
  hook_event_name: string;
  prompt?: string;
  last_assistant_message?: string;
  stop_hook_active?: boolean;
  background_tasks?: unknown;
  tool_name?: string;
  tool_input?: {
    questions?: unknown;
    answers?: Record<string, string>;
    [key: string]: unknown;
  };
  tool_use_id?: string;
}
