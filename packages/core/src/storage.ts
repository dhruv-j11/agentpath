import { randomUUID } from "node:crypto";
import { appendFile, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  runEventSchema, runResultSchema, SCHEMA_VERSION,
} from "@agentpath/contracts";
import type { ArtifactRef, RunEvent, RunResult } from "@agentpath/contracts";

type EventData<T = RunEvent> = T extends RunEvent ? Omit<T, "schemaVersion" | "runId" | "sequence" | "at"> : never;

export class RunStorage {
  readonly artifacts: ArtifactRef[] = [];
  #sequence = 0;

  private constructor(
    readonly runId: string,
    readonly directory: string,
    private readonly onEvent?: (event: RunEvent) => void,
  ) {}

  static async create(runsDirectory = ".agentpath/runs", onEvent?: (event: RunEvent) => void) {
    const runId = randomUUID();
    const root = resolve(runsDirectory);
    const directory = join(root, runId);
    await mkdir(root, { recursive: true, mode: 0o700 });
    if (!(await lstat(root)).isDirectory()) throw new Error("The runs directory must be a real directory.");
    await mkdir(directory, { mode: 0o700 });
    await mkdir(join(directory, "evidence"), { mode: 0o700 });
    return new RunStorage(runId, directory, onEvent);
  }

  path(relative: string): string {
    return join(this.directory, relative);
  }

  async write(relative: string, data: unknown): Promise<void> {
    await writeLocalJson(this.path(relative), data);
  }

  async emit(data: EventData): Promise<void> {
    const event = runEventSchema.parse({
      ...data, schemaVersion: SCHEMA_VERSION, runId: this.runId, sequence: this.#sequence++, at: new Date().toISOString(),
    });
    await appendFile(this.path("events.jsonl"), JSON.stringify(event) + "\n", { mode: 0o600 });
    try {
      this.onEvent?.(event);
    } catch {
      // An observer cannot change the outcome of a run.
    }
  }

  add(kind: ArtifactRef["kind"], path: string): ArtifactRef {
    const ref = { kind, path };
    this.artifacts.push(ref);
    return ref;
  }
}

export async function readRunResult(directory: string): Promise<RunResult> {
  return runResultSchema.parse(JSON.parse(await readFile(join(directory, "result.json"), "utf8")));
}

export async function writeLocalJson(path: string, data: unknown) {
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}
