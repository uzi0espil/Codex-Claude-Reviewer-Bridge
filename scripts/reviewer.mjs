#!/usr/bin/env node

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { on } from "node:events";
import { emitKeypressEvents, moveCursor, clearScreenDown, cursorTo } from "node:readline";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";

export const reviewerRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const runtimeDirectory = path.join(reviewerRoot, "runtime");
export const endpointPath = path.join(runtimeDirectory, "endpoint.json");
export const localConfigPath = path.join(reviewerRoot, "bridge.local.json");
export const localPolicyPath = path.join(reviewerRoot, "review-policy.local.md");
const startupLockPath = path.join(runtimeDirectory, "startup.lock");

const optionNames = new Set([
  "project-root", "project-name", "destination", "template-repository", "feature",
  "profile", "prompt", "session", "ref", "terminal", "worktree", "until", "interim", "delivery",
  "mode", "ttl", "lease-id", "holder", "idle-minutes", "interim-stall-skips", "interim-stall-minutes",
  "browser-host", "browser-spki"
]);
const booleanNames = new Set(["skip-playwright", "device-auth", "resume", "last", "full", "with-worktree", "wt", "json", "auto-delivery", "wait", "clear-browser-options"]);
const browserFlags = ["browser-host", "browser-spki", "clear-browser-options"];

export function parseArguments(values) {
  const options = {};
  const positionals = [];
  let passthrough = [];
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (value === "--") {
      passthrough = values.slice(index + 1);
      break;
    }
    if (!value.startsWith("--")) {
      positionals.push(value);
      continue;
    }
    const name = value.slice(2);
    if (booleanNames.has(name)) {
      options[name] = true;
      continue;
    }
    if (!optionNames.has(name)) throw new Error(`Unknown option: ${value}`);
    if (index + 1 >= values.length) throw new Error(`${value} requires a value.`);
    options[name] = values[index += 1];
  }
  return { options, positionals, passthrough };
}

const allowed = {
  create: ["project-root", "project-name", "destination", "template-repository", "skip-playwright", "device-auth", "terminal"],
  setup: ["project-root", "project-name", "skip-playwright", "terminal"],
  login: ["device-auth"],
  policy: ["project-root"],
  tools: ["project-root"],
  folders: [], permissions: [],
  "default-mode": [],
  notifications: [],
  reminders: [],
  terminal: [],
  "start-pair": ["feature", "profile", "project-root", "terminal", "worktree", "with-worktree", "wt", "auto-delivery", ...browserFlags],
  "start-coder": ["feature", "project-root", "worktree", "auto-delivery"],
  "start-reviewer": ["prompt", "feature", "profile", "resume", "last", "session", "project-root", "worktree", ...browserFlags],
  ensure: [], dashboard: [], pairs: ["json"], doctor: ["feature", "json"], stop: [], update: ["ref"], report: ["feature", "full", "json"],
  watch: ["feature", "json", "until"],
  "review-options": ["feature", "interim", "delivery", "idle-minutes", "interim-stall-skips", "interim-stall-minutes"],
  lock: ["feature", "holder", "mode", "ttl", "lease-id", "wait", "json"]
};

export function validateCommandArguments(command, options, passthrough) {
  if (!Object.hasOwn(allowed, command)) throw new Error(`Unknown command: ${command}. Run reviewer --help for commands.`);
  for (const name of Object.keys(options)) {
    if (!allowed[command].includes(name)) throw new Error(`--${name} is not valid for ${command}.`);
  }
  if (passthrough.length && !["policy", "tools", "start-pair", "start-coder", "start-reviewer", "lock"].includes(command)) {
    throw new Error(`${command} does not accept trailing tool arguments.`);
  }
}

function requireOption(options, name) {
  const value = options[name];
  if (!value) throw new Error(`--${name} is required.`);
  return String(value);
}

function canonical(value, mustExist = true) {
  const absolute = path.resolve(String(value));
  return mustExist ? fs.realpathSync(absolute) : absolute;
}

function canonicalForCreation(value) {
  const missing = [];
  let existing = path.resolve(String(value));
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    missing.unshift(path.basename(existing));
    existing = parent;
  }
  return path.join(fs.realpathSync(existing), ...missing);
}

