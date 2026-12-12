import assert from "node:assert/strict";
import test from "node:test";
import { idleTransition, updateIdleWait } from "../pair-idle.js";
import { interimStallTransition, recordInterimSkip } from "../interim-review.js";
import { FeaturePair } from "../types.js";

test("idle waits survive repeated skips and unrelated events and report once", () => {
  const since = "2026-01-01T00:00:00.000Z";
  const later = "2026-01-01T00:00:30.000Z";
  const deadline = Date.parse(since) + 60_000;
  const pair: FeaturePair = {
    feature: "fixture", displayName: "Fixture", projectRoot: ".",
    mode: "auto", status: "waiting-claude", autoRound: 0, autoRoundLimit: null,
    pmSeeded: false, updatedAt: since, idleMinutes: 1
  };
  updateIdleWait(pair, [{ type: "interim-skipped" }], since);
  updateIdleWait(pair, [{ type: "interim-skipped" }, { type: "broker-restarted" }], later);
  assert.equal(idleTransition(pair, deadline - 1), undefined);
  assert.deepEqual(idleTransition(pair, deadline), { type: "pair-idle", reason: "interim-skipped", idleSince: since });
  assert.equal(idleTransition({ ...pair, idleMinutes: 0 }, deadline), undefined);
  pair.idleWait!.reportedAt = new Date(deadline).toISOString();
  assert.equal(idleTransition(pair, deadline + 60_000), undefined);
  pair.status = "waiting-user";
  updateIdleWait(pair, [{ type: "paused" }], later);
  assert.equal(pair.idleWait, undefined);
});

test("one interim skip can age into a stall and a different Claude session starts fresh", () => {
  const start = "2026-01-01T00:00:00.000Z";
  const deadline = Date.parse(start) + 60_000;
  const pair: FeaturePair = {
    feature: "fixture", displayName: "Fixture", projectRoot: ".",
    mode: "auto", status: "waiting-claude", autoRound: 0, autoRoundLimit: null,
    pmSeeded: false, updatedAt: start, interimStallSkips: 0, interimStallMinutes: 1
  };
  const tasks = [{ id: "task-1", type: "shell", status: "running", description: "Relay\n\x1b shell" }];
  pair.interimSkips = recordInterimSkip(pair, "claude-1", tasks, start);
  assert.equal(interimStallTransition(pair, deadline - 1), undefined);
  assert.deepEqual(interimStallTransition(pair, deadline), {
    type: "interim-stalled", interimSkips: { count: 1, since: start, tasks: ["Relay shell"] }
  });
  pair.interimSkips.stalledAt = new Date(deadline).toISOString();
  assert.equal(interimStallTransition(pair, deadline + 60_000), undefined);
  const replacement = recordInterimSkip(pair, "claude-2", tasks, new Date(deadline).toISOString());
  assert.equal(replacement.count, 1);
  assert.equal(replacement.stalledAt, undefined);
  assert.notEqual(replacement.since, start);
});
