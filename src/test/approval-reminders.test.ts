import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { checkApproval, reminderUpdate, startApproval } from "../approval-reminders.js";
import { notificationForAttention } from "../desktop-notifications.js";
import { readReminderSettings } from "../instance-config.js";
import { StateStore } from "../store.js";

const settings = { minutes: 10, profile: "attention" } as const;
const minute = 60_000;
const epoch = new Date(0).toISOString();

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "approval-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "state.json");
  const store = new StateStore(file);
  for (const feature of ["a", "b"]) {
    store.ensure(feature, root);
    store.update(feature, pair => {
      pair.status = "waiting-user";
      pair.pending = { id: feature, createdAt: epoch, claudeMessage: "private",
        approvalWait: startApproval("review-ready-manual", new Date(minute).toISOString()) };
    });
  }
  return { file, store, root };
}

test("waiting time, persisted cap, wake, cancellation and replacement are per checkpoint", t => {
  const { file, store } = fixture(t);
  const sent: number[] = [];
  const tick = (s: StateStore, at: number, feature = "a") =>
    checkApproval(s, feature, settings, at * minute, (_, __, elapsed) => sent.push(elapsed));
  tick(store, 10);
  tick(store, 11);
  const restarted = new StateStore(file);
  tick(restarted, 11);
  tick(restarted, 70);
  tick(restarted, 71);
  tick(restarted, 80);
  tick(restarted, 91);
  assert.deepEqual(sent, [10, 69, 79]);
  assert.equal(restarted.get("a")?.pending?.approvalWait?.nextAt, null);
  restarted.update("b", pair => { pair.pending = undefined; });
  tick(restarted, 100, "b");
  restarted.update("a", pair => {
    pair.pending = { id: "new", createdAt: epoch, claudeMessage: "", approvalWait: startApproval("review-ready-once", epoch) };
  });
  tick(restarted, 100);
  restarted.update("a", pair => { pair.mode = "off"; });
  tick(restarted, 111);
  assert.deepEqual(sent, [10, 69, 79, 100]);
});

test("a failed save leaves the reminder due for retry", t => {
  const { store } = fixture(t);
  const sent: string[] = [];
  const tick = () => checkApproval(store, "a", settings, 11 * minute, kind => sent.push(kind));
  const save = t.mock.method(store as any, "save", () => { throw new Error("disk full"); });
  assert.throws(tick, /disk full/);
  assert.equal(sent.length, 0);
  assert.equal(store.get("a")?.pending?.approvalWait?.count, 0);
  save.mock.restore();
  tick();
  tick();
  assert.deepEqual(sent, ["review-ready-manual"]);
});

test("profile and interval changes suppress repeats and resume without a backlog", () => {
  const wait = startApproval("review-ready-manual", epoch);
  const critical = { ...settings, profile: "critical" } as const;
  const muted = reminderUpdate(wait, critical, 20 * minute)!;
  assert.equal(muted.nextAt, null);
  assert.equal(reminderUpdate(muted, { ...settings, minutes: 0 }, 30 * minute), undefined);
  const resumed = reminderUpdate(muted, settings, 90 * minute)!;
  assert.equal(resumed.count, 0);
  assert.equal(reminderUpdate(resumed, settings, 99 * minute), undefined);
  assert.equal(reminderUpdate(resumed, settings, 100 * minute)?.count, 1);
  assert.equal(reminderUpdate(startApproval("auto-round-limit", epoch), critical, 20 * minute)?.count, 1);
  assert.match(notificationForAttention({ kind: wait.kind, displayName: "api", waitingMinutes: 1 }).body, /api.*1 minute\./);
});

test("existing instances default to ten minutes and reject invalid intervals", t => {
  const { root } = fixture(t);
  const config = path.join(root, "bridge.local.json");
  fs.writeFileSync(config, "{}");
  assert.deepEqual(readReminderSettings(config), settings);
  fs.writeFileSync(config, '{"reminderMinutes":-1}');
  assert.throws(() => readReminderSettings(config), /reminderMinutes/);
});
