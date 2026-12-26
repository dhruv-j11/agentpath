import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { artifactRefSchema, runEventSchema, runResultSchema, taskSchema } from "../../packages/contracts/dist/index.js";

const fixture = () => JSON.parse(readFileSync(new URL("../../examples/tasks/fixed.json", import.meta.url), "utf8"));

describe("task schema v1", () => {
  it("applies defaults and requires an independent assertion", () => {
    const task = { ...fixture(), browser: undefined, artifacts: undefined };
    expect(taskSchema.parse(task)).toMatchObject({
      browser: { viewport: { width: 1280, height: 800 }, timeoutMs: 5_000 },
      artifacts: { screenshots: "off", accessibility: "failure", trace: false },
    });
    expect(taskSchema.safeParse({ ...task, assertions: [] }).success).toBe(false);
  });

  it.each([
    ["unknown version", { schemaVersion: 2 }],
    ["unknown field", { selector: "#cart" }],
    ["unsafe task ID", { id: "../outside" }],
    ["missing allowlist", { allowedHosts: [] }],
    ["unlisted base host", { baseUrl: "http://localhost:4173" }],
    ["credentials in URL", { baseUrl: "http://user:pass@127.0.0.1:4173" }],
    ["unlisted navigation", { steps: [{ action: "navigate", url: "//localhost:4173/fixed" }] }],
    ["non-HTTP navigation", { steps: [{ action: "navigate", url: "file:///tmp/test.html" }] }],
    ["CSS fallback", { steps: [{ action: "click", target: { by: "css", selector: "button" } }] }],
    ["unknown role", { steps: [{ action: "click", target: { by: "role", role: "div", name: "Cart" } }] }],
    ["arbitrary evaluation", { steps: [{ action: "evaluate", code: "document.title" }] }],
    ["unsupported key", { steps: [{ action: "press", target: { by: "label", label: "Search" }, key: "Control+Bogus" }] }],
    ["unbounded timeout", { browser: { timeoutMs: 0 } }],
    ["executable setup", { setup: { description: "Fixture", command: "echo test" } }],
  ])("rejects %s", (_name, change) => {
    expect(taskSchema.safeParse({ ...fixture(), ...change }).success).toBe(false);
  });

  it("models autonomous tasks without a reference path", () => {
    const { steps, ...task } = fixture();
    expect(taskSchema.safeParse({ ...task, mode: "autonomous" }).success).toBe(true);
    expect(taskSchema.safeParse({ ...task, steps, mode: "autonomous" }).success).toBe(false);
  });
});

describe("report schemas v1", () => {
  it("rejects evidence path traversal", () => {
    expect(artifactRefSchema.safeParse({ kind: "trace", path: "../trace.zip" }).success).toBe(false);
    expect(artifactRefSchema.safeParse({ kind: "trace", path: "/trace.zip" }).success).toBe(false);
    expect(artifactRefSchema.safeParse({ kind: "screenshot", path: "evidence/step-0-before.png" }).success).toBe(true);
  });

  it("rejects incomplete run results and unrecognized events", () => {
    expect(runResultSchema.safeParse({ schemaVersion: 1, status: "passed" }).success).toBe(false);
    expect(runEventSchema.safeParse({
      schemaVersion: 1, type: "browser.raw", runId: "d420bdfd-92bf-4370-a685-ff1a022b9bad",
      sequence: 1, at: "2026-11-18T05:00:00Z",
    }).success).toBe(false);
  });
});
