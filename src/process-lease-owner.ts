import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runtimeDirectory } from "./paths.js";
import { WorkLease } from "./types.js";

type ProcessOwner = Pick<WorkLease, "feature"> & { holder: NonNullable<WorkLease["holder"]> };
const ownerDirectory = path.join(runtimeDirectory, "lease-owners");
const heartbeatMs = 5_000;

export function processLeaseOwner(owner: ProcessOwner) {
  const generation = randomUUID();
  const filename = path.join(ownerDirectory, `${generation}.json`);
  fs.mkdirSync(ownerDirectory, { recursive: true });
  fs.writeFileSync(filename, JSON.stringify({ ...owner, pid: process.pid }), { flag: "wx", mode: 0o600 });
  const heartbeat = setInterval(() => {
    const now = new Date();
    try { fs.utimesSync(filename, now, now); }
    catch { /* The broker detects loss of the owner registration. */ }
  }, heartbeatMs).unref();
  return {
    generation,
    close() {
      clearInterval(heartbeat);
      fs.rmSync(filename, { force: true });
    }
  };
}

export function liveProcessLeaseOwner(owner: ProcessOwner & { generation: string }): boolean {
  if (!/^[a-f0-9-]{36}$/.test(owner.generation)) return false;
  const filename = path.join(ownerDirectory, `${owner.generation}.json`);
  try {
    const modified = fs.statSync(filename).mtimeMs;
    const now = Date.now();
    if (now - modified > heartbeatMs * 4 || modified < now - os.uptime() * 1_000 - 60_000) return false;
    const saved = JSON.parse(fs.readFileSync(filename, "utf8"));
    if (saved.holder !== owner.holder || saved.feature !== owner.feature ||
        !Number.isSafeInteger(saved.pid) || saved.pid <= 0) return false;
    process.kill(saved.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
