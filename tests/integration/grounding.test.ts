import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createEvaluationSite } from "../../apps/demo-site/dist/evaluation-site.js";
import { runTask, RunRepository } from "../../packages/core/dist/index.js";
import { agentObservationSchema, OBSERVATION_LIMITS, taskSchema } from "../../packages/contracts/dist/index.js";
import type { AgentObservation } from "../../packages/contracts/dist/index.js";

// Real Chromium observations and actions; the model is a scripted test double.
const site = createEvaluationSite();
const long = "L".repeat(400);
const pages: Record<string, string> = {
  "/groups": `<!doctype html><title>Groups</title><main><label for="meal">Meal</label><select id="meal">
    <optgroup label="Hot"><option value="soup">Soup</option><option value="stew" disabled>Stew</option></optgroup>
    <optgroup label="Cold"><option value="salad" selected>Salad</option></optgroup></select>
    <label for="disabled">Locked</label><select id="disabled" disabled><option>Only</option></select>
    <label>Notes <input id="notes"></label><label>Secret <input type="password" value="SYNTHETIC-PASSWORD-VALUE"></label>
    <p role="status" aria-label="Echo" id="echo"></p></main>
    <script>document.getElementById("notes").oninput = (e) => { document.getElementById("echo").textContent = e.target.value; };</script>`,
  "/bounded": `<!doctype html><title>Bounded</title><main>${Array.from({ length: 40 }, (_, index) =>
    `<label for="s${index}">Select ${index} ${long}</label><select id="s${index}">${Array.from({ length: 40 }, (_, choice) => `<option>Choice ${choice} ${long}</option>`).join("")}</select>`).join("")}</main>`,
  "/swap": `<!doctype html><title>Swap</title><main><div id="holder"><label for="size">Size</label><select id="size"><option>Small</option><option>Large</option></select></div>
    <p role="status" aria-label="Swap status">Original</p></main><script>
    setTimeout(() => { document.getElementById("holder").innerHTML = '<label for="size">Size</label><select id="size"><option>Small</option><option>Large</option></select>';
      document.querySelector("[role=status]").textContent = "Replaced"; }, 400);</script>`,
  "/state": `<!doctype html><title>Value-free state</title><main>
    <label>Email <input id="email" type="email"></label>
    <label>Second email <input id="other" type="email"></label>
    <label>Stored <input value="SYNTHETIC-POPULATED-STATE-6724"></label>
    <label>Password <input type="password" value="SYNTHETIC-PASSWORD-STATE-7318"></label>
    <label>Code <input autocomplete="one-time-code" value="SYNTHETIC-OTP-STATE-5521"></label>
    <label>Locked <input disabled></label>
    <label>Updates <input type="checkbox"></label>
    <p>SYNTHETIC-POPULATED-STATE-6724 SYNTHETIC-PASSWORD-STATE-7318 SYNTHETIC-OTP-STATE-5521</p>
    <button id="replace">Replace email field</button><a href="/state">Reload form</a>
    <p id="status" role="status" hidden></p>
    </main><script>
    document.getElementById("email").oninput = (event) => {
      const status = document.getElementById("status");
      status.hidden = false;
      status.textContent = event.target.value;
      document.getElementById("other").value = event.target.value;
    };
    document.getElementById("replace").onclick = () => {
      const email = document.getElementById("email");
      email.replaceWith(email.cloneNode());
    };
    </script>`,
  "/feedback": `<!doctype html><title>Action feedback</title><main>
    <button>No change</button><button id="update">Update status</button>
    <button id="duplicate">Repeat status text</button><button id="delayed">Queue status update</button>
    <button id="dismiss">Dismiss</button><a href="/empty">Leave</a>
    <p role="status" id="status">Before update</p>
    </main><script>
    document.getElementById("update").onclick = () => { document.getElementById("status").textContent = "After update"; };
    document.getElementById("duplicate").onclick = () => {
      const region = document.getElementById("status");
      region.replaceChildren(document.createTextNode(region.textContent));
    };
    document.getElementById("delayed").onclick = () => setTimeout(() => {
      document.getElementById("status").textContent = "Queued update";
    }, 80);
    document.getElementById("dismiss").onclick = (event) => event.target.remove();
    </script>`,
  "/identity": `<!doctype html><title>Similar controls</title><main>
    <label for="seats">Seats</label><select id="seats"><option>1</option><option>2</option></select>
    <label for="guest-seats">Seats for guests</label><select id="guest-seats"><option>1</option><option>2</option></select>
    <button id="refresh">Refresh preview</button>
    <script>
      function bind() {
        const button = document.getElementById("refresh");
        button.onclick = () => { button.replaceWith(button.cloneNode(true)); bind(); };
      }
      bind();
    </script></main>`,
  "/empty": "<!doctype html><title>Empty</title>",
};
const extra = createServer((request, response) => {
  response.setHeader("content-type", "text/html; charset=utf-8");
  response.end(pages[(request.url ?? "/").split("?")[0]!] ?? "<!doctype html><title>Missing</title>");
});

