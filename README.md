# AgentPath

**See what made CI green.** When a coding agent "fixes" a failing Playwright test by skipping it, loosening an assertion or pointing it at something else, AgentPath names the change. In CI it can run the old test on the new build, and fail the pull request when the test only passes because it was weakened.

[See it on a pull request](https://github.com/dhruv-j11/agentpath-demo/pull/1), where Playwright is green and AgentPath is red, or read that pull request from your terminal. This needs git and Node.js 22.13+ or 24+, and runs nothing from the repository:

```sh
git clone https://github.com/dhruv-j11/agentpath-demo.git && cd agentpath-demo
npx agentpath audit --base origin/main --head origin/refactor-total e2e
```

On a pull request that weakens six tests, the list looks like this:

```text
1 test file changed, 6 tests changed: 6 weakened, 1 otherwise changed.

Weakened (6)
  e2e/shop.spec.mjs:3  "total"
    weakens · skip-added: The test is now skipped (test.skip).
  e2e/shop.spec.mjs:8  "add to cart"
    weakens · target-message-key: A locator now asks for "shop.add_to_cart", shaped like an untranslated
    message key, where it asked for a readable name.
  e2e/shop.spec.mjs:14  "coupon"
    weakens · expected-loosened: expect(page.locator("#total")).toHaveText: the exact value ("Total $9")
    became the pattern (/Total/), which no longer requires it.
  e2e/shop.spec.mjs:20  "sign in"
    weakens · network-stubbed: page.route, routeFromHAR or routeWebSocket was added: the test now answers
    some of the page's requests itself, so the server's own answer is no longer tested.
  …
```

It reads your repository through git and Playwright's own output, and never edits a test.

## Try it on your repository

These read git and run nothing. Replace `e2e` with your Playwright directory:

```sh
npx agentpath ledger e2e                                              # tests left turned off, since when, by which commit
npx agentpath audit --base origin/main e2e                            # on a branch that changes tests
npx agentpath audit --base <merge-commit>^1 --head <merge-commit> e2e  # or one merged pull request
```

`audit` compares commits, so commit your changes first. On `main` itself there is nothing to compare, and it lists 0 tests. The list says what changed, not whether it hid a bug; for that, the old tests have to run ([`--rerun`](docs/audit.md#rerunning-the-old-tests---rerun)).

> **Status: early alpha, `0.1.0-alpha.9`.** Use it on code and sites you are authorized to test.

## What it does

| Command | What it reads | What you get |
|---|---|---|
| `agentpath audit --base origin/main` | Test source in git; runs nothing | Every changed test, with each change that can let a failing test pass: a skip, a removed or conditional assertion, a removed step, a loosened value, `.first()` on a locator, a network stub, added retries, and more: 17 kinds in all. Other changes, such as a new expected value, are listed apart. Helpers and page objects the tests import are read the same way. |
| `agentpath audit --rerun --fail-on-change-needed` | Runs your own Playwright, old and new test side by side | Fails the pull request when a weakened test's old version fails on this build and the new one passes, so the change may hide a failure. Also says when the old failure points to the site (a 5xx, a missing resource, a field that lost its label). |
| `agentpath explain test-results` | The files Playwright already wrote, offline | For each failed `getByRole` or `getByLabel` locator: does the evidence point to **the test** or **the site**? A suggested locator is never applied for you, and nothing is suggested when the evidence points to the site. |
| `agentpath ledger` | Git history; runs nothing | Every test turned off by `skip`, `fixme` or `fail`, for how long, by which commit (did it say "flaky"? was it a bot?), and which came back on. |

Exit codes: 0 passed, 1 the gate failed, 2 usage or runtime error, 3 not decided (something could not be read, and it says what). Anything it cannot read is listed, never guessed.

## Add it to a pull request check

```yaml
on: pull_request
permissions: { contents: read }
jobs:
  agentpath:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: dhruv-j11/agentpath@v0
        with:
          paths: e2e        # your Playwright directory
          rerun: true       # run the old tests on this build; leave out to only list changes
```

[The demo pull request](https://github.com/dhruv-j11/agentpath-demo/pull/1) runs this workflow: a refactor drops an item from a checkout total, the test is changed to check only that the total is shown, the Playwright check passes and this one fails.

The [GitHub Action guide](docs/github-action.md) covers making it a required check, where one approval of the latest commit accepts what the gate lists, and a weakening still needs to be accepted on purpose. Other CI systems use the plain commands in [CI](docs/ci.md).

## Tell your coding agents

Agents follow what the repository tells them. Paste this into `AGENTS.md`, `CLAUDE.md`, `.cursor/rules` or `.github/copilot-instructions.md`:

```markdown
## End-to-end tests (e2e/)

- Do not make a failing Playwright test pass by changing the test: skipping it, removing or loosening an
  assertion, changing an expected value or a locator to what the page shows now, adding retries, or stubbing
  a request. A failing test may be a real bug.
- Before opening a pull request that changes tests, run
  `npx --yes agentpath audit --base origin/main --fail-on-weakening e2e`. Exit 1 names each weakening: undo it,
  or say which product change it follows.
- If a test fails and you cannot tell whether the product is right, leave the test and report the failure.
```

Or install the same rules as a skill, which the agent loads when it works on a Playwright test. It is text only: no hook, no server ([read it](integrations/agent-plugin/skills/playwright-test-changes/SKILL.md)).

- **Claude Code, Codex, Cursor and other agents:** `npx skills add dhruv-j11/agentpath` copies the skill into your project, so your team's agents get it too. `skills` is a separate tool: it needs Node.js 22.20+ and sends anonymous usage data unless `DISABLE_TELEMETRY=1` is set.
- **Claude Code plugin:** `/plugin marketplace add dhruv-j11/agentpath`, then `/plugin install agentpath@agentpath`.
- **Codex plugin:** `codex plugin marketplace add dhruv-j11/agentpath`, then `codex plugin add agentpath@agentpath`.
- **Cursor rule:** copy [`integrations/cursor/agentpath.mdc`](integrations/cursor/agentpath.mdc) into `.cursor/rules/`.
- **Any agent:** [docs/for-agents.md](docs/for-agents.md) gives the commands and exit codes on one page, and [`llms.txt`](llms.txt) indexes the docs.

## Explain failures inside every Playwright run

```sh
npm install --save-dev agentpath
```

```js
// playwright.config
reporter: [["list"], ["agentpath/playwright-reporter"]],
```

Under each failure, the run's own output then says whether to fix the test or report the site, so an agent that runs `npx playwright test` reads it with no extra command. The [fixture](docs/playwright.md#inside-every-test-the-fixture) goes further: when a test fails, it reads the still-open page without acting, to tell a slow page from a missing control and to read chained and CSS locators.

`explain` covers page-level `getByRole` with a string name and `getByLabel`. It names every other locator form it does not support instead of guessing, so suites built mostly on CSS selectors or test ids get fewer explanations.

## The full toolkit

`agentpath` is the merge gate alone: `audit`, `ledger`, `explain`, the reporter and the fixture, with no browser of its own. `agentpath-full` adds:

- **Browser tasks** that run in real Chromium behind a per-run egress sinkhole, where **independent assertions** decide the verdict. Finishing the steps is not enough, and neither is an agent saying it is done.
- **Studio**, a local app to find the failing step, compare runs and confirm a fix.
- **`agentpath mcp`**, a Model Context Protocol server for coding agents. You fix the hosts the browser may reach; the agent cannot widen them.
- **`agentpath watch`**, scheduled checks that alert on verdict changes.

```sh
npm install --global agentpath-full
agentpath browser install
agentpath demo                      # a synthetic shop and four recorded runs, no API key
claude mcp add agentpath -- agentpath mcp --allow 127.0.0.1:3000
```

![Run Explorer showing a failed step, the expected and observed result, and separate goal, policy and evidence verdicts](docs/images/run-failed-desktop.jpg)

## Documentation

| Guide | Read it to |
|---|---|
| [Try it on your repository](docs/try-on-your-repo.md) | run `ledger` and `audit` on your own code in fifteen minutes |
| [The merge gate](docs/gate.md) | see what the check catches and what it cannot |
| [Audit](docs/audit.md) | read every change kind and what fails the gate |
| [GitHub Action](docs/github-action.md) and [CI](docs/ci.md) | run the gate on pull requests and make it required |
| [Explaining Playwright failures](docs/playwright.md) | use `explain`, the reporter or the fixture |
| [Ledger](docs/ledger.md) | list tests turned off and back on |
| [For coding agents](docs/for-agents.md) and [MCP](docs/coding-agents.md) | give an agent the rules, the commands and a bounded browser |
| [Installation](docs/installation.md) and [quickstart](docs/quickstart.md) | install the full toolkit and follow the demo |
| [Concepts](docs/concepts.md), [writing tasks](docs/writing-tasks.md) and [understanding results](docs/understanding-results.md) | write browser tasks and read their evidence |
| [Browser tasks in CI](docs/ci-browser-tasks.md) and [autonomous mode](docs/autonomous-mode.md) | run tasks in a pipeline, or let a model you configure choose actions (experimental) |
| [Security and privacy](docs/security.md) | see what is stored, what leaves the machine, and the limits of each guardrail |
| [Architecture](docs/architecture.md) and [contracts](docs/contracts.md) | read how the engine works, its schemas and its API routes |

## Principles

- **It never edits a test or applies a suggestion.** It says what changed and where the evidence points.
- **Missing evidence is reported as missing.** What it cannot read is listed, and the gate stays undecided.
- **Deterministic runs are model-free.** No model calls, API keys or external backend.
- **The verdict comes from independent assertions.** An agent's own completion claim never counts as success.
- **Everything is local.** Studio and the API bind to loopback, and runs are plain files under `.agentpath/runs`.

## Develop from source

```sh
pnpm install --frozen-lockfile
pnpm install:chromium
pnpm build
pnpm agentpath demo
```

Before you open a pull request, run `pnpm typecheck`, `pnpm lint`, `pnpm test` and `pnpm build`. Contributor rules are in [AGENTS.md](AGENTS.md), and security reports go through [SECURITY.md](SECURITY.md).

## Licence

AgentPath is source-available under the [Functional Source License, Version 1.1, Apache 2.0 Future License](LICENSE.md) (FSL-1.1-ALv2). You may use, modify and redistribute it for any purpose other than a competing commercial product or service; the licence gives the exact terms. Each version becomes available under the Apache License 2.0 two years after it is made available.
