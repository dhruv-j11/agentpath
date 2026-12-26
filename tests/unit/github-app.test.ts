import { createHmac, createVerify, generateKeyPairSync } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
// @ts-expect-error The App is plain JavaScript with no type declarations.
import * as app from "../../integrations/github-app/app.mjs";

type Call = { method: string; path: string; body?: Record<string, unknown> };
type Routes = Record<string, unknown>;
/** A fake GitHub API: answers GET from `routes` by path (404 otherwise) and records every call. */
function fakeApi(routes: Routes) {
  const calls: Call[] = [];
  const api = async (method: string, path: string, body?: Record<string, unknown>) => {
    calls.push({ method, path, ...(body ? { body } : {}) });
    if (method !== "GET") return {};
    if (!(path in routes)) throw Object.assign(new Error("not found"), { status: 404 });
    return routes[path];
  };
  return { api, calls };
}
const encoded = (text: string) => ({ content: Buffer.from(text).toString("base64") });
/** A zip archive with one file, stored or deflated, as an Actions artifact download returns it. */
function zip(name: string, text: string, deflate = true) {
  const data = deflate ? deflateRawSync(Buffer.from(text)) : Buffer.from(text);
  const nameBytes = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(deflate ? 8 : 0, 8);
  local.writeUInt32LE(data.length, 18); local.writeUInt32LE(Buffer.byteLength(text), 22); local.writeUInt16LE(nameBytes.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(deflate ? 8 : 0, 10);
  central.writeUInt32LE(data.length, 20); central.writeUInt32LE(Buffer.byteLength(text), 24); central.writeUInt16LE(nameBytes.length, 28);
  central.writeUInt32LE(0, 42);
  const centralStart = local.length + nameBytes.length + data.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + nameBytes.length, 12); end.writeUInt32LE(centralStart, 16);
  return Buffer.concat([local, nameBytes, data, central, nameBytes, end]);
}

const NAME = "e2e/shop.spec.mjs:shows the order total@8ffddbb04aa8";
const FILE = "e2e/data/expected.json@0123456789ab";

describe("webhook and App authentication", () => {
  it("accepts only GitHub's signature for the secret", () => {
    const body = Buffer.from('{"action":"requested_action"}');
    const header = `sha256=${createHmac("sha256", "s3cret").update(body).digest("hex")}`;
    expect(app.verifySignature("s3cret", body, header)).toBe(true);
    expect(app.verifySignature("other", body, header)).toBe(false);
    expect(app.verifySignature("s3cret", body, undefined)).toBe(false);
    expect(app.verifySignature("s3cret", body, "sha256=00")).toBe(false);
  });

  it("signs a short-lived JWT with the App's key", () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const token: string = app.appJwt(42, privateKey.export({ type: "pkcs1", format: "pem" }), 1_000_000);
    const [header, payload, signature] = token.split(".");
    expect(JSON.parse(Buffer.from(payload!, "base64url").toString())).toEqual({ iat: 999_940, exp: 1_000_540, iss: "42" });
    expect(createVerify("RSA-SHA256").update(`${header}.${payload}`).verify(publicKey, Buffer.from(signature!, "base64url"))).toBe(true);
  });
});

describe("CODEOWNERS", () => {
  const rules = app.parseCodeOwners([
    "# owners", "*  @everyone", "*.json @data-team  # data", "/e2e/ @qa", "apps/ @apps", "docs/* @docs", "**/logs @ops",
    "/e2e/vendor/", "e2e/checkout.spec.ts @org/payments",
  ].join("\n"));
  it("takes the last matching rule, in gitignore's syntax", () => {
    expect(app.ownersFor(rules, "src/index.ts")).toEqual(["@everyone"]);
    expect(app.ownersFor(rules, "src/data.json")).toEqual(["@data-team"]);
    expect(app.ownersFor(rules, "e2e/data/expected.json")).toEqual(["@qa"]);
    expect(app.ownersFor(rules, "e2e/checkout.spec.ts")).toEqual(["@org/payments"]);
    expect(app.ownersFor(rules, "packages/apps/x.ts")).toEqual(["@apps"]);
    expect(app.ownersFor(rules, "docs/guide.md")).toEqual(["@docs"]);
    expect(app.ownersFor(rules, "docs/deep/guide.md")).toEqual(["@everyone"]);
    expect(app.ownersFor(rules, "a/b/logs/today.txt")).toEqual(["@ops"]);
    // A rule with no owners leaves the path unowned.
    expect(app.ownersFor(rules, "e2e/vendor/lib.js")).toEqual([]);
    expect(app.ownersFor(app.parseCodeOwners("/src/ @dev\n"), "e2e/a.ts")).toBeUndefined();
  });
  it("matches a directory pattern only for files inside it", () => {
    expect(app.patternCovers("apps/", "apps")).toBe(false);
    expect(app.patternCovers("apps/", "x/apps/y.ts")).toBe(true);
    expect(app.patternCovers("/e2e/*.ts", "e2e/a.ts")).toBe(true);
    expect(app.patternCovers("/e2e/*.ts", "e2e/sub/a.ts")).toBe(false);
  });
});

