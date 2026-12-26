import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { compareRuns, RunRepository, runTask } from "../../packages/core/dist/index.js";

// A second scenario, unrelated to the shopping demo: one newsletter task runs against
// two releases of the same URL. The later release renames the submit button.
let release: "before" | "after" = "before";
const site = createServer((request, response) => {
  response.setHeader("content-type", "text/html; charset=utf-8");
  if (request.url !== "/newsletter") {
    response.statusCode = 404;
    response.end("<h1>Missing</h1>");
    return;
  }
  const button = release === "before" ? "Subscribe" : "Sign up";
  response.end(`<!doctype html><title>Newsletter</title><main>
    <h1>Newsletter</h1>
    <form aria-label="Newsletter signup">
      <label for="email">Email address</label><input id="email" type="email">
      <label><input type="checkbox" id="weekly"> Weekly digest</label>
      <button type="submit">${button}</button>
    </form>
    <section aria-label="Signup status"><p>Not subscribed.</p></section>
  </main>
  <script>
    document.querySelector("form").addEventListener("submit", (event) => {
      event.preventDefault();
      const digest = document.getElementById("weekly").checked ? "weekly" : "monthly";
      document.querySelector("section p").textContent =
        "Subscribed " + document.getElementById("email").value + " to the " + digest + " digest.";
    });
  </script>`);
});

let runsDirectory: string;
let host: string;

beforeAll(async () => {
  await mkdir(resolve(".agentpath"), { recursive: true });
  runsDirectory = await mkdtemp(join(resolve(".agentpath"), "scenario-"));
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  host = `127.0.0.1:${(site.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((done) => site.close(() => done()));
  if (runsDirectory) await rm(runsDirectory, { recursive: true, force: true });
});

const email = "reader-4821@example.test";

function task() {
  return {
    schemaVersion: 1, id: "newsletter-signup", name: "Subscribe to the weekly digest", mode: "deterministic",
    goal: "Subscribe an address to the weekly digest.", baseUrl: `http://${host}`, allowedHosts: [host],
    browser: { timeoutMs: 1_500 },
    artifacts: { screenshots: "failure", accessibility: "steps" },
    steps: [
      { action: "navigate", url: "/newsletter" },
      { action: "fill", target: { by: "label", label: "Email address" }, value: email },
      { action: "click", target: { by: "role", role: "checkbox", name: "Weekly digest" } },
      { action: "click", target: { by: "role", role: "button", name: "Subscribe" } },
    ],
    assertions: [
      { assert: "text", target: { by: "role", role: "region", name: "Signup status" }, contains: "weekly digest" },
      { assert: "count", target: { by: "role", role: "button", name: "Subscribe" }, count: 1 },
    ],
  };
}

it("localizes a renamed control between two releases of the same task and keeps the input out of reports", async () => {
  release = "before";
  const before = await runTask(task(), { runsDirectory });
  expect(before.result.status, JSON.stringify(before.result)).toBe("passed");

  release = "after";
  const after = await runTask(task(), { runsDirectory });
  expect(after.result).toMatchObject({
    status: "failed",
    failure: {
      category: "TARGET_NOT_FOUND",
      location: { phase: "step", index: 3, action: "click" },
      // The only button has a non-empty name, so the diagnosis must not claim a labeling cause.
      observed: expect.stringContaining("cause is uncertain"),
      observation: { matchCount: 0, role: "button", roleCandidateCount: 1, unnamedRoleCandidateCount: 0 },
    },
  });

  const runs = new RunRepository(runsDirectory);
  const comparison = compareRuns(
    await runs.detail(before.result.runId), await runs.detail(after.result.runId), "same-task",
  );
  expect(comparison.summary.firstDivergence).toEqual({
    location: { phase: "step", index: 3, action: "click" }, baseline: "passed", candidate: "failed",
  });
  expect(comparison.rows.slice(0, 4).map((row) => [row.alignment, row.difference])).toEqual([
    ["identity", undefined], ["identity", undefined], ["identity", undefined], ["identity", "outcome"],
  ]);
  expect(comparison.rows.filter((row) => row.phase === "assertion").map((row) => row.difference))
    .toEqual(["coverage", "coverage"]);

  // The filled address is echoed into the page but must not appear in structured reports.
  for (const { directory } of [before, after]) {
    for (const name of await readdir(directory, { recursive: true })) {
      if (!/\.(?:json|jsonl)$/.test(name)) continue;
      const text = await readFile(join(directory, name), "utf8");
      expect(text, name).not.toContain(email);
      expect(text, name).not.toContain(encodeURIComponent(email));
    }
  }
});

