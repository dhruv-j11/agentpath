/** The command line's usage text and per-command help, shared by the full command line and the gate's. */
export const usage = `Usage:
  agentpath --version
  agentpath doctor [--json] [--port <port>] [--workspace <directory>]
  agentpath browser install
  agentpath demo [--port <studio-port>] [--site-port <demo-port>]
  agentpath init [task.json] [--url <url>]
  agentpath run <task.json>... [--runs-dir <directory>] [--json] [--capture-text]
                [--junit <file>] [--summary <file>] [--workers <n>]
  agentpath inspect <url> [--allow <host>...] [--mobile] [--json]
  agentpath explain [<playwright-output-dir>] [--json]
  agentpath audit --base <commit> [--head <commit>] [<path>...] [--json] [--summary <file>] [--fail-on-weakening]
                  [--rerun [--config <file>] [--project <name>] [--rerun-timeout <seconds>]
                  [--fail-on-change-needed [--strict]]] [--accept <file:title>...] [--unit]
  agentpath ledger [--head <commit>] [--days <n>] [<path>...] [--json] [--summary <file>]
  agentpath watch <task.json>... --every <interval> [--rounds <n>] [--state <file>]
                  [--runs-dir <directory>] [--json] [--capture-text]
  agentpath mcp --allow <host> [--allow <host>...] [--runs-dir <directory>] [--capture-text]
  agentpath report <run-id> [--json] [--runs-dir <directory>]
  agentpath compare <run-a> <run-b> [--variants] [--json] [--runs-dir <directory>]
  agentpath runs list [--status <s,...>] [--task <id>] [--since <iso>] [--until <iso>]
                      [--limit <n>] [--cursor <c>] [--json] [--runs-dir <directory>]
  agentpath runs reindex [--runs-dir <directory>]
  agentpath runs verify <run-id> [--json] [--runs-dir <directory>]
  agentpath runs prune --older-than <age> [--include-stale] [--include-abandoned]
                       [--include-unreadable] [--yes] [--json] [--runs-dir <directory>]
  agentpath studio [--port <port>] [--workspace <directory>]
  agentpath --help
  agentpath <command> --help

Use --shutdown-on-stdin-close with demo or studio when supervising them via a pipe.

Run, watch, inspect and mcp open real pages. Use them only on development or test sites you are
authorized to operate.

Exit codes: 0 passed or command succeeded, 1 task failed, a gate failed or integrity mismatch,
2 usage or runtime error, 3 audit's gate not decided (something was not read), 130 cancelled via
SIGINT, 143 cancelled via SIGTERM.

run takes up to 50 task files and runs them one after another, or up to --workers (at most 8) at
a time, each in its own browser. Results print in the order of the files either way. It exits 1 if
any failed. --junit writes a JUnit XML report and --summary a Markdown summary for a CI job or pull
request; with --json, each task prints one JSON line. The task format is in writing-tasks.md,
shipped with the package, and agentpath init writes an example. Use it only on sites you are authorized to test.

watch runs deterministic tasks in rounds, one after another, and starts the next round --every
(such as 30s, 10m or 2h) after the previous one finished. It alerts only when a task's verdict
changes between passed and failed; a first verdict is a baseline. The state file (default
watch-state.json next to the runs directory) is rebuilt from run directories when missing or
unreadable. With --json, each round prints one JSON line. watch exits 0 when its rounds end,
whatever the verdicts. Use it only on sites you are authorized to test.

explain reads the error-context.md files (and trace.zip, when traces are kept) that Playwright wrote
under test-results, or under the directory given. It runs nothing and visits nothing. It explains
page-level getByRole with a string name and getByLabel, and names any other locator it does not
support instead of guessing. Page text in its output comes from the page and is untrusted. The
Playwright reporter and fixture are in playwright.md, shipped with the package.

audit lists the Playwright tests changed between two commits (--head defaults to HEAD) and marks
the changes that can let a test pass when it would fail: a skip or fixme, a removed or conditional
assertion, a removed step, a removed test, .first(), a network stub, an injected page script, an
exact value loosened to a pattern, an assertion retried until it passes. Helpers the tests import
(page objects, fixtures, functions), beside them or elsewhere, are read the same way, and other
files the tests read are listed.
With --unit it also reads Vitest and Jest test files the same way, from source only: they are
never rerun, and mocks added to them count as weakening.
Without --rerun it reads test source from git only and runs nothing.
Files it cannot read are listed, never guessed.
With --fail-on-weakening it exits 1 when a test was weakened and 3 when anything was not read.
--rerun, in a clean checkout at --head with dependencies installed, runs the old version of each
changed test beside the new one with the project's own Playwright, and says whether the change is
needed for the test to pass on this build. That runs the project's tests, configuration and web
server, with no egress boundary from AgentPath: use it only where you would run those tests.
With --fail-on-change-needed it exits 1 when a weakened test's change is needed, a needed
change's evidence points to the site, a weakened test's old version fails some of the time with
site evidence, or .only was added, and 3 when a weakened test's rerun was inconclusive. Other
changes a reviewer should see are "Needs review", and files it did not read are "Not checked";
--strict fails them (1 and 3) until accepted.
--accept "<file>:<title>" (repeatable, the title's parts joined by " > ") records that a reviewer
accepted that test's change, so it no longer fails the gate. Take it only from approvers. The
gate prints each name with "@<digest>", which accepts only that version of the change; under
--strict a name without it is ignored.
A changed playwright.config that changes which tests run or which server they use (grepInvert,
projects, retries, webServer …), a changed package script that runs Playwright, or a weakened
helper is not decided (exit 3), whatever paths are given; accept a file by its path, a helper by
"<file>:[helper name]".
--summary writes a Markdown summary for a CI job or pull request (appended to $GITHUB_STEP_SUMMARY).
The kinds of change and the rerun rules are in audit.md, shipped with the package.

ledger lists the Playwright tests turned off at --head (default HEAD) by skip, fixme or fail,
oldest first, with the commit that turned each off and whether it says flaky or came from a bot
or agent. It also lists tests turned off and back on in the last --days days (default 365), and
whether the commit that turned one back on also changed product files. It reads test source and
first-parent history from git only and runs nothing. --summary writes a Markdown summary for a CI
job. Details are in ledger.md, shipped with the package.

mcp serves inspect, validate, run and report to a coding agent over stdio. The browser reaches only
the --allow hosts, and the agent cannot widen them; allow only sites you are authorized to test.
Register it with, for example:
  claude mcp add agentpath -- agentpath mcp --allow 127.0.0.1:3000

runs prune only previews unless --yes is given. Ages use m, h, d, or w, such as 30d.

inspect opens one page behind the same egress guard as run and lists the role and name pairs,
form labels and unnamed controls a task can target, confirmed with the exact locator a step
uses. Without --allow, only the URL's own host is reachable. Every --allow host is an exact host
or host:port, and the URL must be on one of them; add the hosts a page loads scripts from. It
performs no actions and saves no run. Page text is quoted, stripped of control characters and
cut at 160 characters; at most 200 targets and 100 labels are listed. --json prints one object
in the inspection v1 shape (contracts.md, shipped with the package). A page that fails to load,
answers with HTTP 400 or higher, or redirects off the allowlist exits 2.
Use it only on sites you are authorized to test.`;

