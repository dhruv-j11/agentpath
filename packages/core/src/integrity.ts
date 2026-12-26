import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { integrityRecordSchema, runEventSchema, runIdSchema, SCHEMA_VERSION } from "@agentpath/contracts";
import type { IntegrityRecord, IntegrityReport } from "@agentpath/contracts";
import { isMissing, parseRecord, readLocalFile } from "./local-files.js";
import { LIVENESS_FILE } from "./liveness.js";

export const INTEGRITY_FILE = "integrity.json";
const EVENTS_FILE = "events.jsonl";
/** Files that are mutable by design or covered specially, so they are not individually digested. */
const UNSEALED = new Set([INTEGRITY_FILE, LIVENESS_FILE, EVENTS_FILE]);
// Digests stream in 1 MiB chunks, so these bound time, not memory. They are far above any capped artifact:
// a seal that throws leaves a run without its terminal event, so the limits must never be reached in practice.
const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_EVENTS_BYTES = 256 * 1024 * 1024;
const MAX_FILES = 2000;

export function sha256(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

type Entry = { path: string; kind: "file" | "directory" | "other" };

/** Lists the run directory without following symbolic links. */
async function walk(directory: string, prefix = "", depth = 0): Promise<Entry[]> {
  const entries: Entry[] = [];
  for (const item of await readdir(join(directory, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${item.name}` : item.name;
    if (item.isDirectory() && depth < 4) {
      entries.push({ path, kind: "directory" }, ...await walk(directory, path, depth + 1));
    } else entries.push({ path, kind: item.isFile() ? "file" : "other" });
    if (entries.length > MAX_FILES) throw new Error("The run directory has too many entries to seal.");
  }
  return entries;
}

async function digestFile(path: string, limit = MAX_FILE_BYTES) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > limit) throw new Error("The file cannot be sealed.");
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(1024 * 1024);
    let bytes = 0;
    for (;;) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, bytes);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
      bytes += bytesRead;
    }
    return { bytes, sha256: hash.digest("hex") };
  } finally {
    await file.close();
  }
}

/** Records digests for every finalized file. Call before the terminal event is appended. */
export async function sealRun(directory: string, runId: string): Promise<IntegrityRecord> {
  const files = [];
  for (const entry of await walk(directory)) {
    if (entry.kind !== "file" || UNSEALED.has(entry.path) || entry.path.endsWith(".tmp")) continue;
    files.push({ path: entry.path, ...await digestFile(join(directory, entry.path)) });
  }
  return integrityRecordSchema.parse({
    schemaVersion: SCHEMA_VERSION, runId, algorithm: "sha256", state: "sealed", sealedAt: new Date().toISOString(),
    files: files.sort((a, b) => a.path.localeCompare(b.path)),
    events: await digestFile(join(directory, EVENTS_FILE), MAX_EVENTS_BYTES),
  });
}

export function pendingIntegrity(runId: string): IntegrityRecord {
  return { schemaVersion: SCHEMA_VERSION, runId, algorithm: "sha256", state: "pending" };
}

/** Reads the sidecar. Returns undefined when absent and throws StoredRecordInvalid when malformed. */
export async function readIntegrity(root: string, id: string) {
  try {
    const bytes = await readLocalFile(root, `${runIdSchema.parse(id)}/${INTEGRITY_FILE}`, 1024 * 1024);
    const record = parseRecord(() => integrityRecordSchema.parse(JSON.parse(bytes.toString())));
    return record.runId === id ? record : undefined;
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

async function exists(path: string) {
  try { await lstat(path); return true; }
  catch (error) { if (isMissing(error)) return false; throw error; }
}

/**
 * Compares a run directory with its sealed digests. A consistent result means the files match the recorded
 * manifest. It does not establish who wrote either.
 */
export async function verifyRunIntegrity(root: string, id: string): Promise<IntegrityReport> {
  const directory = join(root, runIdSchema.parse(id));
  const report = (status: IntegrityReport["status"], issues: IntegrityReport["issues"] = [], checkedFiles = 0, sealedAt?: string): IntegrityReport =>
    ({ runId: id, status, algorithm: "sha256", checkedFiles, issues, ...(sealedAt ? { sealedAt } : {}) });
  let record: IntegrityRecord | undefined;
  try {
    record = await readIntegrity(root, id);
  } catch {
    return report("sidecar-invalid", [{ path: INTEGRITY_FILE, problem: "unreadable" }]);
  }
  if (!record) {
    // Writers that record liveness create a liveness lease and a pending sidecar together, so a lease without a sidecar
    // means the sidecar was removed. Older recordings have neither.
    return await exists(join(directory, LIVENESS_FILE))
      ? report("sidecar-missing", [{ path: INTEGRITY_FILE, problem: "missing" }])
      : report("legacy");
  }
  if (record.state === "pending") return report("unsealed");

  const issues: IntegrityReport["issues"] = [];
  const sealed = new Map(record.files.map((file) => [file.path, file]));
  for (const file of record.files) {
    try {
      const actual = await digestFile(join(directory, file.path));
      if (actual.sha256 !== file.sha256) {
        issues.push({ path: file.path, problem: actual.bytes < file.bytes ? "truncated" : "modified" });
      }
    } catch (error) {
      issues.push({ path: file.path, problem: isMissing(error) ? "missing" : "unreadable" });
    }
  }

  const events = await eventsProblem(directory, record);
  if (events) issues.push({ path: EVENTS_FILE, problem: events });

  for (const entry of await walk(directory)) {
    if (entry.kind === "directory" || (entry.kind === "file" && (sealed.has(entry.path) || UNSEALED.has(entry.path)))) continue;
    issues.push({ path: entry.path, problem: "unexpected" });
  }
  return report(issues.length ? "mismatch" : "consistent", issues, record.files.length + 1, record.sealedAt);
}

/** The sealed prefix must be unchanged and followed by exactly one terminal event line. */
async function eventsProblem(directory: string, record: Extract<IntegrityRecord, { state: "sealed" }>) {
  let bytes: Buffer;
  try {
    bytes = await readLocalFile(directory, EVENTS_FILE, 16 * 1024 * 1024);
  } catch (error) {
    return isMissing(error) ? "missing" as const : "unreadable" as const;
  }
  if (bytes.length < record.events.bytes) return "truncated" as const;
  if (sha256(bytes.subarray(0, record.events.bytes)) !== record.events.sha256) return "modified" as const;
  const rest = bytes.subarray(record.events.bytes).toString();
  const lines = rest.split("\n");
  if (lines.length !== 2 || lines[1] !== "") return "modified" as const;
  try {
    const event = runEventSchema.parse(JSON.parse(lines[0] ?? ""));
    if (event.type !== "run.finished" || event.runId !== record.runId) return "modified" as const;
  } catch {
    return "modified" as const;
  }
}

/** Checks one artifact's bytes against the sealed digest, for validation on read. */
export function artifactMatchesSeal(record: IntegrityRecord | undefined, path: string, bytes: Uint8Array) {
  if (!record || record.state !== "sealed") return true;
  const sealed = record.files.find((file) => file.path === path);
  return sealed !== undefined && sealed.bytes === bytes.length && sealed.sha256 === sha256(bytes);
}
