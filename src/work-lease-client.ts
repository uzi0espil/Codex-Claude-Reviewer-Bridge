import { ChildProcess, spawnSync } from "node:child_process";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { bridgeRequest } from "./bridge-client.js";
import { WorkLease } from "./types.js";

type LeaseBinding = Pick<WorkLease, "feature" | "holder" | "name" | "id">;
type LeaseRequest = Omit<LeaseBinding, "id"> & {
  projectRoot?: string;
  mode: WorkLease["mode"];
  minutes?: number;
  generation: string;
  requestId: string;
  wait: boolean;
};

function isTransient(error: NodeJS.ErrnoException & { status?: number }): boolean {
  return error instanceof TypeError || ["TimeoutError", "SyntaxError"].includes(error.name) ||
    error.code === "ENOENT" || error.status === 401 || error.status === 503;
}

export function leaseBinding(lease: WorkLease): LeaseBinding {
  return { feature: lease.feature, holder: lease.feature ? undefined : lease.holder, name: lease.name, id: lease.id };
}

export async function acquireWorkLease(body: LeaseRequest, signal: AbortSignal): Promise<WorkLease> {
  for (;;) {
    const requestSignal = body.wait ? signal : AbortSignal.any([signal, AbortSignal.timeout(2_000)]);
    try { return await bridgeRequest<WorkLease>("/lock/acquire", body, requestSignal); }
    catch (error) {
      if (!body.wait || signal.aborted || !isTransient(error as NodeJS.ErrnoException)) throw error;
      await delay(500, undefined, { signal });
    }
  }
}

export async function waitForLeaseLoss(lease: WorkLease, ownerAlive: () => boolean, signal: AbortSignal): Promise<string | undefined> {
  const binding = leaseBinding(lease);
  while (!signal.aborted) {
    if (Date.now() >= Date.parse(lease.expiresAt)) return "Work lease expired.";
    if (!ownerAlive()) return "Work lease owner exited.";
    try {
      await bridgeRequest("/lock/check", binding, AbortSignal.any([signal, AbortSignal.timeout(1_000)]));
    } catch (error) {
      if (signal.aborted) return;
      if (!isTransient(error as NodeJS.ErrnoException)) return (error as Error).message;
      // Broker outages leave the persisted grant in place. The local deadline still applies.
    }
    try { await delay(250, undefined, { signal }); }
    catch (error) { if (!signal.aborted) throw error; }
  }
}

export async function releaseWorkLease(binding: LeaseBinding): Promise<WorkLease | undefined> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await bridgeRequest<WorkLease>("/lock/release", binding, AbortSignal.timeout(1_000));
    } catch (cause) {
      const error = cause as NodeJS.ErrnoException & { status?: number };
      if (error.status === 404) return undefined;
      if (attempt >= 9 || !isTransient(error)) throw error;
      await delay(500);
    }
  }
}

export function processGroupAlive(pid: number, signal = process.kill): boolean {
  try { signal(-pid, 0); return true; }
  catch (cause) {
    const error = cause as NodeJS.ErrnoException;
    if (error.code === "ESRCH") return false;
    // macOS may report EPERM while the last member is exiting.
    if (error.code === "EPERM") return true;
    throw error;
  }
}

export async function stopLeaseProcessGroup(pid: number, signal = process.kill, pause = delay): Promise<void> {
  let signalled = false;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (!signalled) {
      try {
        signal(-pid, "SIGKILL");
        signalled = true;
      } catch (cause) {
        const error = cause as NodeJS.ErrnoException;
        if (error.code === "ESRCH") return;
        if (error.code !== "EPERM") throw error;
      }
    }
    if (!processGroupAlive(pid, signal)) return;
    await pause(100);
  }
  throw new Error("Could not confirm that the workload process group stopped.");
}

export async function stopLeaseCommand(child: ChildProcess): Promise<void> {
  if (!child.pid) return;
  if (process.platform === "win32") {
    const taskkill = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    const result = spawnSync(taskkill, ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
    if (result.error || result.status !== 0) throw new Error("Could not confirm that the Windows workload tree stopped.");
    return;
  }
  await stopLeaseProcessGroup(child.pid);
}
