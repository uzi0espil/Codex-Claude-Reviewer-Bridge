import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { dashboard } from "../dashboard.mjs";

const alpha = {
  feature: "alpha", status: "waiting-user", reviewerConnected: true, mode: "auto",
  autoRound: 2, autoRoundLimit: 5, pending: { id: "cp1", createdAt: new Date(Date.now() - 150000).toISOString(),
    approvalWait: { since: new Date(Date.now() - 90000).toISOString(), count: 1, nextAt: null },
    claudeMessage: "private handoff" },
  explicitClaudeMessage: { preview: "private message" },
  leases: [{ name: "shared-build", mode: "exclusive", draining: "expired" }]
};
const beta = { feature: "beta", activity: "standby", mode: "manual", status: "idle", reviewerConnected: false };

test("redirected dashboard prints one plain metadata snapshot", async () => {
  const calls = [];
  let text = "";
  await dashboard({
    input: {}, output: { write: value => { text += value; } },
    request: async route => { calls.push(route); return [alpha, beta]; }
  });
  assert.deepEqual(calls, ["/pairs"]);
  assert.match(text, /alpha +auto +waiting-user +online +2m +2\/5 +1/);
  assert.match(text, /beta +manual +standby +offline/);
  assert.doesNotMatch(text, /private|\x1b/);
  await assert.rejects(dashboard({ input: {}, request: async () => { throw Error("secret"); } }), /Broker unavailable/);
});

function terminal(t, request, doctor, platform = "linux") {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = mode => { input.isRaw = mode; };
  const output = new PassThrough();
  Object.assign(output, { isTTY: true, columns: 80, rows: 20 });
  let screen = "";
  output.setEncoding("utf8");
  output.on("data", chunk => { screen += chunk; });
  const result = dashboard({ input, output, request, doctor, interval: 15, term: "xterm", platform });
  t.after(async () => { input.end(); await result; });
  const frame = () => screen.split(/\x1b\[2?J/).at(-1);
  async function see(pattern) {
    for (let i = 0; i < 150 && !pattern.test(frame()); i++) await delay(10);
    assert.match(frame(), pattern);
  }
  return { input, output, result, see, frame, all: () => screen };
}

test("Windows redraws inline and restores the cursor on quit", async t => {
  const ui = terminal(t, async () => [alpha], undefined, "win32");
  await ui.see(/> alpha/);
  ui.input.write("q");
  await ui.result;
  assert.doesNotMatch(ui.all(), /1049/);
  assert.ok(ui.all().endsWith("\x1b[?25h"));
});

test("selection survives reorder and reconnect, with clean quit and safe details", async t => {
  let pairs = [];
  const ui = terminal(t, async () => {
    if (!pairs) throw Error("private error");
    return pairs;
  });
  await ui.see(/No pairs/);
  pairs = [beta, alpha];
  await ui.see(/> beta/);
  assert.match(ui.frame(), /ROUNDS +LEASES/);
  assert.match(ui.frame(), /2m +2\/5 +1/);
  ui.input.write("\x1b[B");
  await ui.see(/> alpha/);
  pairs = null;
  await ui.see(/Offline/);
  assert.doesNotMatch(ui.frame(), /alpha/);
  pairs = [alpha, beta];
  await ui.see(/> alpha/);
  ui.input.write("\r");
  await ui.see(/shared-build +exclusive +cleanup required/);
  assert.match(ui.frame(), /Feedback +queued/);
  assert.match(ui.frame(), /Waiting +1m/);
  assert.match(ui.frame(), /Reminders +1\/3/);
  assert.match(ui.frame(), /Next alert +muted/);
  ui.output.columns = 40;
  ui.output.emit("resize");
  assert.ok(ui.frame().split("\r\n").every(row => row.length < 40));
  pairs = [beta];
  await ui.see(/> beta/);
  ui.input.write("q");
  await ui.result;
  assert.equal(ui.input.isRaw, false);
  assert.equal(ui.input.isPaused(), true);
  assert.equal(ui.input.listenerCount("keypress"), 0);
  assert.equal(ui.output.listenerCount("resize"), 0);
  assert.doesNotMatch(ui.all(), /private/);
  assert.ok(ui.all().endsWith("\x1b[?25h\x1b[?1049l"));
});

test("doctor and metadata report use the selected feature and discard stale responses", async t => {
  let resolveReport;
  const calls = [];
  const ui = terminal(t, async (route, body) => {
    if (route === "/pairs") return [alpha, beta];
    calls.push([route, body]);
    return new Promise(resolve => { resolveReport = resolve; });
  }, async ({ feature }, { write }) => write("checked " + feature + "\x1b[31m"));
  await ui.see(/> alpha/);
  ui.input.write("\x1b[Br");
  await ui.see(/Report \/ beta/);
  assert.deepEqual(calls, [["/report", { feature: "beta", json: true, full: false }]]);
  ui.input.write("d");
  await ui.see(/checked beta/);
  resolveReport({ checkpoints: [] });
  await delay(25);
  assert.match(ui.frame(), /checked beta/);
  assert.doesNotMatch(ui.all(), /\x1b\[31m/);
  ui.input.write("r");
  await ui.see(/Loading/);
  resolveReport({ checkpoints: [{ checkpointSequence: 4, status: "passed", createdAt: "today", codexResponse: "private" }] });
  await ui.see(/#4 +passed/);
  assert.doesNotMatch(ui.all(), /private/);
  ui.input.write("\x03");
  await ui.result;
  assert.equal(ui.input.isRaw, false);
});
