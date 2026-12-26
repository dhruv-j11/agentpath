import type { FailureGuidance, RunResult } from "@agentpath/contracts";
import { displayPath } from "./paths.js";

/**
 * CI reports for `agentpath run --junit` and `--summary`. Pure functions over results the run
 * already recorded. Page-provided names reach these files only through guidance statements, which quote
 * them; both formats escape every value, and the Markdown summary is meant for a CI log or pull request.
 */
export type CiEntry = {
  /** The task file as given on the command line. */
  file: string;
  name: string;
  result: RunResult;
  guidance?: FailureGuidance;
};

const direction = { task: "points to the task", site: "points to the site", unclear: "fact" } as const;

// XML 1.0 forbids most C0 controls even when escaped; drop them along with lone surrogates.
function xml(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function seconds(ms: number): string {
  return (ms / 1000).toFixed(3);
}

function where(result: Extract<RunResult, { status: "failed" }>, guidance?: FailureGuidance): string {
  const { location } = result.failure;
  const step = location.phase === "startup" ? "startup" : `${location.phase} ${location.index + 1}`;
  return guidance?.taskPath ? `${step} (task file ${guidance.taskPath})` : step;
}

/** One JUnit test case per task file, in the order given. Cancelled runs are reported as skipped. */
export function junitXml(entries: readonly CiEntry[]): string {
  const failures = entries.filter((entry) => entry.result.status === "failed").length;
  const skipped = entries.filter((entry) => entry.result.status === "cancelled").length;
  const total = entries.reduce((sum, entry) => sum + entry.result.durationMs, 0);
  const cases = entries.map(({ file, name, result, guidance }) => {
    const open = `    <testcase classname="agentpath" name="${xml(`${result.taskId} — ${name}`)}" file="${xml(displayPath(file))}" time="${seconds(result.durationMs)}">`;
    if (result.status === "passed") return `${open}</testcase>`;
    if (result.status === "cancelled") return `${open}\n      <skipped message="Run cancelled"/>\n    </testcase>`;
    const { category, observed, expected } = result.failure;
    const body = [
      `${category} at ${where(result, guidance)}`, observed, `Expected ${expected}`,
      ...(guidance?.findings ?? []).map((finding) => `[${direction[finding.pointsTo]}] ${finding.statement}`),
      ...(guidance?.suggestedChanges.length ? ["Possible task changes (JSON Patch; not applied):",
        ...guidance.suggestedChanges.map(({ op, path, value }) => JSON.stringify({ op, path, value }))] : []),
      `Run ${result.runId}`,
    ].join("\n");
    return `${open}\n      <failure type="${xml(category)}" message="${xml(`${category} at ${where(result, guidance)}`)}">${xml(body)}</failure>\n    </testcase>`;
  });
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuites name="agentpath" tests="${entries.length}" failures="${failures}" skipped="${skipped}" time="${seconds(total)}">`,
    `  <testsuite name="agentpath" tests="${entries.length}" failures="${failures}" errors="0" skipped="${skipped}" time="${seconds(total)}">`,
    ...cases,
    `  </testsuite>`,
    `</testsuites>`,
    ``,
  ].join("\n");
}

// Markdown and HTML in a pull request: neutralise every character that could start markup, emphasis, a table
// cell, a link, an autolink or a mention. Values never start a line, so list and heading markers cannot apply.
export function md(value: string): string {
  return value.replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/[\\`*_{}[\]<>#|~@&]|:(?=\/\/)|(?<=www)\./gi, (char) => `&#${char.charCodeAt(0)};`);
}

/** A Markdown summary for a CI job summary or a pull request comment. */
export function markdownSummary(entries: readonly CiEntry[]): string {
  const passed = entries.filter((entry) => entry.result.status === "passed").length;
  const failed = entries.filter((entry) => entry.result.status === "failed");
  const cancelled = entries.length - passed - failed.length;
  const lines = [
    `## AgentPath: ${passed} of ${entries.length} passed${failed.length ? `, ${failed.length} failed` : ""}${cancelled ? `, ${cancelled} cancelled` : ""}`,
    ``,
    `| Task | Verdict | Where | Evidence points to |`,
    `|---|---|---|---|`,
    ...entries.map(({ name, result, guidance }) => {
      const verdict = result.status === "passed" ? "✅ passed" : result.status === "failed" ? `❌ \`${result.failure.category}\`` : "⏹ cancelled";
      const at = result.status === "failed" ? md(where(result, guidance)) : "";
      const points = [...new Set(guidance?.findings.map((finding) => finding.pointsTo) ?? [])];
      const label = points.includes("site") ? "**the site**" : points.includes("task") ? "the task" : result.status === "failed" ? "neither (facts only)" : "";
      return `| ${md(name)} | ${verdict} | ${at} | ${label} |`;
    }),
  ];
  for (const { name, result, guidance } of failed) {
    if (result.status !== "failed") continue;
    lines.push(``, `### ${md(name)}`, ``, `${md(result.failure.observed)} Expected ${md(result.failure.expected)}`);
    for (const finding of guidance?.findings ?? []) lines.push(`- *${direction[finding.pointsTo]}*: ${md(finding.statement)}`);
    if (guidance?.suggestedChanges.length) {
      lines.push(``, `Possible task changes (JSON Patch, not applied; each assumes the page is correct):`, ``, "```json",
        ...guidance.suggestedChanges.map(({ op, path, value }) => JSON.stringify({ op, path, value }).replace(/`/g, "\\u0060")), "```");
    } else if (guidance?.findings.some((finding) => finding.pointsTo === "site")) {
      lines.push(``, `No task change is suggested: the evidence points to the site, so changing the test could hide a real defect.`);
    }
    lines.push(``, `Run \`${result.runId}\``);
  }
  lines.push(``, `<sub>Independent assertions decide every verdict. Suggestions are never applied automatically.</sub>`, ``);
  return lines.join("\n");
}
