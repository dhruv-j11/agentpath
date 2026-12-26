import { describe, expect, it } from "vitest";
import type { Failure, Task } from "../../packages/contracts/dist/index.js";
import { configuredExpectation, taskIssues, taskSchema } from "../../packages/contracts/dist/index.js";
import { failureGuidance, messageKey, nameDifference, suggestedTimeout } from "../../packages/contracts/dist/guidance.js";
import { EvidencePrivacy } from "../../packages/core/dist/privacy.js";
import { lateWindow } from "../../packages/core/dist/evidence.js";

const task = taskSchema.parse({
  schemaVersion: 1, id: "guidance", name: "g", mode: "deterministic", goal: "g",
  baseUrl: "http://127.0.0.1:9/", allowedHosts: ["127.0.0.1:9"], browser: { timeoutMs: 1_000 },
  steps: [
    { action: "navigate", url: "/" },
    { action: "click", target: { by: "role", role: "button", name: "Save Changes" } },
    { action: "fill", target: { by: "label", label: "Email" }, value: "a@example.com" },
    { action: "select", target: { by: "label", label: "Zone" }, option: { by: "label", label: "Pacific" } },
  ],
  assertions: [{ assert: "text", target: { by: "role", role: "status" }, contains: "Saved" }],
}) as Task;

const failure = (location: Failure["location"], observation: Failure["observation"], category: Failure["category"] = "TARGET_NOT_FOUND"): Failure => ({
  category, location, expected: "x", observed: "y", observation, evidence: [{ kind: "failure", path: "evidence/failure.json" }],
});
const step = (index: number, action: "click" | "fill" | "select" | "wait" = "click") => ({ phase: "step" as const, index, action });

