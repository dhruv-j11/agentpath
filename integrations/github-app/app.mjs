// AgentPath GitHub App: the gate's check run with Accept buttons for code owners. Untested on GitHub: every function
// here is exercised locally against recorded payload shapes (tests/unit/github-app.test.ts), never against the API.
//
// Flow:
//   1. The repository's gate workflow runs `agentpath audit --rerun --fail-on-change-needed --strict --json` and
//      uploads the result as the artifact `agentpath-gate` (gate.json: { code, reason, accept: [names] }).
//   2. On workflow_run.completed, the App reads that artifact and creates the "AgentPath gate" check run on the pull
//      request's head commit, with up to three "Accept" buttons, one per name the gate asks a reviewer to accept.
//   3. On check_run.requested_action, the App accepts a name only for a person with write access who owns its path in
//      the base branch's CODEOWNERS (or, where no rule names an owner, any person with write access), and who is
//      neither the pull request's author nor a bot. It records the acceptance as an "AgentPath acceptance" check run
//      whose external_id is the pinned name, and reruns the gate workflow.
//   4. The gate workflow passes each acceptance the App recorded on its head commit as --accept. A check run is
//      attributed to the App that created it, so a workflow in the pull request cannot forge one.
//
// The App never reads or runs the repository's code, never approves a pull request, and never merges.
import { createHmac, createSign, timingSafeEqual } from "node:crypto";
import { inflateRawSync } from "node:zlib";

export const GATE_CHECK = "AgentPath gate";
export const ACCEPTANCE_CHECK = "AgentPath acceptance";
export const GATE_ARTIFACT = "agentpath-gate";
// GitHub's limits for a check run's buttons: three actions, labels of 20 characters, identifiers of 20.
const MAX_ACTIONS = 3;
const MAX_NAME = 1000;
const WRITE = new Set(["admin", "maintain", "write"]);

