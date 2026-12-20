import { stopLeaseProcessGroup } from "../../dist/work-lease-client.js";
import { text } from "node:stream/consumers";
import { PassThrough } from "node:stream";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  acquireStartupLock,
  acquireSessionLock,
  configurePairMode,
  claudeSettings,
  codexConfig,
  doctor,
  pairSummary,
  pickFeature,
  main,
  usage,
  folderToolId,
  leaseNotice,
  syncPermissionConfig,
  parseArguments,
  pairedCodexArguments,
  policyCodexArguments,
  powershellQuote,
  readSessionReport,
  watch,
  shellQuote,
  systemBootTime,
  terminalLaunchSpec,
  tomlLiteral,
  validateCommandArguments,
  windowsTerminalLaunchSpec
} from "../reviewer.mjs";

test("parses CLI options and preserves tool arguments", () => {
  assert.deepEqual(
    parseArguments(["--feature", "quoted feature", "--resume", "--", "--model", "gpt-5", "a'b"]),
    {
      options: { feature: "quoted feature", resume: true },
      positionals: [],
      passthrough: ["--model", "gpt-5", "a'b"]
    }
  );
});

test("formats lease grant and release notices", () => {
  const lease = {
    id: "3f2a9c1e-0000-4000-8000-000000000000", name: "machine-load", feature: "api-retry",
    mode: "shared", grantedAt: "2026-01-05T14:13:46.017Z", expiresAt: "2026-01-05T15:13:46.017Z"
  };
  const solo = {
    id: "7a1b2c3d-0000-4000-8000-000000000000", name: "machine-load", holder: "solo:worker",
    mode: "shared", grantedAt: "2026-01-05T14:13:46.017Z", expiresAt: "2026-01-05T15:13:46.017Z"
  };
  assert.equal(leaseNotice("granted", lease),
    "lease granted: machine-load shared 3f2a9c1e-0000-4000-8000-000000000000 ttl=60m at 2026-01-05T14:13:46.017Z");
  assert.equal(leaseNotice("granted", solo),
    "lease granted: machine-load (solo:worker) shared 7a1b2c3d-0000-4000-8000-000000000000 ttl=60m at 2026-01-05T14:13:46.017Z");
  assert.equal(leaseNotice("released", lease, { at: new Date("2026-01-05T14:14:48.807Z"), exitCode: 0 }),
    "lease released: 3f2a9c1e-0000-4000-8000-000000000000 at 2026-01-05T14:14:48.807Z (exit 0)");
  assert.equal(leaseNotice("released", lease, {
    at: "2026-01-05T14:14:48.807Z", exitCode: null, signal: "SIGTERM", reason: "Workload stopped by SIGTERM."
  }), "lease released: 3f2a9c1e-0000-4000-8000-000000000000 at 2026-01-05T14:14:48.807Z (signal SIGTERM; Workload stopped by SIGTERM.)");
  assert.equal(leaseNotice("released", lease, {
    at: "2026-01-05T14:14:48.807Z", reason: "spawn missing ENOENT"
  }), "lease released: 3f2a9c1e-0000-4000-8000-000000000000 at 2026-01-05T14:14:48.807Z (not started; spawn missing ENOENT)");
  assert.equal(leaseNotice("absent", lease, { exitCode: 0 }),
    "lease already absent: 3f2a9c1e-0000-4000-8000-000000000000 (exit 0)");
  assert.deepEqual(JSON.parse(leaseNotice("granted", lease, { json: true })), {
    event: "lease-granted", id: lease.id, name: "machine-load", feature: "api-retry", mode: "shared",
    ttlMinutes: 60, grantedAt: lease.grantedAt, expiresAt: lease.expiresAt
  });
  assert.deepEqual(JSON.parse(leaseNotice("granted", solo, { json: true })), {
    event: "lease-granted", id: solo.id, name: "machine-load", holder: "solo:worker", mode: "shared",
    ttlMinutes: 60, grantedAt: solo.grantedAt, expiresAt: solo.expiresAt
  });
  assert.deepEqual(JSON.parse(leaseNotice("released", lease, { json: true, at: new Date("2026-01-05T14:14:48.807Z"), exitCode: 2 })), {
    event: "lease-released", id: lease.id, releasedAt: "2026-01-05T14:14:48.807Z", exitCode: 2
  });
  assert.deepEqual(JSON.parse(leaseNotice("released", lease, {
    json: true, at: "2026-01-05T14:14:48.807Z", exitCode: null, signal: "SIGKILL", reason: "Work lease owner exited."
  })), {
    event: "lease-released", id: lease.id, releasedAt: "2026-01-05T14:14:48.807Z",
    exitCode: null, signal: "SIGKILL", reason: "Work lease owner exited."
  });
  assert.deepEqual(JSON.parse(leaseNotice("absent", lease, { json: true, exitCode: 0 })), {
    event: "lease-absent", id: lease.id, exitCode: 0
  });
  assert.equal(
    leaseNotice("released", lease, { exitCode: 0 }),
    "lease released: 3f2a9c1e-0000-4000-8000-000000000000 (exit 0; release time unavailable; restart the broker)"
  );
  assert.deepEqual(JSON.parse(leaseNotice("released", lease, { json: true, exitCode: 0 })), {
    event: "lease-released",
    id: lease.id,
    exitCode: 0,
    warning: "release time unavailable; restart the broker"
  });
});