describe("the gate's check run", () => {
  const result = app.readGateResult(JSON.stringify({ code: 1, reason: "Needs review: …", accept: [NAME, FILE, "a:b@111111111111", "c:d@222222222222", "unpinned:name"] }));
  it("reads only pinned names from the gate's result, and refuses a malformed one", () => {
    expect(result.accept).toEqual([NAME, FILE, "a:b@111111111111", "c:d@222222222222"]);
    expect(app.readGateResult("{")).toBeUndefined();
    expect(app.readGateResult(JSON.stringify({ code: 7, reason: "", accept: [] }))).toBeUndefined();
  });
  it("offers at most three buttons within GitHub's limits, and reads their names back", () => {
    const run = app.gateCheckRun("a".repeat(40), result, "https://github.com/o/r/actions/runs/77");
    expect(run.conclusion).toBe("failure");
    expect(run.actions).toHaveLength(3);
    for (const action of run.actions) {
      expect(action.label.length).toBeLessThanOrEqual(20);
      expect(action.identifier.length).toBeLessThanOrEqual(20);
      expect(action.description.length).toBeLessThanOrEqual(40);
    }
    expect(run.output.text).toContain("Buttons cover the first 3");
    expect(app.buttonNames(run)).toEqual([NAME, FILE, "a:b@111111111111"]);
    expect(app.gateCheckRun("a".repeat(40), { code: 3, reason: "x", accept: [] }).conclusion).toBe("action_required");
    expect(app.namePath(NAME)).toBe("e2e/shop.spec.mjs");
    expect(app.namePath(FILE)).toBe("e2e/data/expected.json");
  });
});

describe("accepting with a button", () => {
  const head = "b".repeat(40);
  const gateRun = { ...app.gateCheckRun(head, { code: 1, reason: "Needs review", accept: [NAME, FILE] }, "https://github.com/o/r/actions/runs/77"), head_sha: head, pull_requests: [{ number: 5 }] };
  const event = (login: string, identifier = "accept-0", type = "User") => ({
    action: "requested_action", check_run: gateRun, requested_action: { identifier },
    repository: { name: "r", owner: { login: "o" } }, sender: { login, type },
  });
  const routes = (extra: Routes = {}): Routes => ({
    "/repos/o/r/pulls/5": { head: { sha: head }, base: { ref: "main" }, user: { login: "agent-author" } },
    "/repos/o/r/contents/.github/CODEOWNERS?ref=main": encoded("/e2e/ @qa-lead @o/qa\n"),
    "/repos/o/r/collaborators/qa-lead/permission": { permission: "write" },
    "/repos/o/r/collaborators/teammate/permission": { permission: "maintain" },
    "/repos/o/r/collaborators/dev/permission": { permission: "write" },
    "/repos/o/r/collaborators/agent-author/permission": { permission: "write" },
    "/repos/o/r/collaborators/reader/permission": { permission: "read" },
    "/orgs/o/teams/qa/memberships/teammate": { state: "active" },
    ...extra,
  });

  it("records a code owner's acceptance, pinned, and reruns the gate", async () => {
    const { api, calls } = fakeApi(routes());
    const outcome = await app.onRequestedAction(api, event("qa-lead"));
    expect(outcome).toMatchObject({ done: true, name: NAME });
    const posted = calls.filter((call) => call.method === "POST");
    expect(posted[0]).toMatchObject({ path: "/repos/o/r/check-runs", body: { name: "AgentPath acceptance", head_sha: head, external_id: NAME } });
    expect(posted[1]?.path).toBe("/repos/o/r/actions/runs/77/rerun");
    // CODEOWNERS came from the base branch, not the pull request.
    expect(calls.some((call) => call.path === "/repos/o/r/contents/.github/CODEOWNERS?ref=main")).toBe(true);
    expect((await app.onRequestedAction(fakeApi(routes()).api, event("teammate", "accept-1"))).done).toBe(true);
  });

  it("refuses the author, a bot, a reader, a non-owner and a stale button", async () => {
    for (const [login, type, why] of [["agent-author", "User", "author"], ["helper[bot]", "Bot", "bot"], ["reader", "User", "no write access"], ["dev", "User", "not a code owner"]] as const) {
      const { api, calls } = fakeApi(routes());
      const outcome = await app.onRequestedAction(api, event(login, "accept-0", type));
      expect(outcome.done).toBe(false);
      expect(outcome.why).toContain(why);
      expect(calls.filter((call) => call.method === "POST")).toEqual([]);
    }
    const moved = fakeApi(routes({ "/repos/o/r/pulls/5": { head: { sha: "c".repeat(40) }, base: { ref: "main" }, user: { login: "agent-author" } } }));
    expect((await app.onRequestedAction(moved.api, event("qa-lead"))).why).toContain("moved on");
    expect((await app.onRequestedAction(moved.api, event("qa-lead", "accept-9"))).why).toContain("Not a gate button");
  });

  it("lets anyone with write access accept a path no CODEOWNERS rule owns", async () => {
    const { api } = fakeApi(routes({ "/repos/o/r/contents/.github/CODEOWNERS?ref=main": encoded("/src/ @dev\n") }));
    expect((await app.onRequestedAction(api, event("dev"))).why).toContain("no CODEOWNERS rule names an owner");
  });
});

