import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { TestContext } from "node:test";
import { StateStore } from "../store.js";
import { WorkLease } from "../types.js";
import { LeaseError, WorkLeases } from "../work-leases.js";
import { liveProcessLeaseOwner, processLeaseOwner } from "../process-lease-owner.js";

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-leases-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const filename = path.join(root, "state.json");
  const store = new StateStore(filename);
  const launches = new Map(["a", "b", "c", "d"].map((feature) => [feature, randomUUID()]));
  for (const feature of launches.keys()) store.ensure(feature, root);
  let now = 10_000;
  const createManager = (state: StateStore) => {
    const manager = new WorkLeases(state, (feature) => launches.get(feature), () => now);
    t.after(() => manager.close());
    return manager;
  };
  const manager = createManager(store);
  const request = (feature: string, mode: WorkLease["mode"] = "shared") =>
    ({ feature, mode, name: "machine-load", minutes: 1, generation: launches.get(feature)!, requestId: randomUUID() });
  const requestLease = (input: Parameters<WorkLeases["acquire"]>[0], wait = false) => {
    const response: (WorkLease | LeaseError)[] = [];
    const cancel = manager.acquire(input, wait, (result) => response.push(result));
    return { response, cancel };
  };
  const release = (lease: WorkLease) => manager.operate(lease.feature, lease.name, lease.id, "release", lease.holder);
  return { store, filename, manager, request, requestLease, release, launches, createManager, advance: (ms: number) => { now += ms; } };
}

test("shared holders coexist and queued exclusive work takes precedence", (t) => {
  const { manager, request, requestLease, release, advance } = fixture(t);
  const [a] = requestLease(request("a")).response as WorkLease[];
  const [b] = requestLease(request("b")).response as WorkLease[];
  const timed = requestLease(request("c", "exclusive"), true).response;
  const late = requestLease(request("d"), true).response;
  assert.deepEqual(manager.active().map(({ feature }) => feature), ["a", "b"]);
  release(a);
  assert.deepEqual(timed, []);
  assert.deepEqual(late, []);
  advance(10_000);
  release(b);
  const [exclusive] = timed as WorkLease[];
  assert.equal(exclusive.mode, "exclusive");
  assert.equal(Date.parse(exclusive.grantedAt), 20_000);
  assert.equal(Date.parse(exclusive.expiresAt), 80_000);
  assert.deepEqual(late, []);
  release(exclusive);
  assert.equal((late[0] as WorkLease).feature, "d");
});

test("solo and reviewer owners share the global queue and never impersonate a paired launch", (t) => {
  const { store, filename, manager, request, requestLease, release, createManager } = fixture(t);
  const solo = { holder: "solo:fixture" as const };
  const reviewer = { holder: "reviewer" as const, feature: "a" };
  const soloOwner = processLeaseOwner(solo);
  const reviewerOwner = processLeaseOwner(reviewer);
  t.after(() => { soloOwner.close(); reviewerOwner.close(); });
  assert.equal(liveProcessLeaseOwner({ ...solo, generation: soloOwner.generation }), true);
  assert.equal(liveProcessLeaseOwner({ ...reviewer, generation: soloOwner.generation }), false);
  const [soloLease] = requestLease({
    ...request("a"), feature: undefined, ...solo, generation: soloOwner.generation
  }).response as WorkLease[];
  const [claudeLease] = requestLease(request("a")).response as WorkLease[];
  const leasedReview = { ...request("a"), ...reviewer, generation: reviewerOwner.generation };
  const [reviewLease] = requestLease(leasedReview).response as WorkLease[];
  assert.equal(store.get("a")?.workLeases?.length, 2);
  assert.equal(store.get("solo:fixture"), undefined);
  assert.equal(manager.active().length, 3);
  assert.throws(() => manager.operate(undefined, soloLease.name, soloLease.id, "release", "solo:other"), /no longer held/);

  const timed = requestLease(request("b", "exclusive"), true).response;
  const late = requestLease(request("c"), true).response;
  release(soloLease);
  release(claudeLease);
  assert.deepEqual(timed, []);
  assert.deepEqual(late, []);
  release(reviewLease);
  assert.equal((timed[0] as WorkLease).mode, "exclusive");
  assert.deepEqual(late, []);
  release(timed[0] as WorkLease);
  release(late[0] as WorkLease);

  const [held] = requestLease({
    ...request("a"), feature: undefined, ...solo, generation: soloOwner.generation
  }).response as WorkLease[];
  manager.operate(undefined, held.name, held.id, "arm", solo.holder);
  manager.close();
  const restarted = createManager(new StateStore(filename));
  restarted.start();
  assert.equal(restarted.active()[0].id, held.id);
  soloOwner.close();
  restarted.tick();
  assert.equal(restarted.active()[0].draining, "owner-exited");
  restarted.operate(undefined, held.name, held.id, "release", solo.holder);
  assert.deepEqual(restarted.active(), []);
});

