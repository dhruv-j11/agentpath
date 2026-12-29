# AgentPath merge gate

Checks changes to Playwright tests before they merge. A coding agent or a self-healing tool that makes a failing test pass can also hide a real bug: a skipped test, a removed assertion, a value changed to whatever the page now shows. The gate lists those changes, can rerun the old tests against the new build, and fails the check when a test passes only because it was weakened.

This package carries the gate only: `audit`, `ledger` and `explain`, and the Playwright reporter and fixture. It downloads no browser and runs no server. Browser tasks, Studio, `watch` and the MCP server are in the full toolkit, the package `agentpath-full`, which also carries the gate.

## Install and run

You need git and Node.js 22.13+ or 24+. See it on a [demo pull request](https://github.com/dhruv-j11/agentpath-demo/pull/1), where a checkout total breaks and the test is changed to pass. This runs nothing from the repository:

```bash
git clone https://github.com/dhruv-j11/agentpath-demo.git && cd agentpath-demo
npx agentpath audit --base origin/main --head origin/refactor-total e2e
```

In your own repository, on a branch that changes tests, replace `e2e` with your Playwright directory:

```bash
npx agentpath ledger e2e                      # tests left turned off, on any branch
npx agentpath audit --base origin/main e2e    # test changes on this branch, once committed
```

To see whether a change hid a failure, run the old tests on this build:

```bash
npx agentpath audit --base origin/main --rerun --fail-on-change-needed e2e
```

To pin a version for your project, `npm install --save-dev agentpath`.

`--rerun` runs your own Playwright, configuration and web server in this checkout, so run it where your tests already run. Without `--rerun`, `audit` reads git only and runs nothing. As a pull request check, see [Running AgentPath in CI](ci.md#checking-test-changes-on-pull-requests): the recommended required check runs with `--strict`, and one approval of the latest commit by a maintainer accepts everything the gate lists.

| Command | What it does |
|---|---|
| `agentpath audit --base <commit>` | Lists the test changes between two commits that can hide a bug, and with `--rerun --fail-on-change-needed` decides the check. [Guide](audit.md) |
| `agentpath ledger` | Lists the tests turned off by `skip`, `fixme` or `fail`: since when, by which commit, and which came back. Reads git only. [Guide](ledger.md) |
| `agentpath explain [<output-dir>]` | Reads a Playwright output directory offline and says, for each failed locator, whether the page points to the test or the site. [Guide](playwright.md) |

## What the check catches, and what it cannot

With `--rerun --fail-on-change-needed`:

| Change in the pull request | Result |
|---|---|
| A test skipped, marked `fixme` or `fail`, or `test.only` added | Fails when the old test fails on this build. `.only` always fails. |
| An assertion removed, loosened to a pattern, negated with `.not`, made conditional, or wrapped in `test.step.skip` | Fails when the old test fails on this build. |
| A network stub, an init script or a script that edits the page added to a test | Fails when the old test fails on this build. |
| Retries added (`toPass`, `expect.poll`, `describe.configure({ retries })`) | Fails when the old test fails on this build, or fails some of the time with evidence pointing to the site. |
| A test changed to expect a new value or name, and the old test fails | Fails when the old failure's evidence points to the site. Otherwise "Needs review": the gate says where the product changes hold the new value, and `--strict` fails until a reviewer accepts. |
| A weakened helper or hook, or a Playwright configuration or package script that changes which tests run | Not decided (exit 3) until a reviewer accepts it. |
| A changed file the tests may depend on that the gate did not read | "Not checked"; `--strict` leaves the check undecided until a reviewer accepts it. |

What it cannot do:

- **Tell an intended change from a wrong value the test adopted.** Both leave the same evidence. The gate points the reviewer at the product line, or says that none holds the new value; a person decides.
- **Catch a bug in a pull request that changes no test.** A test weakened in one pull request, with the bug landing in a later one, passes the later one. `--strict` asks for a review of the first.
- **Check another test runner's tests,** or a product that behaves differently when automated.
- **Prove anything about a change it did not read.** It says "Not checked", never "Passes", for those files.

Exit codes: 0 passed, 1 the gate failed, 2 usage or runtime error, 3 not decided (something was not read). The last line of the output, `Gate (exit N):`, gives the reason in one sentence. [What fails the gate](audit.md#what-fails-the-gate) has the full table, and [Try it on your own repository](try-on-your-repo.md) walks through a first run.

The JSON formats are in [Gate report formats](report-formats.md).

## What it runs, and what it reads

- **Without `--rerun`, nothing runs.** `audit` and `ledger` read git with read-only commands and argument lists. No repository code runs, no browser starts and nothing changes. [What it reads](audit.md#what-it-reads-and-what-it-does-not)
- **`--rerun` runs your tests.** It runs the project's own Playwright, configuration, web server and tests in the checkout, the pull request's code included, as `npx playwright test` would, with no sandbox or egress boundary added. Run it only where those tests already run, such as the CI job that runs them. [Rerunning the old tests](audit.md#rerunning-the-old-tests---rerun)
- **`explain`, the reporter and the fixture** read Playwright's output and, for the fixture, the failed test's open page. They never act on a page, re-run a test or apply a suggestion. [Explaining Playwright failures](playwright.md)
- **AgentPath sends nothing.** The gate makes no model calls and sends no telemetry. What your tests and web server send during `--rerun` is theirs.
- **Printed text is untrusted.** Titles, values and page text are quoted from your repository or your pages. In `audit` and `ledger` output, control and format characters in them become spaces, and `audit` never shows the values a test types.
- **Accept options come from your command line.** `--accept`, `--accept-listed` and `--strict` are never read from a repository file.

The full toolkit, `agentpath-full`, drives its own browser and has its own security guide.

## Telling contributors' agents

A coding agent that knows the rule before it opens a pull request costs nobody a review. Paste this into the file your contributors' agents read (`AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md` or `.cursor/rules`), and adjust the directory:

```markdown
## End-to-end tests (e2e/)

- Do not make a failing Playwright test pass by changing the test: skipping it, removing or loosening an
  assertion, changing an expected value or a locator to what the page shows now, adding retries, or stubbing
  a request. A failing test may be a real bug.
- Change a test only when the product changed on purpose, in the same pull request as that product change,
  and say in the description which product change the test follows.
- If a test fails and you cannot tell whether the product is right, leave the test as it is and report
  the failure in the pull request.
- Before opening a pull request that changes tests, run
  `npx --yes agentpath audit --base origin/main --fail-on-weakening e2e`. Exit 1 names each weakening: undo it,
  or say which product change it follows. Exit 3 means something was not read. It reads source only, so a
  legitimate change can be listed too: saying which product change it follows is enough.
- A required check reruns the old version of every changed test on the new build. A test change that hides
  a failure fails the check, and a changed expected value needs a maintainer's approval.
```

The check's job summary tells a person what to do in the same terms ("For the contributor"). `npx skills add dhruv-j11/agentpath` installs the same rules as a skill for Claude Code, Codex, Cursor and other agents, and [for agents](https://github.com/dhruv-j11/agentpath/blob/main/docs/for-agents.md) gives the commands and exit codes on one page.
