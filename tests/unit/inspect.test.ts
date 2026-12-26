import { describe, expect, it } from "vitest";
import { summarizeLabels, summarizeSnapshot } from "../../packages/core/dist/inspect.js";

describe("inspection summaries", () => {
  it("keeps one entry per role and name, counts unnamed roles and skips unsupported roles", () => {
    const snapshot = [
      "- main:",
      "  - button \"Delete\"",
      "  - button \"Delete\"",
      "  - checkbox [checked]",
      "  - checkbox",
      "  - list:",
      "    - listitem: Buy oat milk",
      "  - 'link \"Docs: intro\"':",
      "    - /url: /docs",
      "  - img \"Logo\"",
      "  - text: free text",
    ].join("\n");
    expect(summarizeSnapshot(snapshot)).toEqual({
      targets: [{ role: "button", name: "Delete" }, { role: "link", name: "Docs: intro" }],
      targetsTruncated: false,
      unnamed: [{ role: "main", count: 1 }, { role: "checkbox", count: 2 }, { role: "list", count: 1 }, { role: "listitem", count: 1 }],
    });
  });

  it("bounds the number of targets and reports the rest as truncated", () => {
    const snapshot = Array.from({ length: 250 }, (_, index) => `- link "Item ${index}"`).join("\n");
    const summary = summarizeSnapshot(snapshot);
    expect(summary.targets).toHaveLength(200);
    expect(summary.targetsTruncated).toBe(true);
  });

  it("sanitizes, deduplicates and bounds label text whatever the page returned", () => {
    expect(summarizeLabels(["Email ", "Email", "‮Name\u0007", 42, null, ""])).toEqual({ labels: ["Email", "Name"], truncated: false });
    expect(summarizeLabels("not a list")).toEqual({ labels: [], truncated: false });
    const many = summarizeLabels(Array.from({ length: 150 }, (_, index) => `Field ${index}`));
    expect(many.labels).toHaveLength(100);
    expect(many.truncated).toBe(true);
  });
});