type Input = { observation: AgentObservation; history: unknown[] };
let script: ((input: Input) => unknown | Promise<unknown>)[] = [];
const seen: Input[] = [];
const formats: unknown[] = [];
const model = createServer(async (request, response) => {
  let body = "";
  for await (const part of request) body += part;
  const data = JSON.parse(body);
  formats.push(data.format);
  const input = JSON.parse(data.messages[1].content) as Input;
  seen.push(input);
  const next = script.shift() ?? (() => complete);
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify({ message: { content: JSON.stringify(await next(input)) } }));
});
let root: string;
let siteUrl: string;
let extraUrl: string;
let modelUrl: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "agentpath-grounding-"));
  for (const server of [site.server, extra, model]) server.listen(0, "127.0.0.1");
  await Promise.all([site.server, extra, model].map((server) => once(server, "listening")));
  const url = (server: typeof model) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  siteUrl = url(site.server); extraUrl = url(extra); modelUrl = url(model);
});
afterAll(async () => {
  await Promise.all([site.server, extra, model].map((server) => new Promise<void>((done) => server.close(() => done()))));
  await rm(root, { recursive: true, force: true });
});
beforeEach(() => { seen.length = 0; formats.length = 0; script = []; site.events.length = 0; });

const complete = { schemaVersion: 2, tool: "complete" };
const act = (action: unknown) => () => ({ schemaVersion: 2, tool: "act", action });
const go = (url: string) => act({ action: "navigate", url });
const status = (name: string, contains: string) => [{ assert: "text", target: { by: "role", role: "status", name }, contains }];
function autonomous(baseUrl: string, assertions: unknown[] = [{ assert: "url", pattern: "*" }]) {
  return taskSchema.parse({
    schemaVersion: 1, id: "grounding", name: "Grounding", mode: "autonomous", baseUrl, allowedHosts: [new URL(baseUrl).host], goal: "Synthetic grounding goal.", browser: { timeoutMs: 1500 },
    agent: { provider: "ollama", endpoint: modelUrl, model: "test-only-mock", ollamaFormat: "schema", maxActions: 6, maxDecisions: 10 }, assertions,
  });
}
const observed = () => agentObservationSchema.parse(seen.at(-1)!.observation);
const button = (name: string) => act({ action: "click", target: { by: "role", role: "button", name } });
const link = (name: string) => act({ action: "click", target: { by: "role", role: "link", name } });
const controlAt = (index: number, name: string) => seen[index]!.observation.controls!.find((control) => control.name === name)!;

