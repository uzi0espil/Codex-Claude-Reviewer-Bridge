import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";

const filename = fileURLToPath(import.meta.url);

export function reportStatus(app, state, output = process.stdout) {
  output.write(`\x1b]7501;state=${state}:app=${app}\x1b\\`);
}

export function herdrServerSpec({ executable, root, instanceId }) {
  const instance = createHash("sha256").update(String(instanceId ?? root)).digest("hex").slice(0, 12);
  return {
    command: executable,
    args: [
      "run", "--json", "--bg", "--no-parent", "--outlive-parent", "--cwd", root,
      "--name", `b-${instance}-server`,
      "--label", `herdr.space=bridge-${instance}-server`,
      "--label", `herdr.tab=bridge-${instance}-server`,
      "--label", `bridge.instance=${instance}`, "--label", "bridge.role=server",
      "--", process.execPath, path.join(root, "dist", "broker.js")
    ]
  };
}

export function herdrServerRecovery(address) {
  return `After checking that terminal ${address} has no work you need, run 'hc kill ${address}' and 'hc rm ${address}', then retry.`;
}

function isBrokerCommand(argv, brokerPath) {
  if (!Array.isArray(argv) || argv.length !== 2 || typeof argv[0] !== "string" ||
      typeof argv[1] !== "string" || !path.isAbsolute(argv[1])) return false;
  const normalize = (value) => process.platform === "win32" ? path.normalize(value).toLowerCase() : path.normalize(value);
  return normalize(path.basename(argv[0])) === normalize(path.basename(process.execPath)) &&
    normalize(argv[1]) === normalize(brokerPath);
}

export async function launchHerdrServer(options) {
  if (!options.executable) throw new Error("Independent bridge startup requires hc on PATH. Start the bridge from a long-lived context or install hc.");
  const help = options.run(options.executable, ["run", "--help"]).stdout;
  if (!["--bg", "--no-parent", "--outlive-parent", "--label"].every((flag) => help.includes(flag))) {
    throw new Error("hc lacks the options required for an independent bridge server. Update hc before retrying.");
  }
  const spec = herdrServerSpec(options);
  const name = spec.args[spec.args.indexOf("--name") + 1];
  const live = JSON.parse(options.run(options.executable, ["ls", "--json"]).stdout);
  if (!Array.isArray(live.terminals)) throw new Error("hc returned an unsupported terminal listing.");
  const existing = live.terminals.find((terminal) => terminal.state === "live" && terminal.name === name &&
    typeof terminal.address === "string" && /^t[a-z0-9]+$/i.test(terminal.address));
  let address;
  if (existing) {
    let terminal;
    try { terminal = JSON.parse(options.run(spec.command, ["get", existing.address, "--json"]).stdout); }
    catch (error) {
      throw new Error(`Could not inspect Herdr server terminal ${existing.address}: ${error.message}. ${herdrServerRecovery(existing.address)}`);
    }
    if (terminal?.state !== "finished") {
      const brokerPath = spec.args.at(-1);
      const matchesLabels = spec.args.filter((argument) => argument.startsWith("bridge.")).every((label) => {
        const [key, value] = label.split("=");
        return terminal?.labels?.[key] === value;
      });
      if (terminal?.state !== "live" || terminal.address !== existing.address || terminal.name !== name || !matchesLabels ||
          !isBrokerCommand(terminal.argv, brokerPath) ||
          (terminal.foreground?.argv && !isBrokerCommand(terminal.foreground.argv, brokerPath))) {
        throw new Error(`Herdr terminal ${existing.address} is using the bridge server name but is not running a verified broker. ${herdrServerRecovery(existing.address)}`);
      }
      address = existing.address;
    }
  }
  if (!address) {
    // An ambiguous reply must never fall back to a terminal-owned broker.
    try {
      const started = JSON.parse(options.run(spec.command, spec.args).stdout);
      if (started.error || typeof started.address !== "string" || !/^t[a-z0-9]+$/i.test(started.address)) {
        throw new Error(JSON.stringify(started.error ?? started));
      }
      address = started.address;
    } catch (error) {
      throw new Error(`Independent bridge launch could not be confirmed: ${error.message}. Check 'hc ls --json' and retry; no in-terminal fallback was started.`);
    }
  }
  await nameHerdrWorkspace({ ...options, feature: "review-bridge", addresses: [address] });
  // Desktop adoption can enable keep automatically. A dead broker must stay visibly stopped.
  options.run(options.executable, ["keep", address, "--off"]);
  console.log(`Shared review bridge terminal: ${address} (review-bridge). Keep it open while any pair needs reviews.`);
  return address;
}