test("lock run preserves exit status when an older broker omits releasedAt on cleanup", async (t) => {
  const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "reviewer-old-broker-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(root, "runtime"), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, "package.json"), path.join(root, "package.json"));
  fs.copyFileSync(path.join(repoRoot, "scripts", "reviewer.mjs"), path.join(root, "scripts", "reviewer.mjs"));
  fs.cpSync(path.join(repoRoot, "dist"), path.join(root, "dist"), { recursive: true });

  const baseLease = {
    id: "7a1b2c3d-0000-4000-8000-000000000000",
    name: "machine-load",
    holder: "solo:old-broker",
    mode: "shared",
    grantedAt: "2026-01-05T14:13:46.017Z",
    expiresAt: new Date(Date.now() + 600_000).toISOString()
  };
  const server = http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain request body */ }
    if (req.url === "/lock/acquire") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(baseLease));
      return;
    }
    if (req.url === "/lock/arm" || req.url === "/lock/check") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/lock/release") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(baseLease));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();
  fs.writeFileSync(
    path.join(root, "runtime", "endpoint.json"),
    JSON.stringify({ url: `http://127.0.0.1:${port}`, token: "test-token" })
  );

  const runCli = promisify(execFile);
  const textRun = await runCli(process.execPath, [
    path.join(root, "scripts", "reviewer.mjs"),
    "lock", "run", "machine-load", "--holder", "solo:old-broker", "--",
    process.execPath, "-e", "console.log('ok')"
  ], { cwd: root, timeout: 5000 });
  assert.equal(textRun.stdout.trim(), "ok");
  assert.match(textRun.stderr, /lease released: 7a1b2c3d-0000-4000-8000-000000000000 \(exit 0; release time unavailable; restart the broker\)/);

  const jsonRun = await runCli(process.execPath, [
    path.join(root, "scripts", "reviewer.mjs"),
    "lock", "run", "machine-load", "--holder", "solo:old-broker", "--json", "--",
    process.execPath, "-e", "console.log('ok-json')"
  ], { cwd: root, timeout: 5000 });
  assert.equal(jsonRun.stdout.trim(), "ok-json");
  const notices = jsonRun.stderr.split(/\r?\n/).filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
  assert.equal(notices[1].event, "lease-released");
  assert.equal(notices[1].exitCode, 0);
  assert.equal("releasedAt" in notices[1], false);
  assert.match(notices[1].warning, /restart the broker/i);
});

test("rejects unknown CLI options", () => {
  assert.throws(() => parseArguments(["--unknown"]), /Unknown option/);
  assert.throws(() => validateCommandArguments("stop", { feature: "x" }, []), /not valid for stop/);
  assert.throws(() => validateCommandArguments("setup", {}, ["--model", "x"]), /does not accept/);
  assert.doesNotThrow(() => validateCommandArguments("tools", { "project-root": "/tmp/app" }, ["--model", "x"]));
  assert.doesNotThrow(() => validateCommandArguments("report", { feature: "x", full: true }, []));
  assert.doesNotThrow(() => validateCommandArguments("start-pair", { feature: "x", worktree: "feature-x" }, []));
  assert.doesNotThrow(() => validateCommandArguments("pairs", {}, []));
  assert.doesNotThrow(() => validateCommandArguments("doctor", { feature: "feature x" }, []));
});

function doctorFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "reviewer-doctor-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const run = async (feature, json = false) => {
    const lines = [];
    const healthy = await doctor({ feature, json }, { root, findCommand: () => true, write: (line) => lines.push(line) });
    return { healthy, output: lines.join("\n") };
  };
  const put = (file, value) => fs.writeFileSync(path.join(root, file), JSON.stringify(value));
  return { root, run, put };
}

test("doctor reports missing setup and skips pair status without a broker", async (t) => {
  const { run } = doctorFixture(t);
  const { healthy, output } = await run("feature one");
  assert.equal(healthy, false);
  assert.match(output, /\[FAIL\] Reviewer configuration \(missing\)/);
  assert.match(output, /\[SKIP\] Bound project directory/);
  assert.match(output, /\[FAIL\] Broker build/);
  assert.match(output, /\[FAIL\] Claude hook settings/);
  assert.match(output, /\[FAIL\] Broker \(endpoint file missing\)/);
  assert.match(output, /\[SKIP\] Pair status/);
  assert.match(output, /Next step: .*setup --project-root/);
});

test("doctor checks broker and optional pair state without printing stored content", async (t) => {
  const { root, run, put } = doctorFixture(t);
  fs.mkdirSync(path.join(root, "dist"));
  fs.mkdirSync(path.join(root, "runtime"));
  put("bridge.local.json", { projectRoot: root });
  put("dist/broker.js", "");
  put("claude-bridge.settings.json", {});
  const requests = [];
  let healthStatus = 200;
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ route: req.url, auth: req.headers.authorization, body });
    res.setHeader("content-type", "application/json");
    if (req.url === "/health") {
      res.statusCode = healthStatus;
      return res.end(JSON.stringify({ ok: healthStatus === 200 }));
    }
    if (JSON.parse(body).feature !== "feature one") {
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "unknown feature" }));
    }
    res.end(JSON.stringify({
      mode: "manual", activity: "active", status: "waiting-user", reviewerConnected: false,
      pending: { id: "checkpoint-id", claudeMessage: "private handoff" },
      explicitClaudeMessage: { preview: "private feedback" }
    }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = "private endpoint token";
  const url = `http://127.0.0.1:${server.address().port}`;
  put("runtime/endpoint.json", { url: "http://example.invalid:1234", token });
  const invalid = await run();
  assert.equal(invalid.healthy, false);
  assert.match(invalid.output, /invalid endpoint metadata/);
  assert.doesNotMatch(invalid.output, /example\.invalid|private endpoint token/);
  assert.deepEqual(requests, []);

  put("runtime/endpoint.json", { url, token });
  healthStatus = 503;
  const unavailable = await run("feature one");
  assert.equal(unavailable.healthy, false);
  assert.match(unavailable.output, /health check failed/);
  assert.match(unavailable.output, /Next step: .*just server.*runtime\/bridge\.log/);
  assert.match(unavailable.output, /\[SKIP\] Pair status/);
  assert.deepEqual(requests.map(({ route }) => route), ["/health"]);

  healthStatus = 200;
  const noFeature = await run();
  assert.equal(noFeature.healthy, true);
  assert.doesNotMatch(noFeature.output, /Pair status|Next step/);
  const known = await run("feature one");
  assert.equal(known.healthy, true);
  assert.match(known.output, /Status: waiting-user/);
  assert.match(known.output, /Reviewer: disconnected/);
  assert.match(known.output, /Pending checkpoint: checkpoint-id/);
  assert.match(known.output, /Queued feedback: yes/);
  assert.doesNotMatch(known.output, /private (handoff|feedback|endpoint token)|Next step/);
  assert.deepEqual(requests.at(-1), {
    route: "/status", auth: `Bearer ${token}`, body: '{"feature":"feature one"}'
  });
  const diagnostic = await run("feature one", true);
  assert.doesNotMatch(diagnostic.output, /private (handoff|feedback|endpoint token)/);
  const data = JSON.parse(diagnostic.output);
  assert.equal(data.healthy, true);
  assert.equal(data.pair.feedbackQueued, true);
  assert.ok(data.checks.some(item => item.status === "WARN" && item.hint.includes("$bridge-publish")));
  assert.equal(JSON.parse((await run("unknown", true)).output).healthy, false);
  assert.deepEqual(pairSummary({ feature: "test", pending: { id: "123", claudeMessage: "private" },
    explicitClaudeMessage: { preview: "private" }, unrelated: "private" }), {
    feature: "test", pendingCheckpoint: "123", feedbackQueued: true,
    mode: undefined, activity: undefined, reviewerConnected: undefined, status: undefined, projectRoot: undefined
  });
  const unknown = await run("unknown");
  assert.equal(unknown.healthy, false);
  assert.match(unknown.output, /\[FAIL\] Pair status \(unknown feature\)/);
  assert.match(unknown.output, /Next step: .*just pairs/);
});