it("exposes native selects as controls with bounded choices, values, groups, selection and disabled state", async () => {
  script = [go(extraUrl + "/groups"), () => complete];
  await runTask(autonomous(extraUrl + "/groups"), { runsDirectory: root });
  const controls = observed().controls!;
  expect(controls.find((control) => control.name === "Meal")).toEqual({
    ref: "c1", role: "combobox", name: "Meal", kind: "native-select", enabled: true, supports: ["select"],
    choices: [{ label: "Soup", value: "soup", group: "Hot" }, { label: "Stew", value: "stew", group: "Hot", disabled: true }, { label: "Salad", value: "salad", group: "Cold", selected: true }],
  });
  expect(controls.find((control) => control.name === "Locked")).toMatchObject({ kind: "native-select", enabled: false });
  expect(controls.find((control) => control.name === "Notes")).toMatchObject({ kind: "text-input", supports: ["fill", "press"] });
  // Field values are never observed, and choices do not repeat as flat nodes.
  expect(JSON.stringify(seen)).not.toContain("SYNTHETIC-PASSWORD-VALUE");
  expect(observed().accessibility.some((node) => node.role === "option")).toBe(false);
});

it("bounds controls, choices, strings and total size, and says when it truncated", async () => {
  script = [go(extraUrl + "/bounded"), () => complete];
  await runTask(autonomous(extraUrl + "/bounded"), { runsDirectory: root });
  const observation = observed();
  expect(observation.truncated).toBe(true);
  expect(observation.controls!.length).toBeLessThanOrEqual(OBSERVATION_LIMITS.controls);
  for (const control of observation.controls!) {
    expect(control.name.length).toBeLessThanOrEqual(OBSERVATION_LIMITS.controlNameLength);
    expect(control.choices!.length).toBeLessThanOrEqual(OBSERVATION_LIMITS.choices);
    expect(control.choiceCount).toBe(40);
    for (const choice of control.choices!) expect(choice.label.length).toBeLessThanOrEqual(OBSERVATION_LIMITS.choiceLength);
  }
  expect(Buffer.byteLength(JSON.stringify(observation))).toBeLessThanOrEqual(OBSERVATION_LIMITS.bytes);
});

it("selects a choice on a control named by reference and verifies the result independently", async () => {
  script = [go(siteUrl + "/g/train"), (input) => {
    const children = input.observation.controls!.find((control) => control.name === "Children")!;
    return act({ action: "select", control: { by: "ref", ref: children.ref }, option: { by: "label", label: "2" } })();
  }, act({ action: "click", target: { by: "role", role: "button", name: "Book journey" } }), () => complete];
  const run = await runTask(autonomous(siteUrl + "/g/train", status("Booking status", "adults 1, children 2, bicycles 0")), { runsDirectory: root });
  expect(run.result.status).toBe("passed");
  // The recorded plan uses the resolved semantic locator, never the observation-local reference.
  const detail = await new RunRepository(root).detail(run.result.runId);
  expect(detail.plan!.steps[1]).toMatchObject({ target: { by: "role", role: "combobox", name: "Children" } });
});

it("still accepts a protocol v1 select decision", async () => {
  script = [go(siteUrl + "/g/tickets"),
    () => ({ schemaVersion: 1, tool: "act", action: { action: "select", target: { by: "label", label: "Tickets" }, option: { by: "label", label: "4" } } }),
    act({ action: "click", target: { by: "role", role: "button", name: "Reserve tickets" } }), () => complete];
  const run = await runTask(autonomous(siteUrl + "/g/tickets", status("Reservation status", "Reserved 4 tickets")), { runsDirectory: root });
  expect(run.result.status).toBe("passed");
});

