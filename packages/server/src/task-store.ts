import { lstat, mkdir, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { taskIdSchema, taskSchema } from "@agentpath/contracts";
import type { Task } from "@agentpath/contracts";
import { isInvalidRecord, isMissing, parseRecord, readLocalFile, StoredRecordInvalid, writeLocalJson } from "@agentpath/core";

export const taskBytesLimit = 8 * 1024 * 1024;

export class TaskStore {
  #mutation: Promise<unknown> = Promise.resolve();

  constructor(readonly directory: string) {}

  /** Lists valid tasks. One malformed file is counted instead of hiding every other task. */
  async list() {
    await this.prepare();
    const entries = await readdir(this.directory, { withFileTypes: true });
    const tasks: Task[] = [];
    let unreadable = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const id = entry.name.slice(0, -5);
      if (!taskIdSchema.safeParse(id).success) continue;
      try {
        const task = await this.get(id);
        if (task) tasks.push(task);
      } catch (error) {
        if (!isInvalidRecord(error)) throw error;
        unreadable++;
      }
    }
    return { tasks: tasks.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)), unreadable };
  }

  async get(id: string) {
    const filename = this.filename(id);
    try {
      const bytes = await readLocalFile(this.directory, filename, taskBytesLimit);
      const task = parseRecord(() => taskSchema.parse(JSON.parse(bytes.toString())));
      if (task.id !== id) throw new StoredRecordInvalid("The saved task ID differs from its filename.");
      return task;
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }

  save(task: Task, create: boolean) {
    return this.mutate(async () => {
      await this.prepare();
      const filename = join(this.directory, this.filename(task.id));
      // Existence, not validity: an update overwrites a malformed file, which is how it is repaired.
      const exists = await this.exists(task.id);
      if (create ? exists : !exists) return false;
      await writeLocalJson(filename, task);
      return true;
    });
  }

  remove(id: string) {
    return this.mutate(async () => {
      // A malformed file can be deleted too; it is only counted as unreadable in listings.
      if (!await this.exists(id)) return false;
      await unlink(join(this.directory, this.filename(id)));
      return true;
    });
  }

  /**
   * Whether a task file exists, valid or not. Any entry under the name counts, so a create never replaces it;
   * an entry that is not a regular file (a link or a directory) is refused, never followed or replaced.
   */
  private async exists(id: string) {
    let info;
    try {
      info = await lstat(join(this.directory, this.filename(id)));
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
    if (!info.isFile()) throw new StoredRecordInvalid("The saved task is not a regular file.");
    return true;
  }

  private filename(id: string) {
    return `${taskIdSchema.parse(id)}.json`;
  }

  private async prepare() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(this.directory)).isDirectory()) throw new Error("Invalid local task directory.");
  }

  private mutate<T>(operation: () => Promise<T>) {
    const next = this.#mutation.then(operation);
    this.#mutation = next.catch(() => {});
    return next;
  }
}