describe("the gate workflow's runs", () => {
  const head = "d".repeat(40);
  const workflowEvent = { action: "completed", repository: { name: "r", owner: { login: "o" } }, workflow_run: { id: 91, head_sha: head, path: ".github/workflows/test-changes.yml", html_url: "https://github.com/o/r/actions/runs/91", pull_requests: [{ number: 5 }] } };
  const gateJson = JSON.stringify({ code: 1, reason: "Needs review", accept: [NAME, FILE] });
  const base = (acceptedEarlier: unknown[], acceptedHere: unknown[] = []): Routes => ({
    "/repos/o/r/actions/runs/91/artifacts?name=agentpath-gate": { artifacts: [{ name: "agentpath-gate", expired: false, archive_download_url: "https://api.github.com/zip" }] },
    "/repos/o/r/pulls/5": { head: { sha: head } },
    "/repos/o/r/pulls/5/files?per_page=100": [{ filename: "e2e/shop.spec.mjs" }],
    "/repos/o/r/pulls/5/commits?per_page=100": [{ sha: "e".repeat(40) }, { sha: head }],
    [`/repos/o/r/commits/${"e".repeat(40)}/check-runs?check_name=AgentPath%20acceptance`]: { check_runs: acceptedEarlier },
    [`/repos/o/r/commits/${head}/check-runs?check_name=AgentPath%20acceptance`]: { check_runs: acceptedHere },
  });

  it("reads the uploaded result from a zip, stored or deflated", () => {
    expect(app.zipEntry(zip("gate.json", gateJson), "gate.json")).toBe(gateJson);
    expect(app.zipEntry(zip("gate.json", gateJson, false), "gate.json")).toBe(gateJson);
    expect(app.zipEntry(zip("other.json", gateJson), "gate.json")).toBeUndefined();
    expect(app.zipEntry(Buffer.from("not a zip"), "gate.json")).toBeUndefined();
  });

  it("writes the gate check run when nothing carries forward", async () => {
    const { api, calls } = fakeApi(base([]));
    const outcome = await app.onWorkflowRun(api, async () => zip("gate.json", gateJson), workflowEvent, 42);
    expect(outcome.why).toContain("Wrote the gate check run");
    const posted = calls.filter((call) => call.method === "POST");
    expect(posted).toHaveLength(1);
    expect(posted[0]?.body).toMatchObject({ name: "AgentPath gate", head_sha: head, conclusion: "failure" });
  });

  it("does not trust a result from a workflow file the pull request changed", async () => {
    const { api, calls } = fakeApi({ ...base([]), "/repos/o/r/pulls/5/files?per_page=100": [{ filename: ".github/workflows/test-changes.yml" }] });
    const outcome = await app.onWorkflowRun(api, async () => zip("gate.json", JSON.stringify({ code: 0, reason: "Passes", accept: [] })), workflowEvent, 42);
    expect(outcome.why).toContain("Not trusted");
    expect(calls.find((call) => call.method === "POST")?.body).toMatchObject({ name: "AgentPath gate", conclusion: "action_required" });
  });

  it("carries an acceptance of the same pinned name forward, never one another App wrote, and reruns", async () => {
    const mine = { name: "AgentPath acceptance", app: { id: 42 }, external_id: NAME };
    const forged = { name: "AgentPath acceptance", app: { id: 15368 }, external_id: FILE };
    const stale = { name: "AgentPath acceptance", app: { id: 42 }, external_id: "e2e/shop.spec.mjs:shows the order total@000000000000" };
    const { api, calls } = fakeApi(base([mine, forged, stale]));
    const outcome = await app.onWorkflowRun(api, async () => zip("gate.json", gateJson), workflowEvent, 42);
    expect(outcome.why).toContain("Carried 1 acceptance forward");
    const posted = calls.filter((call) => call.method === "POST");
    expect(posted.map((call) => [call.path, call.body?.external_id])).toEqual([["/repos/o/r/check-runs", NAME], ["/repos/o/r/actions/runs/91/rerun", undefined]]);
    expect(app.recordedAcceptances([mine, forged, stale], 42)).toEqual([NAME, stale.external_id]);
  });
});
