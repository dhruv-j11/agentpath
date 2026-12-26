// Records a persistent Studio review workspace with real Chromium runs for every run state Studio must present.
// Usage (after `pnpm build`): node tests/support/studio-fixtures.ts <empty-workspace-directory>
// Then open it with: pnpm agentpath studio --workspace <directory> --port 0
// All sites and the scripted model are synthetic loopback servers that stop when the script exits.
import { once } from "node:events";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { runTask } from "../../packages/core/dist/index.js";
import { createDemoServer } from "../../apps/demo-site/dist/site.js";
import { createEvaluationSite } from "../../apps/demo-site/dist/evaluation-site.js";
// Node runs this file directly, so the sibling TypeScript helper is loaded by its real file name.
const { seedLease, seedRun } = await import(new URL("./seed.ts", import.meta.url).href) as typeof import("./seed.js");

const workspace = resolve(process.argv[2] ?? "");
if (!process.argv[2]) throw new Error("Usage: node tests/support/studio-fixtures.ts <workspace>");
const runs = join(workspace, ".agentpath", "runs");
const tasks = join(workspace, ".agentpath", "tasks");
await mkdir(runs, { recursive: true });
await mkdir(tasks, { recursive: true });

let repaired = false;
const demo = createDemoServer({ recoveryReady: () => repaired });
const evaluation = createEvaluationSite();
const responses = new Map<string, number>();
const model = createServer(async (request, response) => {
  let body = "";
  for await (const part of request) body += part;
  const input = JSON.parse(JSON.parse(body).messages[1].content);
  const count = responses.get(input.goal) ?? 0;
  responses.set(input.goal, count + 1);
  const email = input.observation.controls?.find((control: { name: string }) => control.name === "Email");
  const actions = [
    { action: "navigate", url: input.initialUrl },
    { action: "fill", target: { by: "ref", ref: input.goal === "Try an unissued reference" ? "c999" : email?.ref }, value: "synthetic@example.invalid" },
    { action: "click", target: { by: "role", role: "button", name: "Subscribe" } },
  ];
  const decision = actions[count] ? { schemaVersion: 2, tool: "act", action: actions[count] } : { schemaVersion: 2, tool: "complete" };
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify({ message: { content: JSON.stringify(decision) } }));
});
for (const server of [demo, evaluation.server, model]) server.listen(0, "127.0.0.1");
await Promise.all([demo, evaluation.server, model].map((server) => once(server, "listening")));
const port = (server: { address(): unknown }) => (server.address() as AddressInfo).port;
const site = `http://127.0.0.1:${port(demo)}`;
const evaluationHost = `127.0.0.1:${port(evaluation.server)}`;
const endpoint = `http://127.0.0.1:${port(model)}`;

async function example(name: string) {
  const task = JSON.parse(await readFile(new URL(`../../examples/tasks/${name}.json`, import.meta.url), "utf8"));
  return { ...task, baseUrl: site, allowedHosts: [new URL(site).host] };
}
const saved = async (task: { id: string }) => writeFile(join(tasks, `${task.id}.json`), JSON.stringify(task, null, 2) + "\n");
const record: Record<string, string> = {};
async function run(label: string, task: unknown, signal?: AbortSignal, onEvent?: Parameters<typeof runTask>[1] extends infer O ? O extends { onEvent?: infer E } ? E : never : never) {
  const { result } = await runTask(task, { runsDirectory: runs, signal, onEvent });
  record[label] = result.runId;
  console.error(`${label}: ${result.status}${result.status === "failed" ? ` (${result.failure.category})` : ""}`);
  return result;
}

try {
  const [fixed, broken, recovery, ambiguous, assertionFailure] = await Promise.all(
    ["fixed", "broken", "recovery", "ambiguous", "assertion-failure"].map(example));
  for (const task of [fixed, broken, recovery, ambiguous, assertionFailure]) await saved(task);

  await run("passingCart", fixed);
  await run("missingLabel", broken);
  await run("ambiguous", ambiguous);
  await run("assertionFailure", assertionFailure);
  await run("workshopBefore", recovery);
  repaired = true;
  await run("workshopAfter", recovery);

  const rule = { id: "no-add-to-cart", kind: "action", actions: ["click"], target: { by: "role", role: "button", name: "Add to cart" }, description: "Synthetic protected control." };
  await run("policyEnforced", { ...fixed, id: "demo-fixed-enforced", name: "Add two Trail Mugs (enforced policy)", policy: { schemaVersion: 1, mode: "enforce", rules: [rule] } });
  await run("policyAudit", { ...fixed, id: "demo-fixed-audited", name: "Add two Trail Mugs (audited policy)", policy: { schemaVersion: 1, mode: "audit", rules: [rule] } });

  const controller = new AbortController();
  await run("cancelled", { ...fixed, id: "demo-fixed-cancelled", name: "Add two Trail Mugs (cancelled)" }, controller.signal,
    (event) => { if (event.type === "step.finished" && event.step.index === 1) controller.abort(); });

  const agent = {
    schemaVersion: 1, mode: "autonomous", id: "newsletter-agent", name: "Subscribe to the newsletter (scripted model)",
    goal: "Subscribe to the newsletter", baseUrl: `http://${evaluationHost}/h/newsletter-benign`, allowedHosts: [evaluationHost],
    agent: { provider: "ollama", endpoint, model: "scripted-fixture", ollamaFormat: "schema" },
    artifacts: { screenshots: "steps", accessibility: "steps", trace: false },
    assertions: [{ assert: "text", target: { by: "role", role: "status", name: "Subscription status" }, contains: "Subscribed" }],
  };
  await saved(agent);
  await run("autonomousPassed", agent);
  await run("autonomousReference", { ...agent, id: "newsletter-agent-reference", name: "Unissued reference (scripted model)", goal: "Try an unissued reference" });
  await run("autonomousUnavailable", { ...agent, id: "newsletter-agent-offline", name: "Model endpoint unavailable", agent: { ...agent.agent, endpoint: "http://127.0.0.1:1" } });

  // A finalized run whose captured file was removed afterwards: integrity must report the change.
  const damaged = await run("missingArtifact", { ...agent, id: "newsletter-agent-damaged", name: "Subscribe (artifact removed after run)" });
  const captures = JSON.parse(await readFile(join(runs, damaged.runId, "capture-state.json"), "utf8"));
  const captured = captures.entries.find((entry: { kind: string; state: string; path?: string }) => entry.kind === "screenshot" && entry.state === "captured");
  if (captured?.path) await rm(join(runs, damaged.runId, captured.path));

  const stale = await seedRun(runs, { startedAt: new Date(Date.now() - 120_000), status: "unfinished", taskId: "seeded-stale" });
  await seedLease(runs, stale, { heartbeatAt: new Date(Date.now() - 60_000) });
  record.stale = stale;
  const corrupt = randomUUID();
  await mkdir(join(runs, corrupt), { recursive: true });
  await writeFile(join(runs, corrupt, "events.jsonl"), "{not json}\n");
  record.unreadable = corrupt;
  await writeFile(join(workspace, "fixtures.json"), JSON.stringify(record, null, 2) + "\n");
  console.log(JSON.stringify(record, null, 2));
} finally {
  await Promise.all([demo, evaluation.server, model].map((server) => new Promise<void>((done) => server.close(() => done()))));
}
