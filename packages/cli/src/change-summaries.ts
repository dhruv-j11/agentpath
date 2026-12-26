import { writeFile } from "node:fs/promises";
import type { AuditedTest, AuditReport, LedgerCommit, LedgerReport } from "@agentpath/contracts";
import { md } from "./ci-report.js";

/**
 * Markdown summaries of `audit` and `ledger` for a CI job summary or a pull request comment. Every value from the
 * repository or the page goes through `md`, and no value starts a line, so it cannot add markup, links or mentions.
 */
const MAX_ROWS = 100;
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const title = (parts: readonly string[]) => parts.map((part) => md(part)).join(" › ");
const RERUN = { "change-needed": "**change needed**", "not-needed": "not needed", inconclusive: "inconclusive", "not-applicable": "not applicable" } as const;
const DIRECTION = { site: "**the site**", task: "the old test", unclear: "neither (unclear)" } as const;

/**
 * What the person who opened the pull request can do, in their words: a first-time contributor reads the check, not
 * the guides. It restates the verdict and never changes it.
 */
export function forContributor(verdict: { code: number; reason: string }): string[] {
  const text = verdict.reason.startsWith("Fails")
    ? "The old version of a test this pull request changed fails on this build, so the change may hide a bug. If the product is wrong, fix the product and keep the test as it was. If the product change is intended, say so in the description and name it; a maintainer can then accept the test change."
    : verdict.reason.startsWith("Needs review") && verdict.code !== 0
      ? "A code owner has to approve this pull request; an approval of the latest commit can accept the changes listed. If a test was changed to match a product change you meant to make, say so in the description and name the product change."
      : verdict.reason.startsWith("Not decided")
        ? "The gate could not decide on its own. A maintainer will look at what is listed; nothing needs to change unless they ask."
        : verdict.reason.startsWith("Needs review") || verdict.reason.startsWith("Not checked")
          ? "Nothing to do: the check passes, and a maintainer will look at what is listed."
          : "";
  return text ? [`**For the contributor.** ${text}`, ``] : [];
}

export function auditSummary(report: AuditReport, verdict?: { code: number; reason: string }, accept: readonly string[] = [], failing: readonly string[] = []): string {
  const { totals } = report;
  const tests = report.files.flatMap((file) => file.tests.map((test) => ({ file, test })))
    .filter(({ test }) => test.findings.some((finding) => finding.effect !== "neutral"));
  const weakened = (test: AuditedTest) => test.findings.some((finding) => finding.effect === "weakens");
  tests.sort((a, b) => Number(weakened(b.test)) - Number(weakened(a.test)));
  const needed = tests.filter(({ test }) => test.rerun?.outcome === "change-needed").length;
  const lines = [
    `## AgentPath audit: ${plural(totals.testsChanged, "test")} changed, ${totals.weakened} weakened${report.rerun ? `, ${needed} change${needed === 1 ? "" : "s"} needed on this build` : ""}`,
    ``,
  ];
  // The reason quotes test titles from the repository, so it is escaped like every other repository text here.
  const state = (gate: { code: number; reason: string }) => gate.reason.startsWith("Needs review") ? "needs review" : gate.reason.startsWith("Not checked") ? "has files it did not check" : gate.code === 0 ? "passes" : gate.code === 1 ? "fails" : "not decided";
  if (verdict) lines.push(`**Gate ${state(verdict)} (exit ${verdict.code}).** ${md(verdict.reason)}`, ``);
  if (verdict) lines.push(...forContributor(verdict));
  // Every name a reviewer could accept, in one block, so one review covers them all. Names quote repository text: a
  // name that could close the block is left out of it.
  const quotable = accept.filter((name) => !/[`\r\n]/.test(name));
  if (quotable.length) lines.push(`To accept ${quotable.length === 1 ? "this change" : `these ${quotable.length} changes`} after review:`, ``, "```", ...quotable.map((name) => `agentpath accept ${name}`), "```", ``);
  const hides = failing.filter((name) => quotable.includes(name));
  if (hides.length) lines.push(`An approval alone does not accept ${hides.length === 1 ? "the change that weakens a test or hides" : `the ${hides.length} changes that weaken a test or hide`} a failure on this build: the reviewer copies ${hides.length === 1 ? "its line" : "their lines"} into the approval.`, ``);
  if (tests.length) {
    lines.push(report.rerun ? `| Test | Change | Rerun | Evidence points to |` : `| Test | Change |`, report.rerun ? `|---|---|---|---|` : `|---|---|`);
    for (const { file, test } of tests.slice(0, MAX_ROWS)) {
      const line = test.headLine ?? test.baseLine;
      const kinds = [...new Set(test.findings.filter((finding) => finding.effect !== "neutral").map((finding) => `${finding.effect === "weakens" ? "⚠️ " : ""}\`${finding.kind}\``))].join(", ");
      const cell = `${md(file.path)}${line ? `:${line}` : ""} — ${title(test.title)}`;
      lines.push(report.rerun
        ? `| ${cell} | ${kinds} | ${test.rerun ? RERUN[test.rerun.outcome] : ""} | ${test.direction ? DIRECTION[test.direction] : ""} |`
        : `| ${cell} | ${kinds} |`);
    }
    if (tests.length > MAX_ROWS) lines.push(``, `${tests.length - MAX_ROWS} more changed tests are in the command's output.`);
  } else lines.push(`No test changed in a way this command reports.`);
  if (totals.unreadable) lines.push(``, `Not read: ${totals.unreadable}. Unread files and tests are listed in the command's output.`);
  if (totals.notExamined) lines.push(``, `Not checked, changed near the tests: ${report.notExamined.slice(0, 10).map((path) => md(path)).join(", ")}${totals.notExamined > 10 ? ` and ${totals.notExamined - 10} more` : ""}.`);
  if (totals.outsidePaths) lines.push(``, `Not read, outside the paths given: ${plural(totals.outsidePaths, "changed test file")}. Add their suite's directory if they are Playwright tests.`);
  if (totals.otherRunner) lines.push(``, `Not read, another test runner's: ${plural(totals.otherRunner, "changed test file")}.`);
  if (report.rerun?.timedOut) lines.push(``, `The rerun ran out of time; tests it did not finish are inconclusive.`);
  lines.push(``, report.rerun
    ? `<sub>The rerun ran the project's own Playwright tests on this build. A change it calls needed is one this build needs for the test to pass; whether the product or the old test is wrong is the reviewer's call.</sub>`
    : `<sub>Read from test source in git only: nothing ran, so this cannot say whether a change hid a bug.</sub>`, ``);
  return lines.join("\n");
}