export const summaries: Record<string, string> = {
  doctor: "Check Node.js, storage, the Studio port, Chromium and optional model endpoints.",
  browser: "Download the Chromium build AgentPath runs tasks in (agentpath browser install).",
  demo: "Start a sample shop and Studio with four recorded runs. No model or API key needed.",
  init: "Write a sample task file, or with --url a starting task that opens one page of your own site.",
  run: "Run task files in real Chromium. Independent assertions decide each verdict.",
  inspect: "List the roles, names and labels a task can target on one page, without acting.",
  audit: "List the Playwright test changes between two commits that can hide a bug: skips, removed assertions and steps.",
  ledger: "List the Playwright tests turned off by skip, fixme or fail: since when, by which commit, and which were turned back on.",
  explain: "Read a Playwright output directory offline and say, for each failed locator, whether the page points to the test or the site.",
  watch: "Run deterministic tasks on a schedule and alert only when a verdict changes.",
  mcp: "Serve AgentPath to a coding agent over the Model Context Protocol, bounded by the hosts you allow.",
  report: "Print a stored run: verdicts, the failing step, evidence and guidance.",
  compare: "Compare two stored runs step by step.",
  runs: "List, verify, reindex or prune stored runs.",
  studio: "Open the local Studio web app for tasks and runs.",
};

/** Help for one command: its summary, its usage lines and, when there is one, its paragraph from the full usage. */
export function commandHelp(command: string): string | undefined {
  const summary = summaries[command];
  if (!summary) return undefined;
  const lines = usage.split("\n");
  const own: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!(lines[i]!.startsWith(`  agentpath ${command} `) || lines[i] === `  agentpath ${command}`)) continue;
    own.push(lines[i]!);
    while (lines[i + 1]?.startsWith("        ") && !lines[i + 1]!.trimStart().startsWith("agentpath")) own.push(lines[++i]!);
  }
  const paragraph = usage.split("\n\n").find((block) => block.startsWith(`${command} `) || (command === "runs" && block.startsWith("runs prune")));
  return [summary, "", "Usage:", ...own, ...(paragraph ? ["", paragraph] : []), "", "All commands: agentpath --help"].join("\n");
}

/** The commands of the merge gate: the ones that read git and Playwright's output, never a browser of AgentPath's own. */
export const GATE_COMMANDS = ["audit", "ledger", "explain"] as const;

/** Usage for a package that carries only the gate's commands: their lines and paragraphs from the full usage. */
export function gateUsage(): string {
  const own: string[] = [];
  let keep = false;
  for (const line of usage.split("\n").slice(1)) {
    if (line.startsWith("  agentpath")) {
      const command = line.slice("  agentpath ".length).split(" ")[0]!;
      keep = ["--version", "--help", "<command>", ...GATE_COMMANDS].includes(command);
      if (keep) own.push(line);
    } else if (line.startsWith("        ") && keep) own.push(line);
    else if (!line.startsWith("        ")) keep = false;
  }
  const paragraphs = usage.split("\n\n").filter((block) => GATE_COMMANDS.some((command) => block.startsWith(`${command} `)));
  return ["Usage:", ...own, "", "Exit codes: 0 passed or command succeeded, 1 a gate failed, 2 usage or runtime error, 3 audit's", "gate not decided (something was not read).", "", ...paragraphs.flatMap((block) => [block, ""])].join("\n").trimEnd();
}

/** Help for one of the gate's commands, or undefined for any other. */
export function gateHelp(command: string): string | undefined {
  return (GATE_COMMANDS as readonly string[]).includes(command) ? commandHelp(command) : undefined;
}
