# AgentPath: check AI-made changes to Playwright tests

AgentPath checks the changes coding agents make to Playwright tests before they merge. `agentpath audit --base origin/main e2e` lists skips, removed assertions and steps, and changed locators and expected values in a pull request; with `--rerun` it runs the old tests on the new build and says which changes the build needed and whether the evidence points to the test or the site. `agentpath ledger` lists the tests a repository has turned off, and `agentpath explain test-results` explains Playwright failures from the files Playwright already writes. These read git and Playwright's output and never edit a test: start with [Try it on your own repository](try-on-your-repo.md) and the [CI recipe](ci.md).

AgentPath also runs semantic browser tasks in Chromium and records the actions, independent assertions, and available evidence. Studio opens those recordings and compares runs locally. Deterministic runs require Node and Chromium. Autonomous runs additionally require a configured model endpoint and remain experimental.

## Install

Use Node 22.13 or later on the 22.x line, or Node 24 and later. This early release (0.1.0-alpha.8) is published on npm under the `next` tag, as two packages: `agentpath` is the merge gate alone (`audit`, `ledger`, `explain`, the Playwright reporter and fixture), and `agentpath-full` is the whole toolkit, the gate included. Up to 0.1.0-alpha.4, `agentpath` was the whole toolkit.

To check test changes, nothing else is needed: `audit` and `ledger` read git, and `audit --rerun` uses your project's own Playwright and browsers.

```sh
npm install --global agentpath@next
agentpath audit --base origin/main e2e            # e2e: your Playwright test directory
agentpath audit --base origin/main --rerun e2e    # run the old tests on this build
```

To run AgentPath's own browser tasks, Studio, `watch`, the MCP server or the demo, install the full toolkit instead and download its Chromium:

```sh
npm install --global agentpath-full@next
agentpath browser install
agentpath doctor
agentpath demo
```

For a project-local install, run `npm install --save-dev agentpath@next` in a project with a `package.json`. Use `./node_modules/.bin/agentpath` on macOS or Linux and `.\node_modules\.bin\agentpath.cmd` in Windows PowerShell. A global install requires write access to the npm prefix. Use a local install or a user-owned prefix if needed. Uninstall with `npm uninstall --global agentpath` or `npm uninstall agentpath` respectively (`agentpath-full` for the full toolkit). Both packages install the command `agentpath`, so install one of them, not both.