describe("failure guidance", () => {
  it("is empty without a qualifying fact", () => {
    expect(failureGuidance(task, failure(step(1), {}))).toEqual({ taskPath: "/steps/1", findings: [], suggestedChanges: [] });
  });

  it("turns near matches into exact JSON Patch operations on the failed step", () => {
    const guidance = failureGuidance(task, failure(step(1), { nearMatches: [
      { role: "button", name: "Save changes", relation: "case-or-spacing" },
      { role: "link", name: "Save Changes", relation: "same-name-other-role" },
    ] }));
    expect(guidance.suggestedChanges.map(({ op, path, value }) => ({ op, path, value }))).toEqual([
      { op: "replace", path: "/steps/1/target/name", value: "Save changes" },
      { op: "replace", path: "/steps/1/target/role", value: "link" },
    ]);
    expect(guidance.findings).toEqual([expect.objectContaining({ pointsTo: "task" })]);
  });

  it("replaces a label target with a role target and an option label with the similar option", () => {
    expect(failureGuidance(task, failure(step(2, "fill"), { nearMatches: [{ role: "textbox", name: "Email address", relation: "similar-name" }] }))
      .suggestedChanges[0]).toMatchObject({ path: "/steps/2/target", value: { by: "role", role: "textbox", name: "Email address" } });
    expect(failureGuidance(task, failure(step(3, "select"), { nearMatches: [{ role: "option", name: "Pacific Time (US)", relation: "similar-name" }] }, "OPTION_NOT_FOUND"))
      .suggestedChanges[0]).toMatchObject({ path: "/steps/3/option/label", value: "Pacific Time (US)" });
  });

  it("suggests no target change when a detached label points to the site", () => {
    const guidance = failureGuidance(task, failure(step(2, "fill"), {
      labelState: "detached", nearMatches: [{ role: "textbox", name: "Acme Inc", relation: "similar-name" }],
    }));
    expect(guidance.findings[0]).toMatchObject({ pointsTo: "site" });
    expect(guidance.suggestedChanges).toEqual([]);
  });

  it("derives a timeout only from a check that passed later, with headroom", () => {
    expect(suggestedTimeout(1_493, 600)).toBe(2_500);
    expect(suggestedTimeout(100, 600)).toBe(1_100);
    const late = failureGuidance(task, failure({ phase: "assertion", index: 0, assertion: "text" },
      { lateCheck: { outcome: "passed-later", afterMs: 1_800, windowMs: 2_000 }, timeoutMs: 1_000 }, "ASSERTION_FAILED"));
    expect(late.taskPath).toBe("/assertions/0");
    expect(late.suggestedChanges).toEqual([expect.objectContaining({ path: "/browser/timeoutMs", value: 3_000 })]);
    const never = failureGuidance(task, failure(step(1), { lateCheck: { outcome: "still-failing", windowMs: 2_000 } }));
    expect(never.suggestedChanges).toEqual([]);
    expect(never.findings[0]).toMatchObject({ pointsTo: "unclear" });
  });

  it("names failed requests as a site fact and then suggests no change, not even an allowed host", () => {
    const guidance = failureGuidance(task, failure({ phase: "assertion", index: 0, assertion: "text" }, {}, "ASSERTION_FAILED"), {
      schemaVersion: 1, pageErrors: 0, consoleErrors: 0,
      blockedHosts: [{ host: "cdn.example", requests: 2 }, { host: "[withheld-after-input]", requests: 1 }],
      failedRequests: [{ host: "127.0.0.1:9", path: "/api/save", method: "POST", resourceType: "fetch", status: 500, count: 1 }],
    });
    // AGENTS.md: no suggestion may be offered when the evidence points to the site.
    expect(guidance.suggestedChanges).toEqual([]);
    expect(guidance.findings.map((finding) => finding.pointsTo)).toEqual(["unclear", "site"]);
    expect(guidance.findings[1]!.statement).toContain("POST 127.0.0.1:9/api/save → 500");
  });

  it("points only network errors, server errors and missing resources to the site", () => {
    const request = (status?: number) => ({ host: "127.0.0.1:9", path: `/r${status ?? "n"}`, method: "GET", resourceType: "fetch", count: 1, ...(status ? { status } : { failure: "network" as const }) });
    const pointsFor = (...statuses: (number | undefined)[]) => failureGuidance(task, failure(step(1), {}), {
      schemaVersion: 1, pageErrors: 0, consoleErrors: 0, failedRequests: statuses.map(request),
    } as never).findings.map((finding) => finding.pointsTo);
    for (const status of [undefined, 500, 503, 404, 410]) expect(pointsFor(status)).toEqual(["site"]);
    for (const status of [401, 403, 407, 429, 400, 422]) expect(pointsFor(status)).toEqual(["unclear"]);
  });

  it("does not blame the site or block suggestions for a refused sign-in", () => {
    const guidance = failureGuidance(task, failure(step(1), {
      lateCheck: { outcome: "passed-later", afterMs: 1_400, windowMs: 2_000 },
    }), { schemaVersion: 1, pageErrors: 0, consoleErrors: 0,
      failedRequests: [{ host: "127.0.0.1:9", path: "/api/me", method: "GET", resourceType: "fetch", status: 401, count: 1 }] } as never);
    expect(guidance.findings.map((finding) => finding.pointsTo)).toEqual(["task", "unclear"]);
    expect(guidance.findings[1]!.statement).toContain("sign-in");
    expect(guidance.suggestedChanges).toEqual([expect.objectContaining({ path: "/browser/timeoutMs" })]);
  });

  it("still suggests allowing a blocked host when nothing points to the site", () => {
    const guidance = failureGuidance(task, failure({ phase: "assertion", index: 0, assertion: "text" }, {}, "ASSERTION_FAILED"), {
      schemaVersion: 1, pageErrors: 0, consoleErrors: 0, blockedHosts: [{ host: "cdn.example", requests: 2 }],
    });
    expect(guidance.suggestedChanges).toEqual([expect.objectContaining({ op: "add", path: "/allowedHosts/-", value: "cdn.example" })]);
  });

  it("never suggests a near match whose role cannot do what the failed operation does", () => {
    // A renamed "Sign up" button next to a form labelled "Signup": clicking the form would "pass" the step and
    // move the failure somewhere else.
    const click = failureGuidance(task, failure(step(1), { nearMatches: [{ role: "form", name: "Save changes", relation: "same-name-other-role" }] }));
    expect(click.suggestedChanges).toEqual([]);
    expect(click.findings).toEqual([{ pointsTo: "unclear", statement: expect.stringContaining('form "Save changes", with a similar name, but its role cannot stand in for a click') }]);
    // Typing needs a field: a button with the label's name is not one, a combobox is.
    const fill = failureGuidance(task, failure(step(2, "fill"), { nearMatches: [
      { role: "button", name: "Email", relation: "accessible-name-matches-label" },
      { role: "combobox", name: "Email", relation: "accessible-name-matches-label" },
    ] }));
    expect(fill.suggestedChanges.map(({ value }) => value)).toEqual([{ by: "role", role: "combobox", name: "Email" }]);
    // An assertion keeps its kind: a status message is not replaced by a button, but may be by an alert.
    const status = failureGuidance({ ...task, assertions: [{ assert: "visible", target: { by: "role", role: "status", name: "Saved" } }] } as Task,
      failure({ phase: "assertion", index: 0, assertion: "visible" }, { nearMatches: [
        { role: "button", name: "Saved", relation: "same-name-other-role" },
        { role: "alert", name: "Saved", relation: "same-name-other-role" },
      ] }, "ASSERTION_FAILED"));
    expect(status.suggestedChanges.map(({ path, value }) => ({ path, value }))).toEqual([{ path: "/assertions/0/target/role", value: "alert" }]);
  });

  it("never suggests an untranslated message key in place of a name", () => {
    const guidance = failureGuidance(task, failure(step(1), { nearMatches: [{ role: "button", name: "settings.save_changes", relation: "similar-name" }] }));
    expect(guidance.suggestedChanges).toEqual([]);
    expect(guidance.findings).toEqual([{ pointsTo: "unclear", statement: expect.stringContaining('button "settings.save_changes", a name shaped like an untranslated message key') }]);
    for (const name of ["settings.update_profile", "auth.sign_in", "repo_settings.save", "auth.login"]) expect(messageKey(name)).toBe(true);
    for (const name of ["Save changes", "e-mail", "Sign-up", "v2.0", "README.md", "save", "main.go", "index.html", "update_profile"]) expect(messageKey(name)).toBe(false);
  });

  it("states a file or host name shaped like a message key as a fact, never a site fault", () => {
    // The shape cannot tell "vite.config.ts" or "docs.example.com" from a key, so nothing points to the site.
    for (const [requested, name] of [["Vite config ts", "vite.config.ts"], ["Docs example com", "docs.example.com"], ["John Smith", "john.smith"]] as const) {
      const named = taskSchema.parse({ schemaVersion: 1, id: "key", name: "k", mode: "deterministic", goal: "k", baseUrl: "http://127.0.0.1:9/",
        allowedHosts: ["127.0.0.1:9"], steps: [{ action: "navigate", url: "/" }, { action: "click", target: { by: "role", role: "link", name: requested } }],
        assertions: [{ assert: "url", pattern: "/" }] }) as Task;
      const guidance = failureGuidance(named, failure(step(1), { nearMatches: [{ role: "link", name, relation: "case-or-spacing" }] }));
      expect(guidance.suggestedChanges).toEqual([]);
      expect(guidance.findings).toEqual([{ pointsTo: "unclear", statement: expect.stringContaining(`link ${JSON.stringify(name)}, a name shaped like an untranslated message key`) }]);
    }
    // A key-shaped name does not stop a genuine near match beside it from being suggested.
    const mixed = failureGuidance(task, failure(step(1), { nearMatches: [
      { role: "button", name: "settings.save_changes", relation: "similar-name" },
      { role: "button", name: "Save changes", relation: "case-or-spacing" },
    ] }));
    expect(mixed.suggestedChanges.map(({ value }) => value)).toEqual(["Save changes"]);
  });

  it("does not call a name that differs in spacing the same name", () => {
    const guidance = failureGuidance(task, failure(step(1), { nearMatches: [{ role: "link", name: "SaveChanges", relation: "same-name-other-role" }] }));
    expect(guidance.suggestedChanges[0]).toMatchObject({ path: "/steps/1/target", value: { by: "role", role: "link", name: "SaveChanges" },
      because: expect.stringContaining("a name that differs only in case, spacing or punctuation") });
  });

  it("makes each change apply to the task file as written", () => {
    const late = failure(step(1), { lateCheck: { outcome: "passed-later", afterMs: 1_800, windowMs: 5_000 } });
    const written = { schemaVersion: 1, steps: [], allowedHosts: ["127.0.0.1:9"] };
    expect(failureGuidance(task, late, undefined, written).suggestedChanges.map(({ op, path, value }) => ({ op, path, value })))
      .toEqual([{ op: "add", path: "/browser", value: { timeoutMs: 3_000 } }]);
    expect(failureGuidance(task, late, undefined, { ...written, browser: {} }).suggestedChanges[0]).toMatchObject({ op: "add", path: "/browser/timeoutMs" });
    expect(failureGuidance(task, late, undefined, { ...written, browser: { timeoutMs: 1_000 } }).suggestedChanges[0]).toMatchObject({ op: "replace", path: "/browser/timeoutMs" });
    const blocked = failureGuidance(task, failure({ phase: "assertion", index: 0, assertion: "text" }, {}, "ASSERTION_FAILED"),
      { schemaVersion: 1, pageErrors: 0, consoleErrors: 0, blockedHosts: [{ host: "cdn.example", requests: 1 }] }, written);
    expect(blocked.suggestedChanges[0]).toMatchObject({ op: "add", path: "/allowedHosts/-", value: "cdn.example" });
  });
});

