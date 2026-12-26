# Using AgentPath from a coding agent

AgentPath is built to be driven by coding agents (Claude Code, Cursor, Codex and others) as well as by people. An agent can discover a page's exact targets, write a task, run it, and get back a failure it can act on: the failed operation's JSON path in the task file, what the recorded evidence points to (the task or the site), and JSON Patch suggestions it can verify by running again.

There are two ways in: the `agentpath mcp` server and the CLI. Both run the same deterministic, model-free engine behind the same egress guard.

## MCP server

`agentpath mcp` speaks the Model Context Protocol over stdio. It is in the full toolkit (`npm install --global agentpath-full@next`); the gate package `agentpath` does not carry it. The person who starts it decides the boundary:

```sh
agentpath mcp --allow 127.0.0.1:3000 [--allow api.staging.example.test] [--runs-dir .agentpath/runs] [--capture-text]
```

- `--allow` (required, repeatable) lists the only hosts a browser may reach. A task whose `allowedHosts` names any other host is rejected before a browser starts, and `agentpath_inspect` only opens URLs on these hosts. The agent cannot widen this list.
- `--runs-dir` is where runs are stored, as for `agentpath run`.
- `--capture-text` turns on text capture for every run (see [Security and privacy](security.md#failure-evidence)). Use it on test sites only.
- Tools that open a browser (`agentpath_inspect`, `agentpath_run`) run one at a time; further calls wait their turn. When the agent closes the connection, a run still in progress is cancelled and recorded as cancelled.

Register it with your agent. For Claude Code:

```sh
claude mcp add agentpath -- agentpath mcp --allow 127.0.0.1:3000
```

For clients that read a JSON configuration (Cursor's `.cursor/mcp.json`, Claude Desktop and others):

```json
{
  "mcpServers": {
    "agentpath": { "command": "agentpath", "args": ["mcp", "--allow", "127.0.0.1:3000"] }
  }
}
```

In a source checkout, use `node /path/to/agentpath/packages/cli/bin/agentpath.js` as the command.

### Tools

| Tool | What it does |
|---|---|
| `agentpath_inspect` `{ url, mobile? }` | Opens one page (as a phone when `mobile` is true) and lists the roles, accessible names and labels a task can target, each confirmed with the exact locator a step uses (`unique`, `ambiguous`, `not-matched`). Performs no actions. |
| `agentpath_validate` `{ task }` | Checks a task against the schema and the server's hosts without a browser. Problems come back as JSON paths, such as `/steps/0/target/name — Required`. |
| `agentpath_run` `{ task }` | Runs a deterministic task. Independent assertions decide the verdict. A failure returns the category, the failed operation's JSON path (`/steps/2`), a diagnosis and suggested JSON Patch operations. `structuredContent` carries the full result, browser observations and guidance. |
| `agentpath_report` `{ runId }` | Reads a stored run. |

Every result marks page-provided names and text as untrusted data.

## The repair loop

1. `agentpath_inspect` the page and write targets from what it lists. Names match exactly.
2. `agentpath_validate`, then `agentpath_run`.
3. On failure, read the `Diagnosis` before changing anything:
   - **points to the task**: a similar target, option or a slower page explains the failure. Apply the suggested JSON Patch and run again. A suggestion is a hypothesis; the rerun is the proof.
   - **points to the site**: a detached label, a network error, a server error (5xx) or a missing resource (404, 410) on an allowed host points to a defect in the site. Do not change the task to make it pass. Report the defect or fix the site.
   - **fact**: recorded evidence without a direction, such as an alert on the page, a check that still failed after waiting, or a request refused with 401, 403, 407 or 429 (often missing test credentials or quota, not a broken site). Use it with the rest of the output.
   - **similar targets not listed**: input had been typed earlier in the run, so names the task does not use were withheld. Without capture, `agentpath_inspect` the page (it types nothing, so names are not withheld) and compare; or, if the operator allows it on a test site, rerun with `--capture-text`. Do not report the site just because nothing was suggested. A target that is *not listed because its name contains a value the task types* stays unlisted even with capture; use `agentpath_inspect`.
4. Never edit assertions to make a run pass. Assertions are the definition of done.

`step N` in human-readable output is 1-based. JSON paths are 0-based, and the first step is usually the `navigate` at `/steps/0`.

## CLI

The same information is available without MCP:

```sh
agentpath inspect http://127.0.0.1:3000/settings --allow 127.0.0.1:3000
agentpath run task.json            # human-readable failure, diagnosis and JSON Patch
agentpath run task.json --json     # adds `guidance` { taskPath, findings, suggestedChanges } and `failedRequests`
agentpath run task.json --capture-text   # test sites only: record failed assertion and alert text
```

Exit codes: 0 passed, 1 a task failed, 2 usage or configuration error. `agentpath run` takes several task files at once, and `--junit` and `--summary` write CI reports; see the full toolkit's guide to running browser tasks in CI (`ci-browser-tasks.md`).

## Existing Playwright tests

`agentpath explain` reads the output a Playwright run already wrote, and the Playwright reporter and fixture bring the same explanation into every run. They are described in [Explaining Playwright failures](playwright.md), which both packages ship.

## What AgentPath will not do for an agent

- It never guesses between targets, and it never applies a suggestion itself. "Self-healing" that silently retargets a step can turn a real regression into a passing test; AgentPath reports instead.
- It never lets a task, a page or a calling agent widen the allowed hosts.
- Deterministic runs never call a model.