test("pair launch locks isolate features and roles and release after exit or failure", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "reviewer-launch-lock-"));
  const releases = [];
  try {
    const a = acquireSessionLock(" Feature A ", "claude", temporary); releases.push(a);
    assert.throws(() => acquireSessionLock("feature-a", "claude", temporary), /already running or starting/);
    releases.push(acquireSessionLock("Feature B", "claude", temporary));
    releases.push(acquireSessionLock("Feature A", "codex", temporary));
    a(); a();
    const afterExit = acquireSessionLock("feature-a", "claude", temporary);
    afterExit();
    // The exit listener also cleans up a launcher that throws before its finally.
    const moduleUrl = new URL("../reviewer.mjs", import.meta.url).href;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e",
      `import { acquireSessionLock } from ${JSON.stringify(moduleUrl)}; acquireSessionLock("failed", "codex", process.argv[1]); throw new Error("launch failure");`, temporary], { encoding: "utf8", windowsHide: true });
    assert.notEqual(child.status, 0);
    const afterFailure = acquireSessionLock("failed", "codex", temporary);
    afterFailure();
    assert.equal(fs.readdirSync(path.join(temporary, "launches")).length, 2);
  } finally {
    for (const release of releases) release();
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("worktree shorthand is boolean, pair-only, and preserves passthrough arguments", () => {
  for (const flag of ["--with-worktree", "--wt"]) {
    const parsed = parseArguments([flag, "--feature", "feature name", "--", flag]);
    assert.deepEqual(parsed, {
      options: { [flag.slice(2)]: true, feature: "feature name" },
      positionals: [],
      passthrough: [flag]
    });
    assert.doesNotThrow(() => validateCommandArguments("start-pair", parsed.options, parsed.passthrough));
    assert.throws(() => validateCommandArguments("report", parsed.options, []), /not valid for report/);
  }
});

test("pair launches resolve worktree shorthand for both agents with explicit names taking precedence", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "reviewer-worktree-flags-"));
  try {
    fs.mkdirSync(path.join(temporary, "scripts"));
    const cli = path.join(temporary, "scripts", "reviewer.mjs");
    fs.copyFileSync(fileURLToPath(new URL("../reviewer.mjs", import.meta.url)), cli);
    fs.writeFileSync(path.join(temporary, "bridge.local.json"), JSON.stringify({ projectRoot: temporary }));
    const call = (...args) => spawnSync(process.execPath, [cli, "start-pair", "--terminal", "print", ...args], {
      cwd: temporary, encoding: "utf8", windowsHide: true
    });
    const feature = "feature name";
    for (const flag of ["--with-worktree", "--wt"]) {
      for (const args of [[flag, "--feature", feature], ["--feature", feature, flag]]) {
        const result = call(...args);
        assert.equal(result.status, 0, result.stderr);
        const commands = result.stdout.split(/\r?\n/).filter((line) => line.includes("'--feature'"));
        assert.equal(commands.length, 2);
        for (const command of commands) assert.ok(command.includes("'--worktree' 'feature name'"), command);
      }
      for (const args of [[flag, "--worktree", "custom-name"], ["--worktree", "custom-name", flag]]) {
        const result = call("--feature", feature, ...args);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout.split("'--worktree' 'custom-name'").length - 1, 2);
      }
      const missingFeature = call(flag);
      assert.notEqual(missingFeature.status, 0);
      assert.match(missingFeature.stderr, /--feature is required/);
    }
    const plain = call("--feature", feature);
    assert.equal(plain.status, 0, plain.stderr);
    assert.equal(plain.stdout.includes("'--worktree'"), false);
    const explicit = call("--feature", feature, "--worktree", "custom-name");
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.equal(explicit.stdout.split("'--worktree' 'custom-name'").length - 1, 2);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("reads the live session report from the broker with optional full content", async () => {
  const calls = [];
  const request = async (route, body) => {
    calls.push({ route, body });
    return { report: "# Live report\n" };
  };
  assert.equal(await readSessionReport("Feature One", true, request), "# Live report\n");
  assert.deepEqual(calls, [{ route: "/report", body: { feature: "Feature One", full: true } }]);
  await assert.rejects(
    readSessionReport("Feature One", false, async () => ({ report: 42 })),
    /invalid session report/i
  );
  assert.deepEqual(parseArguments(["--feature", "feature", "--full"]), {
    options: { feature: "feature", full: true },
    positionals: [],
    passthrough: []
  });
});

test("watch matches only completed decision outcomes and can match an existing alert", async () => {
  const lines = [];
  const events = [
    { type: "review-finished", decision: "pass", outcome: "start-failed" },
    { type: "review-finished", decision: "needs_user", outcome: "waiting-user" },
    { type: "cancelled" }
  ];
  await watch({ feature: "feature", json: true, until: "pair-idle,needs_user,pass" },
    async () => ({ cursor: 3, events }), (line) => lines.push(JSON.parse(line)));
  assert.deepEqual(lines, events.slice(0, 2));
  const idleWait = { since: "2026-01-01T00:00:00Z", reportedAt: "2026-01-01T00:10:00Z", reason: "interim-skipped" };
  let requests = 0;
  await watch({ feature: "feature", until: "pair-idle,pass" }, async (_, { after }) => {
    assert.equal(++requests, 1);
    assert.equal(after, undefined);
    return { cursor: 4, snapshot: { status: "waiting-claude", idleWait } };
  }, (line) => assert.match(line, /no progress since.*interim reviews skipped/));
});

