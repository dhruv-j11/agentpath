# Running browser tasks in CI

This guide is for the full toolkit, the package `agentpath-full`: the merge gate alone (`agentpath`) does not run browser tasks. For checking test changes on pull requests, see [Running AgentPath in CI](ci.md).

`agentpath run` takes several task files, runs them one after another (or several at a time with `--workers`), and can write two reports a CI system understands:

```sh
agentpath run tasks/*.task.json --junit agentpath-junit.xml --summary agentpath-summary.md
```

- **Exit code.** 0 when every task passed, 1 when any task failed, 2 for a usage or configuration error. Every file is validated before a browser starts, so a broken task file fails the job in seconds, not after a long run.
- **`--junit <file>`** writes JUnit XML: one test case per task file, with the failed operation, what was observed and expected, what the evidence points to, and the suggested JSON Patch in the failure body. It is standard JUnit XML, which most CI systems can display as test results.
- **`--summary <file>`** writes Markdown for a job summary or pull request comment: a table of verdicts and, for each failure, what the evidence points to. When the evidence points to the site, it says that no task change is suggested. If the file is the one named by `$GITHUB_STEP_SUMMARY`, the summary is appended to it rather than overwriting it.
- **`--json`** prints one JSON line per task, each with the task file it came from.
- **`--workers <n>`** (1 to 8, default 1) runs up to n tasks at a time, each in its own browser, sinkhole and run directory. Results, JSON lines and reports keep the order of the files. Parallel runs share the machine's CPU and memory, so a timing-sensitive task can be slower than when it runs alone, and a timeout can then fail it: use more workers where the runner has headroom, and fewer for tasks with tight timeouts. On one laptop, 24 short tasks took 41.5 s with 1 worker and 6.3 s with 8, all passing, with about 300 MB of memory per worker, and 74 benchmark tasks gave the same verdicts and directions at 1 and 8 workers.
- At most 50 task files per command. Run directories go to `.agentpath/runs`, or to `--runs-dir`. Upload them as a build artifact to read a failure in Studio later.

Task and page text in both reports is escaped. The Markdown summary neutralises characters that could start markup, a link, an autolink or a mention, because page-provided names can appear in it.

## GitHub Actions

This is an untested example: no AgentPath release has run it on GitHub yet. Adapt it and check the first run. AgentPath tests a site you run, so start the site in the same job and allow only its host. It assumes your app serves on `127.0.0.1:3000` and your tasks live in `tests/agentpath/`.

```yaml
name: browser-tasks
on: pull_request
concurrency: { group: "browser-tasks-${{ github.event.pull_request.number }}", cancel-in-progress: true }
jobs:
  agentpath:
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npm ci
      - run: npm install --global --ignore-scripts agentpath-full@0.1.0-alpha.8
      - run: npx --yes playwright@1.65.1 install-deps chromium && agentpath browser install
      - run: |
          npm run start &
          for i in $(seq 60); do curl -fsS http://127.0.0.1:3000 >/dev/null && break; sleep 1; done
      - run: agentpath run tests/agentpath/*.task.json --junit agentpath-junit.xml --summary "$GITHUB_STEP_SUMMARY"
      - if: failure()
        uses: actions/upload-artifact@v4
        with: { name: agentpath-runs, path: .agentpath/runs, retention-days: 7 }
```

Notes:

- `install-deps` installs Chromium's system libraries on the runner. Pin it to the Playwright version AgentPath uses (1.65.1 in this release).
- The job runs on pull requests only, and a newer push cancels the older run. Both keep Actions minutes down.
- `actions/upload-artifact` stores the run directories only when the job failed. They contain screenshots and accessibility snapshots of your test site, so keep retention short and do not run against production data.
- Run directories are evidence for a person or an agent. A coding agent with the [MCP server](coding-agents.md) can read the same failure and decide whether to repair the task or report the site.

## Scheduled checks

`agentpath watch` runs the same task files on a schedule, on a machine that stays up, and alerts only when a task's verdict changes:

```sh
agentpath watch tasks/*.task.json --every 10m
```

- **Rounds.** Every task runs once per round, one after another. The next round starts `--every` (such as `30s`, `10m` or `2h`) after the previous one finished, so rounds never overlap. `--rounds <n>` stops after n rounds; without it, `watch` runs until Ctrl+C.
- **Alerts.** An alert is a change between passed and failed. A task's first verdict is a baseline, so a task that already fails does not alert until it passes. A new failure category while a task keeps failing is not an alert. A passed-to-failed alert says whether the recorded evidence points to the task, to the site, or to neither, as `run` would.
- **Not a verdict.** A cancelled run, a browser that cannot start on this machine (reported as `NOT CHECKED`, with a pointer to `agentpath doctor`), and a run that cannot be recorded at all (`NOT RUN`, for example on a full disk) never alert and never change the previous verdict.
- **State.** The latest verdict per task is kept in `watch-state.json` next to the runs directory, or at `--state <file>`. It is a cache: when it is missing or unreadable, `watch` rebuilds it from the run directories and says so.
- **Output.** One summary line per round that names the failing tasks, then any alerts. `--json` prints one JSON line per round in the shape in [contracts](contracts.md#scheduled-checks-agentpath-watch). `watch` exits 0 when its rounds end, whatever the verdicts, and 130 or 143 when interrupted.
- Deterministic tasks only, at most 50, each with its own task ID.

`watch` reports change, not correctness: a task that fails the same way every round raises no alert after its baseline. Read the round line for that.

## Other CI systems

The command is the same everywhere: install AgentPath and Chromium, start the site, run the tasks, and collect `agentpath-junit.xml` as a test report. On GitLab, declare it under `artifacts: reports: junit:`.

## What CI does not change

- A verdict still comes only from the task's independent assertions.
- Suggestions in the reports are never applied. A suggestion is a hypothesis; rerunning the task is the proof.
- `allowedHosts` in each task file is still the only list of hosts the browser may reach.
