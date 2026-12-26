# GitHub Action

The action runs the merge gate on a pull request in one step: it lists the tests turned off (`ledger`), names every test change (`audit`), and, with `rerun: true`, runs the old version of each changed test on the new build so the job fails when a change hid a failure. It installs the `agentpath` package from npm at a pinned version. The steps are the same as in [CI](ci.md), where each option is explained.

## Start: list test changes, never fail

```yaml
name: test-changes
on: pull_request
permissions: { contents: read }
jobs:
  agentpath:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }   # audit needs the merge base, ledger the history
      - uses: dhruv-j11/agentpath@v0
        with:
          paths: e2e               # your Playwright directory
```

This reads git only. It writes the turned-off tests and the test changes in the pull request to the job summary and exits 0.

## The gate: rerun the old tests on this build

```yaml
      - uses: dhruv-j11/agentpath@v0
        with:
          paths: e2e
          rerun: true
          # install: npm ci && npx playwright install --with-deps chromium   (the default)
```

With `rerun: true` the action installs the project with `install`, then runs `audit --rerun --fail-on-change-needed`. The job fails (exit 1) when a weakened test's change was needed to pass on this build, or the evidence points to the site, and stays undecided (exit 3) when something was not read. Since the rerun runs the pull request's own code, use it only where your test job already runs that code. To start without blocking merges, add `continue-on-error: true` to the step.

## A required check with one approval

```yaml
on:
  pull_request:
  pull_request_review: { types: [submitted, dismissed] }
permissions: { contents: read, pull-requests: read }
# …
      - uses: dhruv-j11/agentpath@v0
        with:
          paths: e2e
          rerun: true
          strict: true
          approvals: true
```

With `strict: true`, everything listed as "Needs review" or "Not checked" fails until a person accepts it. With `approvals: true`, an approval of the pull request's latest commit by someone with write access, other than its author and not a bot, accepts what the gate lists. A change that weakens a test, or that the gate shows hides a failure, still needs its own `agentpath accept <name>` line in the approval. A push makes the approval stale. The rules are the same as in [CI](ci.md#running-agentpath-in-ci); read its notes on keeping the workflow file out of an agent's reach.

## Inputs

| Input | Default | Meaning |
|---|---|---|
| `paths` | empty (every test file) | Playwright test directories, separated by spaces |
| `base` | `origin/<base branch>` | The commit to compare with |
| `ledger` | `true` | Also list turned-off tests |
| `rerun` | `false` | Run the old versions of changed tests on this build |
| `install` | `npm ci && npx playwright install --with-deps chromium` | Installs the project before a rerun |
| `fail-on-change-needed` | `true` | With `rerun`, fail when a change hides a failure |
| `strict` | `false` | Fail on "Needs review" and "Not checked" until accepted |
| `approvals` | `false` | With `strict`, let one approval accept what the gate lists (needs `pull-requests: read`) |
| `accept` | empty | Extra acceptances, one `<file>:<title>@<digest>` or `<path>@<digest>` per line |
| `credit` | `true` | Add one "Checked by AgentPath" line to the job summary; `false` leaves it out |
| `version` | the version the action was released with | The `agentpath` npm version |
| `node-version` | `22` | Node.js to set up; empty keeps the runner's |
| `working-directory` | `.` | The repository checkout |

The output `exit-code` is the gate's exit code: 0 passed, 1 failed, 2 usage or runtime error, 3 not decided.

## What it does not do

It never edits a test, comments on the pull request or applies a suggestion. Without `rerun` it executes no repository code. Inputs reach the shell only through environment variables, never by expanding them into the script.