describe("allowed hosts after input", () => {
  it("keeps an allowed host and withholds any other host and every path", () => {
    const privacy = new EvidencePrivacy({ allowedHosts: ["127.0.0.1:9"], steps: [{ action: "fill", target: { by: "label", label: "Email" }, value: "rio@example.com" }],
      assertions: [{ assert: "url", pattern: "*" }] } as never);
    privacy.inputAttempted();
    expect(privacy.host("127.0.0.1:9")).toBe("127.0.0.1:9");
    expect(privacy.host("cdn.example")).toBe("[withheld-after-input]");
    expect(privacy.path("/orders/rio")).toBe("/[withheld-after-input]");
  });
});

describe("text capture redaction", () => {
  const privacy = new EvidencePrivacy({
    steps: [
      { action: "fill", target: { by: "label", label: "Email" }, value: "rio@example.com" },
      { action: "fill", target: { by: "label", label: "Seats" }, value: "5" },
    ],
    assertions: [{ assert: "url", pattern: "*" }],
  });
  it("replaces long values anywhere and short values only as whole words", () => {
    expect(privacy.redactText("Sent to RIO@example.com for 5 seats, 15 total")).toBe("Sent to [input value] for [input value] seats, 15 total");
  });
  it("withholds text that still reveals a value after normalization", () => {
    expect(privacy.redactText("Sent to rio%40example.com")).toBeUndefined();
  });
});

