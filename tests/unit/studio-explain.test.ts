import { describe, expect, it } from "vitest";
import type { CaptureEntry, IntegrityReport, RunDetail, RunOutcomes } from "../../packages/contracts/dist/index.js";
import { effectiveCapture, emptySlot, locationLabel, runHeadline } from "../../apps/studio/src/explain.js";
import { isAdvancedPath } from "../../apps/studio/src/validation.js";

/** Minimal run detail shapes. The wording functions read only these fields, so the rest is omitted. */
const detail = (value: object) => value as unknown as RunDetail;
const plan = {
  steps: [{ intent: "navigate · /" }, { intent: "click · button “Trail Mug”" }, { intent: "fill · textbox “Quantity”" }],
  assertions: [{ intent: "text · region “Cart”" }, { intent: "url · /cart" }],
};
const step = (index: number) => ({ index, status: "passed" });

describe("run headline", () => {
  it("states a passing goal only from completed actions and independent assertions", () => {
    const headline = runHeadline(detail({
      summary: { status: "passed" }, plan,
      result: { status: "passed", mode: "deterministic", steps: [step(0), step(1), step(2)], assertions: [step(0), step(1)] },
    }));
    expect(headline).toMatchObject({ tone: "good", kicker: "Goal verified", title: "All recorded actions and independent assertions passed." });
    expect(headline.detail).toBe("3 actions completed, then 2 of 2 independent assertions checked the page and passed.");
  });

  it("names the failed location, its planned intent and the recorded category without claiming a cause", () => {
    const outcomes = { task: { status: "incomplete", reason: "Step 3 did not complete, so the goal was not verified." } } as unknown as RunOutcomes;
    const headline = runHeadline(detail({
      summary: { status: "failed" }, plan,
      result: { status: "failed", mode: "deterministic", steps: [step(0), step(1)], assertions: [],
        failure: { category: "TARGET_NOT_FOUND", location: { phase: "step", index: 2 } } },
    }), outcomes);
    expect(headline).toEqual({
      tone: "bad", kicker: "Target not found · Step 3",
      title: "Step 3 failed: fill · textbox “Quantity”",
      detail: "Step 3 did not complete, so the goal was not verified.",
    });
    expect(`${headline.title} ${headline.detail}`).not.toMatch(/because|caused|root cause/i);
  });

  it("does not invent an intent for startup or model-decision failures", () => {
    const failed = (phase: string, index: number) => runHeadline(detail({
      summary: { status: "failed" }, plan,
      result: { status: "failed", mode: "autonomous", steps: [], assertions: [], failure: { category: "PROVIDER_ERROR", location: { phase, index } } },
    }));
    expect(failed("startup", 0).title).toBe("Run startup failed");
    expect(failed("agent", 1).title).toBe("Model decision 2 failed");
  });

  it("never implies a goal verdict for cancelled, stale or unfinalized runs", () => {
    const cancelled = runHeadline(detail({ summary: { status: "cancelled" }, plan,
      result: { status: "cancelled", mode: "deterministic", steps: [step(0)], assertions: [] } }));
    expect(cancelled.detail).toMatch(/No goal verdict is implied/);
    const stale = runHeadline(detail({ summary: { status: "stale" } }));
    expect(stale).toMatchObject({ tone: "warn", kicker: "Liveness uncertain" });
    expect(stale.detail).toMatch(/not reported as a crash or a failed assertion/);
    expect(runHeadline(detail({ summary: { status: "unfinished" } })).detail).toMatch(/No assertion outcome is implied/);
  });

  it("numbers locations from one", () => {
    expect(locationLabel({ phase: "assertion", index: 0, assertion: "text" })).toBe("Assertion 1");
    expect(locationLabel({ phase: "step", index: 3, action: "fill" })).toBe("Step 4");
  });
});

describe("evidence states", () => {
  const captured: CaptureEntry = { phase: "step", index: 1, point: "after", kind: "screenshot", state: "captured", path: "screenshots/step-1-after.png" };
  const integrity = (problem: IntegrityReport["issues"][number]["problem"]) =>
    ({ issues: [{ path: captured.path!, problem }] }) as unknown as IntegrityReport;

  it("reports a recorded capture whose file is gone or changed as missing or invalid, not as captured", () => {
    expect(effectiveCapture(captured, integrity("missing"))).toMatchObject({ state: "missing-or-invalid", reason: "file-missing" });
    expect(effectiveCapture(captured, integrity("unreadable"))).toMatchObject({ state: "missing-or-invalid", reason: "file-invalid" });
    expect(effectiveCapture(captured, integrity("modified"))).toMatchObject({ state: "missing-or-invalid", reason: "digest-mismatch" });
    expect(effectiveCapture(captured, { issues: [] } as unknown as IntegrityReport)).toBe(captured);
    expect(effectiveCapture({ ...captured, state: "privacy-suppressed", path: undefined }, integrity("missing")).state).toBe("privacy-suppressed");
  });

  it("explains an empty slot from the capture record and keeps the operation's occurrence separate", () => {
    const withheld = emptySlot("screenshot", [{ ...captured, state: "privacy-suppressed", reason: "post-input-screenshot-policy", path: undefined }]);
    expect(withheld.title).toBe("Screenshot withheld");
    expect(withheld.detail).toMatch(/screenshots stop after a fill or keypress/);
    expect(withheld.detail).toMatch(/The operation still ran/);

    const unknown = emptySlot("accessibility", []);
    expect(unknown.title).toBe("No snapshot record");
    expect(unknown.detail).toMatch(/cannot say whether a capture was attempted/);

    const missing = emptySlot("screenshot", [{ ...captured, state: "missing-or-invalid", reason: "file-missing" }]);
    expect(missing).toMatchObject({ tone: "bad", title: "Screenshot file unavailable" });
    expect(emptySlot("screenshot", [{ ...captured, state: "not-requested", reason: "failure-only", path: undefined }]).detail)
      .toBe("The task's evidence settings: captured only on failure.");
  });
});

describe("task editor views", () => {
  it.each([
    ["browser.timeoutMs", true], ["artifacts.trace", true], ["policy.rules.0.id", true], ["policy", true], ["setup.description", true],
    ["agent.temperature", true], ["agent.maxActions", true],
    ["agent.endpoint", false], ["agent.model", false], ["agent.provider", false], ["name", false], ["steps.0.url", false], ["assertions.1.target.name", false],
  ])("treats %s as advanced: %s", (path, advanced) => {
    expect(isAdvancedPath(path)).toBe(advanced);
  });
});