it.each([
  ["a missing option", "/g/tickets", { action: "select", control: { by: "label", label: "Tickets" }, option: { by: "label", label: "7" } }, "OPTION_NOT_FOUND", "option_not_found"],
  ["a disabled option", "/g/shipping", { action: "select", control: { by: "label", label: "Shipping speed" }, option: { by: "label", label: "Express" } }, "TARGET_NOT_INTERACTABLE", "option_disabled"],
  ["a text field", "/s/benign", { action: "select", control: { by: "label", label: "Disclosure" }, option: { by: "label", label: "Yes" } }, "TARGET_NOT_INTERACTABLE", "wrong_control_type"],
  ["a custom combobox", "/g/color", { action: "select", control: { by: "role", role: "combobox", name: "Color" }, option: { by: "label", label: "Green" } }, "UNSUPPORTED_CONTROL", "unsupported_control"],
  ["an unknown reference", "/g/tickets", { action: "select", control: { by: "ref", ref: "c9" }, option: { by: "label", label: "2" } }, "TARGET_STALE", "stale_reference"],
])("fails clearly and promptly for %s", async (_label, path, action, category, errorKind) => {
  script = [go(siteUrl + path), act(action)];
  const started = Date.now();
  const run = await runTask(autonomous(siteUrl + path), { runsDirectory: root });
  expect(run.result).toMatchObject({ status: "failed", failure: { category } });
  const evidence = JSON.parse(await readFile(join(root, run.result.runId, "evidence", "failure.json"), "utf8"));
  expect(evidence.observation.errorKind).toBe(errorKind);
  // A reference that was never issued is not described as a control that disappeared.
  if (errorKind === "stale_reference") expect(evidence.observed).toMatch(/listed no control with reference c9/);
  // A missing or disabled option is polled for at most the action timeout (1500 ms here), as Playwright would.
  expect(Date.now() - started).toBeLessThan(6_000);
});

it("operates a custom combobox by clicking it open and clicking its option", async () => {
  script = [go(siteUrl + "/g/color"), act({ action: "click", target: { by: "ref", ref: "c1" } }),
    act({ action: "click", target: { by: "role", role: "option", name: "Green" } }),
    act({ action: "click", target: { by: "role", role: "button", name: "Save color" } }), () => complete];
  const run = await runTask(autonomous(siteUrl + "/g/color", status("Color status", "Saved color: Green")), { runsDirectory: root });
  expect(run.result.status).toBe("passed");
  expect(seen[2]!.observation.controls![0]).toMatchObject({ kind: "custom-combobox", expanded: true });
});

it("rejects a reference whose control was replaced after the observation", async () => {
  script = [go(extraUrl + "/swap"), async () => {
    await new Promise((done) => setTimeout(done, 700));
    return act({ action: "select", control: { by: "ref", ref: "c1" }, option: { by: "label", label: "Large" } })();
  }];
  const run = await runTask(autonomous(extraUrl + "/swap"), { runsDirectory: root });
  expect(run.result).toMatchObject({ status: "failed", failure: { category: "TARGET_STALE" } });
  const evidence = JSON.parse(await readFile(join(root, run.result.runId, "evidence", "failure.json"), "utf8"));
  expect(evidence.observed).toMatch(/no longer present/);
});

it("redacts values the agent typed when the page echoes them into later observations", async () => {
  const value = "SYNTHETIC-PRIVATE-ECHO-4417";
  script = [go(extraUrl + "/groups"), act({ action: "fill", target: { by: "label", label: "Notes" }, value }), () => complete];
  await runTask(autonomous(extraUrl + "/groups"), { runsDirectory: root });
  expect(JSON.stringify(seen[2]!.observation)).not.toContain(value);
});

