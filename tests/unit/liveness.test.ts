import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { evaluateLiveness, hostDigest, probeProcess, RunRepository } from "../../packages/core/dist/index.js";
import type { RunLivenessRecord } from "../../packages/contracts/dist/index.js";
import { seedLease, seedRun } from "../support/seed.js";

const started = new Date(Date.now() - process.uptime() * 1000);
const heartbeatAt = new Date("2026-06-01T00:00:00.000Z");
const record = (patch: Partial<RunLivenessRecord> = {}): RunLivenessRecord => ({
  schemaVersion: 1, runId: randomUUID(), state: "active",
  owner: { pid: 4242, hostDigest: hostDigest(), processStartedAt: started.toISOString(), instance: randomUUID() },
  heartbeatAt: heartbeatAt.toISOString(), intervalMs: 2000, ttlMs: 15_000, sequence: 3, ...patch,
});
const fresh = { now: () => heartbeatAt.getTime() + 1_000 };
const expired = { now: () => heartbeatAt.getTime() + 60_000 };

describe("liveness evaluation", () => {
  it("separates fresh, stale, and abandoned leases without treating staleness as a crash", async () => {
    expect(await evaluateLiveness(undefined)).toEqual({ state: "unknown", reason: "no-liveness-record" });
    expect(await evaluateLiveness(record(), { ...fresh, probe: async () => { throw new Error("not called"); } }))
      .toMatchObject({ state: "active", reason: "heartbeat-fresh", expiresAt: "2026-06-01T00:00:15.000Z" });
    expect(await evaluateLiveness(record(), { ...expired, probe: async () => ({ alive: false }) }))
      .toMatchObject({ state: "abandoned", reason: "owner-exited" });
    expect(await evaluateLiveness(record(), { ...expired, probe: async () => ({ alive: true, startedAt: started.getTime() + 500 }) }))
      .toMatchObject({ state: "stale", reason: "heartbeat-expired" });
    expect(await evaluateLiveness(record(), { ...expired, probe: async () => ({ alive: true, startedAt: started.getTime() + 3_600_000 }) }))
      .toMatchObject({ state: "abandoned", reason: "owner-pid-reused" });
    expect(await evaluateLiveness(record(), { ...expired, probe: async () => ({ alive: true }) }))
      .toMatchObject({ state: "stale", reason: "owner-unverifiable" });
    expect(await evaluateLiveness(record(), { ...expired, probe: async () => { throw new Error("probe failed"); } }))
      .toMatchObject({ state: "stale", reason: "owner-unverifiable" });
    expect(await evaluateLiveness(record({ owner: { ...record().owner, hostDigest: "0".repeat(64) } }), { ...expired, probe: async () => ({ alive: false }) }))
      .toMatchObject({ state: "stale", reason: "owner-other-host" });
    expect(await evaluateLiveness(record({ state: "released" }), fresh)).toMatchObject({ state: "abandoned", reason: "released-without-verdict" });
  });

  it("probes this process and reads a start time close to the recorded one", async () => {
    const self = await probeProcess(process.pid);
    expect(self.alive).toBe(true);
    if (process.platform === "darwin" || process.platform === "linux") {
      expect(Math.abs(self.startedAt! - started.getTime())).toBeLessThan(3_000);
    }
  });
});

describe("legacy and malformed leases", () => {
  let root: string;
  beforeAll(async () => { root = await mkdtemp(join(tmpdir(), "agentpath-lease-")); });
  afterAll(async () => { await rm(root, { recursive: true, force: true }); });

  it("keeps a legacy unfinished run incomplete and a malformed lease readable", async () => {
    const repository = new RunRepository(root);
    const legacy = await seedRun(root, { startedAt: new Date(), status: "unfinished" });
    expect((await repository.detail(legacy)).summary).toMatchObject({
      status: "incomplete", liveness: { state: "unknown", reason: "no-liveness-record" },
    });
    const malformed = await seedRun(root, { startedAt: new Date(), status: "unfinished" });
    await writeFile(join(root, malformed, "liveness.json"), "{");
    expect((await repository.detail(malformed)).summary).toMatchObject({
      status: "incomplete", liveness: { state: "unknown", reason: "liveness-record-invalid" },
    });
    const foreign = await seedRun(root, { startedAt: new Date(), status: "unfinished" });
    await seedLease(root, legacy);
    await writeFile(join(root, foreign, "liveness.json"), await import("node:fs/promises").then((fs) => fs.readFile(join(root, legacy, "liveness.json"))));
    expect((await repository.detail(foreign)).summary.liveness?.reason).toBe("liveness-record-invalid");
    // A finalized run ignores its lease entirely.
    const finished = await seedRun(root, { startedAt: new Date(), status: "passed" });
    await mkdir(join(root, finished), { recursive: true });
    await seedLease(root, finished, { heartbeatAt: new Date(0) });
    expect((await repository.detail(finished)).summary).toMatchObject({ status: "passed" });
    expect((await repository.detail(finished)).summary.liveness).toBeUndefined();
  });
});