test("watch reconnects, recovers from a stale cursor, and exits on a future matching transition", async () => {
  const cursors = [];
  const lines = [];
  const request = async (route, { feature, after }) => {
    assert.equal(route, "/watch");
    assert.equal(feature, "Feature One");
    cursors.push(after);
    switch (cursors.length) {
      case 1: return { cursor: 5, snapshot: { feature, status: "idle" } };
      case 2:
      case 5: throw new TypeError("fetch failed");
      case 3: return { cursor: 6, events: [{ type: "broker-restarted", sequence: 6 }] };
      case 4: throw Object.assign(new Error("Watch cursor is outside the retained event history."), { status: 409 });
      case 6: return { cursor: 310, snapshot: { feature, status: "waiting-user" } };
      case 7: return { cursor: 312, events: [
        { type: "paused", sequence: 311 },
        { type: "cancelled", sequence: 312 }
      ] };
      default: assert.fail("Unexpected watch request after the matching transition");
    }
  };
  await watch({ feature: "Feature One", json: true, until: "pass, paused, pair-idle" }, request, (line) => lines.push(JSON.parse(line)));
  assert.deepEqual(cursors, [undefined, 5, 5, 6, undefined, undefined, 310]);
  assert.deepEqual(lines, [
    { type: "snapshot", feature: "Feature One", status: "idle", cursor: 5 },
    { type: "broker-restarted", sequence: 6 },
    { type: "history-gap", feature: "Feature One", previousCursor: 6 },
    { type: "snapshot", feature: "Feature One", status: "waiting-user", cursor: 310 },
    { type: "paused", sequence: 311 }
  ]);
});

test("quotes Bash, PowerShell, and TOML literals without interpolation", () => {
  assert.equal(shellQuote("a'b"), `'a'\"'\"'b'`);
  assert.equal(powershellQuote("a'b"), "'a''b'");
  assert.equal(tomlLiteral("a'b"), "'a''b'");
});

test("builds terminal launches without flattening the terminal argument vector", () => {
  assert.deepEqual(
    terminalLaunchSpec("linux", "gnome-terminal", "/tmp/reviewer app/reviewer.sh", ["start-coder", "--feature", "a'b"]),
    {
      command: "gnome-terminal",
      args: ["--", "bash", "-lc", "'/tmp/reviewer app/reviewer.sh' 'start-coder' '--feature' 'a'\"'\"'b'; exec bash"]
    }
  );
});

test("builds visible Windows Terminal launches with encoded child arguments", () => {
  const childArgs = ["start-coder", "--feature", "a feature", "--", "--agent", "project-manager"];
  const spec = windowsTerminalLaunchSpec(
    "C:\\Users\\user\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe",
    "E:\\reviewer home\\scripts\\powershell\\internal\\Launch-Reviewer.ps1",
    childArgs,
    "E:\\project root",
    "Claude · a feature"
  );
  assert.equal(spec.command, "C:\\Users\\user\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe");
  assert.deepEqual(spec.args.slice(0, 7), [
    "-w", "new", "new-tab", "--title", "Claude · a feature", "--startingDirectory", "E:\\project root"
  ]);
  assert.deepEqual(spec.args.slice(7, 13), [
    "powershell.exe", "-NoProfile", "-NoExit", "-File",
    "E:\\reviewer home\\scripts\\powershell\\internal\\Launch-Reviewer.ps1", "-EncodedArguments"
  ]);
  assert.deepEqual(JSON.parse(Buffer.from(spec.args[13], "base64").toString("utf8")), childArgs);
});

test("paired Codex sessions resume remotely without permission overrides", () => {
  const args = pairedCodexArguments(
    { appServerUrl: "ws://127.0.0.1:1234", codexThreadId: "thread-1" },
    "C:\\project",
    ["--model", "gpt-test"]
  );
  assert.deepEqual(args, [
    "--remote", "ws://127.0.0.1:1234",
    "--no-alt-screen",
    "resume", "thread-1",
    "-C", "C:\\project",
    "--model", "gpt-test"
  ]);
  assert.equal(args.includes("--profile"), false);
  assert.equal(pairedCodexArguments(
    { appServerUrl: "ws://127.0.0.1:1234", codexThreadId: "thread-1" },
    "C:\\project",
    ["--no-alt-screen"]
  ).filter((value) => value === "--no-alt-screen").length, 1);

  assert.deepEqual(pairedCodexArguments(
    { appServerUrl: "ws://127.0.0.1:1234", codexThreadId: "thread-2", worktreeName: "feature-x" },
    "C:\\project\\.claude\\worktrees\\feature-x"
  ).slice(-2), [
    "-C", "C:\\project\\.claude\\worktrees\\feature-x",
  ]);
  assert.equal(pairedCodexArguments(
    { appServerUrl: "ws://127.0.0.1:1234", codexThreadId: "thread-2", worktreeName: "feature-x" },
    "C:\\project\\.claude\\worktrees\\feature-x"
  ).includes("--add-dir"), false);
});

test("changing the pair mode preserves its feature-bound remote connection URL", async () => {
  const pair = { feature: "a", codexThreadId: "thread-a", appServerUrl: "ws://127.0.0.1:1234/pair/capability", mode: "manual" };
  const configured = await configurePairMode(pair, "auto", async (route, body) => {
    assert.equal(route, "/mode");
    assert.deepEqual(body, { feature: "a", mode: "auto" });
    return { feature: "a", codexThreadId: "thread-a", mode: "auto" };
  });
  assert.equal(configured.mode, "auto");
  assert.equal(pairedCodexArguments(configured, "C:/project")[1], pair.appServerUrl);
  assert.throws(() => pairedCodexArguments({ codexThreadId: "thread-a" }, "C:/project"), /no app-server connection URL/);
});

test("policy initialization cannot access review-tool curation", () => {
  const args = policyCodexArguments("C:\\project", [
    "--model", "gpt-test",
    "-c", "mcp_servers.review_tools.enabled=true"
  ]);
  assert.deepEqual(args.slice(0, 6), [
    "-C", "C:\\project", "--profile", "bridge-review", "--model", "gpt-test"
  ]);
  assert.deepEqual(args.slice(-3, -1), [
    "-c", "mcp_servers.review_tools.enabled=false"
  ]);
  assert.match(args.at(-1), /\$bridge-init-policy/);

  const skill = fs.readFileSync(
    fileURLToPath(new URL("../../skills/bridge-init-policy/SKILL.md", import.meta.url)),
    "utf8"
  );
  assert.match(skill, /never refresh tool detection/);
  assert.match(skill, /do not switch to\s+`\$bridge-init-tools`/);
  assert.match(skill, /Report point-in-time manifest coverage only in the surrounding session response/);
  assert.match(skill, /Never copy the current tool inventory/);
  assert.match(skill, /not in the proposed\s+policy text/);
  assert.match(skill, /exact bytes using strict\s+UTF-8 decoding/);
  assert.match(skill, /Before claiming that stored text is\s+corrupted/);
  assert.match(skill, /Do not normalize them to ASCII/);
  assert.match(skill, /If they are identical, or the proposed diff is\s+otherwise empty/);
  assert.match(skill, /Do not ask for approval, call the policy writer, or\s+re-save an unchanged file/);
  assert.match(skill, /explicit approval only when the proposed file content changes/);
});

