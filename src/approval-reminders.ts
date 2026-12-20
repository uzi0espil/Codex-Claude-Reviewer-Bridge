import { shouldNotify, type NotificationProfile } from "./desktop-notifications.js";
import type { StateStore } from "./store.js";
import type { FeaturePair } from "./types.js";

export const reminderLimit = 3;

export type ApprovalKind = "review-ready-manual" | "review-ready-once" | "auto-needs-user" |
  "auto-round-limit" | "auto-control-error" | "auto-continuation-awaiting-user";

export interface ApprovalWait {
  kind: ApprovalKind;
  since: string;
  count: number;
  lastReminderAt?: string;
  // Undefined before the first scheduler tick, null while suppressed or capped.
  nextAt?: string | null;
  resumedAt?: string;
}

export function startApproval(kind: ApprovalKind, since = new Date().toISOString()): ApprovalWait {
  return { kind, since, count: 0 };
}

export function awaitingApproval(pair: FeaturePair): boolean {
  return pair.status === "waiting-user" && pair.mode !== "off" &&
    (pair.activity ?? "active") === "active" && Boolean(pair.pending);
}

export interface ReminderSettings {
  minutes: number;
  profile: NotificationProfile;
}

// A saved deadline is also the deduplication boundary. At most one reminder
// can be due on wake or restart, even if several intervals elapsed.
export function reminderUpdate(wait: ApprovalWait, settings: ReminderSettings, now: number): ApprovalWait | undefined {
  if (wait.count >= reminderLimit) return;
  if (!settings.minutes || !shouldNotify(settings.profile, wait.kind)) {
    return wait.nextAt === null ? undefined : { ...wait, nextAt: null };
  }
  const interval = settings.minutes * 60_000;
  const at = new Date(now).toISOString();
  if (wait.nextAt === null) {
    return { ...wait, resumedAt: at, nextAt: new Date(now + interval).toISOString() };
  }
  const due = Date.parse(wait.resumedAt ?? wait.lastReminderAt ?? wait.since) + interval;
  if (now < due) {
    const nextAt = new Date(due).toISOString();
    return nextAt === wait.nextAt ? undefined : { ...wait, nextAt };
  }
  const count = wait.count + 1;
  return { ...wait, count, lastReminderAt: at, resumedAt: undefined,
    nextAt: count === reminderLimit ? null : new Date(now + interval).toISOString() };
}

export function checkApproval(store: StateStore, feature: string, settings: ReminderSettings, now: number,
  notify: (kind: ApprovalKind, displayName: string, minutes: number) => void): void {
  const pair = store.get(feature);
  if (!pair?.pending || !awaitingApproval(pair)) return;
  const pending = pair.pending;
  // Older manual/once checkpoints lack reminder state. Never count review time.
  const wait = pending.approvalWait ?? startApproval(pair.mode === "once" ? "review-ready-once" : "review-ready-manual",
    pair.events?.findLast(event => event.type === "paused" && event.checkpointId === pending.id)?.at ?? new Date(now).toISOString());
  const update = reminderUpdate(wait, settings, now);
  if (!update) return;

  // Persist the attempt before invoking the best-effort native notification.
  const previous = pending.approvalWait;
  try {
    store.update(feature, () => { pending.approvalWait = update; });
  } catch (error) {
    pending.approvalWait = previous;
    throw error;
  }
  if (update.count > wait.count && pair.pending === pending && awaitingApproval(pair)) {
    notify(wait.kind, pair.displayName, Math.floor((now - Date.parse(wait.since)) / 60_000));
  }
}