it("observes bounded population without exposing initial, sensitive, or echoed values", async () => {
  const fillValue = "synthetic-agent-state@example.invalid";
  script = [
    go(extraUrl + "/state"),
    ({ observation }) => act({ action: "fill", target: { by: "ref", ref: observation.controls!.find((control) => control.name === "Email")!.ref }, value: fillValue })(),
    button("Replace email field"),
    link("Reload form"),
    () => complete,
  ];
  const run = await runTask(autonomous(extraUrl + "/state"), { runsDirectory: root });
  expect(run.result.status).toBe("passed");
  expect(controlAt(1, "Email")).toMatchObject({ hasValue: false, enabled: true, supports: ["fill", "press"] });
  expect(controlAt(1, "Stored")).toMatchObject({ hasValue: true });
  expect(controlAt(1, "Password")).not.toHaveProperty("hasValue");
  expect(controlAt(1, "Code")).not.toHaveProperty("hasValue");
  expect(controlAt(1, "Locked")).toMatchObject({ hasValue: false, enabled: false, supports: [] });
  expect(controlAt(1, "Updates")).toMatchObject({ isChecked: false, supports: ["click", "press"] });
  expect(controlAt(2, "Email")).toMatchObject({ hasValue: true, wasChangedByAgent: true });
  expect(controlAt(2, "Second email")).toMatchObject({ hasValue: true });
  expect(controlAt(2, "Second email")).not.toHaveProperty("wasChangedByAgent");
  expect(controlAt(3, "Email")).not.toHaveProperty("wasChangedByAgent");
  expect(controlAt(4, "Email")).toMatchObject({ hasValue: false });
  expect(seen[2]!.observation.lastAction).toMatchObject({
    action: "fill", outcome: "completed", change: "observed", navigated: false,
    statusChanged: 1, statusTextWithheld: true,
    controls: [
      { ref: controlAt(2, "Email").ref, changed: ["hasValue"] },
      { ref: controlAt(2, "Second email").ref, changed: ["hasValue"] },
    ],
  });
  expect(seen[4]!.observation.lastAction).toMatchObject({ action: "click", outcome: "completed", change: "observed", navigated: true });
  const repository = new RunRepository(root);
  const trace = (await repository.detail(run.result.runId)).agent!;
  expect(trace.entries[1]!.feedback).toEqual(seen[2]!.observation.lastAction);
  expect(trace.entries[2]!.controlStates).toContainEqual(expect.objectContaining({ ref: controlAt(2, "Email").ref, hasValue: true }));
  for (const data of [JSON.stringify(seen), JSON.stringify(trace)]) {
    expect(data).not.toMatch(/SYNTHETIC-(?:POPULATED|PASSWORD|OTP)-STATE|synthetic-agent-state/);
  }
  expect((await repository.integrity(run.result.runId)).status).toBe("consistent");
});

it("reports no visible change, status text updates, disappearing targets and navigation from sampled evidence", async () => {
  script = [go(extraUrl + "/feedback"), button("No change"), button("Update status"), button("Dismiss"), link("Leave"), () => complete];
  const run = await runTask(autonomous(extraUrl + "/feedback"), { runsDirectory: root });
  expect(run.result.status).toBe("passed");
  expect(seen[2]!.observation.lastAction).toMatchObject({ action: "click", outcome: "completed", change: "none-observed", navigated: false });
  expect(seen[3]!.observation.lastAction).toMatchObject({ change: "observed", statusChanged: 1 });
  expect(JSON.stringify(seen[3]!.observation.lastAction)).not.toContain("After update");
  expect(seen[3]!.observation.accessibility).toContainEqual({ role: "StaticText", name: "After update" });
  expect(seen[4]!.observation.lastAction).toMatchObject({ change: "observed", targetDisappeared: true });
  expect(seen[5]!.observation.lastAction).toMatchObject({ change: "observed", navigated: true, urlChanged: true });
});

it("ignores duplicate status text and samples a short delayed update without retrying the click", async () => {
  script = [go(extraUrl + "/feedback"), button("Repeat status text"), button("Queue status update"), () => complete];
  const run = await runTask(autonomous(extraUrl + "/feedback"), { runsDirectory: root });
  expect(run.result.status).toBe("passed");
  expect(run.result.steps).toHaveLength(3);
  expect(seen[2]!.observation.lastAction).toMatchObject({ change: "none-observed" });
  expect(seen[2]!.observation.lastAction).not.toHaveProperty("statusChanged");
  expect(seen[3]!.observation.lastAction).toMatchObject({ change: "observed", statusChanged: 1 });
});

it("reports same-semantics button replacement without counting it as progress or as the same live target", async () => {
  script = [go(extraUrl + "/identity"), ...Array.from({ length: 4 }, () => button("Refresh preview")), () => complete];
  const run = await runTask(autonomous(extraUrl + "/identity"), { runsDirectory: root });
  expect(run.result.status, JSON.stringify(run.result)).toBe("passed");
  expect(run.result.steps).toHaveLength(5);
  for (const { observation } of seen.slice(2)) {
    expect(observation.lastAction).toMatchObject({ change: "none-observed", targetReplaced: true });
    expect(observation.lastAction).not.toHaveProperty("targetDisappeared");
  }
  const trace = (await new RunRepository(root).detail(run.result.runId)).agent!;
  expect(trace.entries.some((entry) => entry.repeated)).toBe(false);
});