test("generates portable Claude hooks and Codex configuration", () => {
  const settings = claudeSettings("/tmp/project");
  assert.equal(settings.hooks.PreToolUse[0].matcher, "AskUserQuestion");
  assert.equal(settings.hooks.PostToolUse[0].matcher, "AskUserQuestion");
  assert.deepEqual(settings.hooks.PostToolUse[0].hooks[0].args.slice(-1), ["answer"]);
  assert.equal(settings.hooks.Stop[0].hooks[0].command, "node");
  const config = codexConfig("/tmp/project with spaces", true, ["/tmp/related project", "/tmp/team's project"]);
  assert.match(config, /web_search = "live"/);
  assert.match(config, /\[windows\]\nsandbox = "unelevated"/);
  assert.match(config, /\[permissions\.bridge-review\]/);
  for (const profile of ["bridge-review", "bridge-write"]) {
    assert.ok(config.includes(
      `[permissions.${profile}.workspace_roots]\n"/tmp/related project" = true\n"/tmp/team's project" = true`
    ));
  }
  assert.match(config, /review_bridge_record_auto_decision/);
  assert.match(config, /review_bridge_defer_checkpoint/);
  for (const tool of ["pull_review", "pull_queue", "standby", "resume", "discard_message"]) {
    assert.ok(config.includes(
      `[mcp_servers.review_bridge.tools.review_bridge_${tool}]\napproval_mode = "approve"`
    ));
  }
  assert.match(config, /\[mcp_servers\.review_tools\]/);
  assert.match(config, /review_tools_write_manifest\]\napproval_mode = "prompt"/);
  assert.doesNotMatch(config, /mcp_servers\.playwright/);
  assert.doesNotMatch(codexConfig("/tmp/project", true), /workspace_roots/);
  assert.throws(
    () => codexConfig("/tmp/project", true, [""]),
    /Additional workspace roots must be an array of non-empty paths/
  );
});

test("auto-approves the complete tool surface of every managed MCP server", () => {
  const related = "/tmp/related project";
  const config = codexConfig("/tmp/project", false, [related]);
  const serverSections = config
    .split(/(?=^\[)/m)
    .filter((section) => /^\[mcp_servers\.[^.\]]+\]\n/.test(section));

  assert.deepEqual(
    serverSections.map((section) => section.match(/^\[mcp_servers\.([^\]]+)\]/)[1]),
    ["review_bridge", "review_tools", `review_tools_${folderToolId(related)}`, "playwright"]
  );
  for (const section of serverSections) {
    assert.match(section, /default_tools_approval_mode = "approve"/);
  }
  assert.match(config, /review_bridge_write_policy\]\napproval_mode = "prompt"/);
  assert.equal(config.match(/review_tools_write_manifest\]\napproval_mode = "prompt"/g).length, 2);
});

test("folder tool servers have isolated routing and preserve user configuration on refresh", () => {
  const root = "/tmp/related project";
  const generated = codexConfig("/tmp/main", true, [root]);
  const name = `review_tools_${folderToolId(root)}`;
  assert.ok(generated.includes(`[mcp_servers.${name}.env]\nREVIEW_TOOLS_PROJECT_ROOT = '${root}'`));
  assert.ok(generated.includes(`[mcp_servers.${name}.tools.review_tools_write_manifest]\napproval_mode = "prompt"`));
  const userConfig = 'model = "custom"\napproval_policy = "on-request"\n\n[windows]\nsandbox = "elevated"\n\n[projects.custom]\ntrust_level = "trusted"\n';
  const refreshed = syncPermissionConfig(userConfig + generated.slice(generated.indexOf("[mcp_servers.review_tools]")), codexConfig("/tmp/main", true));
  assert.ok(refreshed.startsWith(userConfig.trimEnd()));
  assert.equal(refreshed.includes(name), false);
  assert.equal(refreshed.match(/\[mcp_servers.review_tools\]/g).length, 1);
  assert.equal(refreshed.match(/\[permissions.bridge-review\]/g).length, 1);
});

test("managed cleanup waits for process-group disappearance through transient EPERM", async () => {
  const outcomes = ["EPERM", "EPERM", undefined, "EPERM", "ESRCH"];
  const calls = [];
  await stopLeaseProcessGroup(123, (pid, signal) => {
    assert.equal(pid, -123);
    calls.push(signal);
    const code = outcomes.shift();
    if (code) throw Object.assign(new Error(code), {code});
  }, async () => {});
  assert.deepEqual(calls, ["SIGKILL", 0, "SIGKILL", 0, 0]);
  await assert.rejects(stopLeaseProcessGroup(123, () => {
    throw Object.assign(new Error("Permission denied"), {code: "EPERM"});
  }, async () => {}), /Could not confirm/);
});

