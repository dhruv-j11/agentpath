import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runEventSchema, runLivenessRecordSchema, runResultSchema } from "../../packages/contracts/dist/index.js";
import { hostDigest } from "../../packages/core/dist/index.js";

export type SeedStatus = "passed" | "failed" | "cancelled" | "unfinished";

/** Writes a schema-valid canonical run directory, the same files a real run leaves behind. */
export async function seedRun(root: string, options: {
  id?: string; taskId?: string; startedAt: Date; status: SeedStatus; durationMs?: number;
}) {
  const id = options.id ?? randomUUID();
  const taskId = options.taskId ?? "seeded-task";
  const directory = join(root, id);
  await mkdir(directory, { recursive: true });
  const at = options.startedAt.toISOString();
  const durationMs = options.durationMs ?? 1000;
  const finishedAt = new Date(options.startedAt.getTime() + durationMs).toISOString();
  const operation = { startedAt: at, durationMs: 10, url: "http://127.0.0.1/", evidence: [] };
  const step = { index: 0, action: "navigate" as const, ...operation, status: options.status === "failed" ? "passed" : options.status === "cancelled" ? "cancelled" : "passed" };
  const assertion = { index: 0, assertion: "url" as const, ...operation, status: options.status === "failed" ? "failed" : "passed" };
  const events: Record<string, unknown>[] = [
    { type: "run.started", taskId },
    { type: "step.finished", step },
    ...(options.status === "cancelled" ? [] : [{ type: "assertion.finished", assertion }]),
  ];
  let result;
  if (options.status !== "unfinished") {
    const failure = options.status === "failed" ? {
      category: "ASSERTION_FAILED", location: { phase: "assertion", index: 0, assertion: "url" },
      expected: "URL matches.", observed: "URL differs.", observation: {},
      evidence: [{ kind: "failure", path: "evidence/failure.json" }],
    } : undefined;
    result = runResultSchema.parse({
      schemaVersion: 1, runId: id, taskId, mode: "deterministic", startedAt: at, finishedAt, durationMs,
      steps: [step], assertions: options.status === "cancelled" ? [] : [assertion], artifacts: failure ? [{ kind: "failure", path: "evidence/failure.json" }] : [],
      status: options.status, ...(failure ? { failure } : {}),
    });
    events.push({ type: "run.finished", status: options.status, durationMs, ...(failure ? { failure } : {}) });
  }
  const lines = events.map((event, sequence) => JSON.stringify(runEventSchema.parse({
    schemaVersion: 1, runId: id, sequence, at, ...event,
  })) + "\n");
  await writeFile(join(directory, "events.jsonl"), lines.join(""));
  if (result) await writeFile(join(directory, "result.json"), JSON.stringify(result));
  return id;
}

/** Writes an owner lease, as a running process would. */
export async function seedLease(root: string, id: string, lease: {
  pid?: number; heartbeatAt?: Date; ttlMs?: number; state?: "active" | "released"; host?: string; processStartedAt?: Date;
} = {}) {
  await writeFile(join(root, id, "liveness.json"), JSON.stringify(runLivenessRecordSchema.parse({
    schemaVersion: 1, runId: id, state: lease.state ?? "active",
    owner: {
      pid: lease.pid ?? process.pid, hostDigest: lease.host ?? hostDigest(),
      processStartedAt: (lease.processStartedAt ?? new Date(Date.now() - process.uptime() * 1000)).toISOString(),
      instance: randomUUID(),
    },
    heartbeatAt: (lease.heartbeatAt ?? new Date()).toISOString(), intervalMs: 2000, ttlMs: lease.ttlMs ?? 15_000, sequence: 0,
  })));
}