it("suppresses post-input screenshots and transformed password echoes in serialized evidence", async () => {
  const secret = "Private&Code";
  const passwordSite = createServer((_request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    response.end(`<label>Password<input type="password" autocomplete="current-password"></label>
      <h1>Stage 2026</h1><button>Continue</button><section></section>
      <script>document.querySelector("input").oninput = event => {
        const value = event.target.value;
        document.querySelector("section").innerHTML = "<h2>" + value.toUpperCase() + "</h2>";
        document.querySelector("button").setAttribute("aria-label", btoa(value));
      };</script>`);
  });
  passwordSite.listen(0, "127.0.0.1");
  await once(passwordSite, "listening");
  try {
    const passwordHost = `127.0.0.1:${(passwordSite.address() as AddressInfo).port}`;
    const run = await runTask({
      schemaVersion: 1, id: "password-capture", name: "Password capture", goal: "Verify privacy", mode: "deterministic",
      baseUrl: `http://${passwordHost}`, allowedHosts: [passwordHost],
      artifacts: { screenshots: "steps", accessibility: "steps" },
      steps: [
        { action: "navigate", url: "/" },
        { action: "fill", target: { by: "label", label: "Password" }, value: secret },
      ],
      assertions: [{ assert: "visible", target: { by: "role", role: "heading", name: "Stage 2026" } }],
    }, { runsDirectory });
    expect(run.result.status).toBe("passed");
    expect(run.result.steps[1]?.evidence.some((entry) => entry.kind === "screenshot" && entry.path.includes("after"))).toBe(false);
    for (const name of await readdir(run.directory, { recursive: true })) {
      if (!/\.(?:json|jsonl)$/.test(name)) continue;
      const text = await readFile(join(run.directory, name), "utf8");
      expect(text).not.toContain(secret);
      expect(text).not.toContain(secret.toUpperCase());
      expect(text).not.toContain(Buffer.from(secret).toString("base64"));
    }
  } finally {
    await new Promise<void>((done) => passwordSite.close(() => done()));
  }
});

it("preserves unrelated names and alignment identities after repeated short inputs", async () => {
  const shortSite = createServer((_request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    response.end('<label>Stage 2026<input type="number"></label><h1>Stage 2026</h1><p id="echo"></p><script>document.querySelector("input").oninput = event => { document.getElementById("echo").textContent = "room" + event.target.value; };</script>');
  });
  shortSite.listen(0, "127.0.0.1");
  await once(shortSite, "listening");
  try {
    const shortHost = `127.0.0.1:${(shortSite.address() as AddressInfo).port}`;
    const definition = (value: string) => ({
      schemaVersion: 1, id: "short-value", name: "Short input", goal: "Observe short inputs", mode: "deterministic",
      baseUrl: `http://${shortHost}`, allowedHosts: [shortHost],
      artifacts: { accessibility: "steps" },
      steps: [{ action: "navigate", url: "/" },
        { action: "fill", target: { by: "label", label: "Stage 2026" }, value },
        { action: "fill", target: { by: "label", label: "Stage 2026" }, value }],
      assertions: [{ assert: "visible", target: { by: "role", role: "heading", name: "Stage 2026" } }],
    });
    const a = await runTask(definition("2"), { runsDirectory });
    const b = await runTask(definition("3"), { runsDirectory });
    const repository = new RunRepository(runsDirectory);
    const left = await repository.detail(a.result.runId);
    const right = await repository.detail(b.result.runId);
    expect(left.plan?.steps.map((entry) => entry.key)).toEqual(right.plan?.steps.map((entry) => entry.key));
    expect(left.plan?.steps[1]?.intent).toContain("Stage 2026");
    expect(left.metadata?.definitionFingerprint).not.toBe(right.metadata?.definitionFingerprint);
    const ref = a.result.steps[2]!.evidence.find((entry) => entry.kind === "accessibility" && entry.path.includes("after"))!;
    const snapshot = JSON.parse(await readFile(join(a.directory, ref.path), "utf8"));
    expect(snapshot.nodes).toContainEqual({ role: "heading", name: "Stage 2026" });
    expect(JSON.stringify(snapshot)).not.toContain("room2");
  } finally {
    await new Promise<void>((done) => shortSite.close(() => done()));
  }
});