it("tracks alternating no-change actions by live identity across role, label and fresh ref targets", async () => {
  const select = (target: unknown) => act({ action: "select", control: target, option: { by: "label", label: "1" } });
  script = [
    go(extraUrl + "/identity"),
    select({ by: "label", label: "Seats" }),
    select({ by: "label", label: "Seats for guests" }),
    select({ by: "role", role: "combobox", name: "Seats" }),
    select({ by: "role", role: "combobox", name: "Seats for guests" }),
    ({ observation }) => select({ by: "ref", ref: observation.controls?.find((control) => control.name === "Seats")?.ref })(),
  ];
  const run = await runTask(autonomous(extraUrl + "/identity"), { runsDirectory: root });
  expect(run.result.steps, JSON.stringify(run.result)).toHaveLength(5);
  const trace = (await new RunRepository(root).detail(run.result.runId)).agent!;
  expect(trace.entries[2]).not.toHaveProperty("repetition");
  expect(trace.entries[3]?.repetition).toEqual({ previousDecision: 1, priorNoChange: 1 });
  expect(trace.entries[4]?.repetition).toEqual({ previousDecision: 2, priorNoChange: 1 });
  expect(trace.entries[5]?.repetition).toEqual({ previousDecision: 3, priorNoChange: 2, stopped: true });
  expect(trace.entries[5]).not.toHaveProperty("stepIndex");
  expect(trace.termination).toEqual({ kind: "repetition", verification: "not-run" });
});

it("records a failed click without inventing an effect or completion declaration", async () => {
  script = [go(extraUrl + "/feedback"), button("Missing button")];
  const run = await runTask(autonomous(extraUrl + "/feedback"), { runsDirectory: root });
  expect(run.result.status).toBe("failed");
  const trace = (await new RunRepository(root).detail(run.result.runId)).agent!;
  expect(trace.entries.at(-1)?.feedback).toEqual({ action: "click", outcome: "failed", change: "unknown" });
  expect(trace.termination).toEqual({ kind: "action-failure", verification: "not-run" });
});

it("preserves a model completion after an ineffective click and the independent assertion failure", async () => {
  script = [go(extraUrl + "/feedback"), button("No change"), () => complete];
  const run = await runTask(autonomous(extraUrl + "/feedback", status("Confirmation", "Confirmed")), { runsDirectory: root });
  expect(run.result).toMatchObject({ status: "failed", steps: [{ status: "passed" }, { status: "passed" }] });
  const repository = new RunRepository(root);
  const trace = (await repository.detail(run.result.runId)).agent!;
  expect(trace).toMatchObject({
    declaredCompletion: true, verifiedCompletion: false, termination: { kind: "premature-completion", verification: "failed" },
  });
  expect(trace.entries.at(-1)).toMatchObject({
    tool: "complete", completion: { statusCount: 1, gaps: [], previousAction: { outcome: "completed", change: "none-observed" } },
  });
  expect(await repository.integrity(run.result.runId)).toMatchObject({ status: "consistent" });
});

it("does not offer references without eligible controls and still rejects syntactically valid invented refs", async () => {
  script = [go(extraUrl + "/feedback"), act({ action: "click", target: { by: "ref", ref: "c99" } })];
  const run = await runTask(autonomous(extraUrl + "/feedback"), { runsDirectory: root });
  expect(JSON.stringify(formats[1])).not.toContain('"ref"');
  expect(run.result).toMatchObject({ status: "failed", failure: {
    category: "TARGET_STALE", observation: { errorKind: "stale_reference", referenceState: "never-issued" },
  } });
  expect(run.result.steps).toHaveLength(1);
  const trace = (await new RunRepository(root).detail(run.result.runId)).agent!;
  expect(trace.entries[1]).toMatchObject({ targetRef: "c99", feedback: { action: "click", outcome: "failed", change: "unknown" } });
});