describe("late-check window", () => {
  it("is the operation timeout clamped to 2–5 s and never past the run deadline", () => {
    expect(lateWindow(600, 60_000)).toBe(2_000);
    expect(lateWindow(3_000, 60_000)).toBe(3_000);
    expect(lateWindow(30_000, 60_000)).toBe(5_000);
    expect(lateWindow(3_000, 2_500)).toBe(1_500);
    expect(lateWindow(3_000, 500)).toBe(0);
  });

  it("suggests no change when failed requests point to the site, even with near matches and a late pass", () => {
    const guidance = failureGuidance(task, failure(step(1), {
      nearMatches: [{ role: "button", name: "Save changes", relation: "case-or-spacing" }],
      lateCheck: { outcome: "passed-later", afterMs: 1_400, windowMs: 2_000 },
    }), { schemaVersion: 1, pageErrors: 0, consoleErrors: 0, cleanup: "complete",
      failedRequests: [{ host: "127.0.0.1:9", path: "/api/save", method: "POST", resourceType: "fetch", status: 500, count: 1 }] } as never);
    expect(guidance.findings).toContainEqual(expect.objectContaining({ pointsTo: "site" }));
    expect(guidance.suggestedChanges).toEqual([]);
  });

  it("does not say input or capture explains a near match whose name contains a typed value", () => {
    const guidance = failureGuidance(task, failure(step(1), { nearMatchesRedacted: 1 }));
    expect(guidance.findings).toEqual([expect.objectContaining({ pointsTo: "unclear", statement: expect.stringContaining("even with text capture") })]);
    expect(guidance.findings[0]!.statement).not.toContain("input had been typed");
    expect(guidance.suggestedChanges).toEqual([]);
  });
});