The package has no install scripts, so `--ignore-scripts` changes nothing for it and may be added to any of these commands. A tarball your operator gives you installs the same way: pass its path in place of `agentpath@next`. The full package includes the compiled CLI, local API, Studio and synthetic examples; the gate package carries only the gate's commands and depends only on zod and Playwright's library. The only external install prerequisites are Node, npm, access to npm runtime dependencies, and Chromium host libraries. The browser command uses the installed Playwright CLI to download the matching build. Ordinary npm installation and doctor do not download the browser. On Linux, ask your administrator to provision any missing system libraries and ensure the OS permits the Chromium sandbox. Playwright documents the matching `install-deps chromium` command for supported distributions. [Playwright browser setup](https://playwright.dev/docs/browsers#install-system-dependencies)

## Offline guides

For a project-local install, open `node_modules/agentpath-full/README.md` in a Markdown viewer. For a global install, run `npm root --global` and open `agentpath-full/README.md` under that directory. These guides and their figures ship with the package:

- [Try it on your own repository](try-on-your-repo.md): `audit` and `ledger` in a few minutes
- [Auditing test changes](audit.md) and [the skip ledger](ledger.md)
- [CI recipe](ci.md) for pull requests, and [browser tasks in CI](ci-browser-tasks.md)
- [Explaining Playwright failures](playwright.md): `explain`, the Playwright reporter and fixture
- [Gate report formats](report-formats.md): the JSON of `audit`, `ledger` and the fixture
- [Coding agents](coding-agents.md): the MCP server and the repair loop
- [Quickstart](quickstart.md)
- [Core concepts](concepts.md)
- [Understanding results](understanding-results.md)
- [Writing tasks](writing-tasks.md)
- [Optional autonomous mode](autonomous-mode.md)
- [Security and privacy limitations](security.md)

## Follow the demo

Open the Studio URL printed by `agentpath demo`. The command writes four real recordings into a new temporary workspace while Studio starts. The Overview's **Guided demo** then links each one:

1. **See a verified pass.** Open the passing cart and read its independent assertions.
2. **Find the broken control.** Open the missing-label failure and choose **Jump to failed step**. Step 4 shows the quantity select, its screenshot and its accessibility snapshot.
3. **Compare the failure with the pass.** The comparison opens with both runs selected. The cart definitions differ, so it compares them as scenario variants and reports **Observed improvement**.
4. **Verify a recovery.** The exact same workshop task, run before and after the synthetic service is repaired, reports **Verified task recovery**, with the first divergence at assertion 1.

The [quickstart](quickstart.md) explains each step with screenshots. The terminal also prints direct links to the same runs and comparisons. The site stays on the repaired workshop for later runs.

Press Ctrl+C to stop both loopback servers. The workspace path is printed at startup. Copy out any evidence you want to keep before the system cleans its temporary directory. Reopen the recordings later with `agentpath studio --workspace "<demo workspace>"`. The task URLs point to the original demo server, so start a new demo to get another working set.

Use `--port 0 --site-port 0` to choose ephemeral ports explicitly. When the default ports are busy, the demo chooses free ones and writes the actual URLs into the task files.

## Use your own workspace

```sh
agentpath doctor --json
agentpath init
agentpath studio --workspace .
```

In a source checkout `agentpath` is not on your PATH: use `pnpm agentpath <command>` for every command on this page.

`init` writes an editable example without overwriting an existing file. The starter points to the synthetic site on port 4173. To run it unchanged, start `agentpath demo --site-port 4173` and use a second terminal for the example below. For a different site, edit the base URL, exact allowed hosts, steps and independent assertions.

```sh
agentpath run agentpath.task.json --json
agentpath runs list
agentpath report <run-id>
agentpath compare <baseline-id> <candidate-id>
```

`run` prints each run's ID and, for a failure, the `agentpath report` command that shows it again. `report` and `compare` print a readable summary; add `--json` for the full record. Studio and CLI share a workspace when launched from the same directory. Use `--runs-dir "<demo workspace>/.agentpath/runs"` with run, report and compare to operate on the demo recordings. The demo tasks are under `<demo workspace>/.agentpath/tasks/`. `run` exits 1 for a failed verdict and still saves the evidence. Use `compare --variants` for compatible variants and default comparison for identical task definitions. `agentpath runs reindex` rebuilds the derived SQLite index when needed. The saved run directories are authoritative. Older metadata and missing artifacts may limit a comparison.

`doctor` writes a temporary storage probe, launches sandboxed Chromium against a synthetic loopback page, and checks local Studio health. Pass `--workspace <path>` to check a particular workspace. Use `--port 0` if your Studio is already open. JSON output uses `schemaVersion: 1` with `version`, `ready`, and `checks`, where each check has `id`, `status` (PASS, WARNING or FAIL), `message`, and `resolution`. Exit 2 signals a required check failed. An unavailable optional model service produces a warning.

CLI exit codes are the same for every command: 0 when a run passed or a command succeeded, 1 when a task failed, a gate failed or integrity found a mismatch, 2 for a usage or runtime error, and 130 or 143 when SIGINT or SIGTERM cancelled the command. `audit` also exits 3 when its gate is not decided because something was not read ([audit](audit.md#what-fails-the-gate)).

## Existing Playwright tests

AgentPath can explain failures from a Playwright suite you already have, without task files and without changing a test:

```sh
npx playwright test --trace retain-on-failure
agentpath explain test-results
```

To see the same explanation in every run's own output, install it in the project (`npm install --save-dev agentpath@next`) and add the reporter to `playwright.config`:

```js
reporter: [["list"], ["agentpath/playwright-reporter"]],
```

For each failed `getByRole` with a string name or `getByLabel` locator, it says whether the page Playwright recorded points to the test or the site, and names any other locator form it does not support. It reads only the files the run wrote: it changes no verdict and applies no suggestion.

## Optional models and privacy

In the Studio task editor, choose **Autonomous model execution** and configure an installed Ollama or OpenAI-compatible model, its endpoint, and the task's independent assertions. Numeric loopback endpoints are allowed by default. External model use requires the exact normalized base URL in `AGENTPATH_MODEL_ENDPOINT`. Put credentials only in `AGENTPATH_MODEL_API_KEY` for that explicitly approved endpoint. Doctor checks the default local Ollama model list and an explicitly configured OpenAI-compatible model list without running inference. Task goals and bounded browser observations go to the configured provider when you run an autonomous task. See [Autonomous mode](autonomous-mode.md).

Run only against authorized development and test sites. Studio and the demo bind to IPv4 loopback. Use a trusted local account and workspace. Browser destination checks and the per-run proxy are guardrails. Use network-level isolation where a hard egress boundary is required. Inspect screenshots, accessibility snapshots, task files, and reports before sharing. Opt-in native browser traces can contain unredacted page data and credentials. AgentPath sends no onboarding telemetry.

For source development, use the source repository's pinned pnpm version and run `pnpm install --frozen-lockfile`, `pnpm install:chromium` and `pnpm build`. Then run `pnpm agentpath demo`. Only the source path needs pnpm or a build. In a source checkout, use `pnpm agentpath <command>` for any CLI command. `pnpm demo` starts only the fixture site, and `pnpm dev` builds and starts standalone Studio.
