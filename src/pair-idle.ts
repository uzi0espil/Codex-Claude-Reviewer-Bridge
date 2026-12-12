import { FeaturePair, PairTransition } from "./types.js";

export const defaultIdleMinutes = 10;
export const maxIdleMinutes = 1_440;

export function updateIdleWait(pair: FeaturePair, events: PairTransition[], at: string): void {
  if (pair.mode === "off" || (pair.activity ?? "active") !== "active" || pair.status !== "waiting-claude" || pair.pending) {
    pair.idleWait = undefined;
    return;
  }
  if (events.some((event) => event.type === "interim-skipped") && pair.idleWait?.reason !== "interim-skipped") {
    pair.idleWait = { since: at, reason: "interim-skipped" };
  }
  if (events.some((event) => (event.type === "review-finished" &&
        (event.outcome === "continuation-sent" || event.outcome === "revision-sent")) ||
      (event.type === "published" && event.delivery === "stop-hook"))) {
    pair.idleWait = { since: at, reason: "awaiting-claude-handoff" };
  }
}

export function idleTransition(pair: FeaturePair, now: number): PairTransition | undefined {
  const wait = pair.idleWait;
  const minutes = pair.idleMinutes ?? defaultIdleMinutes;
  if (!wait || wait.reportedAt || minutes === 0 || now - Date.parse(wait.since) < minutes * 60_000) return;
  return { type: "pair-idle", reason: wait.reason, idleSince: wait.since };
}