describe("wrong-record guard", () => {
  it("does not treat the same letters split differently as a different word", () => {
    expect(nameDifference("E-mail", "Email")).toBeUndefined();
    expect(nameDifference("Sign-up", "Sign up")).toBeUndefined();
    expect(nameDifference("Your message", "Message")).toBe("word");
  });

  it("treats the same digits grouped differently as a different identifier", () => {
    expect(nameDifference("Room 1-23", "Room 12-3")).toBe("identifier");
    expect(nameDifference("Invoice 12 345", "Invoice 12345")).toBe("identifier");
    // The same digit groups with different separators are still the same name.
    expect(nameDifference("ORD-48231", "ORD 48231")).toBeUndefined();
    expect(nameDifference("ORD-48231", "ord48231")).toBeUndefined();
  });

  it("does not suggest a same-letters near match whose digits regroup, for role and label targets", () => {
    const roomTask = taskSchema.parse({ ...task, steps: [
      { action: "navigate", url: "/" },
      { action: "click", target: { by: "role", role: "button", name: "Book Room 1-23" } },
      { action: "fill", target: { by: "label", label: "Room 1-23 notes" }, value: "x" },
    ] });
    for (const [index, name] of [[1, "Book Room 12-3"], [2, "Room 12-3 notes"]] as const) {
      const guidance = failureGuidance(roomTask, failure(step(index), {
        nearMatches: [{ role: index === 1 ? "button" : "textbox", name, relation: index === 1 ? "case-or-spacing" : "similar-name" }],
      }));
      expect(guidance.suggestedChanges).toEqual([]);
      expect(guidance.findings).toContainEqual(expect.objectContaining({ statement: expect.stringContaining("different record") }));
    }
    // Case alone still yields a suggestion.
    const cased = failureGuidance(roomTask, failure(step(1), { nearMatches: [{ role: "button", name: "Book room 1-23", relation: "case-or-spacing" }] }));
    expect(cased.suggestedChanges).toHaveLength(1);
  });

  it("classifies how a similar name differs from the requested one", async () => {
    const { nameDifference } = await import("../../packages/contracts/dist/guidance.js");
    expect(nameDifference("Mark INV-1187 as payed", "Mark INV-1181 as paid")).toBe("identifier");
    expect(nameDifference("Mark INV-1187 as payed", "Mark INV-1187 as paid")).toBeUndefined();
    expect(nameDifference("Mark as paid", "Mark INV-1001 as paid")).toBe("identifier");
    expect(nameDifference("Add Granite Kettle to cart", "Add Prairie Kettle to cart")).toBe("word");
    expect(nameDifference("Add Granit Kettle to cart", "Add Granite Kettle to cart")).toBeUndefined();
    expect(nameDifference("Rate limits", "Limits")).toBe("word");
    expect(nameDifference("Rate limit", "Rate limits")).toBeUndefined();
    expect(nameDifference("Dispaly name", "Display name")).toBeUndefined();
    expect(nameDifference("Email", "Email address")).toBeUndefined();
  });

  it("reports a different record as a fact and suggests only the same record", () => {
    const records = failureGuidance(task, failure(step(1, "click"), { nearMatches: [
      { role: "button", name: "Save Change 2", relation: "similar-name" },
      { role: "button", name: "Save Drafts", relation: "similar-name" },
    ] }));
    expect(records.suggestedChanges).toEqual([]);
    expect(records.findings).toEqual([expect.objectContaining({ pointsTo: "unclear" })]);
    expect(records.findings[0]!.statement).toContain("different records");
  });
});

