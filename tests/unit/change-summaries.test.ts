import { describe, expect, it } from "vitest";
import { auditReportSchema, ledgerReportSchema } from "../../packages/contracts/dist/index.js";
import { auditSummary, forContributor, ledgerSummary } from "../../packages/cli/dist/change-summaries.js";

const hostile = "Pay [now](https://evil.example) @owner <img src=x> `code` # | *";
const sha = (char: string) => char.repeat(40);
const commit = (char: string, subject: string) => ({ commit: sha(char), date: "2026-01-01T00:00:00Z", subject, automated: char === "b", saysFlaky: char === "b" });

describe("what the gate tells a contributor and a reviewer", () => {
  const empty = auditReportSchema.parse({ schemaVersion: 1, base: sha("1"), head: sha("2"), notExamined: [], files: [],
    totals: { testFiles: 0, testsChanged: 0, weakened: 0, changed: 0, unreadable: 0, notExamined: 0 } });
  it("says what the contributor can do, without changing the verdict", () => {
    expect(forContributor({ code: 1, reason: "Fails: x" })[0]).toContain("fix the product and keep the test");
    expect(forContributor({ code: 1, reason: "Needs review: x" })[0]).toContain("A code owner has to approve");
    expect(forContributor({ code: 3, reason: "Not decided: x" })[0]).toContain("nothing needs to change unless they ask");
    expect(forContributor({ code: 0, reason: "Needs review (fails only with --strict): x" })[0]).toContain("Nothing to do");
    expect(forContributor({ code: 0, reason: "Passes: x" })).toEqual([]);
  });
  it("lists every name to accept in one block, leaving out a name that could close the block", () => {
    const text = auditSummary(empty, { code: 1, reason: "Needs review: x" }, ["e2e/a.spec.ts:total@0123456789ab", "e2e/b.spec.ts:has `tick`@0123456789ab"]);
    expect(text).toContain("To accept this change after review:\n\n```\nagentpath accept e2e/a.spec.ts:total@0123456789ab\n```");
    expect(text).not.toContain("tick");
    expect(auditSummary(empty, { code: 0, reason: "Passes: x" })).not.toContain("agentpath accept");
  });
});

describe("Markdown summaries of audit and ledger", () => {
  it("escape repository text so it cannot add links, mentions, HTML or table cells", () => {
    const ledger = ledgerReportSchema.parse({
      schemaVersion: 1, head: sha("a"), since: "2025-01-01T00:00:00.000Z", suites: ["e2e"],
      disabled: [{ path: "e2e/a.spec.ts", line: 3, title: [hostile], how: "skip", scope: "test", since: commit("b", hostile), ageDays: 40 }],
      reenabled: [{ path: "e2e/b.spec.ts", title: ["shows the total"], how: "fixme", disabled: commit("c", "Skip it"), disabledAppeared: true, enabled: commit("d", "Fix the total"), days: 8, productFiles: 2 }],
      unreadable: [], totals: { testFiles: 2, tests: 9, disabled: 1, conditional: 0, disabledSaysFlaky: 1, disabledAutomated: 1, disabledSinceUnknown: 0, reenabled: 1, reenabledWithProduct: 1, unreadable: 0 },
    });
    const text = ledgerSummary(ledger);
    expect(text).toContain("## AgentPath ledger: 1 of 9 tests turned off");
    expect(text).toContain("| skip | 40 | `bbbbbbbbbbbb` ");
    expect(text).toContain("says flaky · bot or agent");
    expect(text).toContain("| ≥ 8 |");
    expect(text).toContain("| 2 |");
    for (const unsafe of ["](", "https://", "@owner", "<img", "`code`", "| *"]) expect(text).not.toContain(unsafe);
    // Every table row keeps its own cell count.
    for (const row of text.split("\n").filter((line) => line.startsWith("| e2e/"))) expect(row.split(" | ").length).toBe(row.includes("b.spec") ? 5 : 4);

    const audit = auditReportSchema.parse({
      schemaVersion: 1, base: sha("1"), head: sha("2"), notExamined: [],
      files: [{ path: "e2e/a.spec.ts", status: "modified", unreadableTests: [], tests: [
        { title: [hostile], headLine: 4, findings: [{ kind: "skip-added", effect: "weakens", detail: "d" }], direction: "site", rerun: { outcome: "change-needed", old: "failed", new: "skipped" } },
        { title: ["new"], headLine: 9, findings: [{ kind: "test-added", effect: "neutral", detail: "d" }] },
      ] }],
      rerun: { treeChanged: [], timedOut: false },
      totals: { testFiles: 1, testsChanged: 2, weakened: 1, changed: 0, unreadable: 0, notExamined: 0 },
    });
    const summary = auditSummary(audit);
    expect(summary).toContain("## AgentPath audit: 2 tests changed, 1 weakened, 1 change needed on this build");
    expect(summary).toContain("| ⚠️ `skip-added` | **change needed** | **the site** |");
    expect(summary).not.toContain("new");
    for (const unsafe of ["](", "https://", "@owner", "<img"]) expect(summary).not.toContain(unsafe);
    // The gate's reason quotes a hostile title too, escaped like the rest.
    const gated = auditSummary(audit, { code: 1, reason: `Fails: see ${hostile}` });
    expect(gated).toContain("**Gate fails (exit 1).** Fails: see");
    for (const unsafe of ["](", "https://", "@owner", "<img"]) expect(gated).not.toContain(unsafe);
    expect(auditSummary({ ...audit, rerun: undefined, files: [] } as never)).toContain("nothing ran");
    const listed = auditSummary({ ...audit, totals: { ...audit.totals, outsidePaths: 3, otherRunner: 1 } });
    expect(listed).toContain("Not read, outside the paths given: 3 changed test files.");
    expect(listed).toContain("Not read, another test runner's: 1 changed test file.");
  });
});
