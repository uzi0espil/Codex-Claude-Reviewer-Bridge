import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { bridgeRequest } from "./bridge-client.js";
import { liveProcessLeaseOwner, processLeaseOwner } from "./process-lease-owner.js";
import { featureKey } from "./paths.js";
import type { ReviewToolExecutionResult } from "./review-tools.js";
import type { ReviewToolWork, ReviewToolWorkResult } from "./review-tool-worker.js";
import { acquireWorkLease, leaseBinding, processGroupAlive, releaseWorkLease, stopLeaseCommand, waitForLeaseLoss } from "./work-lease-client.js";

const workerPath = fileURLToPath(new URL("./review-tool-worker.js", import.meta.url));

export interface ReviewerLeaseOptions {
  feature: string;
  name: string;
  ttlMinutes?: number;
}

function remoteCleanupUnconfirmed(result: ReviewToolExecutionResult): boolean {
  const commands = [result.prepare, ...(result.gitHistory?.steps ?? []), result.listSource, result.archiveSource,
    result.copySource, result.execution, ...(result.artifactCopies ?? []).map(({ result }) => result), result.cleanup];
  return commands.some((command) => command?.timedOut || command?.signal) ||
    (result.cleanup !== undefined && result.cleanup.exitCode !== 0);
}

export async function executeLeasedReviewTool(work: ReviewToolWork, options: ReviewerLeaseOptions, signal: AbortSignal) {
  const feature = featureKey(options.feature);
  const owner = { feature, holder: "reviewer" as const };
  const registration = processLeaseOwner(owner);
  const monitor = new AbortController();
  const local = work.recipe.runner.kind === "host";
  let binding: ReturnType<typeof leaseBinding> | undefined;
  let canRelease = true;
  try {
    const deadline = AbortSignal.timeout(30_000);
    const lease = await acquireWorkLease({
      ...owner, name: options.name, projectRoot: work.projectRoot, mode: "shared", minutes: options.ttlMinutes,
      generation: registration.generation, requestId: randomUUID(), wait: true
    }, AbortSignal.any([signal, deadline])).catch((error) => {
      if (!signal.aborted && deadline.aborted) {
        throw new Error(`Timed out waiting for shared lease '${options.name}'. Check 'just lock status' for the blocking workload, then retry.`);
      }
      throw error;
    });
    binding = leaseBinding(lease);
    await bridgeRequest("/lock/arm", binding, AbortSignal.any([signal, AbortSignal.timeout(2_000)]));
    signal.throwIfAborted();
    const ownerAlive = () => liveProcessLeaseOwner({ ...owner, generation: registration.generation });
    if (!ownerAlive() || Date.now() >= Date.parse(lease.expiresAt)) throw new Error("The recipe could not start within its lease.");

    const child = fork(workerPath, [], {
      detached: process.platform !== "win32", stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true
    });
    canRelease = false;
    let response: ReviewToolWorkResult | undefined;
    let workerError: Error | undefined;
    child.once("message", (value: ReviewToolWorkResult) => { response = value; });
    child.on("error", (error) => { workerError = error; });
    const exited = new Promise<{ code: number | null }>((resolve) => {
      child.once("close", (code) => resolve({ code }));
    });
    child.send(work, (error) => {
      if (error) {
        workerError = error;
        // A worker without an input would otherwise remain alive until TTL.
        monitor.abort();
      }
    });
    const loss = waitForLeaseLoss(lease, ownerAlive, AbortSignal.any([signal, monitor.signal]))
      .then((reason) => ({ lost: reason ?? workerError?.message ?? "Reviewer lease run interrupted." }),
        (error: Error) => ({ lost: error.message }));
    const outcome = await Promise.race([exited, loss]);
    if ("lost" in outcome) {
      await stopLeaseCommand(child);
      await exited;
      canRelease = local;
      throw new Error(outcome.lost);
    }

    if (child.pid && process.platform !== "win32" && processGroupAlive(child.pid)) await stopLeaseCommand(child);
    if (outcome.code !== 0 || !response) {
      canRelease = !child.pid || (local && process.platform !== "win32");
      throw workerError ?? new Error("The leased reviewer worker exited without reporting a result.");
    }
    if ("error" in response) {
      canRelease = local;
      throw new Error(response.error);
    }
    canRelease = local || !remoteCleanupUnconfirmed(response.result);
    if (!canRelease) throw new Error("Could not confirm cleanup of the leased Compose workload.");
    signal.throwIfAborted();
    if (Date.now() >= Date.parse(lease.expiresAt)) throw new Error("Reviewer recipe finished after its lease expired.");
    return response.result;
  } catch (error) {
    if (binding && !canRelease) {
      throw new Error(`${(error as Error).message} Lease ${binding.id} remains held for cleanup. Verify the workload has stopped before releasing it.`);
    }
    throw error;
  } finally {
    monitor.abort();
    try { if (binding && canRelease) await releaseWorkLease(binding); }
    finally { registration.close(); }
  }
}
