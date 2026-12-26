import { expect, it } from "vitest";
import { taskSchema } from "../../packages/contracts/dist/index.js";
import { EvidencePrivacy } from "../../packages/core/dist/privacy.js";
import { recordPlan } from "../../packages/core/dist/run-plan.js";
import { ArtifactRecorder } from "../../packages/core/dist/artifacts.js";
import { RunStorage } from "../../packages/core/dist/storage.js";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

function task(values: string[]) {
  const parsed = taskSchema.parse({
    schemaVersion: 1, id: "privacy", name: "Privacy", goal: "Test capture", mode: "deterministic",
    baseUrl: "http://127.0.0.1", allowedHosts: ["127.0.0.1"],
    steps: values.map((value) => ({ action: "fill", target: { by: "label", label: "Stage 2026" }, value })),
    assertions: [{ assert: "visible", target: { by: "role", role: "heading", name: "Stage 2026" } }],
  });
  if (parsed.mode !== "deterministic") throw new Error("Expected deterministic task.");
  return parsed;
}

it("withholds short and repeated inputs without corrupting similar unrelated names", () => {
  const policy = new EvidencePrivacy(task(["2", "2"]));
  expect(policy.redact("Stage 2026")).toBe("Stage 2026");
  expect(policy.redact("2")).toBe("[redacted]");
  expect(policy.redact("Quantity 2")).toBe("[redacted]");
  policy.inputAttempted();
  expect(policy.name("heading", "Stage 2026")).toEqual({ name: "Stage 2026" });
  expect(policy.name("button", "room2")).toEqual({ name: "", nameState: "withheld" });
});

it.each(["SECRET&amp;value", "secret&#38;value", "SeCrEt&#x26;VaLuE", "SECRET%26VALUE"])(
  "handles supported transformed echoes %s", (echo) => {
    const policy = new EvidencePrivacy(task(["Secret&Value"]));
    expect(policy.redact(echo)).toBe("[redacted]");
    expect(policy.redact("Secretaria")).toBe("Secretaria");
  },
);

it("omits untrusted names and screenshots after any sensitive-field input", () => {
  const policy = new EvidencePrivacy(task(["password-private"]));
  expect(policy.name("StaticText", "prepopulated private data")).toEqual({ name: "", nameState: "withheld" });
  expect(policy.suppressScreenshots).toBe(false);
  policy.inputAttempted();
  expect(policy.suppressScreenshots).toBe(true);
  expect(policy.name("heading", "arbitrarily transformed echo")).toEqual({ name: "", nameState: "withheld" });
});

it("keeps internal operation identities stable across presentation redaction", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentpath-privacy-"));
  try {
    const storage = await RunStorage.create(root);
    const a = task(["2"]);
    const b = task(["2026"]);
    const left = recordPlan(a, new ArtifactRecorder(storage, a.artifacts, a));
    const right = recordPlan(b, new ArtifactRecorder(storage, b.artifacts, b));
    expect(left.steps[0]?.key).toBe(right.steps[0]?.key);
    expect(left.steps[0]?.intent).not.toBe(right.steps[0]?.intent);
    expect(JSON.stringify(right)).not.toContain("2026");
  } finally { await rm(root, { recursive: true, force: true }); }
});