export function herdrPairSpecs({ executable, root, projectRoot, instanceId, feature, coderArgs, reviewerArgs }) {
  const instance = createHash("sha256").update(String(instanceId ?? root)).digest("hex").slice(0, 12);
  const task = createHash("sha256").update(feature).digest("hex").slice(0, 12);
  return [["claude", coderArgs], ["codex", reviewerArgs]].map(([role, childArgs]) => ({
    command: executable,
    role,
    args: [
      "run", "--json", "--bg", "--no-parent", "--keep", "--cwd", projectRoot,
      "--name", `b-${instance}-${task.slice(0, 8)}-${role}`,
      "--label", `herdr.space=bridge-${instance}-${task}`, "--label", `herdr.tab=bridge-${instance}-${task}`,
      "--label", `bridge.instance=${instance}`, "--label", `bridge.feature=${task}`, "--label", `bridge.role=${role}`,
      "--", process.execPath, path.join(root, "scripts", "herdr.mjs"), "child",
      Buffer.from(JSON.stringify(childArgs), "utf8").toString("base64")
    ]
  }));
}

export async function launchHerdrPair(options) {
  const warn = options.warn ?? console.warn;
  const fallback = options.platform === "win32" || (!options.platform && process.platform === "win32")
    ? "Windows Terminal (or console fallback)" : "the system terminal";
  const fail = (reason) => { warn(`Warning: Herdr is unavailable: ${reason}. Falling back to ${fallback}. Saved terminal preference is unchanged.`); return false; };
  if (!options.executable) return fail("hc was not found on PATH");
  let live;
  try {
    // Discover before starting either agent, so missing/incompatible hc is safe to fall back from.
    const help = options.run(options.executable, ["run", "--help"]).stdout;
    if (!["--bg", "--no-parent", "--label", "--keep"].every((flag) => help.includes(flag))) return fail("hc lacks required run options");
    live = JSON.parse(options.run(options.executable, ["ls", "--json"]).stdout);
    if (!Array.isArray(live.terminals)) return fail("hc returned an unsupported terminal listing");
  } catch (error) { return fail(error.message); }
  if (options.ensureServer) await options.ensureServer();
  let attempted = false;
  const specs = herdrPairSpecs(options);
  const addresses = [];
  for (const spec of specs) {
    const name = spec.args[spec.args.indexOf("--name") + 1];
    const existing = live.terminals.find((terminal) => terminal.state === "live" && terminal.name === name);
    if (existing) {
      addresses.push(existing.address);
      console.log(`Reusing Herdr ${spec.role} terminal ${existing.address}.`);
      continue;
    }
    attempted = true;
    try {
      const started = JSON.parse(options.run(spec.command, spec.args).stdout);
      if (started.error) throw new Error(JSON.stringify(started.error));
      if (typeof started.address !== "string") throw new Error("hc returned no terminal address");
      addresses.push(started.address);
      console.log(`Started Herdr ${spec.role} terminal for '${options.feature}'.`);
    } catch (error) {
      // A failed reply can arrive after hc created a terminal. Never launch duplicate agents.
      throw new Error(`Herdr ${spec.role} launch could not be confirmed: ${error.message}. Check 'hc ls --json' and retry the same pair; existing labelled terminals are reused. Automatic fallback was skipped to avoid duplicate sessions.`);
    }
  }
  await nameHerdrWorkspace({ ...options, addresses });
  console.log(`${attempted ? "Opened" : "Reused"} paired Herdr terminals for '${options.feature}'. View them in the Herdr app.`);
  return true;
}