/** Whether a webhook body carries GitHub's signature for this secret (X-Hub-Signature-256). */
export function verifySignature(secret, body, header) {
  if (typeof header !== "string" || !header.startsWith("sha256=")) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`);
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** The App's own token (a JWT signed with its private key), valid for nine minutes from `now` (seconds). */
export function appJwt(appId, privateKey, now = Math.floor(Date.now() / 1000)) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: now - 60, exp: now + 540, iss: String(appId) })}`;
  return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(privateKey).toString("base64url")}`;
}

// --- CODEOWNERS -------------------------------------------------------------------------------------------------

/** CODEOWNERS rules in file order: each pattern with its owners (an empty list means the path has no owner). */
export function parseCodeOwners(text) {
  const rules = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const [pattern, ...rest] = trimmed.split(/\s+/);
    const owners = [];
    for (const word of rest) {
      if (word.startsWith("#")) break;
      owners.push(word);
    }
    rules.push({ pattern, owners });
  }
  return rules;
}

/** Glob match of one path segment: `*` any run of characters, `?` one character. Patterns are never regexes. */
function segmentMatches(pattern, text) {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === text[t])) { p++; t++; }
    else if (p < pattern.length && pattern[p] === "*") { star = p++; mark = t; }
    else if (star >= 0) { p = star + 1; t = ++mark; }
    else return false;
  }
  while (p < pattern.length && pattern[p] === "*") p++;
  return p === pattern.length;
}

/** Whether the segments match from the start of `path`; returns how many path segments matched, or -1. */
function prefixMatch(patternSegments, pathSegments, pi = 0, si = 0) {
  if (pi === patternSegments.length) return si;
  if (patternSegments[pi] === "**") {
    for (let skip = si; skip <= pathSegments.length; skip++) {
      const matched = prefixMatch(patternSegments, pathSegments, pi + 1, skip);
      if (matched >= 0) return matched;
    }
    return -1;
  }
  if (si >= pathSegments.length || !segmentMatches(patternSegments[pi], pathSegments[si])) return -1;
  return prefixMatch(patternSegments, pathSegments, pi + 1, si + 1);
}

/** Whether a CODEOWNERS pattern (gitignore syntax) covers a file path. */
export function patternCovers(pattern, path) {
  const segments = path.split("/").filter(Boolean);
  let body = pattern;
  const directoryOnly = body.endsWith("/");
  if (directoryOnly) body = body.slice(0, -1);
  const anchored = body.includes("/");
  if (body.startsWith("/")) body = body.slice(1);
  const parts = body.split("/").filter(Boolean);
  if (!parts.length) return false;
  // A match that ends before the file's own name is a directory, and covers everything under it, except that GitHub
  // reads a pattern ending in "/*" as the directory's own files only (docs/* covers docs/a.md, not docs/b/c.md).
  const filesOnly = parts.at(-1) === "*" && parts.length > 1;
  const covers = (matched) => matched >= 0 && (matched < segments.length ? !filesOnly : !directoryOnly);
  if (anchored) return covers(prefixMatch(parts, segments));
  // Without a slash before its end, a pattern matches at any depth.
  for (let start = 0; start < segments.length; start++) {
    const matched = prefixMatch(parts, segments.slice(start));
    if (matched >= 0 && covers(start + matched)) return true;
  }
  return false;
}

/** The owners of a path: those of the last rule that covers it, or undefined when no rule does. */
export function ownersFor(rules, path) {
  let owners;
  for (const rule of rules) if (patternCovers(rule.pattern, path)) owners = rule.owners;
  return owners;
}

// --- The gate's check run ---------------------------------------------------------------------------------------

/** The path a gate name refers to: "<file>:<title>@<digest>" or "<path>@<digest>". */
export function namePath(name) {
  const unpinned = name.replace(/@[0-9a-f]{12}$/, "").replace(/@deleted$/, "");
  const colon = unpinned.indexOf(":");
  return colon >= 0 ? unpinned.slice(0, colon) : unpinned;
}

/** Reads the uploaded gate result; anything malformed is refused rather than guessed. */
export function readGateResult(text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { return undefined; }
  if (!parsed || typeof parsed !== "object" || ![0, 1, 2, 3].includes(parsed.code) || typeof parsed.reason !== "string" || !Array.isArray(parsed.accept)) return undefined;
  const accept = parsed.accept.filter((name) => typeof name === "string" && name.length <= MAX_NAME && /@(?:[0-9a-f]{12}|deleted)$/.test(name));
  return { code: parsed.code, reason: parsed.reason.slice(0, 4000), accept: [...new Set(accept)] };
}

const CONCLUSION = { 0: "success", 1: "failure", 2: "failure", 3: "action_required" };
const fence = "agentpath-accept";

/** The "AgentPath gate" check run for one gate result: its conclusion, its reason and up to three Accept buttons. */
export function gateCheckRun(headSha, result, detailsUrl) {
  const listed = result.accept.slice(0, MAX_ACTIONS);
  const lines = [
    result.reason,
    "",
    ...(result.accept.length ? [
      "A code owner of each path can accept with a button above. Each acceptance holds only for this version of the change.",
      "",
      ...result.accept.map((name, index) => `${index + 1}. \`${name.replaceAll("`", "'")}\``),
      ...(result.accept.length > MAX_ACTIONS ? ["", `Buttons cover the first ${MAX_ACTIONS}. The App cannot accept the rest yet; the approval recipe in the CI guide can.`] : []),
    ] : []),
    "",
    `<!-- ${fence} ${Buffer.from(JSON.stringify(listed)).toString("base64")} -->`,
  ];
  return {
    name: GATE_CHECK,
    head_sha: headSha,
    status: "completed",
    conclusion: CONCLUSION[result.code],
    ...(detailsUrl ? { details_url: detailsUrl } : {}),
    output: { title: `Gate (exit ${result.code})`, summary: result.reason.slice(0, 1000), text: lines.join("\n").slice(0, 60000) },
    actions: listed.map((name, index) => ({ label: `Accept ${index + 1}`, description: namePath(name).slice(-40), identifier: `accept-${index}` })),
  };
}

/** The names behind a gate check run's buttons, read back from the check run the App wrote. */
export function buttonNames(checkRun) {
  const found = /<!-- agentpath-accept ([A-Za-z0-9+/=]+) -->/.exec(checkRun?.output?.text ?? "");
  if (!found) return [];
  try {
    const names = JSON.parse(Buffer.from(found[1], "base64").toString("utf8"));
    return Array.isArray(names) ? names.filter((name) => typeof name === "string") : [];
  } catch { return []; }
}

// --- Handlers ---------------------------------------------------------------------------------------------------

/**
 * Decides whether `login` may accept `name` on this pull request. Returns { ok: true, why } or { ok: false, why }.
 * `api` answers GitHub's REST calls: api(method, path, body?) → parsed JSON, or throws { status }.
 */