test("a reviewer receives a diagnostic when a paired Claude lease blocks admission", (t) => {
  const { request, requestLease, release } = fixture(t);
  const [claude] = requestLease(request("a", "exclusive")).response as WorkLease[];
  const owner = { holder: "reviewer" as const, feature: "a" };
  const registration = processLeaseOwner(owner);
  t.after(() => registration.close());
  const reviewer = { ...request("a"), ...owner, generation: registration.generation };
  assert.throws(() => requestLease(reviewer, true), /paired Claude session is blocking/);
  release(claude);
  const [shared] = requestLease(request("a")).response as WorkLease[];
  const timed = requestLease(request("b", "exclusive"), true);
  assert.throws(() => requestLease(reviewer, true), /paired Claude session is blocking/);
  timed.cancel();
  release(shared);
  assert.equal((requestLease(reviewer).response[0] as WorkLease).holder, "reviewer");
});

test("cancelled waiters leave the queue and stale releases cannot clear a replacement", (t) => {
  const { manager, request, requestLease, release } = fixture(t);
  const first = request("a");
  const [original] = requestLease(first).response as WorkLease[];
  assert.deepEqual(requestLease(first).response, [original], "retry returns the original grant");
  const waiting = requestLease(request("b", "exclusive"), true);
  assert.throws(() => requestLease(request("c")), /busy/);
  waiting.cancel();
  const [shared] = requestLease(request("c")).response as WorkLease[];
  assert.equal(shared.feature, "c");
  release(original);
  const [replacement] = requestLease(request("a")).response as WorkLease[];
  assert.throws(() => release(original), /no longer held/);
  assert.equal(manager.active().find(({ feature }) => feature === "a")?.id, replacement.id);
  assert.deepEqual(waiting.response, []);
});

test("expiry and launcher replacement release ordinary grants and preserve evidence", (t) => {
  const { store, manager, request, requestLease, launches, advance } = fixture(t);
  requestLease(request("a"));
  advance(5_000);
  requestLease(request("b"));
  advance(55_000);
  launches.set("b", randomUUID());
  manager.tick();
  assert.deepEqual(manager.active(), []);
  assert.deepEqual(manager.evidence(store.get("a")!)?.history.map(({ type }) => type), ["lease-granted", "lease-expired"]);
  assert.deepEqual(manager.evidence(store.get("b")!)?.history.map(({ type }) => type), ["lease-granted", "lease-owner-exited"]);
});

test("restart restores the grant and keeps expired managed work blocked pending cleanup", (t) => {
  const { filename, manager, request, requestLease, createManager, advance } = fixture(t);
  const [lease] = requestLease(request("a", "exclusive")).response as WorkLease[];
  manager.operate("a", lease.name, lease.id, "arm");
  const waiting = requestLease(request("b"), true).response;
  manager.close();
  assert.equal((waiting[0] as LeaseError).status, 503);
  const disk = new StateStore(filename);
  const restarted = createManager(disk);
  restarted.start();
  assert.equal(restarted.active()[0].id, lease.id);
  assert.deepEqual(restarted.evidence(disk.get("a")!)?.history.map(({ type }) => type), [
    "lease-granted", "lease-armed", "lease-restored"
  ]);
  advance(60_000);
  restarted.tick();
  assert.equal(restarted.active()[0].draining, "expired");
  assert.throws(() => restarted.acquire(request("b"), false, () => {}), /busy/);
  const releasedPaired = restarted.operate("a", lease.name, lease.id, "release");
  assert.equal(releasedPaired.releasedAt, new Date(70_000).toISOString());
  assert.equal(restarted.evidence(disk.get("a")!)?.history.at(-1)?.lease?.releasedAt, releasedPaired.releasedAt);
  assert.deepEqual(restarted.active(), []);

  const soloOwner = processLeaseOwner({ holder: "solo:release-ts" });
  t.after(() => soloOwner.close());
  let soloLease!: WorkLease;
  restarted.acquire({
    holder: "solo:release-ts", name: "machine-load", mode: "shared", minutes: 1,
    generation: soloOwner.generation, requestId: randomUUID()
  }, false, (result) => { soloLease = result as WorkLease; });
  advance(5_000);
  const releasedSolo = restarted.operate(undefined, soloLease.name, soloLease.id, "release", "solo:release-ts");
  assert.equal(releasedSolo.releasedAt, new Date(75_000).toISOString());
});
