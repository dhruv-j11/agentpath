import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Failure, Task } from "../../packages/contracts/dist/index.js";
import { taskSchema } from "../../packages/contracts/dist/index.js";
import { failureGuidance, runTask } from "../../packages/core/dist/index.js";

// The wrong-record guard, in real Chromium: on pages of many similar records, a near match that differs
// from the requested name by an identifier or a whole word is reported as a fact and never suggested.
let server: Server;
let host = "";
let runsDirectory = "";

const invoices = (skip?: string) => Array.from({ length: 40 }, (_, index) => `INV-${1160 + index}`)
  .filter((id) => id !== skip)
  .map((id) => `<li>${id} <button type="button" onclick="document.getElementById('s').textContent='${id} paid'">Mark ${id} as paid</button></li>`).join("");
const products = (skip?: string) => ["Granite", "Prairie", "Harbor", "Summit", "Willow", "Copper"]
  .filter((name) => name !== skip)
  .map((name) => `<li><h3>${name} Kettle</h3><button type="button" onclick="document.getElementById('s').textContent='${name} Kettle added'">Add ${name} Kettle to cart</button></li>`).join("");
const pages: Record<string, string> = {
  "/invoices": invoices(),
  "/invoices-missing": invoices("INV-1187"),
  "/products": products(),
  "/products-missing": products("Granite"),
  "/docs-missing": `<nav><a href="#a">Limits</a><a href="#b">Rate plans</a><a href="#c">Retries</a></nav>`,
};

beforeAll(async () => {
  server = createServer((request, response) => {
    const body = pages[request.url ?? ""];
    response.writeHead(body ? 200 : 404, { "content-type": "text/html" });
    response.end(body ? `<!doctype html><title>Records</title><main><ul>${body}</ul><p role="status" id="s"></p></main>` : "missing");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  runsDirectory = await mkdtemp(join(tmpdir(), "agentpath-wrong-record-"));
});

afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
  await rm(runsDirectory, { recursive: true, force: true });
});

function click(page: string, role: string, name: string): Task {
  return taskSchema.parse({
    schemaVersion: 1, id: "wrong-record", name: "wrong-record", mode: "deterministic", goal: "Act on one record.",
    baseUrl: `http://${host}/`, allowedHosts: [host], browser: { timeoutMs: 800 },
    steps: [{ action: "navigate", url: page.slice(1) }, { action: "click", target: { by: "role", role, name } }],
    assertions: [{ assert: "visible", target: { by: "role", role: "status" } }],
  });
}

async function guidance(definition: Task) {
  const { result, directory } = await runTask(definition, { runsDirectory });
  expect(result.status).toBe("failed");
  if (result.status !== "failed") throw new Error("unreachable");
  const browser = JSON.parse(await readFile(join(directory, "browser-observations.json"), "utf8"));
  const failure = result.failure as Failure;
  return { failure, guidance: failureGuidance(definition, failure, browser) };
}

describe("wrong-record guard", () => {
  it("suggests the misspelled record itself, recorded first among many similar rows", async () => {
    const { failure, guidance: result } = await guidance(click("/invoices", "button", "Mark INV-1187 as payed"));
    expect(failure.observation.nearMatches?.[0]).toMatchObject({ name: "Mark INV-1187 as paid" });
    expect(result.suggestedChanges).toEqual([expect.objectContaining({ path: "/steps/1/target/name", value: "Mark INV-1187 as paid" })]);
    expect(result.findings.some((finding) => finding.pointsTo === "unclear" && finding.statement.includes("different record"))).toBe(true);
  });

  it("offers no other invoice when the requested row is missing", async () => {
    const { failure, guidance: result } = await guidance(click("/invoices-missing", "button", "Mark INV-1187 as paid"));
    expect(failure.observation.nearMatches?.length).toBeGreaterThan(0);
    expect(result.suggestedChanges).toEqual([]);
    expect(result.findings.some((finding) => finding.pointsTo === "task")).toBe(false);
    expect(result.findings.some((finding) => /Mark INV-118\d as paid/.test(finding.statement))).toBe(true);
  });

  it("offers no other product when the requested product's button is gone", async () => {
    const { guidance: result } = await guidance(click("/products-missing", "button", "Add Granite Kettle to cart"));
    expect(result.suggestedChanges).toEqual([]);
    expect(result.findings.some((finding) => finding.pointsTo === "task")).toBe(false);
  });

  it("still suggests a fix for a typo in a product name", async () => {
    const { guidance: result } = await guidance(click("/products", "button", "Add Granit Kettle to cart"));
    expect(result.suggestedChanges[0]).toMatchObject({ path: "/steps/1/target/name", value: "Add Granite Kettle to cart" });
  });

  it("does not suggest a link that drops a word of the requested name", async () => {
    const { guidance: result } = await guidance(click("/docs-missing", "link", "Rate limits"));
    expect(result.suggestedChanges).toEqual([]);
  });
});