export async function nameHerdrWorkspace({ appExecutable, run, feature, addresses, warn = console.warn, attempts = 20 }) {
  if (!appExecutable) {
    warn("Warning: Herdr terminals are running, but workspace naming requires herdr-app on PATH. Retry the same pair after making the desktop CLI available.");
    return;
  }
  try {
    // Desktop adoption follows core terminal creation asynchronously. Use the
    // returned terminal addresses, including pre-existing pairs, to find the space.
    for (let attempt = 0; attempt < attempts; attempt++) {
      const { spaces } = JSON.parse(run(appExecutable, ["ls"]).stdout);
      const workspace = spaces?.find((space) => addresses.every((address) =>
        space.tabs?.some((tab) => tab.terminals?.some((terminal) => terminal.terminal === address))));
      if (workspace) {
        // Do not rename an old instance-wide space containing other feature tabs.
        const tabs = workspace.tabs.filter((tab) => tab.terminals?.some((terminal) => addresses.includes(terminal.terminal)));
        if (workspace.tabs.length !== tabs.length) throw new Error("the existing workspace is shared by other features; rename it manually or start a new feature");
        if (workspace.name !== feature) {
          const result = JSON.parse(run(appExecutable, ["do", "space.rename", "--id", workspace.id, "--name", feature]).stdout);
          if (result.error) throw new Error(JSON.stringify(result.error));
        }
        return;
      }
      if (attempt + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error("the desktop app has not adopted the pair's terminals; open Herdr and retry the same pair");
  } catch (error) {
    // Naming cannot undo terminal creation; falling back here would duplicate agents.
    warn(`Warning: Herdr terminals are running, but workspace naming failed: ${error.message}.`);
  }
}

/** Observe actual app-server events, including bridge-injected turns, without parsing screen output. */
export async function statusRelay(upstreamUrl, emit = (state) => reportStatus("codex", state)) {
  const { WebSocket, WebSocketServer } = await import("ws");
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
  const sockets = new Set();
  server.on("connection", (downstream) => {
    const upstream = new WebSocket(upstreamUrl);
    sockets.add(downstream); sockets.add(upstream);
    const queue = [];
    const requests = new Set();
    downstream.on("message", (data) => {
      const raw = data.toString();
      try {
        const message = JSON.parse(raw);
        if (requests.delete(message.id) && !requests.size) emit("working");
      } catch { /* Protocol validation belongs to Codex. */ }
      if (upstream.readyState === WebSocket.OPEN) upstream.send(raw);
      else if (upstream.readyState === WebSocket.CONNECTING) queue.push(raw);
    });
    upstream.on("open", () => { for (const raw of queue) upstream.send(raw); queue.length = 0; });
    upstream.on("message", (data) => {
      const raw = data.toString();
      try {
        const message = JSON.parse(raw);
        if (message.method === "turn/started") emit("working");
        if (message.method === "turn/completed") emit(message.params?.turn?.status === "failed" ? "error" : "done");
        if (message.id !== undefined && /(?:requestApproval|requestUserInput)$/.test(message.method ?? "")) {
          requests.add(message.id); emit("blocked");
        }
      } catch { /* Forward unmodified. */ }
      if (downstream.readyState === WebSocket.OPEN) downstream.send(raw);
    });
    for (const [source, target] of [[downstream, upstream], [upstream, downstream]]) {
      source.on("error", () => { emit("error"); target.close(); });
      source.on("close", () => { sockets.delete(source); target.close(); });
    }
  });
  return {
    url: `ws://127.0.0.1:${server.address().port}`,
    close() { for (const socket of sockets) socket.terminate(); server.close(); }
  };
}

export async function runReviewer(invocation, cwd) {
  const encodedArgs = invocation.env.REVIEWER_EXTERNAL_ARGUMENTS;
  const args = encodedArgs ? JSON.parse(encodedArgs) : [...invocation.args];
  const remote = args.indexOf("--remote");
  const relay = remote >= 0 ? await statusRelay(args[remote + 1]) : undefined;
  if (relay) args[remote + 1] = relay.url;
  reportStatus("codex", "blocked");
  try {
    const child = spawn(invocation.command, encodedArgs ? invocation.args : args, {
      cwd, stdio: "inherit", env: encodedArgs ? { ...invocation.env, REVIEWER_EXTERNAL_ARGUMENTS: JSON.stringify(args) } : invocation.env
    });
    const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", (code) => resolve(code ?? 1)); });
    if (code !== 0) throw new Error(`codex exited with code ${code}.`);
  } finally { relay?.close(); }
}

// Node resolves the module URL through symlinks, but argv retains the launch path
// (notably macOS /var versus /private/var). Compare the actual files.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(filename) && process.argv[2] === "child") {
  process.env.REVIEW_BRIDGE_TERMINAL = "herdr";
  // Finish evaluating this module before main imports its status helpers again.
  void import("./reviewer.mjs")
    .then(({ main }) => main(JSON.parse(Buffer.from(process.argv[3], "base64").toString("utf8"))))
    .catch((error) => { reportStatus("bridge", "error"); console.error(error.message); process.exitCode = 1; });
}
