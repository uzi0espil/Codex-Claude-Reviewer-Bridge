import assert from "node:assert/strict";
import test from "node:test";
import { idleTransition, updateIdleWait } from "../pair-idle.js";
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
