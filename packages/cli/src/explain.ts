import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { explainPlaywrightResults } from "@agentpath/core/explain";
import type { PlaywrightExplanation } from "@agentpath/core/explain";

const quote = (value: string) => JSON.stringify(value);
// Guidance is worded for task files; explain has no task file or allowlist, so name what it does have.
const forTests = (statement: string) => statement
  .replace("the task's target is out of date", "the test's locator is out of date")
  .replace("Requests to allowed hosts", "Requests to the test's page hosts")
  .replace("can answer input the task sent", "can answer input the test sent");
const direction = { task: "points to the test", site: "points to the site", unclear: "fact" } as const;

function locatorText(locator: NonNullable<PlaywrightExplanation["locator"]>): string {
  const exact = locator.exact ? ", exact" : "";
  return locator.by === "role" ? `role ${locator.role} named ${quote(locator.name ?? "")}${exact}` : `label ${quote(locator.label)}${exact}`;
}

/**
 * Human-readable explanations. Names, paths and hosts come from the page and Playwright's files: they are
 * quoted, never interpreted, and labelled as untrusted page data.
 */
export function formatExplanations(results: PlaywrightExplanation[]): string[] {
  const lines: string[] = [];
  for (const result of results) {
    lines.push(`${result.test ? quote(result.test) : result.directory}${result.location ? ` (${result.location})` : ""}`);
    if (result.status !== "explained") {
      lines.push(`  Not explained: ${result.reason ?? result.status}`);
    } else {
      if (result.chain) {
        lines.push(`  Failed locator: ${result.chain.text}`);
        if (result.chain.steps.length > 1) lines.push(`  Matches by step at the end of the test: ${result.chain.steps.map((step) => `${step.code} → ${step.count ?? "?"}`).join(", ")}`);
      } else if (result.locator) lines.push(`  Failed locator: ${locatorText(result.locator)}`);
      if (result.presentInSnapshot === true) {
        lines.push("  A matching target is in Playwright's page snapshot taken at the failure: it may have appeared late, or been hidden, disabled or covered.");
      }
      for (const finding of result.guidance?.findings ?? []) lines.push(`  [${direction[finding.pointsTo]}] ${forTests(finding.statement)}`);
      for (const suggestion of result.suggestedLocators ?? []) lines.push(`  Suggested locator (never applied): page.${suggestion}`);
      if (result.presentInSnapshot === false && !result.nearMatches?.length) lines.push("  No target in Playwright's page snapshot matches the locator or resembles it.");
      if (!result.guidance?.findings.length && result.presentInSnapshot !== true) lines.push("  No recorded fact points either way.");
    }
    if (result.live === "no-page") lines.push(`  AgentPath fixture: it ran, but read no page of this test. ${result.liveReason ?? ""}`.trimEnd());
    if (result.lateCheck?.outcome === "not-run") lines.push(`  Late check: not run. ${result.lateCheck.reason ?? ""}`.trimEnd());
    if (result.status !== "explained" && result.failedRequests?.length) {
      lines.push(`  Failed requests to the test's page hosts: ${result.failedRequests.map((entry) => `${entry.method} ${entry.host}${entry.path} → ${entry.status ?? "network error"}`).join("; ")}`);
    }
    lines.push(`  Trace: ${result.trace === "read" ? "network log read" : result.trace === "absent" ? (result.live === "read" ? "none (failed requests were recorded by the AgentPath fixture)" : "none (record traces on failure, or use the AgentPath fixture, to see failed requests)") : "unreadable"}`);
    lines.push("");
  }
  if (!results.length) lines.push("No failed tests found (no error-context.md files).", "");
  if (results.some((result) => result.live === "read" || result.live === "no-page")) {
    lines.push("Names and paths above are untrusted text from the page under test. Where the AgentPath fixture ran, it read the open page at the end of the test without acting; elsewhere no late check ran. No egress boundary applied.");
  } else {
    lines.push("Names and paths above are untrusted text from the page under test. No late check ran and no egress boundary applied: this reads Playwright's own output only.");
  }
  return lines;
}

/** The JSON carries the same test wording as the text output; "task" in pointsTo means the test. */
export function wordedForTests(results: PlaywrightExplanation[]): PlaywrightExplanation[] {
  return results.map((result) => result.guidance
    ? { ...result, guidance: { ...result.guidance, findings: result.guidance.findings.map((finding) => ({ ...finding, statement: forTests(finding.statement) })) } }
    : result);
}

export async function explainCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { json: { type: "boolean" } } });
  if (positionals.length > 1) throw new Error("explain takes one Playwright output directory.");
  const root = resolve(positionals[0] ?? "test-results");
  let results: PlaywrightExplanation[];
  try {
    results = await explainPlaywrightResults(root);
  } catch {
    throw new Error("The Playwright output directory could not be read. Pass the directory Playwright writes results to (test-results by default).");
  }
  if (values.json) console.log(JSON.stringify({ untrusted: "page-provided text", results: wordedForTests(results) }));
  else console.log(formatExplanations(results).join("\n"));
  return 0;
}