const commitCell = (commit: LedgerCommit) => `\`${commit.commit.slice(0, 12)}\` ${md(commit.subject)}${commit.saysFlaky ? " · says flaky" : ""}${commit.automated ? " · bot or agent" : ""}`;

export function ledgerSummary(report: LedgerReport): string {
  const { totals } = report;
  const lines = [
    `## AgentPath ledger: ${totals.disabled} of ${plural(totals.tests, "test")} turned off`,
    ``,
    `Turning-off commit: ${totals.disabledSaysFlaky} say flaky, ${totals.disabledAutomated} from a bot or agent, ${totals.disabledSinceUnknown} not in the history read${totals.disabledAppearedOff ? `, ${totals.disabledAppearedOff} added already off (not counted as flaky or bot)` : ""}. ${plural(totals.conditional, "more test")} skipped only under a condition.`,
    ``,
  ];
  if (report.disabled.length) {
    lines.push(`| Test | How | Days off | Turned off by |`, `|---|---|---|---|`);
    for (const test of report.disabled.slice(0, MAX_ROWS)) {
      lines.push(`| ${md(test.path)}:${test.line} — ${title(test.title)} | ${test.how}${test.scope === "group" ? " (group)" : ""} | ${test.ageDays === undefined ? "unknown" : `${test.appearedOff ? "≥ " : ""}${test.ageDays}`} | ${test.since ? commitCell(test.since) : ""} |`);
    }
    if (report.disabled.length > MAX_ROWS) lines.push(``, `${report.disabled.length - MAX_ROWS} more turned-off tests are in the command's output.`);
  }
  if (report.reenabled.length) {
    lines.push(``, `### Turned off and back on since ${report.since.slice(0, 10)}`, ``, `| Test | Days off | Off | On | Product files changed by the re-enable |`, `|---|---|---|---|---|`);
    for (const test of report.reenabled.slice(-MAX_ROWS)) {
      lines.push(`| ${md(test.path)} — ${title(test.title)} | ${test.disabledAppeared ? "≥ " : ""}${test.days} | ${commitCell(test.disabled)} | ${commitCell(test.enabled)} | ${test.productFiles} |`);
    }
    if (report.reenabled.length > MAX_ROWS) lines.push(``, `${report.reenabled.length - MAX_ROWS} earlier re-enables are in the command's output.`);
  }
  if (totals.unreadable) lines.push(``, `Not read: ${totals.unreadable}. Details are in the command's output.`);
  lines.push(``, `<sub>Read from test source and git history only: nothing ran. A re-enable that changed product files is a fact about that commit, not proof that the skip hid a fault.</sub>`, ``);
  return lines.join("\n");
}

/** Writes a summary, appending when the file is the job summary GitHub Actions names. */
export async function writeSummary(file: string, text: string): Promise<void> {
  await writeFile(file, text, { flag: file === process.env.GITHUB_STEP_SUMMARY ? "a" : "w" });
}
