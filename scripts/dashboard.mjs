import { emitKeypressEvents } from "node:readline";
import { on } from "node:events";

// Broker data and diagnostic output must never become terminal instructions.
const clean = value => String(value).replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g, " ");
const clip = (value, width) => value.length <= width ? value : value.slice(0, width - 1) + "~";

function age(createdAt, now) {
  const seconds = Math.max(0, Math.floor((now - Date.parse(createdAt)) / 1000));
  if (!Number.isFinite(seconds)) return "-";
  if (seconds < 60) return seconds + "s";
  if (seconds < 3600) return Math.floor(seconds / 60) + "m";
  if (seconds < 86400) return Math.floor(seconds / 3600) + "h";
  return Math.floor(seconds / 86400) + "d";
}

function rounds(pair) {
  return pair.mode === "auto" ? pair.autoRound + "/" + (pair.autoRoundLimit ?? "inf") : "-";
}

function details(pair, now) {
  const wait = pair.approvalWait;
  const next = wait?.count >= 3 ? "limit reached" : wait?.nextAt === null ? "muted" :
    wait?.nextAt ? "in " + Math.max(0, Math.ceil((Date.parse(wait.nextAt) - now) / 60000)) + "m" : "scheduling";
  return [
    "Feature     " + pair.feature,
    "Reviewer    " + (pair.reviewerConnected ? "connected" : "disconnected"),
    "Mode        " + pair.mode + " / " + pair.activity,
    "Status      " + pair.status,
    "Checkpoint  " + (pair.pending?.id ?? "none"),
    "Age         " + age(pair.pending?.createdAt, now),
    ...(wait ? ["Waiting     " + age(wait.since, now), "Reminders   " + wait.count + "/3", "Next alert  " + next] : []),
    "Rounds      " + rounds(pair),
    "Feedback    " + (pair.feedbackQueued ? "queued" : "none"),
    ...(pair.standby ? ["Standby     " + pair.standby.reason, "Retry       " + (pair.standby.nextRetryAt ?? "manual resume")] : []),
    "Leases      " + pair.leases.length,
    ...pair.leases.map(l => "  " + l.name + "  " + l.mode + "  " + (l.draining ? "cleanup required" : "expires " + l.expiresAt))
  ];
}

async function readPairs(request, signal) {
  const pairs = await request("/pairs", {}, signal);
  return pairs.map(p => ({
    feature: p.feature, mode: p.mode, status: p.status, reviewerConnected: p.reviewerConnected,
    activity: p.activity ?? "active", autoRound: p.autoRound, autoRoundLimit: p.autoRoundLimit,
    pending: p.pending && { id: p.pending.id, createdAt: p.pending.createdAt },
    approvalWait: p.status === "waiting-user" && p.pending?.approvalWait,
    standby: p.standby && { reason: p.standby.reason, nextRetryAt: p.standby.nextRetryAt },
    feedbackQueued: Boolean(p.queuedClaudeContext || p.explicitClaudeMessage),
    leases: (p.leases ?? []).map(({ name, mode, draining, expiresAt }) => ({ name, mode, draining, expiresAt }))
  }));
}

function table(pairs, width, now, selected) {
  const compact = width < 73;
  const nameWidth = Math.max(8, Math.min(32, width - (compact ? 27 : 61)));
  const line = (marker, name, mode, status, connected, elapsed, round, leases) => {
    const prefix = marker + clip(name, nameWidth).padEnd(nameWidth) + "  " + mode.padEnd(7) + status.padEnd(16);
    return compact ? prefix : prefix + connected.padEnd(10) + elapsed.padEnd(8) + round.padEnd(10) + leases;
  };
  return [
    line("  ", "FEATURE", "MODE", "STATE", "REVIEWER", "AGE", "ROUNDS", "LEASES"),
    ...pairs.map(p => line(p.feature === selected ? "> " : "  ", p.feature, p.mode,
      p.activity === "active" ? p.status : p.activity, p.reviewerConnected ? "online" : "offline",
      age(p.pending?.createdAt, now), rounds(p), p.leases.length))
  ];
}

function summary(pairs) {
  return pairs.length + " pairs   " + pairs.filter(p => p.reviewerConnected).length + " connected   " +
    pairs.filter(p => p.status === "waiting-user").length + " waiting   " +
    pairs.filter(p => p.activity === "standby").length + " standby";
}

async function panelLines(view, feature, request, doctor, signal) {
  if (view === "Doctor") {
    const lines = [];
    await doctor({ feature }, { write: line => lines.push(line) });
    return lines;
  }
  const { checkpoints } = await request("/report", { feature, json: true, full: false }, signal);
  if (!checkpoints.length) return ["No checkpoints this broker session."];
  return checkpoints.slice().reverse().map(c =>
    "#" + (c.checkpointSequence ?? c.checkpointId) + "  " + c.status + "  " + c.createdAt +
    (c.durationMs == null ? "" : "  " + (c.durationMs / 1000).toFixed(1) + "s"));
}

