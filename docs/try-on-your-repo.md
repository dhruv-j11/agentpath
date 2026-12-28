# Try it on your own repository

About fifteen minutes, in a repository with Playwright tests. The first two steps read git only and run nothing; step 3 is optional and runs your own tests.

## 1. Install

Install it from npm (Node.js 22.13+ or 24+):

```sh
npm install --global agentpath
```

To see the output first, read the demo pull request. This runs nothing from it:

```sh
git clone https://github.com/dhruv-j11/agentpath-demo.git && cd agentpath-demo
agentpath audit --base origin/main --head origin/refactor-total e2e
```

## 2. Read your history (runs nothing)

```sh
cd your-repo
git fetch --unshallow 2>/dev/null; git fetch origin   # full history, if your clone is shallow
agentpath ledger
```

You get every Playwright test turned off by `skip`, `fixme` or `fail`, listed oldest first. For each, it shows the commit that turned it off, and whether that commit said "flaky" or came from a bot or agent. Below that are the tests turned off and back on in the last year ([ledger](ledger.md)).

Then look at the test changes on a branch, or in one merged pull request. On `main` itself there is nothing to compare, so `audit` lists 0 tests:

```sh
agentpath audit --base origin/main e2e                  # your branch against main; e2e is your Playwright directory (give each suite's)
agentpath audit --base <merge-commit>^1 --head <merge-commit> e2e   # one merged pull request
```

Skips, removed assertions, removed steps and changed expectations are listed, weakening ones first ([audit](audit.md)).

## 3. Rerun the old tests (optional, runs your tests)

On a clean checkout of a branch where a coding agent or a test healer changed tests, with dependencies and browsers installed as your CI has them:

```sh
agentpath audit --base origin/main --rerun e2e
```

It runs the old version of each changed test on this build, beside the new one, with your own Playwright, configuration and web server. It then says whether each change is needed for the test to pass here, and where the old failure's evidence points. Run it only where you would run those tests anyway.

## 4. As a pull request check

The recipe is in [CI](ci.md#checking-test-changes-on-pull-requests). It writes the results to the job summary, and can exit non-zero with `--fail-on-change-needed`.

## Tell us

The most useful answers:

- Did the ledger list a test that surprised you, still off and long forgotten?
- Was anything listed wrongly, or missing? Please send the line, without pasting private code.
- Would you make the rerun a required check on pull requests where an agent changed tests? If not, what would it need to do?

AgentPath sends no telemetry: nothing leaves your machine unless you send it.