export async function mayAccept(api, { owner, repo, baseRef, pull, login, senderType, name }) {
  if (senderType === "Bot") return { ok: false, why: "A bot cannot accept a change." };
  if (login === pull.user?.login) return { ok: false, why: "The pull request's author cannot accept its own change." };
  const permission = await api("GET", `/repos/${owner}/${repo}/collaborators/${encodeURIComponent(login)}/permission`).catch(() => undefined);
  if (!WRITE.has(permission?.permission)) return { ok: false, why: `@${login} has no write access to this repository.` };
  // CODEOWNERS is read from the base branch, never from the pull request: an agent could edit its own copy.
  let rules = [];
  for (const path of [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"]) {
    const file = await api("GET", `/repos/${owner}/${repo}/contents/${path}?ref=${encodeURIComponent(baseRef)}`).catch(() => undefined);
    if (file?.content) { rules = parseCodeOwners(Buffer.from(file.content, "base64").toString("utf8")); break; }
  }
  const path = namePath(name);
  const owners = ownersFor(rules, path);
  if (!owners || !owners.length) return { ok: true, why: `@${login} has write access, and no CODEOWNERS rule names an owner for ${path}.` };
  for (const entry of owners) {
    if (entry.toLowerCase() === `@${login}`.toLowerCase()) return { ok: true, why: `@${login} owns ${path} in CODEOWNERS.` };
    const team = /^@([^/]+)\/(.+)$/.exec(entry);
    if (team) {
      const membership = await api("GET", `/orgs/${team[1]}/teams/${team[2]}/memberships/${encodeURIComponent(login)}`).catch(() => undefined);
      if (membership?.state === "active") return { ok: true, why: `@${login} is in ${entry}, which owns ${path} in CODEOWNERS.` };
    }
  }
  return { ok: false, why: `@${login} is not a code owner of ${path} (${owners.join(", ")}).` };
}

/** check_run.requested_action on the App's gate check run: accept the button's name, record it, rerun the gate. */
export async function onRequestedAction(api, event) {
  const { check_run: checkRun, requested_action: action, repository, sender } = event;
  if (checkRun?.name !== GATE_CHECK || !/^accept-[0-2]$/.test(action?.identifier ?? "")) return { done: false, why: "Not a gate button." };
  const name = buttonNames(checkRun)[Number(action.identifier.slice("accept-".length))];
  if (!name) return { done: false, why: "The button names no change." };
  const [owner, repo] = [repository.owner.login, repository.name];
  const number = checkRun.pull_requests?.[0]?.number;
  if (!number) return { done: false, why: "The check run belongs to no pull request." };
  const pull = await api("GET", `/repos/${owner}/${repo}/pulls/${number}`);
  // A button on a check run for an older commit accepts nothing: the change it named may since have been edited.
  if (pull.head?.sha !== checkRun.head_sha) return { done: false, why: "The pull request has moved on since this check ran." };
  const decision = await mayAccept(api, { owner, repo, baseRef: pull.base.ref, pull, login: sender.login, senderType: sender.type, name });
  if (!decision.ok) return { done: false, why: decision.why };
  await api("POST", `/repos/${owner}/${repo}/check-runs`, {
    name: ACCEPTANCE_CHECK, head_sha: checkRun.head_sha, status: "completed", conclusion: "neutral", external_id: name,
    output: { title: `Accepted by @${sender.login}`, summary: `${decision.why} Accepted: \`${name.replaceAll("`", "'")}\`` },
  });
  const runId = /\/actions\/runs\/(\d+)/.exec(checkRun.details_url ?? "")?.[1];
  if (runId) await api("POST", `/repos/${owner}/${repo}/actions/runs/${runId}/rerun`).catch(() => undefined);
  return { done: true, why: decision.why, name };
}

/**
 * The acceptances the App recorded on a commit: the gate workflow passes each as --accept. Only check runs attributed
 * to this App count.
 */
export function recordedAcceptances(checkRuns, appId) {
  return [...new Set((checkRuns ?? []).filter((run) => run.name === ACCEPTANCE_CHECK && run.app?.id === appId && typeof run.external_id === "string").map((run) => run.external_id))];
}

/**
 * Acceptances to copy to a new head commit: those recorded on the pull request's earlier commits whose pinned names
 * the new gate still asks for. A pinned name holds only for one version of a change, so a copy accepts no edit.
 */
export function carriedForward(earlier, open) {
  return earlier.filter((name) => open.includes(name));
}

/** One file from a zip archive (an Actions artifact), or undefined. Bounded: at most 1 MiB, stored or deflated. */
export function zipEntry(archive, wanted) {
  const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > archive.length) return undefined;
  const count = archive.readUInt16LE(end + 10);
  let at = archive.readUInt32LE(end + 16);
  for (let index = 0; index < count && at + 46 <= archive.length; index++) {
    if (archive.readUInt32LE(at) !== 0x02014b50) return undefined;
    const method = archive.readUInt16LE(at + 10);
    const compressed = archive.readUInt32LE(at + 20);
    const size = archive.readUInt32LE(at + 24);
    const nameLength = archive.readUInt16LE(at + 28);
    const extra = archive.readUInt16LE(at + 30) + archive.readUInt16LE(at + 32);
    const name = archive.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    const local = archive.readUInt32LE(at + 42);
    at += 46 + nameLength + extra;
    if (name !== wanted) continue;
    if (size > 1024 * 1024 || local + 30 > archive.length || archive.readUInt32LE(local) !== 0x04034b50) return undefined;
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const data = archive.subarray(start, start + compressed);
    try {
      const body = method === 0 ? data : method === 8 ? inflateRawSync(data, { maxOutputLength: 1024 * 1024 }) : undefined;
      return body?.toString("utf8");
    } catch { return undefined; }
  }
  return undefined;
}

/**
 * workflow_run.completed for the repository's gate workflow: read its result and write the gate check run, after
 * copying forward acceptances of the same pinned names from the pull request's earlier commits.
 * `download(url)` fetches an artifact's archive with the App's token and returns its bytes.
 */
export async function onWorkflowRun(api, download, event, appId) {
  const run = event.workflow_run;
  const [owner, repo] = [event.repository.owner.login, event.repository.name];
  const number = run?.pull_requests?.[0]?.number;
  if (event.action !== "completed" || !number) return { done: false, why: "Not a finished pull request run." };
  const artifacts = await api("GET", `/repos/${owner}/${repo}/actions/runs/${run.id}/artifacts?name=${GATE_ARTIFACT}`);
  const artifact = artifacts?.artifacts?.find((entry) => entry.name === GATE_ARTIFACT && !entry.expired);
  if (!artifact) return { done: false, why: "The run uploaded no gate result." };
  const result = readGateResult(zipEntry(Buffer.from(await download(artifact.archive_download_url)), "gate.json") ?? "");
  if (!result) return { done: false, why: "The gate result could not be read." };
  const pull = await api("GET", `/repos/${owner}/${repo}/pulls/${number}`);
  if (pull.head?.sha !== run.head_sha) return { done: false, why: "The pull request has moved on since this run." };
  // On pull_request, GitHub runs the workflow file from the pull request itself. If the pull request changed the file
  // that produced this result, the result could say anything: the check asks for a person instead of trusting it.
  const files = await api("GET", `/repos/${owner}/${repo}/pulls/${number}/files?per_page=100`);
  if (typeof run.path === "string" && (!Array.isArray(files) || files.length >= 100 || files.some((file) => file.filename === run.path || file.previous_filename === run.path))) {
    const reason = Array.isArray(files) && files.length < 100
      ? `Not trusted: this pull request changes ${run.path}, the workflow that produced the gate's result, so the result could say anything. Review the workflow change; the gate's own result is not used.`
      : "Not trusted: the pull request changes too many files to confirm that it leaves the gate's workflow alone. Review it by hand.";
    await api("POST", `/repos/${owner}/${repo}/check-runs`, gateCheckRun(run.head_sha, { code: 3, reason, accept: [] }, run.html_url));
    return { done: true, why: reason };
  }
  const commits = await api("GET", `/repos/${owner}/${repo}/pulls/${number}/commits?per_page=100`);
  const earlier = [];
  for (const commit of (commits ?? []).slice(-20)) {
    if (commit.sha === run.head_sha) continue;
    const runs = await api("GET", `/repos/${owner}/${repo}/commits/${commit.sha}/check-runs?check_name=${encodeURIComponent(ACCEPTANCE_CHECK)}`);
    earlier.push(...recordedAcceptances(runs?.check_runs, appId));
  }
  const here = recordedAcceptances((await api("GET", `/repos/${owner}/${repo}/commits/${run.head_sha}/check-runs?check_name=${encodeURIComponent(ACCEPTANCE_CHECK)}`))?.check_runs, appId);
  const carry = carriedForward([...new Set(earlier)], result.accept).filter((name) => !here.includes(name));
  for (const name of carry) {
    await api("POST", `/repos/${owner}/${repo}/check-runs`, {
      name: ACCEPTANCE_CHECK, head_sha: run.head_sha, status: "completed", conclusion: "neutral", external_id: name,
      output: { title: "Carried forward", summary: `Accepted on an earlier commit of this pull request; this version of the change is the same. \`${name.replaceAll("`", "'")}\`` },
    });
  }
  // With acceptances to carry, the gate runs again with them; its next completion writes the check run.
  if (carry.length) {
    await api("POST", `/repos/${owner}/${repo}/actions/runs/${run.id}/rerun`);
    return { done: true, why: `Carried ${carry.length} acceptance${carry.length === 1 ? "" : "s"} forward and reran the gate.` };
  }
  await api("POST", `/repos/${owner}/${repo}/check-runs`, gateCheckRun(run.head_sha, result, run.html_url));
  return { done: true, why: `Wrote the gate check run (exit ${result.code}).` };
}
