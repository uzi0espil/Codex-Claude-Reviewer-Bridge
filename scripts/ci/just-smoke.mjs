#!/usr/bin/env node

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "reviewer-just-"));

function invoke(args, expectedExit = 0) {
  const result = spawnSync("just", ["--justfile", path.join(fixture, "justfile"), ...args], {
    cwd: fixture,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, expectedExit, result.stderr || result.stdout);
  return JSON.parse(result.stdout.trim());
}

try {
  fs.mkdirSync(path.join(fixture, "scripts"));
  fs.copyFileSync(path.join(repositoryRoot, "justfile"), path.join(fixture, "justfile"));
  fs.writeFileSync(
    path.join(fixture, "scripts", "reviewer.mjs"),
    "export async function main(args) { console.log(JSON.stringify(args)); if (args[1] === '--feature' && args[2] === 'missing feature') process.exitCode = 1; }\n",
    "utf8",
  );

  assert.deepEqual(
    invoke(["pair", "feature name", "--", "--model", "opus 4.1", "--append-system-prompt", "Don't flatten this"]),
    ["start-pair", "--feature", "feature name", "--", "--model", "opus 4.1", "--append-system-prompt", "Don't flatten this"],
  );
  assert.deepEqual(
    invoke(["pair", "worktree feature", "--worktree", "feature-wt"]),
    ["start-pair", "--feature", "worktree feature", "--worktree", "feature-wt"],
  );
  for (const flag of ["--with-worktree", "--wt"]) {
    assert.deepEqual(
      invoke(["pair", "worktree feature", flag]),
      ["start-pair", "--feature", "worktree feature", flag],
    );
  }
  assert.deepEqual(
    invoke(["create", "E:\\dev\\App With Spaces", "--", "--destination", "E:\\dev\\App's Reviewer"]),
    ["create", "--project-root", "E:\\dev\\App With Spaces", "--destination", "E:\\dev\\App's Reviewer"],
  );
  assert.deepEqual(
    invoke(["reviewer", "--", "start-reviewer", "--feature", "raw feature", "--", "--model", "o3"]),
    ["start-reviewer", "--feature", "raw feature", "--", "--model", "o3"],
  );
  assert.deepEqual(
    invoke(["report", "feature name", "--full"]),
    ["report", "--feature", "feature name", "--full"],
  );
  assert.deepEqual(
    invoke(["default-mode", "auto"]),
    ["default-mode", "auto"],
  );
  assert.deepEqual(
    invoke(["notifications", "off"]),
    ["notifications", "off"],
  );
  assert.deepEqual(invoke(["terminal", "herdr"]), ["terminal", "herdr"]);
  assert.deepEqual(invoke(["pairs", "--json"]), ["pairs", "--json"]);
  assert.deepEqual(invoke(["doctor", "--json"]), ["doctor", "--json"]);
  assert.deepEqual(invoke(["doctor", "api", "--json"]), ["doctor", "--feature", "api", "--json"]);
  assert.deepEqual(invoke(["pairs"]), ["pairs"]);
  assert.deepEqual(invoke(["notifications"]), ["notifications"]);
  for (const args of [[], ["15"], ["off"], ["default"]]) {
    assert.deepEqual(invoke(["reminders", ...args]), ["reminders", ...args]);
  }
  assert.deepEqual(invoke(["notifications", "critical"]), ["notifications", "critical"]);
  assert.deepEqual(invoke(["dashboard"]), ["dashboard"]);
  assert.deepEqual(invoke(["doctor"]), ["doctor"]);
  assert.deepEqual(invoke(["doctor", "feature name"]), ["doctor", "--feature", "feature name"]);
  assert.deepEqual(invoke(["doctor", "missing feature"], 1), ["doctor", "--feature", "missing feature"]);
  assert.deepEqual(invoke(["lock", "run", "machine-load", "--feature", "feature name", "--mode", "exclusive", "--", "node", "a b.mjs"]),
    ["lock", "run", "machine-load", "--feature", "feature name", "--mode", "exclusive", "--", "node", "a b.mjs"]);
  assert.deepEqual(invoke(["report"]), ["report"]);
  assert.deepEqual(invoke(["watch", "--until", "pass"]), ["watch", "--until", "pass"]);
  assert.deepEqual(invoke(["review-options", "--interim", "skip"]), ["review-options", "--interim", "skip"]);
  assert.deepEqual(invoke(["watch", "feature name", "--json", "--until", "paused"]),
    ["watch", "--feature", "feature name", "--json", "--until", "paused"]);
  assert.deepEqual(invoke(["review-options", "feature name", "--interim", "skip"]),
    ["review-options", "--feature", "feature name", "--interim", "skip"]);
  assert.deepEqual(invoke(["review-options", "feature name", "--delivery", "next-prompt"]),
    ["review-options", "--feature", "feature name", "--delivery", "next-prompt"]);
  assert.deepEqual(invoke(["pair", "feature name", "--auto-delivery"]),
    ["start-pair", "--feature", "feature name", "--auto-delivery"]);
  assert.deepEqual(invoke(["pair", "feature", "--terminal", "herder"]), ["start-pair", "--feature", "feature", "--terminal", "herder"]);
  console.log("Just recipe argument forwarding passed.");
} finally {
  fs.rmSync(fixture, { recursive: true, force: true });
}
