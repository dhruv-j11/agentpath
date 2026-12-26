// Writer process for the concurrent index test: creates finalized runs and updates the index as runTask does.
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runEventSchema, runResultSchema } from "../../packages/contracts/dist/index.js";
import { RunRepository } from "../../packages/core/dist/index.js";

const [root, count, taskId] = process.argv.slice(2);
const repository = new RunRepository(root);
let written = 0;
for (let position = 0; position < Number(count); position++) {
  const id = randomUUID();
  const at = new Date(Date.parse("2028-01-01T00:00:00.000Z") + position * 1000).toISOString();
  await mkdir(join(root, id));
  const events = [{ type: "run.started", taskId }, { type: "run.finished", status: "cancelled", durationMs: 1 }]
    .map((event, sequence) => JSON.stringify(runEventSchema.parse({ schemaVersion: 1, runId: id, sequence, at, ...event })) + "\n");
  await writeFile(join(root, id, "result.json"), JSON.stringify(runResultSchema.parse({
    schemaVersion: 1, runId: id, taskId, mode: "deterministic", startedAt: at, finishedAt: at, durationMs: 1,
    steps: [], assertions: [], artifacts: [], status: "cancelled",
  })));
  await writeFile(join(root, id, "events.jsonl"), events.join(""));
  await repository.recordInIndex(id);
  written++;
}
console.log(written);
