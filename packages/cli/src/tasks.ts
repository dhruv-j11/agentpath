import { readFile } from "node:fs/promises";
import { taskIssues, taskSchema } from "@agentpath/contracts";
import type { Task } from "@agentpath/contracts";
import { errorCode } from "./local.js";

/** Reads and validates task files, so a typo in the last file fails before any browser starts. */
export async function loadTaskFiles(paths: readonly string[]): Promise<{ file: string; task: Task; document: unknown }[]> {
  const tasks: { file: string; task: Task; document: unknown }[] = [];
  for (const path of paths) {
    const prefix = paths.length > 1 ? `${path}: ` : "";
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(path, "utf8"));
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error(`${prefix}The task file is not valid JSON. Check its syntax or use agentpath init to create an example.`);
      if (errorCode(error) === "ENOENT") throw new Error(`${prefix}Task file not found. Check the path or create a sample with agentpath init.`);
      if (errorCode(error) === "EISDIR") throw new Error(`${prefix}This is a directory, not a task file. Pass the path of a task JSON file.`);
      throw error;
    }
    // An unsupported version is named as such, instead of surfacing as an unrelated field error.
    const version = (raw as { schemaVersion?: unknown } | null)?.schemaVersion;
    if (typeof raw === "object" && raw !== null && version !== undefined && version !== 1) {
      throw new Error(typeof version === "string" && version.trim() === "1"
        ? `${prefix}schemaVersion must be the number 1, not the string "1".`
        : `${prefix}Unsupported task schemaVersion ${JSON.stringify(version)}. This version of AgentPath reads schemaVersion 1.`);
    }
    const input = taskSchema.safeParse(raw);
    if (!input.success) {
      const issues = taskIssues(raw, input.error.issues).map((issue) => `${issue.path.map(String).join(".") || "(task)"} — ${issue.message}`);
      throw new Error(`${prefix}Invalid task configuration\n${issues.join("\n")}`);
    }
    tasks.push({ file: path, task: input.data, document: raw });
  }
  return tasks;
}

