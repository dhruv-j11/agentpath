import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { Task } from "../../packages/contracts/dist/index.js";
import { taskSchema } from "../../packages/contracts/dist/index.js";
import { failureGuidance, runTask } from "../../packages/core/dist/index.js";

// Cases a first-time user hit on their own small page, in real Chromium.
const page = `<!doctype html><title>Newsletter</title>
<form aria-label="Signup" onsubmit="event.preventDefault(); fetch('/api/subscribe', { method: 'POST' }).then((r) => {
  document.getElementById('status').textContent = r.ok ? 'Subscribed' : 'Something went wrong'; })">
  <label for="email">Email</label><input id="email" name="email">
  <button type="submit">Subscribe</button>
</form>
<p role="status" id="status"></p>`;

let server: Server;
let host = "";
let runsDirectory = "";

beforeAll(async () => {
  server = createServer((request, response) => {
    if (request.url === "/api/subscribe") return response.writeHead(501).end("not implemented");
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  runsDirectory = await mkdtemp(join(tmpdir(), "agentpath-first-use-"));
});

afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
  await rm(runsDirectory, { recursive: true, force: true });
});

const task = (steps: unknown[], assertions: unknown[]) => taskSchema.parse({
  schemaVersion: 1, id: "first-use", name: "Newsletter", mode: "deterministic", goal: "Subscribe to the newsletter.",
  baseUrl: `http://${host}/`, allowedHosts: [host], browser: { timeoutMs: 1_000 },
  steps: [{ action: "navigate", url: "/" }, { action: "fill", target: { by: "label", label: "Email" }, value: "rio@example.com" }, ...steps],
  assertions,
}) as Task;

it("does not suggest clicking a form whose name only resembles a renamed button", async () => {
  const definition = task([{ action: "click", target: { by: "role", role: "button", name: "Sign up" } }],
    [{ assert: "text", target: { by: "role", role: "status" }, contains: "Subscribed" }]);
  const { result } = await runTask(definition, { runsDirectory, captureText: true });
  expect(result.status).toBe("failed");
  if (result.status !== "failed") return;
  expect(result.failure.observation.nearMatches).toContainEqual({ role: "form", name: "Signup", relation: "same-name-other-role" });
  const guidance = failureGuidance(definition, result.failure);
  expect(guidance.suggestedChanges).toEqual([]);
  expect(guidance.findings.map((finding) => finding.statement).join(" ")).toContain('form "Signup", with a similar name, but its role cannot stand in for a click');
});

it("keeps the allowed host of a failed request after input, and withholds its path", async () => {
  const definition = task([{ action: "click", target: { by: "role", role: "button", name: "Subscribe" } }],
    [{ assert: "text", target: { by: "role", role: "status" }, contains: "Subscribed" }]);
  const { result, directory } = await runTask(definition, { runsDirectory });
  expect(result.status).toBe("failed");
  const browser = JSON.parse(await readFile(join(directory, "browser-observations.json"), "utf8"));
  expect(browser.failedRequests).toEqual([expect.objectContaining({ method: "POST", host, path: "/[withheld-after-input]", status: 501 })]);
  if (result.status !== "failed") return;
  const guidance = failureGuidance(definition, result.failure, browser);
  expect(guidance.findings).toContainEqual({ pointsTo: "site", statement: `Requests to allowed hosts failed: POST ${host}/[withheld-after-input] → 501.` });
  expect(JSON.stringify(browser)).not.toContain("rio@example.com");
});
