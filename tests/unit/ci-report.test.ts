import { describe, expect, it } from "vitest";
import { junitXml, markdownSummary } from "../../packages/cli/dist/ci-report.js";
import type { CiEntry } from "../../packages/cli/dist/ci-report.js";

const base = { schemaVersion: 1, mode: "deterministic", startedAt: "2026-12-02T00:00:00.000Z", finishedAt: "2026-12-02T00:00:02.000Z",
  durationMs: 2_000, steps: [], assertions: [], artifacts: [] } as const;
const failed = (statement: string, pointsTo: "task" | "site" | "unclear", suggestion = false): CiEntry => ({
  file: "settings.json", name: "Settings | <img src=x> @team [x](https://evil.example)",
  result: { ...base, runId: "00000000-0000-4000-8000-000000000000", taskId: "settings", status: "failed",
    failure: { category: "TARGET_NOT_FOUND", location: { phase: "step", index: 1 }, observed: "No exact match.\u0007", expected: "One textbox.",
      observation: {}, evidence: [{ kind: "result", path: "result.json" }] } } as never,
  guidance: { taskPath: "/steps/1", findings: [{ pointsTo, statement }],
    suggestedChanges: suggestion ? [{ op: "replace", path: "/steps/1/target/name", value: "Name ``` <b>", because: "" }] : [] },
});

describe("CI reports", () => {
  it("escapes task and page text in JUnit XML and drops characters XML cannot carry", () => {
    const xml = junitXml([failed('A <label> with "Workspace name" & more\u0000', "site")]);
    expect(xml).toContain("&lt;img src=x&gt;");
    expect(xml).toContain("A &lt;label&gt; with &quot;Workspace name&quot; &amp; more");
    expect(xml).not.toMatch(/[\u0000\u0007]/);
    expect(xml).toContain('<failure type="TARGET_NOT_FOUND" message="TARGET_NOT_FOUND at step 2 (task file /steps/1)">');
  });

  it("neutralises markup, mentions, links and fences in the Markdown summary", () => {
    const md = markdownSummary([failed("Similar: https://evil.example and www.evil.example", "task", true)]);
    for (const raw of ["<img", "@team", "[x]", "https://", "www.evil", "| <"]) expect(md).not.toContain(raw);
    expect(md.split("```").length).toBe(3);
    expect(md).toContain("the task");
  });

  it("says no change is suggested when evidence points to the site", () => {
    const md = markdownSummary([failed("A detached label.", "site")]);
    expect(md).toContain("**the site**");
    expect(md).toContain("No task change is suggested");
  });
});
