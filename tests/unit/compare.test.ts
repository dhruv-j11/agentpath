import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { AssertionResult, RunDetail, RunPlan, StepResult } from "../../packages/contracts/dist/index.js";
import { compareRuns } from "../../packages/core/dist/index.js";

function recording(steps: RunPlan["steps"], count: number, durationMs = 20): RunDetail {
  const runId = randomUUID();
  const startedAt = "2026-11-18T07:00:00.000Z";
  const operation = {
    startedAt, status: "passed" as const, durationMs, url: "about:blank", evidence: [],
  };
  const executed: StepResult[] = steps.map((step, index) => ({ ...operation, action: step.kind, index }));
  const assertion: AssertionResult = { ...operation, assertion: "count", index: 0 };
  return {
    summary: { runId, taskId: "same-task", status: "passed" },
    cancelling: false,
    result: {
      schemaVersion: 1, runId, taskId: "same-task", mode: "deterministic", startedAt, finishedAt: startedAt,
      durationMs, status: "passed", steps: executed, assertions: [assertion], artifacts: [],
    },
    plan: { schemaVersion: 1, steps, assertions: [{ kind: "count", key: "quantity-count", intent: `count · ${count}` }] },
  };
}

const alpha = { kind: "click", key: "click-alpha", intent: "click Alpha" } as const;
const beta = { kind: "click", key: "click-beta", intent: "click Beta" } as const;
const inserted = { kind: "click", key: "inserted", intent: "click Inserted" } as const;

it("aligns repeated action types by identity across an insertion", () => {
  const result = compareRuns(recording([alpha, beta, alpha], 2), recording([alpha, inserted, beta, alpha], 2), "same-task");
  expect(result.rows.slice(0, 4).map((row) => [row.alignment, row.baseline?.index, row.candidate?.index])).toEqual([
    ["identity", 0, 0], ["unmatched", undefined, 1], ["identity", 1, 2], ["identity", 2, 3],
  ]);
  expect(result.firstRow).toBe(1);
});

it("reports a changed assertion count as divergence even when both runs pass", () => {
  const result = compareRuns(recording([alpha], 2), recording([alpha], 3), "same-task");
  expect(result.rows[1]).toMatchObject({ phase: "assertion", alignment: "identity", difference: "intent" });
  expect(result.summary.firstDivergence).toMatchObject({ location: { phase: "assertion", index: 0 } });
});

it("reports timing changes without converting them to execution divergence", () => {
  const result = compareRuns(recording([alpha], 2), recording([alpha], 2, 35), "same-task");
  expect(result.rows[0]?.durationDeltaMs).toBe(15);
  expect(result.durationDeltaMs).toBe(15);
  expect(result.summary.firstDivergence).toBeUndefined();
});

it("treats navigation-only overlap as incompatible in scenario-variants mode", () => {
  const navigate = { kind: "navigate", key: "navigate", intent: "navigate" } as const;
  const a = recording([navigate, alpha], 2);
  const b = recording([navigate, beta], 2);
  for (const run of [a, b]) {
    run.plan!.assertions = [{ kind: "url", key: "url", intent: "url" }];
    run.result!.assertions = [{ ...run.result!.assertions[0]!, assertion: "url" }];
  }
  expect(() => compareRuns(a, b, "scenario-variants")).toThrow(/no semantic target/);
  expect(compareRuns(a, recording([navigate, alpha], 2), "scenario-variants").rows[1]?.alignment).toBe("identity");
});