test("startup locking serializes callers and recovers stale owners", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "reviewer-lock-"));
  try {
    const lock = path.join(temporary, "runtime", "startup.lock");
    const now = Date.now();
    assert.equal(acquireStartupLock(lock, now), true);
    assert.equal(acquireStartupLock(lock, now + 1_000), false);
    fs.writeFileSync(path.join(lock, "owner.json"), '{"pid":2147483647}\n');
    assert.equal(acquireStartupLock(lock, now), true);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("locks from before the current boot are stale even when their PID was reused", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "reviewer-boot-lock-"));
  try {
    const lock = path.join(temporary, "runtime", "launches", "feature-claude.lock");
    const boot = Date.parse("2026-11-21T00:30:00.000Z");
    const now = boot + 3_600_000;
    const owner = (createdAt) => fs.writeFileSync(path.join(lock, "owner.json"),
      `${JSON.stringify({ pid: process.pid, createdAt: new Date(createdAt).toISOString() })}\n`);
    assert.equal(acquireStartupLock(lock, now, boot), true);
    // The previous boot's owner is gone; its PID now names a live process (this test).
    owner(boot - 600_000);
    assert.equal(acquireStartupLock(lock, now, boot), true);
    // A live owner from this boot still blocks.
    assert.equal(acquireStartupLock(lock, now, boot), false);
    // Within the clock tolerance the PID check still decides.
    owner(boot - 30_000);
    assert.equal(acquireStartupLock(lock, now, boot), false);
    owner(boot - 60_000);
    assert.equal(acquireStartupLock(lock, now, boot), false);
    owner(boot - 60_001);
    assert.equal(acquireStartupLock(lock, now, boot), true);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("boot recovery falls back to directory time for missing or invalid owner timestamps", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "reviewer-legacy-lock-"));
  try {
    const boot = Date.parse("2026-11-21T00:30:00.000Z");
    const now = boot + 3_600_000;
    for (const createdAt of [undefined, "invalid"]) {
      const lock = path.join(temporary, String(createdAt));
      fs.mkdirSync(lock);
      fs.writeFileSync(path.join(lock, "owner.json"), JSON.stringify({ pid: process.pid, createdAt }));
      const beforeBoot = new Date(boot - 600_000);
      fs.utimesSync(lock, beforeBoot, beforeBoot);
      assert.equal(acquireStartupLock(lock, now, boot), true);
      assert.equal(acquireStartupLock(lock, now, boot), false);
    }
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("boot recovery preserves the incomplete-owner grace period", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "reviewer-incomplete-lock-"));
  try {
    const lock = path.join(temporary, "startup.lock");
    const now = Date.now();
    const boot = now - 3_600_000;
    fs.mkdirSync(lock);
    fs.utimesSync(lock, new Date(now), new Date(now));
    assert.equal(acquireStartupLock(lock, now + 59_000, boot), false);
    assert.equal(acquireStartupLock(lock, now + 61_000, boot), true);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("boot estimate stays stable when wall clock and uptime advance through suspension", (t) => {
  const boot = Date.parse("2026-11-21T00:30:00.000Z");
  let uptime = 3600;
  t.mock.method(os, "uptime", () => uptime);
  assert.equal(systemBootTime(boot + uptime * 1000), boot);
  uptime += 8 * 3600;
  assert.equal(systemBootTime(boot + uptime * 1000), boot);
});

test("setup bootstraps an isolated reviewer and preserves immutable project binding", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "reviewer-cli-"));
  try {
    const instance = path.join(temporary, "reviewer instance");
    const scripts = path.join(instance, "scripts");
    const commands = path.join(temporary, "commands");
    const firstProject = path.join(temporary, "first project");
    const secondProject = path.join(temporary, "second project");
    for (const directory of [scripts, commands, path.join(instance, "dist"), path.join(firstProject, ".git"), path.join(secondProject, ".git")]) {
      fs.mkdirSync(directory, { recursive: true });
    }
    fs.copyFileSync(fileURLToPath(new URL("../reviewer.mjs", import.meta.url)), path.join(scripts, "reviewer.mjs"));
    fs.mkdirSync(path.join(scripts, "powershell"), { recursive: true });
    fs.mkdirSync(path.join(scripts, "powershell", "internal"), { recursive: true });
    fs.copyFileSync(fileURLToPath(new URL("../powershell/internal/Run-External.ps1", import.meta.url)), path.join(scripts, "powershell", "internal", "Run-External.ps1"));
    fs.writeFileSync(path.join(instance, "package.json"), '{"version":"test-version"}\n');
    fs.writeFileSync(path.join(instance, "dist", "review-tools-discover.js"), "const fs=require('node:fs');const path=require('node:path');const root=JSON.parse(fs.readFileSync(path.join(__dirname,'..','bridge.local.json'),'utf8')).projectRoot;fs.writeFileSync(path.join(__dirname,'..','review-tools.detected.json'),JSON.stringify({schemaVersion:2,projectRoot:root,generatedAt:new Date().toISOString(),technologies:[],requirements:[],candidates:[],questions:[]})+'\\n');\n");

    const mockNames = ["npm", "codex", "claude"];
    if (process.platform === "win32") {
      for (const name of mockNames) fs.writeFileSync(path.join(commands, `${name}.cmd`), "@exit /b 0\r\n");
    } else {
      for (const name of mockNames) {
        const mock = path.join(commands, name);
        fs.writeFileSync(mock, "#!/bin/sh\nexit 0\n");
        fs.chmodSync(mock, 0o755);
      }
    }
    const environment = { ...process.env, PATH: `${commands}${path.delimiter}${process.env.PATH ?? ""}` };
    const cli = path.join(scripts, "reviewer.mjs");
    const setup = spawnSync(process.execPath, [cli, "setup", "--project-root", firstProject, "--project-name", "Fixture", "--skip-playwright"], {
      cwd: instance, env: environment, encoding: "utf8"
    });
    assert.equal(setup.status, 0, setup.stderr || setup.stdout);
    const local = JSON.parse(fs.readFileSync(path.join(instance, "bridge.local.json"), "utf8"));
    assert.equal(local.projectName, "Fixture");
    assert.equal(local.templateVersion, "test-version");
    assert.equal(local.playwrightEnabled, false);
    assert.deepEqual(local.additionalWorkspaceRoots, []);
    assert.equal(local.defaultMode, "manual");
    assert.equal(local.desktopNotifications, true);
    assert.equal(local.notificationProfile, "attention");
    assert.equal(local.defaultTerminal, "auto");
    const setTerminal = spawnSync(process.execPath, [cli, "terminal", "herder"], {
      cwd: instance, env: environment, encoding: "utf8"
    });
    assert.equal(setTerminal.status, 0, setTerminal.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(instance, "bridge.local.json"), "utf8")).defaultTerminal, "herdr");
    const invalidTerminal = spawnSync(process.execPath, [cli, "terminal", "unknown"], {
      cwd: instance, env: environment, encoding: "utf8"
    });
    assert.notEqual(invalidTerminal.status, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(instance, "bridge.local.json"), "utf8")).defaultTerminal, "herdr");

    const setDefault = spawnSync(process.execPath, [cli, "default-mode", "auto"], {
      cwd: instance, env: environment, encoding: "utf8"
    });
    assert.equal(setDefault.status, 0, setDefault.stderr || setDefault.stdout);
    assert.match(setDefault.stdout, /new workstreams.*auto.*unlimited.*existing workstreams are unchanged/i);
    assert.equal(JSON.parse(fs.readFileSync(path.join(instance, "bridge.local.json"), "utf8")).defaultMode, "auto");

    const configPath = path.join(instance, "bridge.local.json");
    const notifications = (...args) => {
      const result = spawnSync(process.execPath, [cli, "notifications", ...args], { cwd: instance, env: environment, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    const original = fs.readFileSync(configPath, "utf8");
    assert.match(notifications(), /attention/);
    assert.equal(fs.readFileSync(configPath, "utf8"), original);
    const reminder = (...args) => spawnSync(process.execPath, [cli, "reminders", ...args],
      { cwd: instance, env: environment, encoding: "utf8" });
    assert.match(reminder().stdout, /every 10 minutes/);
    for (const invalid of ["0", "1441", "1.5", "on"]) assert.notEqual(reminder(invalid).status, 0);
    assert.equal(fs.readFileSync(configPath, "utf8"), original);
    assert.match(reminder("1440").stdout, /every 1440 minutes/);
    assert.match(reminder("off").stdout, /reminders: off/);
    assert.match(reminder("default").stdout, /every 10 minutes/);
    assert.match(notifications("critical"), /Manual approvals/);
    assert.match(notifications("off"), /off.*critical/);
    assert.match(notifications("on"), /enabled.*critical/);
    assert.match(notifications("all"), /enabled.*all/);
    assert.equal(JSON.parse(fs.readFileSync(configPath, "utf8")).notificationProfile, "all");
    const disableNotifications = spawnSync(process.execPath, [cli, "notifications", "off"], {
      cwd: instance, env: environment, encoding: "utf8"
    });
    assert.equal(disableNotifications.status, 0, disableNotifications.stderr || disableNotifications.stdout);
    assert.match(disableNotifications.stdout, /desktop notifications.*disabled/i);
    assert.equal(JSON.parse(fs.readFileSync(path.join(instance, "bridge.local.json"), "utf8")).desktopNotifications, false);

    const disabled = fs.readFileSync(configPath, "utf8");
    const invalidNotifications = spawnSync(process.execPath, [cli, "notifications", "sometimes"], {
      cwd: instance, env: environment, encoding: "utf8"
    });
    assert.notEqual(invalidNotifications.status, 0);
    assert.match(invalidNotifications.stderr, /notifications .*attention.*off.*on/i);
    assert.equal(fs.readFileSync(configPath, "utf8"), disabled);
    assert.equal(JSON.parse(fs.readFileSync(path.join(instance, "bridge.local.json"), "utf8")).desktopNotifications, false);

    const invalidDefault = spawnSync(process.execPath, [cli, "default-mode", "once"], {
      cwd: instance, env: environment, encoding: "utf8"
    });
    assert.notEqual(invalidDefault.status, 0);
    assert.match(invalidDefault.stderr, /must be off, manual, or auto/i);
    assert.equal(JSON.parse(fs.readFileSync(path.join(instance, "bridge.local.json"), "utf8")).defaultMode, "auto");
    assert.equal(JSON.parse(fs.readFileSync(path.join(instance, "claude-bridge.settings.json"), "utf8")).hooks.Stop[0].hooks[0].command, "node");
    const generatedConfig = fs.readFileSync(path.join(instance, "config.toml"), "utf8");
    assert.match(generatedConfig, /\[permissions\.bridge-write\]/);
    assert.match(generatedConfig, /review_bridge_record_auto_decision/);
    assert.match(generatedConfig, /review_bridge_defer_checkpoint/);
    assert.match(generatedConfig, /\[mcp_servers\.review_tools\]/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(instance, "review-tools.detected.json"), "utf8")).projectRoot, fs.realpathSync(firstProject));

    const call = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: instance, env: environment, encoding: "utf8" });
    const added = call("folders", "add", secondProject, firstProject, secondProject);
    assert.equal(added.status, 0, added.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(instance, "bridge.local.json"), "utf8")).additionalWorkspaceRoots, [fs.realpathSync(secondProject)]);
    assert.match(call("folders", "list").stdout, /Related:/);
    assert.match(call("permissions").stdout, /0 approved tools/);
    assert.equal(call("folders", "add", path.join(temporary, "missing")).status, 1);
    if (process.platform !== "win32") {
      const alias = path.join(temporary, "second project alias");
      fs.symlinkSync(secondProject, alias, "dir");
      assert.equal(call("folders", "remove", alias).status, 0);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(instance, "bridge.local.json"), "utf8")).additionalWorkspaceRoots, []);
      assert.equal(call("folders", "add", secondProject).status, 0);
    }
    assert.equal(call("folders", "remove", secondProject).status, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(instance, "bridge.local.json"), "utf8")).additionalWorkspaceRoots, []);

    const rebound = spawnSync(process.execPath, [cli, "setup", "--project-root", secondProject, "--skip-playwright"], {
      cwd: instance, env: environment, encoding: "utf8"
    });
    assert.notEqual(rebound.status, 0);
    assert.match(rebound.stderr, /already bound/);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("update fast-forwards an instance and reruns the updated setup", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "reviewer-update-"));
  const git = (args, cwd) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout.trim();
  };
  try {
    const origin = path.join(temporary, "origin.git");
    const seed = path.join(temporary, "seed");
    const instance = path.join(temporary, "reviewer");
    const project = path.join(temporary, "application");
    const commands = path.join(temporary, "commands");
    fs.mkdirSync(seed, { recursive: true });
    fs.mkdirSync(path.join(project, ".git"), { recursive: true });
    fs.mkdirSync(commands, { recursive: true });
    git(["init", "--bare", origin], temporary);
    git(["init", "-b", "main"], seed);
    git(["config", "user.email", "tests@example.invalid"], seed);
    git(["config", "user.name", "Reviewer Tests"], seed);
    fs.mkdirSync(path.join(seed, "scripts"), { recursive: true });
    fs.copyFileSync(fileURLToPath(new URL("../reviewer.mjs", import.meta.url)), path.join(seed, "scripts", "reviewer.mjs"));
    fs.mkdirSync(path.join(seed, "scripts", "powershell", "internal"), { recursive: true });
    fs.copyFileSync(fileURLToPath(new URL("../powershell/internal/Run-External.ps1", import.meta.url)), path.join(seed, "scripts", "powershell", "internal", "Run-External.ps1"));
    fs.writeFileSync(path.join(seed, ".gitignore"), "/bridge.local.json\n/claude-bridge.settings.json\n/config.toml\n/runtime/\n");
    fs.writeFileSync(path.join(seed, "package.json"), '{"version":"0.2.1"}\n');
    git(["add", ".gitignore", "package.json", "scripts/reviewer.mjs", "scripts/powershell/internal/Run-External.ps1"], seed);
    git(["commit", "-m", "version 0.2.1"], seed);
    git(["remote", "add", "origin", origin], seed);
    git(["push", "-u", "origin", "main"], seed);
    git(["symbolic-ref", "HEAD", "refs/heads/main"], origin);
    git(["clone", origin, instance], temporary);
    fs.mkdirSync(path.join(instance, "dist"), { recursive: true });
    fs.writeFileSync(path.join(instance, "dist", "review-tools-discover.js"), "const fs=require('node:fs');const path=require('node:path');const root=JSON.parse(fs.readFileSync(path.join(__dirname,'..','bridge.local.json'),'utf8')).projectRoot;fs.writeFileSync(path.join(__dirname,'..','review-tools.detected.json'),JSON.stringify({schemaVersion:2,projectRoot:root,generatedAt:new Date().toISOString(),technologies:[],requirements:[],candidates:[],questions:[]})+'\\n');\n");

    fs.writeFileSync(path.join(seed, "package.json"), '{"version":"0.3.0"}\n');
    git(["add", "package.json"], seed);
    git(["commit", "-m", "version 0.3.0"], seed);
    git(["push"], seed);

    fs.writeFileSync(path.join(instance, "bridge.local.json"), `${JSON.stringify({
      instanceId: "fixture", projectName: "Fixture", projectRoot: project,
      additionalWorkspaceRoots: [path.join(temporary, "related project")],
      defaultMode: "auto", templateVersion: "0.2.1", playwrightEnabled: false,
      desktopNotifications: false,
      notificationProfile: "critical",
      reminderMinutes: 21,
      defaultTerminal: "herdr",
      configuredAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString()
    }, null, 2)}\n`);
    const mockNames = ["npm", "codex", "claude"];
    if (process.platform === "win32") {
      for (const name of mockNames) fs.writeFileSync(path.join(commands, `${name}.cmd`), "@exit /b 0\r\n");
    } else {
      for (const name of mockNames) {
        const mock = path.join(commands, name);
        fs.writeFileSync(mock, "#!/bin/sh\nexit 0\n");
        fs.chmodSync(mock, 0o755);
      }
    }
    const environment = { ...process.env, PATH: `${commands}${path.delimiter}${process.env.PATH ?? ""}` };
    const cli = path.join(instance, "scripts", "reviewer.mjs");
    const updated = spawnSync(process.execPath, [cli, "update"], { cwd: instance, env: environment, encoding: "utf8" });
    assert.equal(updated.status, 0, updated.stderr || updated.stdout);
    assert.match(updated.stdout, /Bridge package version: 0\.2\.1 -> 0\.3\.0/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(instance, "package.json"), "utf8")).version, "0.3.0");
    assert.equal(JSON.parse(fs.readFileSync(path.join(instance, "bridge.local.json"), "utf8")).templateVersion, "0.3.0");
    assert.equal(JSON.parse(fs.readFileSync(path.join(instance, "bridge.local.json"), "utf8")).defaultMode, "auto");
    assert.equal(JSON.parse(fs.readFileSync(path.join(instance, "bridge.local.json"), "utf8")).desktopNotifications, false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(instance, "bridge.local.json"), "utf8")).defaultTerminal, "herdr");
    assert.equal(JSON.parse(fs.readFileSync(path.join(instance, "bridge.local.json"), "utf8")).notificationProfile, "critical");
    assert.equal(JSON.parse(fs.readFileSync(path.join(instance, "bridge.local.json"), "utf8")).reminderMinutes, 21);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(instance, "bridge.local.json"), "utf8")).additionalWorkspaceRoots,
      [path.join(temporary, "related project")]
    );
    const generatedConfig = fs.readFileSync(path.join(instance, "config.toml"), "utf8");
    assert.equal(generatedConfig.match(/\[permissions\.bridge-(?:review|write)\.workspace_roots\]/g)?.length, 2);
    assert.equal(generatedConfig.split(`${JSON.stringify(path.join(temporary, "related project"))} = true`).length - 1, 2);

    fs.writeFileSync(path.join(instance, "package.json"), '{"version":"locally-modified"}\n');
    const dirty = spawnSync(process.execPath, [cli, "update"], { cwd: instance, env: environment, encoding: "utf8" });
    assert.notEqual(dirty.status, 0);
    assert.match(dirty.stderr, /Tracked reviewer files have local changes/);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("each listed command has validated help and an example", () => {
  for (const [, name] of usage().matchAll(/^  ([a-z-]+) /gm)) {
    assert.ok(usage(name).includes("Example: reviewer " + name));
  }
  assert.match(usage("watch"), /needs_user/);
  assert.throws(() => usage("unknown"), /reviewer --help/);
  assert.deepEqual(parseArguments(["--", "--help"]).passthrough, ["--help"]);
});