describe("what a failed assertion asked for", () => {
  it("quotes the task file's own text, and nothing for a step", () => {
    const location = { phase: "assertion" as const, index: 0, assertion: "text" as const };
    expect(configuredExpectation(task, failure(location, {}, "ASSERTION_FAILED"))).toBe('Expected text (task file): contains "Saved"');
    expect(configuredExpectation(task, failure(step(1), {}))).toBeUndefined();
    const echoes = taskSchema.parse({ ...task, assertions: [{ assert: "text", target: { by: "role", role: "status" }, contains: "Sent to A@example.com" }] }) as Task;
    expect(configuredExpectation(echoes, failure(location, {}, "ASSERTION_FAILED"))).toBe("Expected text (task file): not shown, because it contains a value the task types.");
  });
});

describe("task file problems", () => {
  it("names an unsupported target kind in one line instead of every union branch", () => {
    const raw = { steps: [{ action: "navigate", url: "/" }, { action: "click", target: { by: "css", selector: "#go" } }] };
    const issues = taskIssues(raw, [
      { path: ["steps", 1, "target", "by"], message: 'Invalid input: expected "role"' },
      { path: ["steps", 1, "target", "role"], message: "Invalid option" },
      { path: ["steps", 1, "target"], message: 'Unrecognized key: "selector"' },
      { path: ["goal"], message: "Invalid input: expected string, received undefined" },
    ]);
    expect(issues).toEqual([
      { path: ["goal"], message: "Required" },
      { path: ["steps", 1, "target"], message: expect.stringMatching(/^Targets by "css" are not supported\. Use \{"by": "role"/) },
    ]);
  });

  it("keeps Required for a missing target, and covers a policy rule's target", () => {
    const missing = taskIssues({ steps: [{ action: "click" }] }, [{ path: ["steps", 0, "target"], message: "Invalid input: expected object, received undefined" }]);
    expect(missing).toEqual([{ path: ["steps", 0, "target"], message: "Required" }]);
    const policy = taskIssues({ policy: { rules: [{ target: { by: "testid", value: "x" } }] } },
      [{ path: ["policy", "rules", 0, "target", "by"], message: 'Invalid input: expected "role"' }]);
    expect(policy).toEqual([{ path: ["policy", "rules", 0, "target"], message: expect.stringMatching(/^Targets by "testid" are not supported/) }]);
  });

  it("keeps field errors of a supported target", () => {
    const raw = { steps: [{ action: "click", target: { by: "role", role: "buton", name: "Go" } }] };
    const issues = taskIssues(raw, [{ path: ["steps", 0, "target", "role"], message: "Invalid option" }]);
    expect(issues).toEqual([{ path: ["steps", 0, "target", "role"], message: "Invalid option" }]);
  });
});
