import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { BridgeState, DefaultBridgeMode, FeaturePair, PairTransition, StoredWorkLease } from "./types.js";
import { featureKey, runtimeDirectory, statePath } from "./paths.js";
import { updateIdleWait } from "./pair-idle.js";
import { interimStallTransition } from "./interim-review.js";

const emptyState = (): BridgeState => ({ version: 1, pairs: {} });

export class StateStore {
  private state: BridgeState;
  private listeners = new Map<string, Set<() => void>>();

  constructor(private readonly filename = statePath) {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    this.state = this.load();
  }

  private load(): BridgeState {
    if (!fs.existsSync(this.filename)) return emptyState();
    const parsed = JSON.parse(fs.readFileSync(this.filename, "utf8")) as BridgeState;
    if (parsed.version !== 1 || !parsed.pairs) throw new Error("Unsupported bridge state format.");
    for (const pair of Object.values(parsed.pairs)) {
      pair.activity ??= "active";
      // Legacy state hashed only the policy. Dropping that marker forces one
      // seed of the combined protocol and policy into the existing thread.
      delete (pair as FeaturePair & { reviewPolicySha256?: string }).reviewPolicySha256;
      // Reports are broker-lifetime data now. Discard legacy pointers so a
      // restarted broker cannot advertise or reconstruct an older session.
      delete (pair as FeaturePair & { lastAutoCycle?: unknown }).lastAutoCycle;
      if (!pair.workstreamContext && pair.initialPrompt) pair.workstreamContext = pair.initialPrompt;
      if (pair.pmSeeded && pair.codexThreadId && !pair.workstreamContextThreadId) {
        pair.workstreamContextThreadId = pair.codexThreadId;
      }
      // Auto mode was historically fixed at three unattended deliveries. Keep
      // that safety bound for existing pairs until the user invokes the updated
      // bridge-auto command and explicitly selects bounded or unlimited mode.
      if (!Object.prototype.hasOwnProperty.call(pair, "autoRoundLimit")) pair.autoRoundLimit = 3;
    }
    return parsed;
  }

  all(): FeaturePair[] {
    return Object.values(this.state.pairs);
  }

  get(feature: string): FeaturePair | undefined {
    return this.state.pairs[featureKey(feature)];
  }

  ensure(feature: string, projectRoot: string, defaultMode: DefaultBridgeMode = "manual", worktreeName?: string): FeaturePair {
    const key = featureKey(feature);
    let pair = this.state.pairs[key];
    if (!pair) {
      pair = {
        feature: key,
        displayName: feature.trim(),
        repositoryRoot: path.resolve(projectRoot),
        projectRoot: path.resolve(projectRoot),
        worktreeName,
        worktreePending: Boolean(worktreeName),
        mode: defaultMode,
        status: "idle",
        autoRound: 0,
        autoRoundLimit: null,
        pmSeeded: false,
        updatedAt: new Date().toISOString()
      };
      this.state.pairs[key] = pair;
      this.save();
    } else {
      const repositoryRoot = pair.repositoryRoot ?? pair.projectRoot;
      if (path.resolve(projectRoot) !== repositoryRoot) {
        throw new Error(`Feature '${feature}' is already paired with repository ${repositoryRoot}.`);
      }
      if ((pair.worktreeName ?? undefined) !== (worktreeName ?? undefined)) {
        throw new Error(pair.worktreeName
          ? `Feature '${feature}' is already paired with worktree '${pair.worktreeName}'.`
          : `Feature '${feature}' is already paired without a managed worktree.`);
      }
    }
    return pair;
  }

  update(feature: string, mutate: (pair: FeaturePair) => void, ...events: PairTransition[]): FeaturePair {
    const pair = this.get(feature);
    if (!pair) throw new Error(`Unknown feature '${feature}'. Launch a paired session first.`);
    const previousCheckpoint = pair.pending?.id;
    const previousTurn = pair.pending?.codexTurnId;
    const previousActivity = pair.activity;
    const previousStandby = pair.standby && { ...pair.standby };
    mutate(pair);
    if (!pair.queuedClaudeContext) pair.queuedClaudeRevisionSessionId = undefined;
    if (pair.claudeChannelAttempt && (!pair.queuedClaudeContext ||
        pair.claudeChannelAttempt.checkpointId !== pair.queuedClaudeCheckpointId)) {
      pair.claudeChannelAttempt = undefined;
    }
    pair.updatedAt = new Date().toISOString();
    updateIdleWait(pair, events, pair.updatedAt);
    if (pair.mode !== "auto" || !pair.skipInterimReviews || pair.pending ||
        (pair.activity ?? "active") !== "active" || pair.interimSkips?.sessionId !== pair.claudeSessionId) {
      pair.interimSkips = undefined;
    }
    const interimStall = interimStallTransition(pair, Date.parse(pair.updatedAt));
    if (interimStall && pair.interimSkips) {
      pair.interimSkips = { ...pair.interimSkips, stalledAt: pair.updatedAt };
      events.push(interimStall);
    }
    if (pair.pending && pair.pending.id !== previousCheckpoint) {
      events.push({ type: "checkpoint-created", checkpointId: pair.pending.id });
    }
    if (pair.pending?.codexTurnId && pair.pending.codexTurnId !== previousTurn) {
      events.push({ type: "review-started", checkpointId: pair.pending.id });
    }
    if (pair.activity === "standby" && (previousActivity !== "standby" || pair.standby?.reason !== previousStandby?.reason)) {
      events.push({ type: "standby-entered", reason: pair.standby?.reason, checkpointId: previousCheckpoint });
    }
    if (previousActivity === "standby" && pair.activity !== "standby") {
      events.push({ type: "standby-left", reason: previousStandby?.reason });
    }
    if (pair.standby?.nextRetryAt && pair.standby.nextRetryAt !== previousStandby?.nextRetryAt) {
      events.push({ type: "standby-retry-scheduled", reason: pair.standby.reason, nextRetryAt: pair.standby.nextRetryAt });
    }
    if (events.length) {
      const sequence = pair.events?.at(-1)?.sequence ?? 0;
      pair.events = [...(pair.events ?? []), ...events.map((event, index) => ({
        ...event, feature: pair.feature, sequence: sequence + index + 1, at: pair.updatedAt
      }))].slice(-256);
    }
    this.save();
    if (events.length) for (const listener of this.listeners.get(pair.feature) ?? []) listener();
    return pair;
  }

  subscribe(feature: string, listener: () => void): () => void {
    const listeners = this.listeners.get(feature) ?? new Set();
    this.listeners.set(feature, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.listeners.delete(feature);
    };
  }

  setWorkLeases(pair: FeaturePair, leases: StoredWorkLease[], event: PairTransition): void {
    const { workLeases, events, updatedAt, idleWait, interimSkips } = pair;
    try {
      this.update(pair.feature, (value) => { value.workLeases = leases; }, event);
    } catch (error) {
      Object.assign(pair, { workLeases, events, updatedAt, idleWait, interimSkips });
      throw error;
    }
  }

  soloWorkLeases(): StoredWorkLease[] {
    return this.state.soloWorkLeases ?? [];
  }

  setSoloWorkLeases(leases: StoredWorkLease[]): void {
    const previous = this.state.soloWorkLeases;
    this.state.soloWorkLeases = leases.length ? leases : undefined;
    try { this.save(); }
    catch (error) {
      this.state.soloWorkLeases = previous;
      throw error;
    }
  }

  newPendingId(): string {
    return randomUUID();
  }

  private save(): void {
    fs.mkdirSync(runtimeDirectory, { recursive: true });
    const temporary = `${this.filename}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, this.filename);
  }
}