test("command help runs before command side effects", () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../reviewer.mjs", import.meta.url)), "start-pair", "--help"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--browser-host/);
});

test("pair picker navigates, cancels and restores terminal state", async () => {
  const pairs = ["alpha", "beta"].map(feature => ({ feature, mode: "manual", activity: "active", status: "idle" }));
  await assert.rejects(pickFeature([]), /No stored pairs/);
  for (const [sequence, expected] of [["\x1b[B\r", "beta"], ["\x1b[A\r", "beta"], ["\r", "alpha"], ["\x03", undefined], ["\x1b", undefined]]) {
    const input = new PassThrough();
    input.setRawMode = raw => { input.isRaw = raw; };
    const output = new PassThrough();
    const result = pickFeature(pairs, input, output);
    assert.equal(input.isRaw, true);
    input.write(sequence);
    assert.equal(await result, expected);
    assert.equal(input.isRaw, false);
    assert.equal(input.isPaused(), true);
    assert.equal(input.listenerCount("keypress"), 0);
    output.end();
    assert.match(await text(output), /alpha  manual\/active  idle/);
  }
});

test("JSON and redirected commands never prompt for a pair", async () => {
  await assert.rejects(main(["watch", "--json"]), /--feature is required/);
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../reviewer.mjs", import.meta.url)), "report"],
    { encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--feature is required/);
  assert.equal(result.stdout, "");
});
