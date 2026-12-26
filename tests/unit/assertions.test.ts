import { describe, expect, it, vi } from "vitest";
import { errors } from "playwright";
import type { Page } from "playwright";
import { urlMatches, verifyAssertion } from "../../packages/core/dist/assertions.js";
import { Deadline } from "../../packages/core/dist/timing.js";

const target = { by: "role", role: "region", name: "Cart" } as const;
const deadline = (ms = 500) => new Deadline(ms, new AbortController().signal);

describe("independent assertions", () => {
  it.each([
    ["https://shop.test/items", "https://shop.test/items", true],
    ["https://shop.test/items", "https://shop.test/*", true],
    ["https://shop.test/items?q=1#cart", "https://*/items?*#cart", true],
    ["https://shop.test/items", "https://*/cart", false],
    ["abc", "ab*bc", false],
    ["start.foo.end", "start*.*end", true],
    ["startXfoo.end", "start.*end", false],
  ] as const)("matches URL %s against %s", (url, pattern, expected) => {
    expect(urlMatches(url, pattern)).toBe(expected);
  });

  it("requires the visible text and retries while the page updates", async () => {
    const innerText = vi.fn().mockResolvedValueOnce("Cart is empty").mockResolvedValue("Trail Mug\n ×   2");
    const page = { getByRole: () => ({ count: async () => 1, isVisible: async () => true, innerText }) } as unknown as Page;
    await expect(verifyAssertion(page, { assert: "text", target, contains: "Trail Mug × 2" }, deadline()))
      .resolves.toBeUndefined();
    expect(innerText).toHaveBeenCalledTimes(2);
  });

  it("fails visible assertions for ambiguous targets and evaluates count separately", async () => {
    const page = { getByRole: () => ({ count: async () => 2 }) } as unknown as Page;
    await expect(verifyAssertion(page, { assert: "count", target, count: 2 }, deadline())).resolves.toBeUndefined();
    await expect(verifyAssertion(page, { assert: "visible", target }, deadline(70)))
      .rejects.toMatchObject({ details: { category: "ASSERTION_FAILED", observation: { matchCount: 2 } } });
  });
});

it("preserves the last text observation when the assertion deadline interrupts a later sample", async () => {
  const innerText = vi.fn().mockResolvedValueOnce("Cart is empty")
    .mockRejectedValue(new errors.TimeoutError("observation deadline elapsed"));
  const page = { getByRole: () => ({ count: async () => 1, isVisible: async () => true, innerText }) } as unknown as Page;
  await expect(verifyAssertion(page, { assert: "text", target, contains: "Trail Mug" }, deadline()))
    .rejects.toMatchObject({ details: { observed: "The visible text did not contain the expected substring.", observation: { matchCount: 1 } } });
});

it("records scalar assertion observations without collecting the page text", async () => {
  const observed: unknown[] = [];
  const page = { getByRole: () => ({
    count: async () => 1, isVisible: async () => true, innerText: async () => "Ready private-page-value",
  }) } as unknown as Page;
  await verifyAssertion(page, { assert: "text", target, contains: "Ready" }, deadline(), (entry) => observed.push(entry));
  expect(observed).toEqual([{ matchCount: 1 }, { matchCount: 1, visible: true }]);
  expect(JSON.stringify(observed)).not.toContain("private-page-value");
});