export async function dashboard({ request, doctor, input = process.stdin, output = process.stdout,
  interval = 2000, term = process.env.TERM, platform = process.platform }) {
  const controller = new AbortController();
  const { signal } = controller;
  if (!input.isTTY || !output.isTTY || term === "dumb") {
    const pairs = await readPairs(request, signal).catch(() => {
      throw new Error("Broker unavailable. Run just doctor to check setup.");
    });
    const lines = [summary(pairs), ...table(pairs, Infinity, Date.now())];
    output.write(lines.map(clean).join("\n") + "\n");
    return;
  }

  let pairs = [], selected, view = "Pairs", offset = 0, panel = [];
  let connection = "Connecting", refreshing = false, revision = 0;
  // Some Windows pseudoconsoles disconnect on leaving the alternate screen.
  // Redraw only the dashboard rows there, preserving earlier terminal output.
  const inline = platform === "win32";
  let previous = "";
  function resetFrame() {
    if (!inline) return "\x1b[H\x1b[2J";
    const up = previous.split("\n").length - 1;
    return "\r" + (up ? "\x1b[" + up + "A" : "") + "\x1b[J";
  }
  function draw() {
    if (signal.aborted) return;
    const width = Math.max(2, (output.columns || 80) - 1);
    const height = Math.max(1, (output.rows || 24) - 1);
    const pair = pairs.find(p => p.feature === selected);
    const now = Date.now();
    const lines = ["REVIEW BRIDGE   " + connection + "   " + new Date(now).toLocaleTimeString()];
    let footer;
    if (view === "Pairs") {
      if (connection === "Connected") lines.push(summary(pairs));
      const size = Math.max(1, height - 4);
      const start = Math.max(0, pairs.indexOf(pair) - size + 1);
      if (pairs.length) lines.push(...table(pairs.slice(start, start + size), width, now, selected));
      else lines.push(connection === "Connected" ? "No pairs yet. Start one with just pair <feature>." :
        "Waiting for broker. Use just server to start it.");
      footer = "Up/Down select   Enter details   R report   D doctor   Q quit";
    } else {
      lines.push(view + " / " + selected);
      const content = view === "Details" ? details(pair, now) : panel;
      const wrapped = content.flatMap(line => {
        const chunks = [];
        for (let i = 0; i < line.length; i += width) chunks.push(line.slice(i, i + width));
        return chunks;
      });
      const size = Math.max(1, height - 3);
      offset = Math.max(0, Math.min(offset, wrapped.length - size));
      lines.push(...wrapped.slice(offset, offset + size));
      footer = "Esc back   Up/Down scroll   R report   D doctor   Q quit";
    }
    if (width < 62) footer = view === "Pairs" ? "Up/Dn Enter R D Q quit" : "Esc back Up/Dn scroll Q quit";
    const display = height < 5 || width < 35 ? ["Resize terminal / Q quit"] :
      [...lines, ""].slice(0, height - 1).concat(footer);
    const frame = display.map(line => clip(clean(line), width)).join("\r\n");
    if (frame !== previous) output.write(resetFrame() + frame);
    previous = frame;
  }

  function show(next) {
    view = next;
    offset = 0;
    const ticket = ++revision;
    if (view === "Report" || view === "Doctor") {
      panel = ["Loading..."];
      panelLines(view, selected, request, doctor, signal)
        .catch(() => ["Unavailable. Check the broker and try again."])
        .then(lines => {
          if (ticket !== revision || signal.aborted) return;
          panel = lines;
          draw();
        });
    }
  }

  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    try {
      const current = await readPairs(request, signal);
      pairs = current;
      if (!pairs.some(p => p.feature === selected)) {
        selected = pairs[0]?.feature;
        show("Pairs");
      }
      connection = "Connected";
    } catch {
      connection = "Offline / retrying";
      pairs = [];
      show("Pairs");
    } finally {
      refreshing = false;
    }
    draw();
  }

  const raw = input.isRaw, flowing = input.readableFlowing;
  const stop = () => controller.abort();
  let timer;
  try {
    output.write((inline ? "" : "\x1b[?1049h") + "\x1b[?25l");
    emitKeypressEvents(input);
    input.setRawMode(true);
    output.on("resize", draw);
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    const keys = on(input, "keypress", { signal, close: ["end", "close"] });
    input.resume();
    draw();
    void refresh();
    timer = setInterval(refresh, interval);
    for await (const [, key] of keys) {
      const name = key?.name;
      if (name === "q" || (key?.ctrl && name === "c")) break;
      if (name === "escape") show("Pairs");
      else if (name === "up" || name === "down") {
        const step = name === "up" ? -1 : 1;
        if (view !== "Pairs") offset += step;
        else if (pairs.length) {
          const index = pairs.findIndex(p => p.feature === selected);
          selected = pairs[(index + step + pairs.length) % pairs.length].feature;
        }
      } else if (pairs.length && (name === "return" || name === "enter")) show("Details");
      else if (pairs.length && name === "r") show("Report");
      else if (pairs.length && name === "d") show("Doctor");
      draw();
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    clearInterval(timer);
    controller.abort();
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    output.off("resize", draw);
    input.setRawMode(Boolean(raw));
    if (!flowing) input.pause();
    output.write(inline ? resetFrame() + "\x1b[?25h" : "\x1b[?25h\x1b[?1049l");
  }
}