function samePath(left, right) {
  const a = canonical(left).replace(/[\\/]+$/, "");
  const b = canonical(right).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isSameOrDescendant(candidate, parent) {
  const child = canonical(candidate, false);
  const root = canonical(parent);
  const relative = path.relative(root, child);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function tomlLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function tomlKey(value) {
  return JSON.stringify(String(value));
}

export function shellQuote(value) {
  const text = String(value);
  return `'${text.replaceAll("'", `'\"'\"'`)}'`;
}

export function powershellQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function commandCandidates(command) {
  if (path.isAbsolute(command) || command.includes(path.sep)) return [command];
  const directories = String(process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const extensions = process.platform === "win32"
    ? String(process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";")
    : [""];
  const hasExtension = Boolean(path.extname(command));
  return directories.flatMap((directory) => (hasExtension ? [path.join(directory, command)] : extensions.map((extension) => path.join(directory, command + extension))));
}

export function resolveCommand(command) {
  for (const candidate of commandCandidates(command)) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* continue */ }
  }
  return undefined;
}

function externalInvocation(command, args, environment = process.env) {
  const executable = resolveCommand(command);
  if (!executable) throw new Error(`Required command '${command}' was not found on PATH.`);
  if (process.platform !== "win32" || !/\.(?:cmd|bat)$/i.test(executable)) {
    return { command: executable, args, env: environment };
  }
  const runner = path.join(reviewerRoot, "scripts", "powershell", "internal", "Run-External.ps1");
  return {
    command: resolveCommand("powershell.exe") ?? "powershell.exe",
    args: ["-NoProfile", "-File", runner],
    env: { ...environment, REVIEWER_EXTERNAL_COMMAND: executable, REVIEWER_EXTERNAL_ARGUMENTS: JSON.stringify(args) }
  };
}

function run(command, args = [], settings = {}) {
  const invocation = externalInvocation(command, args, settings.env ?? process.env);
  const result = spawnSync(invocation.command, invocation.args, {
    cwd: settings.cwd,
    env: invocation.env,
    stdio: settings.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    encoding: settings.capture ? "utf8" : undefined,
    windowsHide: settings.windowsHide ?? false
  });
  if (result.error) throw result.error;
  if (settings.capture) {
    if (result.status !== 0 && !settings.allowFailure) {
      throw new Error(`${command} ${args.join(" ")} failed: ${(result.stderr || result.stdout || "").trim()}`);
    }
    return { status: result.status ?? 1, stdout: String(result.stdout ?? "").trim(), stderr: String(result.stderr ?? "").trim() };
  }
  if (result.status !== 0 && !settings.allowFailure) throw new Error(`${command} exited with code ${result.status}.`);
  return { status: result.status ?? 1 };
}

function loadConfig() {
  if (!fs.existsSync(localConfigPath)) throw new Error(`Bridge configuration is missing. Run '${platformExample("setup")}' first.`);
  return readJson(localConfigPath);
}

function resolveProjectRoot(requested) {
  const config = loadConfig();
  const bound = canonical(config.projectRoot);
  if (requested && !samePath(bound, requested)) {
    throw new Error(`This reviewer instance is permanently bound to '${bound}', not '${canonical(requested)}'. Create a separate reviewer instance for the other repository.`);
  }
  return bound;
}

function assertGitRepository(projectRoot) {
  if (!fs.existsSync(path.join(projectRoot, ".git"))) throw new Error(`ProjectRoot is not a Git repository: ${projectRoot}`);
}

function platformExample(command) {
  if (process.platform !== "win32") return `./scripts/shell/reviewer.sh ${command}`;
  return `.\\scripts\\powershell\\reviewer.ps1 ${command}`;
}

async function endpointHealth(timeout = 2000) {
  try {
    const endpoint = readJson(endpointPath);
    return await brokerIsHealthy(endpoint, timeout) ? endpoint : undefined;
  } catch {
    return undefined;
  }
}

async function brokerIsHealthy(endpoint, timeout) {
  const response = await fetch(`${endpoint.url}/health`, {
    redirect: "error", signal: AbortSignal.timeout(timeout)
  });
  return response.ok && (await response.json())?.ok === true;
}

async function bridgeRequest(route, body = {}, signal) {
  return bridgeRequestAt(readJson(endpointPath), route, body, signal);
}

async function bridgeRequestAt(endpoint, route, body, signal) {
  const response = await fetch(`${endpoint.url}${route}`, {
    method: "POST",
    headers: { authorization: `Bearer ${endpoint.token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
    signal
  });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error ?? `Bridge returned HTTP ${response.status}.`);
    error.status = response.status;
    throw error;
  }
  return result;
}

function diagnosticPathExists(file, directory = false) {
  try {
    const stat = fs.statSync(file);
    return directory ? stat.isDirectory() : stat.isFile();
  } catch {
    return false;
  }
}

export function pairSummary(pair) {
  const { feature, mode, activity, status, reviewerConnected, projectRoot } = pair;
  return { feature, mode, activity, status, reviewerConnected, projectRoot,
    pendingCheckpoint: pair.pending?.id ?? null,
    feedbackQueued: Boolean(pair.queuedClaudeContext || pair.explicitClaudeMessage) };
}

function validBrokerEndpoint(endpoint) {
  const url = new URL(endpoint?.url);
  // The local broker binds to IPv4 loopback. Never send its token elsewhere.
  return url.origin === endpoint.url && url.protocol === "http:" && url.hostname === "127.0.0.1" &&
    Boolean(url.port) && typeof endpoint.token === "string" && Boolean(endpoint.token.trim());
}

async function dashboardRequest(route, body, signal) {
  const endpoint = readJson(endpointPath);
  if (!validBrokerEndpoint(endpoint)) throw new Error("Invalid endpoint metadata.");
  return bridgeRequestAt(endpoint, route, body, AbortSignal.any([signal, AbortSignal.timeout(2500)]));
}

export async function doctor({ feature, json } = {}, {
  root = reviewerRoot, findCommand = resolveCommand, write = console.log
} = {}) {
  if (feature !== undefined && !feature.trim()) throw new Error("--feature requires a name.");
  const setupHint = `Run ${platformExample('setup --project-root "<project-directory>"')}.`;
  const startHint = `Run 'just server' or '${platformExample("ensure")}'.`;
  const checks = [];
  let summary;
  const check = (label, ok, detail, hint) => {
    checks.push({ label, status: ok ? "OK" : "FAIL", detail, hint: ok ? undefined : hint });
  };
  const warn = (label, hint) => checks.push({ label, status: "WARN", hint });

  for (const command of ["git", "node", "npm", "claude", "codex"]) {
    const found = Boolean(findCommand(command));
    const supported = command !== "node" || Number(process.versions.node.split(".")[0]) >= 22;
    check(command, found && supported,
      !found ? "missing from PATH" : supported ? undefined : "requires Node.js 22 or newer",
      command === "node" ? "Install Node.js 22 or newer and put it on PATH." : `Install ${command} or add it to PATH.`);
  }

  let projectRoot;
  let configProblem;
  try {
    projectRoot = readJson(path.join(root, "bridge.local.json"))?.projectRoot;
    if (typeof projectRoot !== "string" || !path.isAbsolute(projectRoot)) configProblem = "invalid project binding";
  } catch (error) {
    configProblem = error.code === "ENOENT" ? "missing" : "unreadable or invalid";
  }
  check("Reviewer configuration", !configProblem, configProblem, setupHint);
  if (!configProblem) {
    const projectExists = diagnosticPathExists(projectRoot, true);
    check("Bound project directory", projectExists, projectExists ? projectRoot : "missing or inaccessible",
      "Restore access to the project directory configured in bridge.local.json.");
  } else {
    checks.push({ label: "Bound project directory", status: "SKIP", detail: "requires reviewer configuration" });
  }
  check("Broker build", diagnosticPathExists(path.join(root, "dist", "broker.js")), undefined, setupHint);
  check("Claude hook settings", diagnosticPathExists(path.join(root, "claude-bridge.settings.json")), undefined, setupHint);

  let endpoint;
  if (!diagnosticPathExists(path.join(root, "review-policy.local.md"))) {
    warn("No local policy", "Use $bridge-init-policy to customize reviews.");
  }
  if (!diagnosticPathExists(path.join(root, "review-tools.local.json"))) {
    warn("No local tools manifest", "Use $bridge-init-tools to review optional validation tools.");
  }
  try {
    if (fs.statSync(path.join(root, "src", "broker.ts")).mtimeMs > fs.statSync(path.join(root, "dist", "broker.js")).mtimeMs) {
      warn("Broker source newer than build", "Run npm run build before the next broker start.");
    }
  } catch { /* Missing build is reported above. Source is optional. */ }
  let brokerProblem;
  try {
    endpoint = readJson(path.join(root, "runtime", "endpoint.json"));
    if (!validBrokerEndpoint(endpoint)) brokerProblem = "invalid endpoint metadata";
  } catch (error) {
    brokerProblem = error.code === "ENOENT" ? "endpoint file missing" : "unreadable or invalid endpoint metadata";
  }
  if (!brokerProblem && !await brokerIsHealthy(endpoint, 2000).catch(() => false)) {
    brokerProblem = "health check failed";
  }
  check("Broker", !brokerProblem, brokerProblem,
    `${startHint} If startup fails, check runtime/bridge.log.`);

  if (feature !== undefined && brokerProblem) {
    checks.push({ label: "Pair status", status: "SKIP", detail: "requires a reachable broker" });
  } else if (feature !== undefined) {
    try {
      const pair = await bridgeRequestAt(endpoint, "/status", { feature }, AbortSignal.timeout(2000));
      if (typeof pair?.reviewerConnected !== "boolean" || typeof pair.mode !== "string" || typeof pair.status !== "string") {
        throw new Error("Invalid pair status");
      }
      check("Pair status", true);
      summary = pairSummary({ ...pair, feature });
      if (!pair.reviewerConnected) warn("Reviewer disconnected", "Reconnect the paired Codex reviewer.");
      if (pair.activity === "standby") warn("Standby", "Use $bridge-resume when ready.");
      if (pair.status === "waiting-user" && pair.pending) {
        warn("Awaiting approval", "Inspect the review in Codex before choosing $bridge-publish or $bridge-cancel.");
      }
      if (summary.feedbackQueued) warn("Feedback queued", "Check $bridge-status for delivery details.");
    } catch (error) {
      if (error.status === 404) {
        check("Pair status", false, "unknown feature", `Run 'just pairs' or '${platformExample("pairs")}' to list feature names.`);
      } else {
        check("Pair status", false, "status request failed", "Retry doctor and check runtime/bridge.log if the problem persists.");
      }
    }
  }
  const failures = checks.filter(item => item.status === "FAIL");
  const healthy = !failures.length;
  if (json) {
    write(JSON.stringify({ healthy, checks, pair: summary }));
  } else {
    for (const { status, label, detail, hint } of checks) {
      write(`[${status}] ${label}${detail ? " (" + detail + ")" : ""}${status === "WARN" ? " - " + hint : ""}`);
    }
    if (summary) {
      write(`  Mode: ${summary.mode}${summary.activity ? " (" + summary.activity + ")" : ""} | Status: ${summary.status}`);
      write("  Reviewer: " + (summary.reviewerConnected ? "connected" : "disconnected"));
      write("  Pending checkpoint: " + (summary.pendingCheckpoint ?? "none"));
      write("  Queued feedback: " + (summary.feedbackQueued ? "yes" : "no"));
    }
    for (const hint of new Set(failures.map(item => item.hint))) write("Next step: " + hint);
  }
  return healthy;
}

export async function readSessionReport(feature, full = false, request = bridgeRequest) {
  const result = await request("/report", { feature, full });
  if (typeof result.report !== "string") throw new Error("Bridge returned an invalid session report.");
  return result.report;
}

async function report(options) {
  if (!await endpointHealth()) {
    throw new Error("The review bridge is not running; session reports are available only while the server is running.");
  }
  const feature = requireOption(options, "feature");
  const full = options.full === true;
  if (options.json) {
    const result = await bridgeRequest("/report", { feature, full, json: true });
    if (!Array.isArray(result.checkpoints)) throw new Error("Restart the updated broker for JSON reports.");
    return console.log(JSON.stringify(result));
  }
  process.stdout.write(await readSessionReport(feature, full));
}

const watchStates = [
  "broker-restarted", "checkpoint-created", "checkpoint-superseded", "interim-skipped", "interim-stalled", "pair-idle",
  "review-started", "review-finished", "paused", "published", "cancelled",
  "feedback-queued", "feedback-dispatch-claimed", "feedback-delivered", "standby-entered", "standby-left", "standby-retry-scheduled",
  "lease-granted", "lease-armed", "lease-released", "lease-expired", "lease-owner-exited", "lease-restored", "lease-draining"
];
const watchMatches = [...watchStates, "pass", "needs_user"];

function formatIdleWait(wait) {
  if (!wait?.reportedAt) return;
  const reason = wait.reason === "interim-skipped" ? "interim reviews skipped" : "awaiting Claude handoff";
  return `no progress since ${wait.since} (${reason})`;
}

function formatInterimSkips(streak, stalled = Boolean(streak?.stalledAt)) {
  if (!streak) return;
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(streak.since)) / 1_000));
  const elapsed = seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m`
    : `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
  return `${streak.count} interim ${streak.count === 1 ? "skip" : "skips"}, ${elapsed}${stalled ? ", stalled" : ""}`;
}

export async function watch(options, request = bridgeRequest, write = (line) => console.log(line)) {
  const feature = requireOption(options, "feature");
  const until = new Set(options.until?.split(",").map((match) => match.trim()));
  for (const match of until) {
    if (!watchMatches.includes(match)) throw new Error(`Unknown watch match: ${match}. Use: ${watchMatches.join(", ")}.`);
  }
  let after;
  let hasConnected = false;
  for (;;) {
    let result;
    try {
      result = await request("/watch", { feature, after }, AbortSignal.timeout(20_000));
    } catch (error) {
      // The watch endpoint returns 409 when its retained history cannot satisfy the cursor.
      if (after !== undefined && error.status === 409) {
        write(options.json ? JSON.stringify({ type: "history-gap", feature, previousCursor: after })
          : `${feature} history gap: cursor ${after} is outside the retained history. Fetching a fresh snapshot.`);
        after = undefined;
        continue;
      }
      const reconnect = error instanceof TypeError || error.name === "TimeoutError"
        || error.code === "ENOENT" || error.status === 401;
      if (!hasConnected || !reconnect) throw error;
      await delay(500);
      continue;
    }
    hasConnected = true;
    if (result.snapshot) {
      const { mode, activity, status, checkpointId, standbyReason, nextRetryAt, feedbackQueued, idleWait, autoOutcome, interimSkips } = result.snapshot;
      write(options.json ? JSON.stringify({ ...result.snapshot, type: "snapshot", cursor: result.cursor })
        : [feature, "snapshot", mode, activity, status, checkpointId, standbyReason, nextRetryAt,
           feedbackQueued ? "feedback queued" : undefined,
           formatInterimSkips(interimSkips) ?? formatIdleWait(idleWait),
           ...((result.snapshot.leases ?? []).map(formatLease))].filter(Boolean).join(" "));
      if ((idleWait?.reportedAt && until.has("pair-idle")) ||
          (interimSkips?.stalledAt && until.has("interim-stalled")) || until.has(autoOutcome)) return;
    }
    for (const event of result.events ?? []) {
      write(options.json ? JSON.stringify(event) : [
        event.at, event.feature, event.type, event.checkpointId, event.messageId,
        event.decision, event.outcome, event.reason, event.delivery, event.nextRetryAt, event.idleSince,
        formatInterimSkips(event.interimSkips, event.type === "interim-stalled"),
        event.interimSkips?.tasks.map((task) => JSON.stringify(task)).join(", "),
        event.lease ? formatLease(event.lease) : undefined
      ].filter(Boolean).join(" "));
      if (until.has(event.type)) return;
      if (event.type === "review-finished" &&
          ((event.outcome === "passed" && event.decision === "pass" && until.has("pass")) ||
           (event.outcome === "waiting-user" && event.decision === "needs_user" && until.has("needs_user")))) return;
    }
    after = result.cursor;
  }
}

async function reviewOptions(options) {
  const feature = requireOption(options, "feature");
  const { interim, delivery } = options;
  const limits = Object.fromEntries([
    ["idle-minutes", "idleMinutes", 1440],
    ["interim-stall-skips", "interimStallSkips", 100],
    ["interim-stall-minutes", "interimStallMinutes", 1440]
  ].filter(([flag]) => options[flag] !== undefined).map(([flag, field, maximum]) => {
    const raw = options[flag];
    if (!/^\d+$/.test(raw) || Number(raw) > maximum) {
      throw new Error(`--${flag} expects an integer from 0 to ${maximum}.`);
    }
    return [field, Number(raw)];
  }));
  if (interim === undefined && delivery === undefined && !Object.keys(limits).length) {
    throw new Error("Specify --interim, --delivery, --idle-minutes, --interim-stall-skips, or --interim-stall-minutes.");
  }
  if (interim !== undefined && interim !== "skip" && interim !== "review") throw new Error("--interim expects skip or review.");
  if (delivery !== undefined && delivery !== "next-prompt") throw new Error("--delivery expects next-prompt.");
  const pair = await bridgeRequest("/pair/review-options", { feature, delivery, ...limits,
    skipInterimReviews: interim === undefined ? undefined : interim === "skip" });
  if (interim !== undefined) {
    console.log(`${pair.displayName}: interim Stops will ${pair.skipInterimReviews ? "skip review in auto mode" : "use the default review workflow"}.`);
  }
  if (delivery !== undefined) console.log(`${pair.displayName}: queued feedback will use the next-prompt path.`);
  if (limits.idleMinutes !== undefined) console.log(`${pair.displayName}: idle alerts ${pair.idleMinutes === 0 ? "disabled" : `after ${pair.idleMinutes} minutes`}.`);
  if (limits.interimStallSkips !== undefined || limits.interimStallMinutes !== undefined) {
    console.log(`${pair.displayName}: interim stall thresholds ${pair.interimStallSkips ?? 3} skips and ${pair.interimStallMinutes ?? 10} minutes (0 disables that threshold).`);
  }
}

/** Estimated wall-clock boot time; wall-clock adjustments also shift this estimate. */
export function systemBootTime(now = Date.now()) {
  return now - os.uptime() * 1000;
}

// Tolerates small clock corrections and uptime rounding, not arbitrary wall-clock changes.
const bootClockToleranceMs = 60_000;

export function acquireStartupLock(lockPath = startupLockPath, now = Date.now(), bootTime = systemBootTime(now), generation) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  try {
    fs.mkdirSync(lockPath);
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    const modified = fs.statSync(lockPath).mtimeMs;
    const age = now - modified;
    let createdAt = modified;
    let ownerAlive = false;
    let ownerKnown = false;
    try {
      const owner = readJson(path.join(lockPath, "owner.json"));
      const recorded = Date.parse(owner.createdAt);
      if (Number.isFinite(recorded)) createdAt = recorded;
      ownerKnown = Number.isInteger(owner.pid);
      if (ownerKnown) {
        process.kill(Number(owner.pid), 0);
        ownerAlive = true;
      }
    } catch (ownerError) {
      if (ownerError?.code === "EPERM") ownerAlive = true;
    }
    // No owner survives a reboot, but its PID can be reused by an unrelated process afterwards.
    // A lock from an earlier boot is stale whatever its PID now names.
    const fromEarlierBoot = createdAt < bootTime - bootClockToleranceMs;
    if (!fromEarlierBoot && (ownerAlive || (!ownerKnown && age < 60_000))) return false;
    fs.rmSync(lockPath, { recursive: true, force: true });
    try {
      fs.mkdirSync(lockPath);
    } catch (retryError) {
      if (retryError?.code === "EEXIST") return false;
      throw retryError;
    }
  }
  writeJson(path.join(lockPath, "owner.json"), { pid: process.pid, createdAt: new Date(now).toISOString(), generation });
  return true;
}

export function needsHerdrServer(terminal, environment = process.env) {
  return terminal === "herdr" || environment.REVIEW_BRIDGE_TERMINAL === "herdr" || Boolean(environment.HC_TERMINAL_ID);
}

function herdrAppExecutable(executable) {
  return resolveCommand("herdr-app")
    ?? (executable && resolveCommand(path.join(path.dirname(executable), process.platform === "win32" ? "herdr-app.exe" : "herdr-app")))
    ?? (process.platform === "win32" && executable ? resolveCommand(path.join(path.dirname(executable), "..", "herdr-app", "herdr-app.exe")) : undefined);
}

async function ensureBridge(terminal) {
  const healthy = await endpointHealth();
  if (healthy) return healthy;
  const deadline = Date.now() + 30_000;
  let acquired = acquireStartupLock();
  while (!acquired && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    const endpoint = await endpointHealth(500);
    if (endpoint) return endpoint;
    acquired = acquireStartupLock();
  }
  if (!acquired) throw new Error("Timed out waiting for another bridge startup to finish.");
  try {
    const secondCheck = await endpointHealth();
    if (secondCheck) return secondCheck;
    const broker = path.join(reviewerRoot, "dist", "broker.js");
    if (!fs.existsSync(broker)) throw new Error(`Bridge has not been built. Run '${platformExample("setup")}' first.`);
    let herdrRecovery;
    if (needsHerdrServer(terminal ?? loadConfig().defaultTerminal)) {
      const { herdrServerRecovery, launchHerdrServer } = await import("./herdr.mjs");
      const executable = resolveCommand("hc");
      const address = await launchHerdrServer({
        executable, appExecutable: herdrAppExecutable(executable), root: reviewerRoot,
        instanceId: loadConfig().instanceId,
        run: (command, args) => run(command, args, { cwd: reviewerRoot, capture: true, windowsHide: true })
      });
      herdrRecovery = herdrServerRecovery(address);
    } else {
      fs.rmSync(endpointPath, { force: true });
      const child = spawn(process.execPath, [broker], {
        cwd: reviewerRoot, detached: true, windowsHide: true, stdio: "ignore", env: process.env
      });
      child.unref();
    }
    const startupDeadline = Date.now() + 20_000;
    while (Date.now() < startupDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      const endpoint = await endpointHealth(500);
      if (endpoint) return endpoint;
    }
    const logPath = path.join(runtimeDirectory, "bridge.log");
    const detail = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8").split(/\r?\n/).slice(-20).join("\n") : "No bridge log was produced.";
    throw new Error(`The review bridge did not start.${herdrRecovery ? ` ${herdrRecovery}` : ""}\n${detail}`);
  } finally {
    fs.rmSync(startupLockPath, { recursive: true, force: true });
  }
}

function sessionLockPath(feature, role, directory = runtimeDirectory) {
  const key = String(feature).trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!key) throw new Error("Feature name must contain at least one letter or number.");
  if (!["claude", "codex"].includes(role)) throw new Error("Unknown pair participant.");
  const identity = createHash("sha256").update(key).digest("hex");
  return path.resolve(directory, "launches", `${identity}-${role}.lock`);
}

export function acquireSessionLock(feature, role, directory = runtimeDirectory, generation = randomUUID()) {
  const lockPath = sessionLockPath(feature, role, directory);
  const now = Date.now();
  if (!acquireStartupLock(lockPath, now, systemBootTime(now), generation)) throw new Error(`The ${role} session for '${feature}' is already running or starting. Close it before relaunching the same pair.`);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    process.off("exit", release);
    // Never remove a replacement owner's lock.
    try {
      if (readJson(path.join(lockPath, "owner.json")).generation === generation) fs.rmSync(lockPath, { recursive: true, force: true });
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  };
  process.once("exit", release);
  return release;
}

async function withSessionLock(feature, role, start) {
  const generation = randomUUID();
  const release = acquireSessionLock(feature, role, runtimeDirectory, generation);
  try { return await start(generation); } finally { release(); }
}

const selectable = new Set(["report", "watch", "review-options"]);

export async function pickFeature(pairs, input = process.stdin, output = process.stderr) {
  if (!pairs.length) throw new Error("No stored pairs. Start one with just pair <feature>.");
  const pageSize = Math.max(1, Math.min(10, (output.rows || 24) - 3));
  let selected = 0;
  let drawn = 0;
  function clear() {
    cursorTo(output, 0);
    if (drawn) moveCursor(output, 0, -drawn);
    clearScreenDown(output);
    drawn = 0;
  }
  function draw() {
    clear();
    const first = Math.floor(selected / pageSize) * pageSize;
    for (let i = first; i < Math.min(first + pageSize, pairs.length); i++) {
      const { feature, mode, activity, status } = pairs[i];
      const row = (i === selected ? "> " : "  ") + feature + "  " + mode + "/" + activity + "  " + status;
      output.write(row.replace(/[\x00-\x1f\x7f-\x9f]/g, "?").slice(0, Math.max(1, (output.columns || 80) - 1)) + "\n");
      drawn++;
    }
  }

  const raw = input.isRaw;
  const flowing = input.readableFlowing;
  try {
    output.write("Select a workstream (Up/Down, Enter, Esc to cancel)\n");
    emitKeypressEvents(input);
    input.setRawMode(true);
    draw();
    const keys = on(input, "keypress", { close: ["end", "close"] });
    input.resume();
    for await (const [, key] of keys) {
      if (key?.name === "escape" || (key?.ctrl && key.name === "c")) return;
      if (key?.name === "return" || key?.name === "enter") return pairs[selected].feature;
      if (key?.name !== "up" && key?.name !== "down") continue;
      selected = (selected + (key.name === "up" ? -1 : 1) + pairs.length) % pairs.length;
      draw();
    }
  } finally {
    input.setRawMode(Boolean(raw));
    if (!flowing) input.pause();
    clear();
  }
}

async function listPairs(options) {
  if (!await endpointHealth()) throw new Error("The review bridge is not running. Start it with 'just server'.");
  const pairs = await bridgeRequest("/pairs");
  if (options.json) return console.log(JSON.stringify(pairs.map(pairSummary)));
  const endpoint = readJson(endpointPath);
  if (endpoint.herdrTerminal) console.log(`Shared server: ${endpoint.herdrTerminal} (review-bridge), PID ${endpoint.pid}`);
  if (!pairs.length) return console.log("No stored feature pairs.");
  for (const pair of pairs) {
    const idle = formatInterimSkips(pair.interimSkips) ?? formatIdleWait(pair.idleWait);
    console.log(`${pair.feature}\t${pair.reviewerConnected ? "connected" : "disconnected"}\t${pair.mode}/${pair.activity}\t${pair.status}${idle ? ` (${idle})` : ""}\t${pair.projectRoot}`);
    if (pair.browserArgs?.length) console.log(`  Playwright ${pair.browserArgs.map((argument) => JSON.stringify(argument)).join(" ")}`);
    for (const lease of pair.leases ?? []) console.log(`  ${formatLease(lease)}`);
  }
}

function formatLease(lease, now = Date.now()) {
  const age = Math.max(0, Math.floor((now - Date.parse(lease.grantedAt)) / 1000));
  const remaining = Math.max(0, Math.ceil((Date.parse(lease.expiresAt) - now) / 1000));
  const ttl = (Date.parse(lease.expiresAt) - Date.parse(lease.grantedAt)) / 60_000;
  const owner = lease.feature ? [lease.feature, lease.holder].filter(Boolean).join("/") : lease.holder;
  return `${lease.name} ${owner} ${lease.mode} age=${age}s ttl=${ttl}m remaining=${remaining}s id=${lease.id}${lease.draining ? ` cleanup-required=${lease.draining}` : ""}`;
}

function leaseOutcomeFields({ exitCode, signal, reason } = {}) {
  return {
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(signal ? { signal } : {}),
    ...(reason !== undefined ? { reason } : {})
  };
}

function formatLeaseOutcome({ exitCode, signal, reason } = {}) {
  const status = exitCode !== null && exitCode !== undefined ? `exit ${exitCode}`
    : signal ? `signal ${signal}` : "not started";
  return reason ? `${status}; ${reason}` : status;
}

export function leaseNotice(event, lease, { json = false, at, exitCode, signal, reason } = {}) {
  if (event === "granted") {
    const ttl = (Date.parse(lease.expiresAt) - Date.parse(lease.grantedAt)) / 60_000;
    if (json) {
      return JSON.stringify({
        event: "lease-granted",
        id: lease.id,
        name: lease.name,
        ...(lease.feature !== undefined ? { feature: lease.feature } : {}),
        ...(lease.holder !== undefined ? { holder: lease.holder } : {}),
        mode: lease.mode,
        ttlMinutes: ttl,
        grantedAt: lease.grantedAt,
        expiresAt: lease.expiresAt
      });
    }
    const holder = lease.holder ? ` (${lease.holder})` : "";
    return `lease granted: ${lease.name}${holder} ${lease.mode} ${lease.id} ttl=${ttl}m at ${lease.grantedAt}`;
  }
  const outcome = leaseOutcomeFields({ exitCode, signal, reason });
  if (event === "absent") {
    if (json) return JSON.stringify({ event: "lease-absent", id: lease.id, ...outcome });
    return `lease already absent: ${lease.id} (${formatLeaseOutcome(outcome)})`;
  }
  const releasedAt = at instanceof Date ? at.toISOString() : (at ?? lease.releasedAt);
  if (!releasedAt) {
    const note = "release time unavailable; restart the broker";
    if (json) return JSON.stringify({ event: "lease-released", id: lease.id, ...outcome, warning: note });
    return `lease released: ${lease.id} (${formatLeaseOutcome(outcome)}; ${note})`;
  }
  if (json) return JSON.stringify({ event: "lease-released", id: lease.id, releasedAt, ...outcome });
  return `lease released: ${lease.id} at ${releasedAt} (${formatLeaseOutcome(outcome)})`;
}

function watchLeaseOwner(feature, generation) {
  try {
    const owner = readJson(path.join(sessionLockPath(feature, "claude"), "owner.json"));
    if (owner.generation !== generation || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false;
    process.kill(owner.pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

async function runWithLease(lease, generation, command, signal, processOwner, { json = false } = {}) {
  const { leaseBinding, processGroupAlive, releaseWorkLease, stopLeaseCommand, waitForLeaseLoss } = await import("../dist/work-lease-client.js");
  const binding = leaseBinding(lease);
  const ownerAlive = processOwner ?? (() => watchLeaseOwner(lease.feature, generation));
  const monitor = new AbortController();
  let canRelease = true;
  let childExit;
  let failureReason;
  try {
    const invocation = externalInvocation(command[0], command.slice(1));
    await bridgeRequest("/lock/arm", binding, AbortSignal.any([signal, AbortSignal.timeout(2_000)]));
    signal.throwIfAborted();
    if (Date.now() >= Date.parse(lease.expiresAt) || !ownerAlive()) {
      throw new Error("The workload could not start within its lease.");
    }
    const child = spawn(invocation.command, invocation.args, {
      env: { ...invocation.env, REVIEW_BRIDGE_LEASE_ID: lease.id },
      stdio: "inherit", detached: process.platform !== "win32"
    });
    canRelease = false;
    const exited = new Promise((resolve) => {
      child.once("error", (error) => resolve({ error }));
      child.once("exit", (status, childSignal) => resolve({ status, childSignal }));
    });
    const observed = AbortSignal.any([signal, monitor.signal]);
    const loss = waitForLeaseLoss(lease, ownerAlive, observed)
      .then((reason) => ({ reason: reason ?? "Workload interrupted." }), (error) => ({ reason: error.message }));
    const outcome = await Promise.race([exited, loss]);
    if (outcome.reason || (child.pid && process.platform !== "win32" && processGroupAlive(child.pid))) {
      await stopLeaseCommand(child);
      const settled = await exited;
      if (!settled.error) childExit = { exitCode: settled.status ?? null, signal: settled.childSignal ?? null };
    } else if (!outcome.error) {
      childExit = { exitCode: outcome.status ?? null, signal: outcome.childSignal ?? null };
    }
    canRelease = true;
    if (outcome.error) throw outcome.error;
    if (outcome.reason) throw new Error(outcome.reason);
    signal.throwIfAborted();
    if (Date.now() >= Date.parse(lease.expiresAt)) throw new Error("Workload finished after its lease expired.");
    if (!ownerAlive()) throw new Error("Work lease owner exited.");
    if (outcome.childSignal) throw new Error(`Workload stopped by ${outcome.childSignal}.`);
    process.exitCode = outcome.status ?? 1;
  } catch (error) {
    failureReason = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    monitor.abort();
    if (canRelease) {
      const released = await releaseWorkLease(binding);
      const details = { json, ...childExit, ...(failureReason !== undefined ? { reason: failureReason } : {}) };
      console.error(released
        ? leaseNotice("released", released, { ...details, at: released.releasedAt })
        : leaseNotice("absent", lease, details));
    } else console.error(`Lease ${lease.id} is held for cleanup. Check that the workload stopped before releasing it manually.`);
  }
}

async function lock(options, positionals, command) {
  const [action, name] = positionals;
  const flags = {
    status: ["json"],
    acquire: ["feature", "mode", "ttl", "wait", "json"],
    run: ["feature", "holder", "mode", "ttl", "wait", "json"],
    release: ["feature", "holder", "lease-id"]
  };
  if (!Object.hasOwn(flags, action) || positionals.length !== (action === "status" ? 1 : 2) ||
      (action === "run") !== Boolean(command.length)) {
    throw new Error("Use lock status, lock acquire <name>, lock release <name>, or lock run <name> -- <command>.");
  }
  for (const option of Object.keys(options)) {
    if (!flags[action].includes(option)) throw new Error(`--${option} is not valid for lock ${action}.`);
  }
  if (action === "status") {
    const result = await bridgeRequest("/lock/status", {}, AbortSignal.timeout(2_000));
    if (options.json) console.log(JSON.stringify(result.leases));
    else console.log(result.leases.map((lease) => formatLease(lease)).join("\n") || "No held leases.");
    return;
  }
  const holder = options.holder?.toLowerCase();
  if (holder !== undefined && !/^solo:[a-z0-9][a-z0-9._-]{0,63}$/.test(holder)) {
    throw new Error("--holder expects solo:<name> (1–64 letters, digits, dots, underscores or hyphens).");
  }
  if (holder && options.feature) throw new Error("Use either --feature or --holder.");
  const feature = holder ? undefined : options.feature ?? process.env.REVIEW_BRIDGE_FEATURE;
  if (!feature && !holder) throw new Error("--feature is required outside a paired Claude session. For an independent command, use --holder solo:<name>.");
  if (action === "release") {
    const released = await bridgeRequest("/lock/release", { feature, holder, name, id: requireOption(options, "lease-id") }, AbortSignal.timeout(2_000));
    console.log(`Released ${released.name} for ${released.feature ?? released.holder} (${released.id}).`);
    return;
  }
  const mode = holder ? options.mode ?? "shared" : requireOption(options, "mode");
  const minutes = options.ttl === undefined ? undefined : Number(options.ttl);
  if (minutes !== undefined && (!/^\d+$/.test(options.ttl) || !Number.isSafeInteger(minutes))) {
    throw new Error("--ttl must be a whole number of minutes.");
  }
  const { acquireWorkLease } = await import("../dist/work-lease-client.js");
  let generation, registration, processOwner;
  if (holder) {
    const { processLeaseOwner, liveProcessLeaseOwner } = await import("../dist/process-lease-owner.js");
    registration = processLeaseOwner({ holder });
    generation = registration.generation;
    processOwner = () => liveProcessLeaseOwner({ holder, generation });
  } else {
    const launchFile = path.join(sessionLockPath(feature, "claude"), "owner.json");
    const inheritedFeature = process.env.REVIEW_BRIDGE_FEATURE;
    const sameLaunch = inheritedFeature && sessionLockPath(inheritedFeature, "claude") === sessionLockPath(feature, "claude");
    generation = sameLaunch ? process.env.REVIEW_BRIDGE_LAUNCH_GENERATION : undefined;
    if (!generation) {
      try { generation = readJson(launchFile).generation; }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    if (!generation) throw new Error("Relaunch paired Claude before acquiring a work lease.");
  }
  const interrupt = new AbortController();
  const abort = () => interrupt.abort(new Error("Work lease command interrupted."));
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  try {
    const lease = await acquireWorkLease({
      feature, holder, name, generation, requestId: randomUUID(), mode, minutes, wait: options.wait === true
    }, interrupt.signal);
    if (action === "run") {
      console.error(leaseNotice("granted", lease, { json: options.json }));
      await runWithLease(lease, generation, command, interrupt.signal, processOwner, { json: options.json });
    } else console.log(options.json ? JSON.stringify(lease) : formatLease(lease));
  } finally {
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
    registration?.close();
  }
}

function projectSettings(projectRoot, projectName, skipPlaywright, existingConfig) {
  const packageJson = readJson(path.join(reviewerRoot, "package.json"));
  return {
    instanceId: existingConfig?.instanceId ?? randomUUID(),
    projectName,
    projectRoot,
    additionalWorkspaceRoots: validatedAdditionalWorkspaceRoots(existingConfig?.additionalWorkspaceRoots),
    defaultMode: validatedDefaultMode(existingConfig?.defaultMode),
    desktopNotifications: validatedDesktopNotifications(existingConfig?.desktopNotifications),
    notificationProfile: validatedNotificationProfile(existingConfig?.notificationProfile),
    reminderMinutes: validatedReminderMinutes(existingConfig?.reminderMinutes),
    defaultTerminal: validatedTerminal(existingConfig?.defaultTerminal),
    templateVersion: packageJson.version,
    playwrightEnabled: !skipPlaywright,
    configuredAt: existingConfig?.configuredAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
}

function validatedAdditionalWorkspaceRoots(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((root) => typeof root !== "string" || root.length === 0)) {
    throw new Error("Additional workspace roots must be an array of non-empty paths.");
  }
  return value;
}

export function folderToolId(root) {
  const normalized = path.resolve(root);
  return createHash("sha256").update(process.platform === "win32" ? normalized.toLowerCase() : normalized).digest("hex").slice(0, 16);
}

export function syncPermissionConfig(current, generated) {
  // Replace only bridge-owned tables; preserve model, trust, and other user settings.
  const owned = (header) => /^\[(?:permissions\.bridge-(?:review|write)(?:\.|\])|mcp_servers\.review_tools(?:_|\.|\]))/.test(header);
  const tables = (text) => text.split(/(?=^\[)/m);
  return tables(current).filter((section) => !owned(section)).join("").trimEnd()
    + "\n\n" + tables(generated).filter((section) => owned(section)).join("").trimEnd() + "\n";
}

function folders(positionals) {
  const [action = "list", ...paths] = positionals;
  const config = loadConfig();
  const existing = validatedAdditionalWorkspaceRoots(config.additionalWorkspaceRoots);
  if (action === "list" && !paths.length) {
    console.log(`Primary: ${config.projectRoot}\n${existing.map((root) => `Related: ${root}`).join("\n")}`);
    return;
  }
  if (!["add", "remove"].includes(action) || !paths.length) throw new Error("Usage: reviewer folders <list|add|remove> [path ...]");
  // Resolve existing aliases (for example macOS /var -> /private/var) on both
  // add and remove, while still allowing removal after a folder is deleted.
  const roots = paths.map((root) => canonical(root, action === "add" || fs.existsSync(root)));
  const key = (root) => process.platform === "win32" ? path.resolve(root).toLowerCase() : path.resolve(root);
  const selected = new Set(roots.map(key));
  config.additionalWorkspaceRoots = action === "remove"
    ? existing.filter((root) => !selected.has(key(root)))
    : [...new Map([...existing, ...roots].filter((root) => key(root) !== key(config.projectRoot)).map((root) => [key(root), root])).values()];
  const filename = path.join(reviewerRoot, "config.toml");
  const generated = codexConfig(config.projectRoot, !config.playwrightEnabled, config.additionalWorkspaceRoots);
  const updated = syncPermissionConfig(fs.readFileSync(filename, "utf8"), generated);
  config.updatedAt = new Date().toISOString();
  fs.writeFileSync(filename, updated, "utf8");
  writeJson(localConfigPath, config);
  console.log("Folders updated. Run tools --project-root <folder> to approve its validation commands. Restart the bridge and reconnect Codex to load the folder's tools.");
}

function permissions() {
  const config = loadConfig();
  console.log("Injected reviews: bridge-review (read-only), approval policy never (no escalation prompts).\nInteractive setup: on-request. Approved MCP validation tools: automatic approval, executed by the host runner.\nFolder access does not grant arbitrary shell/Docker commands or approve another folder's tools.");
  for (const root of [config.projectRoot, ...validatedAdditionalWorkspaceRoots(config.additionalWorkspaceRoots)]) {
    const primary = path.resolve(root) === path.resolve(config.projectRoot);
    const filename = primary ? path.join(reviewerRoot, "review-tools.local.json") : path.join(runtimeDirectory, "review-tools", folderToolId(root), "review-tools.local.json");
    const manifest = fs.existsSync(filename) ? readJson(filename) : undefined;
    console.log(`${root}: ${manifest?.tools?.length ?? 0} approved tools; ${filename}`);
  }
  console.log("Config/tool changes require a bridge restart and Codex reconnect; existing MCP servers keep their startup inventory.");
}

function validatedDefaultMode(value) {
  const mode = value ?? "manual";
  if (!["off", "manual", "auto"].includes(mode)) {
    throw new Error("Default mode must be off, manual, or auto.");
  }
  return mode;
}

function validatedDesktopNotifications(value) {
  if (value === undefined) return true;
  if (typeof value !== "boolean") {
    throw new Error("Desktop notifications must be true or false.");
  }
  return value;
}

function setDefaultMode(positionals) {
  if (positionals.length !== 1) throw new Error("Usage: reviewer default-mode <off|manual|auto>");
  const mode = validatedDefaultMode(positionals[0]);
  const config = loadConfig();
  config.defaultMode = mode;
  config.updatedAt = new Date().toISOString();
  writeJson(localConfigPath, config);
  const detail = mode === "auto" ? " with unlimited unattended rounds" : "";
  console.log(`Default review mode for new workstreams is now '${mode}'${detail}. Existing workstreams are unchanged.`);
}

function validatedReminderMinutes(value = 10) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 1440) {
    throw new Error("reminderMinutes must be an integer from 0 to 1440.");
  }
  return value;
}

function reminders(args) {
  const [choice] = args;
  if (args.length > 1 || (choice !== undefined && !["off", "default"].includes(choice) &&
      (!/^[1-9]\d*$/.test(choice) || Number(choice) > 1440))) {
    throw new Error("Usage: reviewer reminders [1-1440|off|default]");
  }
  const config = loadConfig();
  const profile = validatedDesktopNotifications(config.desktopNotifications)
    ? validatedNotificationProfile(config.notificationProfile) : "off";
  const minutes = choice === undefined ? validatedReminderMinutes(config.reminderMinutes)
    : choice === "off" ? 0 : choice === "default" ? 10 : Number(choice);
  if (choice !== undefined) {
    config.reminderMinutes = minutes;
    config.updatedAt = new Date().toISOString();
    writeJson(localConfigPath, config);
  }
  const interval = minutes ? `every ${minutes} minute${minutes === 1 ? "" : "s"}` : "off";
  console.log(`Approval reminders: ${interval} (maximum 3 per checkpoint). Notification profile: ${profile}.`);
}

const notificationProfiles = ["attention", "all", "critical"];

function validatedNotificationProfile(value = "attention") {
  if (!notificationProfiles.includes(value)) throw new Error("Invalid notification profile. Choose attention, all or critical.");
  return value;
}

function setNotifications(positionals) {
  const [choice] = positionals;
  if (positionals.length > 1 || (choice !== undefined && !["on", "off", ...notificationProfiles].includes(choice))) {
    throw new Error("Usage: reviewer notifications [attention|all|critical|off|on]");
  }
  const config = loadConfig();
  const profile = validatedNotificationProfile(notificationProfiles.includes(choice) ? choice : config.notificationProfile);
  const enabled = choice === undefined ? validatedDesktopNotifications(config.desktopNotifications) : choice !== "off";
  if (choice !== undefined) {
    config.desktopNotifications = enabled;
    config.notificationProfile = profile;
    config.updatedAt = new Date().toISOString();
    writeJson(localConfigPath, config);
  }
  console.log(enabled ? `Desktop notifications enabled (${profile}).` : `Desktop notifications disabled (off). Turn on to restore ${profile}.`);
  if (enabled && profile === "critical") console.log("Manual approvals and Claude questions will be silent.");
}

export function validatedTerminal(value = "auto") {
  if (value === "herder") return "herdr";
  if (!["auto", "herdr", "print"].includes(value)) throw new Error("Terminal must be auto, herdr (or herder), or print.");
  return value;
}

function setTerminal(positionals) {
  if (positionals.length > 1) throw new Error("Usage: reviewer terminal [auto|herdr|print]");
  const config = loadConfig();
  if (positionals.length) {
    config.defaultTerminal = validatedTerminal(positionals[0]);
    config.updatedAt = new Date().toISOString();
    writeJson(localConfigPath, config);
  }
  console.log(`Default terminal: ${validatedTerminal(config.defaultTerminal)}`);
}

export async function chooseTerminal(explicit, existing, input = process.stdin, output = process.stdout) {
  if (explicit !== undefined) return validatedTerminal(explicit);
  if (existing !== undefined || !input.isTTY || !output.isTTY) return validatedTerminal(existing);
  const prompt = createInterface({ input, output });
  try {
    const answer = (await prompt.question("Terminal for this instance: [1] System terminal (default), [2] Herdr via hc: ")).trim();
    if (!answer || answer === "1") return "auto";
    if (answer === "2") return "herdr";
    return validatedTerminal(answer);
  } finally { prompt.close(); }
}

export function claudeSettings(projectRoot, playwrightEnabled = true) {
  const hookScript = path.join(reviewerRoot, "dist", "claude-hook.js");
  const reviewerLeaf = path.basename(reviewerRoot);
  return {
    permissions: {
      deny: [
        `Read(${reviewerRoot}/**)`, `Edit(${reviewerRoot}/**)`, `Write(${reviewerRoot}/**)`,
        `Glob(${reviewerRoot}/**)`, `Grep(${reviewerRoot}/**)`, `Bash(*${reviewerLeaf}*)`,
        `PowerShell(*${reviewerLeaf}*)`
      ]
    },
    hooks: {
      SessionStart: [{ hooks: [{ type: "command", command: "node", args: [hookScript, "session"], timeout: 30, statusMessage: "Restoring the paired review session" }] }],
      UserPromptSubmit: [{ hooks: [{ type: "command", command: "node", args: [hookScript, "prompt"], timeout: 30, statusMessage: "Pairing this workstream context with Codex" }] }],
      PreToolUse: [{ matcher: "AskUserQuestion", hooks: [{ type: "command", command: "node", args: [hookScript, "question"], timeout: 30, statusMessage: "Sending Claude's question to the paired Codex adviser" }] }],
      PostToolUse: [{ matcher: "AskUserQuestion", hooks: [{ type: "command", command: "node", args: [hookScript, "answer"], timeout: 30, statusMessage: "Saving the question answer for reviewer context" }] }],
      Stop: [{ hooks: [{ type: "command", command: "node", args: [hookScript, "stop"], timeout: 86400, statusMessage: "Waiting for the paired Codex review" }] }]
    }
  };
}

function addMcpServer(lines, name, settings) {
  lines.push(
    "", `[mcp_servers.${name}]`, ...settings,
    'default_tools_approval_mode = "approve"'
  );
}

export function codexConfig(projectRoot, skipPlaywright, additionalWorkspaceRoots = []) {
  const workspaceRoots = validatedAdditionalWorkspaceRoots(additionalWorkspaceRoots);
  const lines = [
    "# Generated by the reviewer CLI. Re-run setup after moving this folder.",
    'default_permissions = "bridge-review"', 'approval_policy = "on-request"', 'web_search = "live"',
    'project_doc_fallback_filenames = ["CLAUDE.md"]', "project_doc_max_bytes = 65536", "",
    "[features]", "apps = false", "hooks = false"
  ];
  addMcpServer(lines, "review_bridge", [
    'command = "node"',
    `args = [${tomlLiteral(path.join(reviewerRoot, "dist", "mcp-server.js"))}]`, "enabled = true",
    "startup_timeout_sec = 10", "tool_timeout_sec = 2592000"
  ]);
  for (const tool of [
    "set_mode", "pull_review", "pull_queue", "record_auto_decision", "defer_checkpoint",
    "publish", "force_publish", "discard_message", "status", "cancel", "standby", "resume"
  ]) {
    lines.push("", `[mcp_servers.review_bridge.tools.review_bridge_${tool}]`, 'approval_mode = "approve"');
  }
  lines.push("", "[mcp_servers.review_bridge.tools.review_bridge_write_policy]", 'approval_mode = "prompt"');
  addMcpServer(lines, "review_tools", [
    'command = "node"',
    `args = [${tomlLiteral(path.join(reviewerRoot, "dist", "review-tools-mcp.js"))}]`,
    `cwd = ${tomlLiteral(projectRoot)}`, "enabled = true", "startup_timeout_sec = 10", "tool_timeout_sec = 7200",
  ]);
  lines.push("", "[mcp_servers.review_tools.tools.review_tools_write_manifest]", 'approval_mode = "prompt"');
  for (const root of workspaceRoots) {
    const name = `review_tools_${folderToolId(root)}`;
    addMcpServer(lines, name, ['command = "node"',
      `args = [${tomlLiteral(path.join(reviewerRoot, "dist", "review-tools-mcp.js"))}]`,
      `cwd = ${tomlLiteral(root)}`, "enabled = true", "startup_timeout_sec = 10", "tool_timeout_sec = 7200"]);
    lines.push("", `[mcp_servers.${name}.env]`,
      `REVIEW_TOOLS_PROJECT_ROOT = ${tomlLiteral(root)}`, "",
      `[mcp_servers.${name}.tools.review_tools_write_manifest]`, 'approval_mode = "prompt"');
  }
  if (!skipPlaywright) {
    const playwright = path.join(reviewerRoot, "node_modules", "@playwright", "mcp", "cli.js");
    if (!fs.existsSync(playwright)) throw new Error("Playwright MCP was not installed.");
    addMcpServer(lines, "playwright", [
      'command = "node"',
      `args = [${tomlLiteral(playwright)}, '--isolated', '--allow-unrestricted-file-access', '--output-dir', ${tomlLiteral(path.join(runtimeDirectory, "playwright"))}]`,
      `cwd = ${tomlLiteral(projectRoot)}`, "enabled = true", "startup_timeout_sec = 30", "tool_timeout_sec = 120"
    ]);
    for (const tool of ["browser_navigate", "browser_fill_form", "browser_click", "browser_resize", "browser_evaluate", "browser_run_code_unsafe", "browser_press_key"]) {
      lines.push("", `[mcp_servers.playwright.tools.${tool}]`, 'approval_mode = "approve"');
    }
  }
  lines.push(
    "", "[windows]", 'sandbox = "unelevated"',
    "", "[permissions.bridge-review]", 'description = "Independent review: read project files without editing them."', 'extends = ":read-only"'
  );
  if (workspaceRoots.length > 0) {
    lines.push("", "[permissions.bridge-review.workspace_roots]", ...workspaceRoots.map((root) => `${tomlKey(root)} = true`));
  }
  lines.push(
    "", "[permissions.bridge-write]", 'description = "Explicit implementation work inside the active project workspace."', 'extends = ":workspace"'
  );
  if (workspaceRoots.length > 0) {
    lines.push("", "[permissions.bridge-write.workspace_roots]", ...workspaceRoots.map((root) => `${tomlKey(root)} = true`));
  }
  return `${lines.join("\n")}\n`;
}

async function setup(options) {
  if (options.terminal !== undefined) validatedTerminal(options.terminal);
  const projectRoot = canonical(requireOption(options, "project-root"));
  assertGitRepository(projectRoot);
  const projectName = String(options["project-name"] ?? path.basename(projectRoot));
  let existing;
  if (fs.existsSync(localConfigPath)) {
    existing = readJson(localConfigPath);
    if (!samePath(existing.projectRoot, projectRoot)) {
      throw new Error(`This reviewer instance is already bound to '${canonical(existing.projectRoot)}'. Create a new reviewer instance for '${projectRoot}'.`);
    }
  }
  for (const command of ["node", "npm", "codex", "claude"]) {
    if (!resolveCommand(command)) throw new Error(`Required command '${command}' was not found on PATH.`);
  }
  const defaultTerminal = await chooseTerminal(options.terminal, existing ? validatedTerminal(existing.defaultTerminal) : undefined);
  run("npm", ["install"], { cwd: reviewerRoot });
  run("npm", ["test"], { cwd: reviewerRoot });
  const config = projectSettings(projectRoot, projectName, Boolean(options["skip-playwright"]), existing);
  config.defaultTerminal = defaultTerminal;
  writeJson(localConfigPath, config);
  const discoveryScript = path.join(reviewerRoot, "dist", "review-tools-discover.js");
  if (!fs.existsSync(discoveryScript)) throw new Error("Review-tool discovery was not built.");
  run(process.execPath, [discoveryScript], { cwd: reviewerRoot });
  writeJson(path.join(reviewerRoot, "claude-bridge.settings.json"), claudeSettings(projectRoot, config.playwrightEnabled));
  fs.writeFileSync(
    path.join(reviewerRoot, "config.toml"),
    codexConfig(projectRoot, !config.playwrightEnabled, config.additionalWorkspaceRoots),
    "utf8"
  );
  console.log(`Review bridge installed for '${projectName}' at ${projectRoot}`);
  console.log(`Next: run '${platformExample("login")}', then '${platformExample("policy")}' and '${platformExample("tools")}'.`);
}

async function login(options) {
  const environment = { ...process.env, CODEX_HOME: reviewerRoot };
  const status = run("codex", ["login", "status"], { env: environment, allowFailure: true });
  if (status.status === 0) {
    console.log(`Codex is already authenticated for ${reviewerRoot}`);
    return;
  }
  run("codex", options["device-auth"] ? ["login", "--device-auth"] : ["login"], { env: environment });
}

export function policyCodexArguments(projectRoot, passthrough = [], roots = []) {
  const prompt = "Use $bridge-init-policy to inspect this application and create or refresh its private review policy and protocol.";
  return [
    "-C", projectRoot,
    "--profile", "bridge-review",
    ...passthrough,
    "-c", "mcp_servers.review_tools.enabled=false",
    ...roots.flatMap((root) => ["-c", `mcp_servers.review_tools_${folderToolId(root)}.enabled=false`]),
    prompt
  ];
}

async function policy(options, passthrough) {
  const projectRoot = resolveProjectRoot(options["project-root"]);
  run("codex", policyCodexArguments(projectRoot, passthrough, loadConfig().additionalWorkspaceRoots), {
    cwd: projectRoot, env: { ...process.env, CODEX_HOME: reviewerRoot }
  });
}

async function tools(options, passthrough) {
  const config = loadConfig();
  const projectRoot = canonical(options["project-root"] ?? config.projectRoot);
  if (![config.projectRoot, ...validatedAdditionalWorkspaceRoots(config.additionalWorkspaceRoots)].some((root) => samePath(root, projectRoot))) {
    throw new Error("Register this folder first with reviewer folders add <path>.");
  }
  const environment = { ...process.env, CODEX_HOME: reviewerRoot, REVIEW_TOOLS_PROJECT_ROOT: projectRoot };
  const discoveryScript = path.join(reviewerRoot, "dist", "review-tools-discover.js");
  if (!fs.existsSync(discoveryScript)) throw new Error(`Review-tool discovery is missing; run '${platformExample("setup")}'.`);
  run(process.execPath, [discoveryScript], { cwd: reviewerRoot, env: environment });
  const prompt = "Use $bridge-init-tools to inspect this application, build the complete validation inventory, map every requirement to approved tools or explicit gaps, choose runner policy separately from readiness behavior, preflight the complete proposal, and preview it for explicit approval.";
  const overrides = ["-c", `mcp_servers.review_tools.env.REVIEW_TOOLS_PROJECT_ROOT=${JSON.stringify(projectRoot)}`];
  for (const root of config.additionalWorkspaceRoots ?? []) overrides.push("-c", `mcp_servers.review_tools_${folderToolId(root)}.enabled=false`);
  run("codex", ["-C", projectRoot, "--profile", "bridge-review", ...passthrough, ...overrides, prompt], {
    cwd: projectRoot, env: environment
  });
}

async function startCoder(options, passthrough, generation) {
  await ensureBridge();
  const feature = requireOption(options, "feature");
  const repositoryRoot = resolveProjectRoot(options["project-root"]);
  const worktreeName = options.worktree ? String(options.worktree) : undefined;
  const launchToken = options["auto-delivery"] ? randomBytes(32).toString("hex") : undefined;
  if (launchToken && passthrough.some((arg) => /^(-p$|--(?:print|bare|resume|continue|session-id)(?:=|$))/.test(arg))) {
    throw new Error("--auto-delivery requires the paired interactive Claude session and its bridge-owned session ID.");
  }
  const pair = await bridgeRequest("/pair/claude", {
    feature, projectRoot: repositoryRoot, worktreeName, launch: true, channelToken: launchToken
  });
  const settings = path.join(reviewerRoot, "claude-bridge.settings.json");
  if (!fs.existsSync(settings)) throw new Error(`Claude hook settings are missing; run '${platformExample("setup")}'.`);
  const args = ["--name", pair.displayName, "--settings", settings];
  if (pair.claudeSessionId) {
    // Also recover when an older broker is still running after an update.
    const { hasPersistedClaudeConversation } = await import("../dist/claude-session.js");
    const started = pair.claudeSessionStarted || await hasPersistedClaudeConversation({
      ...pair, repositoryRoot: pair.repositoryRoot ?? repositoryRoot
    });
    args.push(started ? "--resume" : "--session-id", pair.claudeSessionId);
  }
  if (pair.worktreePending) args.push("--worktree", worktreeName);
  args.push(...passthrough);
  if (process.env.REVIEW_BRIDGE_TERMINAL === "herdr") {
    const { reportStatus } = await import("./herdr.mjs");
    // Native reports take over after startup; trust/login dialogs need attention first.
    reportStatus("claude-code", "blocked");
  }
  let bindingFile;
  try {
    if (launchToken) {
      if (!pair.autoDeliveryEnabled || !pair.claudeSessionId) throw new Error("Restart the bridge to enable Claude channel delivery.");
      const channel = path.join(reviewerRoot, "dist", "claude-channel.js");
      if (!fs.existsSync(channel)) throw new Error("Build the bridge before enabling Claude channel delivery.");
      bindingFile = path.join(runtimeDirectory, `channel-${randomUUID()}.json`);
      fs.writeFileSync(bindingFile, JSON.stringify({ feature: pair.feature, sessionId: pair.claudeSessionId, launchToken }), {
        flag: "wx", mode: 0o600
      });
      args.unshift("--mcp-config", JSON.stringify({ mcpServers: { "review-bridge-channel": {
        command: process.execPath, args: [channel, bindingFile]
      } } }), "--dangerously-load-development-channels", "server:review-bridge-channel");
    }
    run("claude", args, { cwd: pair.worktreePending ? repositoryRoot : pair.projectRoot, env: {
      ...process.env, REVIEW_BRIDGE_FEATURE: pair.feature, REVIEW_BRIDGE_HOME: reviewerRoot, REVIEW_BRIDGE_LAUNCH_GENERATION: generation
    } });
  } finally {
    if (bindingFile) fs.rmSync(bindingFile, { force: true });
    if (launchToken) {
      await bridgeRequest("/channel/unbind", { feature: pair.feature, sessionId: pair.claudeSessionId, launchToken },
        AbortSignal.timeout(2_000)).catch(() => {});
    }
  }
}

async function waitForPairRoot(feature, repositoryRoot, worktreeName, timeoutMs = 300_000) {
  if (!worktreeName) return repositoryRoot;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await bridgeRequest("/pair/worktree", { feature, projectRoot: repositoryRoot, worktreeName });
    if (result.state === "ready") return String(result.projectRoot);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for Claude to create and report worktree '${worktreeName}'. Check the Claude terminal for its startup error.`);
}

async function browserOptionsFrom(options) {
  const host = options["browser-host"];
  const spki = options["browser-spki"];
  if (options["clear-browser-options"]) {
    if (host !== undefined || spki !== undefined) throw new Error("Use --clear-browser-options by itself.");
    return null;
  }
  if (host === undefined && spki === undefined) return undefined;
  if (loadConfig().playwrightEnabled === false) throw new Error("Playwright is disabled for this reviewer instance.");
  const { pairBrowserOptionsSchema } = await import("../dist/pair-browser.js");
  const parsed = pairBrowserOptionsSchema.safeParse({ host, spki });
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "Invalid browser options.");
  return parsed.data;
}

async function startReviewer(options, passthrough) {
  const repositoryRoot = resolveProjectRoot(options["project-root"]);
  assertGitRepository(repositoryRoot);
  const selectors = [options.resume, options.last, options.session].filter(Boolean);
  const browserOptions = await browserOptionsFrom(options);
  if (browserOptions !== undefined && !options.feature) throw new Error("Browser options require a paired feature.");
  if (options.profile && !["off", "manual", "once", "auto"].includes(String(options.profile))) throw new Error("--profile must be off, manual, once, or auto.");
  if (selectors.length > 1) throw new Error("Use only one of --resume, --last, or --session.");
  if (options.resume && options.prompt) throw new Error("The session picker cannot accept an initial prompt.");
  if (options.feature && (options.resume || options.last || options.session || options.prompt)) {
    throw new Error("Paired mode uses the stored feature mapping; do not combine --feature with another session selector or prompt.");
  }
  const args = [];
  let launchRoot = repositoryRoot;
  if (options.feature) {
    await ensureBridge();
    const worktreeName = options.worktree ? String(options.worktree) : undefined;
    const projectRoot = await waitForPairRoot(String(options.feature), repositoryRoot, worktreeName);
    launchRoot = projectRoot;
    let pair = await bridgeRequest("/pair/codex", { feature: options.feature, projectRoot: repositoryRoot, worktreeName, browserOptions });
    if (options.profile) pair = await configurePairMode(pair, options.profile);
    args.push(...pairedCodexArguments(pair, projectRoot, passthrough));
  } else if (options.session) args.push("resume", String(options.session), "-C", repositoryRoot);
  else if (options.last) args.push("resume", "--last", "-C", repositoryRoot);
  else if (options.resume) args.push("resume", "-C", repositoryRoot);
  else args.push("-C", repositoryRoot);
  if (!options.feature) args.push(...passthrough);
  if (options.prompt) args.push(String(options.prompt));
  const settings = { cwd: launchRoot, env: { ...process.env, CODEX_HOME: reviewerRoot } };
  if (process.env.REVIEW_BRIDGE_TERMINAL === "herdr") {
    const { runReviewer } = await import("./herdr.mjs");
    await runReviewer(externalInvocation("codex", args, settings.env), settings.cwd);
  } else run("codex", args, settings);
}

export async function configurePairMode(pair, mode, request = bridgeRequest) {
  // Mode responses contain public state but no connection capability URL.
  return { ...pair, ...await request("/mode", { feature: pair.feature, mode }) };
}

export function pairedCodexArguments(pair, projectRoot, passthrough = []) {
  if (typeof pair.appServerUrl !== "string" || !pair.appServerUrl) throw new Error("The paired reviewer has no app-server connection URL. Restart the bridge and relaunch the pair.");
  const remainingArguments = passthrough.filter((value) => value !== "--no-alt-screen");
  return [
    "--remote", pair.appServerUrl,
    "--no-alt-screen",
    "resume", pair.codexThreadId,
    "-C", projectRoot,
    ...remainingArguments
  ];
}

function pairChildArguments(kind, options, passthrough) {
  const values = [kind, "--feature", String(options.feature)];
  if (options["project-root"]) values.push("--project-root", String(options["project-root"]));
  if (options.worktree) values.push("--worktree", String(options.worktree));
  if (kind === "start-reviewer" && options.profile) values.push("--profile", String(options.profile));
  if (kind === "start-reviewer") {
    for (const flag of browserFlags) {
      if (options[flag] !== undefined) values.push(`--${flag}`, ...(options[flag] === true ? [] : [String(options[flag])]));
    }
  }
  if (kind === "start-coder" && options["auto-delivery"]) values.push("--auto-delivery");
  if (kind === "start-coder" && passthrough.length) values.push("--", ...passthrough);
  return values;
}

export function terminalLaunchSpec(platform, terminal, reviewerScript, childArgs) {
  const command = [shellQuote(reviewerScript), ...childArgs.map(shellQuote)].join(" ");
  if (platform === "darwin") {
    const escaped = command.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\r", "\\r").replaceAll("\n", "\\n");
    return { command: "osascript", args: ["-e", `tell application \"Terminal\" to do script \"${escaped}\"`] };
  }
  const shellCommand = `${command}; exec bash`;
  if (terminal === "gnome-terminal") return { command: terminal, args: ["--", "bash", "-lc", shellCommand] };
  if (terminal === "konsole") return { command: terminal, args: ["-e", "bash", "-lc", shellCommand] };
  if (terminal === "xfce4-terminal") return { command: terminal, args: ["--command", `bash -lc ${shellQuote(shellCommand)}`] };
  return { command: terminal, args: ["-e", "bash", "-lc", shellCommand] };
}

export function windowsTerminalLaunchSpec(terminal, launcher, childArgs, cwd, title) {
  const encoded = Buffer.from(JSON.stringify(childArgs), "utf8").toString("base64");
  return {
    command: terminal,
    args: [
      "-w", "new", "new-tab", "--title", title, "--startingDirectory", cwd,
      "powershell.exe", "-NoProfile", "-NoExit", "-File", launcher, "-EncodedArguments", encoded
    ]
  };
}

function launchDetached(spec, cwd) {
  return new Promise((resolve, reject) => {
    const executable = resolveCommand(spec.command) ?? spec.command;
    const child = spawn(executable, spec.args, { cwd, detached: true, stdio: "ignore", windowsHide: false });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

async function startPair(options, passthrough) {
  const feature = requireOption(options, "feature");
  const worktree = options.worktree ?? ((options["with-worktree"] || options.wt) ? feature : undefined);
  await browserOptionsFrom(options);
  if (options.profile && !["off", "manual", "once", "auto"].includes(String(options.profile))) throw new Error("--profile must be off, manual, once, or auto.");
  const terminal = validatedTerminal(options.terminal ?? loadConfig().defaultTerminal);
  if (worktree !== undefined && !String(worktree).trim()) throw new Error("--worktree requires a non-empty name.");
  if (passthrough.some((value) => value === "--worktree" || value === "-w")) {
    throw new Error("Define --worktree once as a start-pair option, before '--', so Claude and Codex use the same checkout.");
  }
  const projectRoot = resolveProjectRoot(options["project-root"]);
  if (!fs.existsSync(localPolicyPath)) console.warn(`Warning: no application-specific review policy exists. Run '${platformExample("policy")}' to create one.`);
  const common = { ...options, feature, worktree, "project-root": projectRoot };
  const coderArgs = pairChildArguments("start-coder", common, passthrough);
  const reviewerArgs = pairChildArguments("start-reviewer", common, []);
  if (terminal === "print") return printPairCommands(coderArgs, reviewerArgs);
  if (terminal === "herdr") {
    const { launchHerdrPair } = await import("./herdr.mjs");
    const executable = resolveCommand("hc");
    const appExecutable = herdrAppExecutable(executable);
    const launched = await launchHerdrPair({
      executable, appExecutable, root: reviewerRoot, projectRoot, feature,
      instanceId: loadConfig().instanceId, coderArgs, reviewerArgs,
      ensureServer: () => ensureBridge("herdr"),
      run: (command, args) => run(command, args, { cwd: projectRoot, capture: true, windowsHide: true })
    });
    if (launched) return;
  }
  if (process.platform === "win32") {
    const launcher = path.join(reviewerRoot, "scripts", "powershell", "internal", "Launch-Reviewer.ps1");
    const terminalLauncher = path.join(reviewerRoot, "scripts", "powershell", "internal", "Open-ReviewerTerminal.ps1");
    for (const spec of [
      windowsTerminalLaunchSpec("wt.exe", launcher, coderArgs, projectRoot, `Claude · ${feature}`),
      windowsTerminalLaunchSpec("wt.exe", launcher, reviewerArgs, projectRoot, `Codex · ${feature}`)
    ]) {
      const encoded = Buffer.from(JSON.stringify(spec.args), "utf8").toString("base64");
      run("powershell.exe", ["-NoProfile", "-File", terminalLauncher, "-EncodedArguments", encoded], {
        cwd: projectRoot, capture: true, windowsHide: true
      });
    }
  } else {
    const wrapper = path.join(reviewerRoot, "scripts", "shell", "reviewer.sh");
    if (process.platform === "darwin") {
      await launchDetached(terminalLaunchSpec("darwin", "Terminal", wrapper, coderArgs), projectRoot);
      await launchDetached(terminalLaunchSpec("darwin", "Terminal", wrapper, reviewerArgs), projectRoot);
    } else {
      const graphicalSession = process.env.DISPLAY || process.env.WAYLAND_DISPLAY;
      const terminal = graphicalSession && ["gnome-terminal", "konsole", "xfce4-terminal", "x-terminal-emulator", "xterm"].find(resolveCommand);
      if (!terminal) return printPairCommands(coderArgs, reviewerArgs);
      await launchDetached(terminalLaunchSpec("linux", terminal, wrapper, coderArgs), projectRoot);
      await launchDetached(terminalLaunchSpec("linux", terminal, wrapper, reviewerArgs), projectRoot);
    }
  }
  console.log(`Opened paired Claude and Codex terminals for '${feature}'.`);
}

function printPairCommands(coderArgs, reviewerArgs) {
  const wrapper = path.join(reviewerRoot, "scripts", "shell", "reviewer.sh");
  const quote = process.platform === "win32" ? powershellQuote : shellQuote;
  const prefix = process.platform === "win32"
    ? `& ${quote(process.execPath)} ${quote(path.join(reviewerRoot, "scripts", "reviewer.mjs"))}`
    : quote(wrapper);
  console.log("No supported terminal launcher was selected. Run these commands in separate terminals:");
  console.log(`${prefix} ${coderArgs.map(quote).join(" ")}`);
  console.log(`${prefix} ${reviewerArgs.map(quote).join(" ")}`);
}

async function stop(quiet = false) {
  const endpoint = await endpointHealth();
  if (!endpoint) {
    if (!quiet) console.log("The review bridge is not running.");
    return;
  }
  try {
    await bridgeRequest("/shutdown");
  } catch (error) {
    const stillOwned = await endpointHealth();
    if (!stillOwned || stillOwned.url !== endpoint.url || stillOwned.pid !== endpoint.pid) throw error;
    // Compatibility for brokers older than 0.3.0, which predate /shutdown.
    process.kill(Number(endpoint.pid), "SIGTERM");
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && await endpointHealth(250)) await new Promise((resolve) => setTimeout(resolve, 100));
  if (await endpointHealth(250)) throw new Error("The review bridge did not stop within five seconds.");
  if (!quiet) console.log(`Stopped review bridge process ${endpoint.pid}.`);
}

async function update(options) {
  const config = loadConfig();
  const projectRoot = resolveProjectRoot();
  const dirty = run("git", ["-C", reviewerRoot, "status", "--porcelain", "--untracked-files=no"], { capture: true }).stdout;
  if (dirty) throw new Error("Tracked reviewer files have local changes. Commit or resolve them before updating; the updater will not overwrite them.");
  const beforeCommit = run("git", ["-C", reviewerRoot, "rev-parse", "HEAD"], { capture: true }).stdout;
  const beforePackage = readJson(path.join(reviewerRoot, "package.json"));
  run("git", ["-C", reviewerRoot, "fetch", "--prune", "origin"]);
  let target = options.ref;
  if (!target) {
    const upstream = run("git", ["-C", reviewerRoot, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], { capture: true, allowFailure: true });
    if (upstream.status !== 0 || !upstream.stdout) throw new Error("The current branch has no upstream. Pass --ref explicitly.");
    target = upstream.stdout;
  }
  await stop(true);
  run("git", ["-C", reviewerRoot, "merge", "--ff-only", String(target)]);
  const setupArgs = [path.join(reviewerRoot, "scripts", "reviewer.mjs"), "setup", "--project-root", projectRoot, "--project-name", config.projectName];
  if (config.playwrightEnabled === false) setupArgs.push("--skip-playwright");
  run(process.execPath, setupArgs, { cwd: reviewerRoot });
  const afterCommit = run("git", ["-C", reviewerRoot, "rev-parse", "HEAD"], { capture: true }).stdout;
  const afterPackage = readJson(path.join(reviewerRoot, "package.json"));
  console.log(`Reviewer instance updated: ${beforeCommit} -> ${afterCommit}`);
  console.log(`Bridge package version: ${beforePackage.version} -> ${afterPackage.version}`);
}

async function create(options) {
  if (options.terminal !== undefined) validatedTerminal(options.terminal);
  if (!resolveCommand("git")) throw new Error("Required command 'git' was not found on PATH.");
  const projectRoot = canonical(requireOption(options, "project-root"));
  assertGitRepository(projectRoot);
  const projectName = String(options["project-name"] ?? path.basename(projectRoot));
  const destination = canonicalForCreation(options.destination ?? path.join(path.dirname(projectRoot), `${path.basename(projectRoot)}-reviewer`));
  if (isSameOrDescendant(destination, projectRoot)) throw new Error(`The reviewer instance must live outside the target repository. Choose a sibling destination instead of '${destination}'.`);
  if (fs.existsSync(destination) && (!fs.statSync(destination).isDirectory() || fs.readdirSync(destination).length)) {
    throw new Error(`Destination must be absent or empty: ${destination}`);
  }
  let repository = options["template-repository"];
  if (!repository) {
    const changes = run("git", ["-C", reviewerRoot, "status", "--porcelain"], { capture: true }).stdout;
    if (changes) throw new Error("The factory checkout has uncommitted or untracked changes. Commit and push the template before generating an instance.");
    const remote = run("git", ["-C", reviewerRoot, "remote", "get-url", "origin"], { capture: true, allowFailure: true });
    repository = remote.status === 0 && remote.stdout ? remote.stdout : "https://github.com/uzi0espil/Codex-Claude-Reviewer-Bridge.git";
    run("git", ["-C", reviewerRoot, "fetch", "--prune", "origin"]);
    const upstream = run("git", ["-C", reviewerRoot, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], { capture: true, allowFailure: true });
    if (upstream.status !== 0 || !upstream.stdout) throw new Error("The factory branch has no upstream. Push it or pass --template-repository explicitly.");
    const head = run("git", ["-C", reviewerRoot, "rev-parse", "HEAD"], { capture: true }).stdout;
    const published = run("git", ["-C", reviewerRoot, "rev-parse", upstream.stdout], { capture: true }).stdout;
    if (head !== published) throw new Error(`The factory checkout is not synchronized with '${upstream.stdout}'. Push or update it before generating an instance.`);
  }
  console.log(`Creating isolated reviewer instance at ${destination}`);
  run("git", ["clone", "--", String(repository), destination]);
  const required = ["scripts/reviewer.mjs", "scripts/shell/reviewer.sh", "scripts/powershell/reviewer.ps1", "skills/bridge-init-policy/SKILL.md", "skills/bridge-init-tools/SKILL.md"];
  const missing = required.filter((entry) => !fs.existsSync(path.join(destination, entry)));
  if (missing.length) throw new Error(`The cloned template is incompatible with the isolated-instance workflow and is missing: ${missing.join(", ")}.`);
  const targetCli = path.join(destination, "scripts", "reviewer.mjs");
  const setupArgs = [targetCli, "setup", "--project-root", projectRoot, "--project-name", projectName];
  if (options.terminal !== undefined) setupArgs.push("--terminal", validatedTerminal(options.terminal));
  if (options["skip-playwright"]) setupArgs.push("--skip-playwright");
  run(process.execPath, setupArgs, { cwd: destination });
  const loginArgs = [targetCli, "login"];
  if (options["device-auth"]) loginArgs.push("--device-auth");
  run(process.execPath, loginArgs, { cwd: destination });
  console.log("Starting the Codex-guided review policy workflow.");
  run(process.execPath, [targetCli, "policy"], { cwd: destination });
  console.log("Starting the Codex-guided review-tool workflow.");
  run(process.execPath, [targetCli, "tools"], { cwd: destination });
}

const help = {
  create: ["Clone and initialize a reviewer", "--project-root <path>", "--project-root ../app --terminal print"],
  setup: ["Install, test, bind and scan this reviewer", "--project-root <path>", "--project-root ../app"],
  login: ["Authenticate the isolated Codex home", "", "--device-auth"],
  policy: ["Create or refresh private policy", "[-- Codex arguments]", ""],
  tools: ["Detect and curate validation tools", "[-- Codex arguments]", "--project-root ../app"],
  folders: ["Manage registered folders", "<list|add|remove> [path ...]", "list"],
  permissions: ["Show reviewer permissions", "", ""],
  "default-mode": ["Set the default for new workstreams", "<off|manual|auto>", "manual"],
  notifications: ["Show or set this reviewer's desktop notifications", "[attention|all|critical|off|on]", "attention",
    "Attention (default) skips recovery and pulled-review success. Critical skips routine approvals. On restores the last profile."],
  reminders: ["Show or set the approval reminder interval", "[1-1440|off|default]", "15",
    "Minutes between reminders (default 10). Up to three per checkpoint, subject to your notification profile."],
  terminal: ["Show or save the terminal default", "[auto|herdr|print]", "print", "Herdr requires hc on PATH. The alias herder is accepted."],
  "start-pair": ["Open paired Claude and Codex terminals", "--feature <name> [-- Claude arguments]", "--feature api --wt",
    "--wt aliases --with-worktree and uses the feature name unless --worktree overrides it. --auto-delivery is opt-in. Clear browser options separately from setting a host or SPKI pin."],
  "start-coder": ["Run the paired Claude session", "--feature <name> [-- Claude arguments]", "--feature api"],
  "start-reviewer": ["Run paired or standalone Codex", "[-- Codex arguments]", "--feature api"],
  ensure: ["Ensure the broker is running", "", ""],
  pairs: ["List stored pairs and connection states", "", ""],
  dashboard: ["Monitor all workstreams without starting agents", "", "",
    "Refreshes every 2 seconds. Up/Down select, Enter details, R report metadata, D doctor, Esc back, Q quit. Redirect for one snapshot."],
  doctor: ["Check local setup and broker health", "[--feature <name>]", "--feature api", "Omit the feature to skip pair checks."],
  report: ["Print this broker session's checkpoint report", "[--feature <name>]", "--feature api", "Handoffs are hidden unless --full is supplied."],
  watch: ["Stream pair activity", "[--feature <name>]", "--feature api --until pass,needs_user",
    "By default watch continues indefinitely. Comma-separated --until matches: " + watchMatches.join(", ")],
  "review-options": ["Change pair settings", "[--feature <name>]", "--feature api --interim review"],
  lock: ["Manage work leases", "<acquire|run|release|status> [name]", "status --json",
    "Acquire or run with --feature <name> --mode shared|exclusive. For solo runs use --holder solo:<name> (default shared). Append -- <command> for run. Release with the owner and --lease-id."],
  stop: ["Gracefully stop the broker", "", ""],
  update: ["Fast-forward and reconfigure this reviewer", "", ""]
};

const choices = { terminal: "auto|herdr|print", interim: "skip|review", delivery: "next-prompt", mode: "shared|exclusive" };

export function usage(command) {
  if (!command) return [
    "Usage: reviewer <command> [options] [-- tool arguments]", "", "Commands:",
    ...Object.entries(help).map(([name, [description]]) => "  " + name.padEnd(17) + description),
    "", "Run reviewer <command> --help for options and examples."
  ].join("\n");
  validateCommandArguments(command, {}, []);
  const [description, syntax, example, note] = help[command];
  const options = allowed[command].map(name =>
    "--" + name + (booleanNames.has(name) ? "" : " <" + (choices[name] ?? name) + ">"));
  return [
    description, ("Usage: reviewer " + command + " " + syntax).trimEnd(),
    ...(options.length ? ["Options:", ...options.map(option => "  " + option)] : []),
    ...(selectable.has(command) ? ["Omit --feature to select a pair in interactive text mode."] : []),
    ...(note ? [note] : []), ("Example: reviewer " + command + " " + example).trimEnd()
  ].join("\n");
}

export async function main(argv = process.argv.slice(2)) {
  const command = argv[0];
  if (!command || command === "help" || command === "--help") return console.log(usage(command === "help" ? argv[1] : undefined));
  const delimiter = argv.indexOf("--");
  if (argv.slice(1, delimiter < 0 ? argv.length : delimiter).includes("--help")) return console.log(usage(command));
  let parsed;
  try {
    parsed = parseArguments(argv.slice(1));
    validateCommandArguments(command, parsed.options, parsed.passthrough);
  } catch (error) {
    if (Object.hasOwn(allowed, command)) error.message += " Run reviewer " + command + " --help for options.";
    throw error;
  }
  const { options, positionals, passthrough } = parsed;
  if (command === "default-mode") return setDefaultMode(positionals);
  if (command === "notifications") return setNotifications(positionals);
  if (command === "reminders") return reminders(positionals);
  if (command === "terminal") return setTerminal(positionals);
  if (command === "folders") return folders(positionals);
  if (command === "lock") return lock(options, positionals, passthrough);
  if (command === "permissions" && !positionals.length) return permissions();
  if (positionals.length) throw new Error(`Unexpected argument: ${positionals[0]}`);
  if (command === "create") return create(options);
  if (command === "setup") return setup(options);
  if (command === "login") return login(options);
  if (command === "policy") return policy(options, passthrough);
  if (command === "tools") return tools(options, passthrough);
  if (command === "start-pair") return startPair(options, passthrough);
  if (command === "start-coder") return withSessionLock(requireOption(options, "feature"), "claude", (generation) => startCoder(options, passthrough, generation));
  if (command === "start-reviewer") return options.feature
    ? withSessionLock(options.feature, "codex", () => startReviewer(options, passthrough))
    : startReviewer(options, passthrough);
  if (command === "ensure") return void await ensureBridge();
  if (command === "pairs") return listPairs(options);
  if (command === "dashboard") {
    const { dashboard } = await import("./dashboard.mjs");
    return dashboard({ request: dashboardRequest, doctor });
  }
  if (command === "doctor") {
    if (!await doctor(options)) process.exitCode = 1;
    return;
  }
  if (selectable.has(command) && options.feature === undefined) {
    if (options.json || !process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY) {
      throw new Error("--feature is required outside interactive text mode.");
    }
    if (!await endpointHealth()) throw new Error("The review bridge is not running. Start it with 'just server'.");
    options.feature = await pickFeature(await bridgeRequest("/pairs"));
    if (!options.feature) return;
  }
  if (command === "report") return report(options);
  if (command === "watch") return watch(options);
  if (command === "review-options") return reviewOptions(options);
  if (command === "stop") return stop();
  if (command === "update") return update(options);
  throw new Error(`Unknown command: ${command}`);
}

const invokedDirectly = process.argv[1] && canonical(process.argv[1]) === canonical(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
