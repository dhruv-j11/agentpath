import { describe, expect, it, vi } from "vitest";
import type { Locator, Page } from "playwright";
import { findNearMatches, locateUnique, semanticLocator, snapshotTargets } from "../../packages/core/dist/locators.js";
import { Deadline } from "../../packages/core/dist/timing.js";

const deadline = (ms = 500) => new Deadline(ms, new AbortController().signal);

describe("semantic locators", () => {
  it("uses exact Playwright role/name and label matches", () => {
    const page = { getByRole: vi.fn(), getByLabel: vi.fn() };
    semanticLocator(page as unknown as Page, { by: "role", role: "button", name: "Add to cart" });
    semanticLocator(page as unknown as Page, { by: "label", label: "Quantity" });
    expect(page.getByRole).toHaveBeenCalledExactlyOnceWith("button", { name: "Add to cart", exact: true });
    expect(page.getByLabel).toHaveBeenCalledExactlyOnceWith("Quantity", { exact: true });
  });

  it("accepts a delayed unique target", async () => {
    const count = vi.fn().mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    await expect(locateUnique({ count } as unknown as Locator, deadline(), vi.fn())).resolves.toBeUndefined();
    expect(count).toHaveBeenCalledTimes(2);
  });

  it("fails immediately on ambiguity", async () => {
    const count = vi.fn().mockResolvedValue(2);
    await expect(locateUnique({ count } as unknown as Locator, deadline(), vi.fn()))
      .rejects.toMatchObject({ details: { category: "TARGET_AMBIGUOUS", observation: { matchCount: 2 } } });
    expect(count).toHaveBeenCalledTimes(1);
  });

  it("reports an empty accessible name only when there is matching role evidence", async () => {
    const count = vi.fn().mockResolvedValue(0);
    const observation = { role: "combobox", matchCount: 0, roleCandidateCount: 1, unnamedRoleCandidateCount: 1 } as const;
    await expect(locateUnique({ count } as unknown as Locator, deadline(70), async () => observation))
      .rejects.toMatchObject({ details: { category: "TARGET_NOT_FOUND", observation, observed: expect.stringContaining("empty accessible name") } });
  });
});

describe("near matches", () => {
  it("parses role and name pairs, including YAML-quoted entries, and drops unsupported roles and control characters", () => {
    const snapshot = [
      "- 'link \"The Internet: home\"':",
      "  - /url: /",
      "- button \"Save\\u0007 draft\" [disabled]",
      "- img \"Logo\"",
      "- paragraph: free text is never a target",
      `- link "${"x".repeat(200)}"`,
    ].join("\n");
    expect(snapshotTargets(snapshot)).toEqual([
      { role: "link", name: "The Internet: home" },
      { role: "button", name: "Save draft" },
    ]);
  });

  it("ranks a different role with the same name before similar names, and bounds the list", () => {
    const candidates = [
      { role: "link" as const, name: "Get started" },
      ...Array.from({ length: 8 }, (_, index) => ({ role: "button" as const, name: `Get start${index}` })),
    ];
    const matches = findNearMatches({ by: "role", role: "button", name: "Get started" }, candidates);
    expect(matches[0]).toEqual({ role: "link", name: "Get started", relation: "same-name-other-role" });
    expect(matches).toHaveLength(5);
  });

  it("matches nothing for an unrelated name or a name-less inspection target", () => {
    expect(findNearMatches({ by: "role", role: "link", name: "Checkout" }, [{ role: "link", name: "About us" }])).toEqual([]);
    expect(findNearMatches({ by: "role", role: "main" }, [{ role: "main", name: "Content" }])).toEqual([]);
  });

  it("queries a role without a name as the only element with that role", () => {
    const page = { getByRole: vi.fn(), getByLabel: vi.fn() };
    semanticLocator(page as unknown as Page, { by: "role", role: "main" });
    expect(page.getByRole).toHaveBeenCalledExactlyOnceWith("main");
  });
});
