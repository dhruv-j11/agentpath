import { describe, expect, it } from "vitest";
import { errors } from "playwright";
import { classifyError, missingTarget, navigationFailure } from "../../packages/core/dist/diagnostics.js";

const click = { phase: "step", index: 0, action: "click" } as const;
const navigate = { ...click, action: "navigate" } as const;

describe("failure diagnosis", () => {
  it("distinguishes actionability evidence from a generic timeout", () => {
    const error = new errors.TimeoutError("Playwright error containing private page state");
    expect(classifyError(error, click, false, { matchCount: 1, enabled: false })).toMatchObject({
      category: "TARGET_NOT_INTERACTABLE",
      observation: { enabled: false, errorKind: "timeout" },
    });
    expect(classifyError(error, click, false, { matchCount: 1, visible: true, enabled: true }).category)
      .toBe("TIMEOUT");
  });

  it("classifies navigation and browser failures and does not publish raw errors", () => {
    const error = new Error("net::ERR_CONNECTION_REFUSED at https://site.test/private?token=secret");
    expect(classifyError(error, navigate, false).category).toBe("NAVIGATION_FAILURE");
    expect(classifyError(error, navigate, true).category).toBe("BROWSER_ERROR");
    expect(classifyError(error, click, false).category).toBe("UNKNOWN");
    expect(JSON.stringify(classifyError(error, navigate, false))).not.toContain("secret");
    expect(navigationFailure({ httpStatus: 404 }).details.observed).toContain("404");
  });

  it("does not infer why a locator missed from a zero exact count alone", () => {
    const failure = missingTarget({ matchCount: 0, role: "combobox" }).details;
    expect(failure.observed).toContain("uncertain");
    expect(failure.observed).not.toContain("empty accessible name");
  });

  it("handles a strict locator violation during a DOM race", () => {
    expect(classifyError(new Error("strict mode violation"), click, false, { matchCount: 1 })).toMatchObject({
      category: "TARGET_AMBIGUOUS", observation: { errorKind: "strict" },
    });
  });
});