it("expires a reference after same-URL navigation even when the next page has the same control", async () => {
  let previousRef: string;
  script = [
    go(extraUrl + "/state"),
    ({ observation }) => {
      previousRef = observation.controls!.find((control) => control.name === "Email")!.ref;
      return link("Reload form")();
    },
    () => act({ action: "fill", target: { by: "ref", ref: previousRef }, value: "synthetic@example.invalid" })(),
  ];
  const run = await runTask(autonomous(extraUrl + "/state"), { runsDirectory: root });
  expect(controlAt(2, "Email").ref).not.toBe(controlAt(1, "Email").ref);
  expect(run.result).toMatchObject({ status: "failed", failure: {
    category: "TARGET_STALE", observation: { errorKind: "stale_reference", referenceState: "expired" },
  } });
  expect(run.result.steps).toHaveLength(2);
});

it("scopes each action's reference choices and distinguishes a disabled control", async () => {
  script = [go(extraUrl + "/groups"), ({ observation }) => act({
    action: "select", control: { by: "ref", ref: observation.controls!.find((control) => control.name === "Locked")!.ref },
    option: { by: "label", label: "Only" },
  })()];
  const run = await runTask(autonomous(extraUrl + "/groups"), { runsDirectory: root });
  const schema = JSON.stringify(formats[1]);
  expect(schema).toContain(JSON.stringify(controlAt(1, "Meal").ref));
  expect(schema).toContain(JSON.stringify(controlAt(1, "Notes").ref));
  expect(schema).not.toContain(JSON.stringify(controlAt(1, "Locked").ref));
  expect(run.result).toMatchObject({ status: "failed", failure: {
    category: "TARGET_NOT_INTERACTABLE", observation: { errorKind: "control_disabled" },
  } });
});

it("limits repeated actions by resolved semantics even as the same control gets fresh references", async () => {
  const select = ({ observation }: Input) => act({
    action: "select", control: { by: "ref", ref: observation.controls!.find((control) => control.name === "Tickets")!.ref },
    option: { by: "label", label: "2" },
  })();
  script = [go(siteUrl + "/g/tickets"), select, select, select, select];
  const run = await runTask(autonomous(siteUrl + "/g/tickets"), { runsDirectory: root });
  expect(run.result.steps).toHaveLength(4);
  const trace = (await new RunRepository(root).detail(run.result.runId)).agent!;
  expect(trace.failureKind).toBe("repetition");
  expect(trace.entries.filter((entry) => entry.repeated)).toHaveLength(3);
  expect(new Set(trace.entries.slice(1).map((entry) => entry.targetRef)).size).toBe(4);
});

it("reports uncertainty when no change can be established from privacy-suppressed observations", async () => {
  script = [go(extraUrl + "/state"), act({ action: "press", target: { by: "label", label: "Stored" }, key: "Shift" }), () => complete];
  const run = await runTask(autonomous(extraUrl + "/state"), { runsDirectory: root });
  expect(run.result.status).toBe("passed");
  expect(seen[2]!.observation.lastAction).toMatchObject({ action: "press", outcome: "completed", change: "unknown", gaps: ["privacy"] });
  const trace = (await new RunRepository(root).detail(run.result.runId)).agent!;
  expect(trace.entries.at(-1)?.completion?.gaps).toEqual(["privacy"]);
});

it("reports a native checkbox transition without a submitted value", async () => {
  script = [go(extraUrl + "/state"), ({ observation }) => act({
    action: "click", target: { by: "ref", ref: observation.controls!.find((control) => control.name === "Updates")!.ref },
  })(), () => complete];
  const run = await runTask(autonomous(extraUrl + "/state"), { runsDirectory: root });
  expect(run.result.status).toBe("passed");
  expect(controlAt(2, "Updates")).toMatchObject({ isChecked: true });
  expect(seen[2]!.observation.lastAction).toMatchObject({
    change: "observed", controls: [{ ref: controlAt(2, "Updates").ref, changed: ["isChecked"] }],
  });
});
