# Turned-off tests (`agentpath ledger`)

A test that is skipped, marked `fixme` or marked `fail` stops guarding the product. The reason given is often "flaky", and a regression that first shows as an intermittent failure looks the same. `agentpath ledger` lists the tests turned off now, how long they have been off, and the commit that turned each one off. It also lists tests turned off and back on, and whether the commit that turned one back on also changed product code.

```sh
agentpath ledger                      # tests turned off at HEAD, and re-enables in the last 365 days
agentpath ledger --days 90            # re-enables in the last 90 days before the head commit
agentpath ledger --head v1.2.0 e2e/   # at another commit, only tests under e2e/
agentpath ledger --json               # one JSON object (schema below)
agentpath ledger --summary "$GITHUB_STEP_SUMMARY"   # also a Markdown summary for a CI job
```

## What it reads, and what it does not

- **It reads test source and history from git only.**
  - Only `git rev-parse`, `git ls-tree`, `git log`, `git diff-tree`, `git show` and `git cat-file` are called, as read-only commands with argument lists and no shell. External diff and text conversion drivers are turned off.
  - Nothing in the repository is executed, no browser starts, and nothing is changed.
  - It cannot say whether a turned-off test hides a bug.
- **Which tests:**
  - Without paths, it reads the test files (`*.spec.*` and `*.test.*`, as in [audit](audit.md)) inside each Playwright suite.
  - A suite is each `testDir` that a `playwright.config.*` writes as a plain string literal, comments ignored. A configuration without one counts as its own directory, which is Playwright's default. A `testDir` that is not a literal (computed with `path.join`, say) is listed under `unreadable`. In its place, the ledger reads the directories below the configuration whose names start or end with `e2e` or `playwright`, or the configuration's own directory if there are none. That way a repository's unit tests are not read as Playwright tests. The configuration is read as text, never run.
  - A `testMatch` is read as in [audit](audit.md): string globs as Playwright matches them, from a fixed grammar, and regular expression literals that end in a fixed file name. It selects other names (`'**/*.ui-test.ts'`, `/.*\.e2e\.tsx?/`) and, when every `testMatch` in the configuration stands outside `projects`, fewer files: below a `testDir` of `'..'`, only those its globs name, so another runner's `.spec.` files there are not read. A `testMatch` inside `projects` never narrows, because a project without one keeps the default names. Narrowing applies to today's files only; history keeps every test name, as suites rename their files. Any other `testMatch` is listed under `unreadable`, unless its globs all end in `.spec.` or `.test.` names.
  - Without paths, a test file that imports another test runner (`vitest`, `jest`, `mocha`, `node:test` and the like) and no Playwright module is not read, today or in history, as [audit](audit.md) lists such files apart. Unit tests often sit inside a suite's directory. Paths given are read whatever they hold.
  - Without any configuration, every test file is read. With paths, the files under them are read instead.
  - `node_modules` is never read.
- **Turned off** means one of these:
  - a `skip`, `fixme` or `fail` modifier on the test or on an enclosing `describe`;
  - an unconditional `test.skip()`, `test.fixme()` or `test.fail()` (or one whose condition is the literal `true`) in the test's body or its group.

  A call with a condition, or one inside an `if`, `else`, `try` or `catch` branch, only counts as skipped under a condition. Those tests are counted, not listed. A skip inside a hook is not read.
- **History** is the first-parent history of `--head`, in which a merged pull request is one change. For a merge commit, the subject is the merge's own, while flakiness and automation are also read from the messages of the commits it merged (at most 50). It reads only commits whose diff in a test file adds or removes a `.skip`, `.fixme` or `.fail`, newest first, at most 2000 commits and 6000 file reads. A moved test file keeps its tests' history: git's rename detection pairs the old and new paths. To follow a suite that has moved, history also reads test files in directories named for end-to-end tests (containing `e2e` or `playwright`). A test turned back on in such a file outside today's suites is listed only when the file looks like a Playwright test: it sits in a directory whose name contains `playwright`, names a Playwright module (`@playwright/test`, or a path such as `./helpers/playwright`), or has a callback that takes Playwright's fixtures (`async ({ page }) =>`), as a test importing the project's own `./fixtures` does. Other end-to-end runners' tests, for example an API suite in an `e2e-api` folder, are left out. A renamed test, whose own title or a `describe` title changed, keeps its history when its body is token-for-token identical, as in audit.
- **The turning-off commit** of a test is the last commit in that history that turned it off. For it, and for each turning-back-on commit, the ledger reports:
  - the first line of the message;
  - whether the message mentions flakiness (`flaky`, `flake`, `flakey`, `flakiness`);
  - whether it is automated: a `[bot]` author, or a `Co-authored-by` trailer with a `[bot]@` or `<noreply@` address.

  In a shallow clone, the commits at its boundary are skipped: git shows them without their parents, as if they added every file. A test already off there has no turning-off commit, and counts as not in the history read.

  `appearedOff` marks a test that the commit added already turned off, so an earlier commit may have turned it off. This covers a new or copied file, a new test, or a rename whose body also changed. A re-enable whose turning-off commit only added the test carries `disabledAppeared`, and its days print as "at least". Such a test's commit is still shown, but the totals of tests turned off by a flaky-saying or automated commit leave it out, and count it as added already off.
- **Product files** of a re-enabling commit are the files it changed outside the test file's suite. Test files, `playwright.config.*`, Markdown and `.github/` do not count. For a path the suite has since moved from, the suite is taken to end at the first directory whose name contains `playwright` or `e2e`.

  A re-enable that changed product files is a fact about that commit. It is often an ordinary feature change that also re-enabled a test, and it is not proof that the skip hid a fault.
- **Ages** count days by committer dates up to the head commit, never by the wall clock, so the same commit always gives the same report.
- **Fails closed:** anything it does not read is listed under `unreadable`, never guessed. That covers:
  - an unreadable file, or a test title that is not a literal;
  - a shallow clone;
  - a history limit that was reached.

  In CI, fetch the full history (`fetch-depth: 0`).
- **Untrusted text:** titles, paths and commit messages are quoted from the repository. Control, format and line-separator characters in them become spaces, and each title part or path is cut at 2000 characters. Commit text is never parsed from the log: the ledger takes only commit ids and paths from it, then reads each commit's message by its id. Author names and addresses are never printed.

## Exit codes

`0` when the report was printed, and `2` on a usage error: a bad `--days` (whole days from 1 to 3650), an unknown `--head`, or no git repository. The ledger never fails a build. To act on its numbers in CI, read `--json`.

## JSON

`agentpath ledger --json` prints `{ "untrusted": "repository-provided text", "report": … }`. The report is `ledgerReportSchema` in `packages/contracts/src/ledger.ts`, validated before it is printed. Its schema version is 1; see [Gate report formats](report-formats.md#turned-off-tests-agentpath-ledger-schema-1).

## Not yet

The ledger does not run the turned-off tests. A test that now passes every time could be turned back on. But a regression that shows up as an intermittent failure looks like a flake on a single build. Telling the two apart needs failure rates compared before and after a change, not a few runs at head. That design is open, and nothing is claimed for it.
