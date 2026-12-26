import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { hostname } from "node:os";
import { SCHEMA_VERSION, runLivenessRecordSchema } from "@agentpath/contracts";
import type { RunLiveness, RunLivenessRecord } from "@agentpath/contracts";
import { writeLocalJson } from "./storage.js";

export const LIVENESS_FILE = "liveness.json";
export const HEARTBEAT_INTERVAL_MS = 2_000;
export const HEARTBEAT_TTL_MS = 15_000;

export interface LivenessSettings {
  intervalMs?: number;
  ttlMs?: number;
}

const processInstance = randomUUID();
// Wall-clock start of this process, recorded so readers can recognize PID reuse.
const processStartedAt = new Date(Date.now() - process.uptime() * 1000).toISOString();

export function hostDigest(name = hostname()) {
  return createHash("sha256").update(name).digest("hex");
}

/** Periodically rewrites the run's owner lease until the run is released. */
export class RunHeartbeat {
  #timer?: ReturnType<typeof setInterval>;
  #sequence = 0;
  #writes: Promise<void> = Promise.resolve();
  #released = false;
  readonly intervalMs: number;
  readonly ttlMs: number;

  constructor(readonly path: string, readonly runId: string, settings: LivenessSettings = {}) {
    this.intervalMs = settings.intervalMs ?? HEARTBEAT_INTERVAL_MS;
    this.ttlMs = settings.ttlMs ?? HEARTBEAT_TTL_MS;
  }

  async start() {
    await this.#write("active");
    this.#timer = setInterval(() => { void this.#write("active").catch(() => {}); }, this.intervalMs);
    // A heartbeat never keeps a finished CLI process alive.
    this.#timer.unref();
  }

  /** Marks the lease released. Readers then never treat the run as live. */
  async release() {
    if (this.#released) return;
    this.#released = true;
    clearInterval(this.#timer);
    await this.#write("released", true).catch(() => {});
  }

  #write(state: RunLivenessRecord["state"], final = false) {
    const next = this.#writes.then(async () => {
      if (this.#released && !final) return;
      await writeLocalJson(this.path, runLivenessRecordSchema.parse({
        schemaVersion: SCHEMA_VERSION, runId: this.runId, state,
        owner: { pid: process.pid, hostDigest: hostDigest(), processStartedAt, instance: processInstance },
        heartbeatAt: new Date().toISOString(), intervalMs: this.intervalMs, ttlMs: this.ttlMs, sequence: this.#sequence++,
      }));
    });
    // Keep the chain usable after a failed write; the caller decides whether to observe the failure.
    this.#writes = next.catch(() => {});
    return next;
  }
}

export type ProcessProbe = (pid: number) => Promise<{ alive: boolean; startedAt?: number }>;

/** Probes a PID without signalling it. Signal 0 checks existence only. */
export const probeProcess: ProcessProbe = async (pid) => {
  try {
    process.kill(pid, 0);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ESRCH") return { alive: false };
    if (code !== "EPERM") throw error;
  }
  return { alive: true, startedAt: await processStartTime(pid) };
};

async function processStartTime(pid: number): Promise<number | undefined> {
  if (process.platform !== "darwin" && process.platform !== "linux") return undefined;
  return new Promise((resolve) => {
    execFile("ps", ["-o", "lstart=", "-p", String(pid)], { timeout: 1_000, env: { ...process.env, LC_ALL: "C", TZ: process.env.TZ } },
      (error, stdout) => {
        const parsed = error ? Number.NaN : Date.parse(stdout.trim().replace(/\s+/g, " "));
        resolve(Number.isFinite(parsed) ? parsed : undefined);
      });
  });
}

export interface LivenessOptions {
  now?: () => number;
  probe?: ProcessProbe;
  host?: string;
}

/**
 * Interprets an owner lease for a run without a terminal event. An expired lease is only "abandoned" when the
 * owner is on this host and its process is gone or its PID now belongs to a different process.
 * Every other expired lease stays "stale": liveness is uncertain, not a crash.
 */
export async function evaluateLiveness(record: RunLivenessRecord | undefined, options: LivenessOptions = {}): Promise<RunLiveness> {
  if (!record) return { state: "unknown", reason: "no-liveness-record" };
  const heartbeat = Date.parse(record.heartbeatAt);
  const expires = heartbeat + record.ttlMs;
  const times = { heartbeatAt: record.heartbeatAt, expiresAt: new Date(expires).toISOString() };
  if (record.state === "released") return { state: "abandoned", reason: "released-without-verdict", ...times };
  if ((options.now ?? Date.now)() <= expires) return { state: "active", reason: "heartbeat-fresh", ...times };
  if (record.owner.hostDigest !== (options.host ?? hostDigest())) return { state: "stale", reason: "owner-other-host", ...times };
  try {
    const owner = await (options.probe ?? probeProcess)(record.owner.pid);
    if (!owner.alive) return { state: "abandoned", reason: "owner-exited", ...times };
    // `ps` reports whole seconds, so allow a small tolerance before declaring PID reuse.
    if (owner.startedAt !== undefined && Math.abs(owner.startedAt - Date.parse(record.owner.processStartedAt)) > 3_000) {
      return { state: "abandoned", reason: "owner-pid-reused", ...times };
    }
    return { state: "stale", reason: owner.startedAt === undefined ? "owner-unverifiable" : "heartbeat-expired", ...times };
  } catch {
    return { state: "stale", reason: "owner-unverifiable", ...times };
  }
}
