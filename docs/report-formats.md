# Gate report formats

The merge gate prints and writes JSON that other tools can read: `agentpath audit --json`, `agentpath ledger --json` and the Playwright fixture's `agentpath-live.json`. Each is checked against a Zod schema in `packages/contracts` before it is printed or read. Unknown keys and schema versions are rejected, so a build that predates a field fails closed on a report that has it. Text in these reports is quoted from your repository or your pages and is untrusted.

## Test change audit (`agentpath audit`, schema 1)

`agentpath audit --json` prints one object: `{ "untrusted": "repository-provided text", "report": … }`. The report is `auditReportSchema` in `packages/contracts/src/audit.ts`, validated before it is printed.

- `base` is the merge base of `--base` and `--head` (where head left base), and `head` the head commit, both full commit ids. `files` lists the changed test files with `status` (`added`, `modified`, `deleted`, `renamed`, with `previousPath` for a rename).
- A file that could not be read at either side carries `unreadable` (a reason) and an empty `tests`. `unreadableTests` lists tests whose titles are not literals, by side and line.
- Each test in `tests` carries its title path, its lines at base and head, and `findings`: `kind`, `effect` (`weakens`, `changes` or `neutral`, fixed per kind by `testChangeEffect`), a one-sentence `detail` and lines.
- With `--rerun`, a flagged test carries `rerun`. It has `outcome` (`change-needed`, `not-needed`, `inconclusive`, `not-applicable`), `old` and `new` (`passed`, `failed`, `skipped`, `not-run`, `absent`), and optionally `project`, `reason` and `statements` (explain's findings on the old failure, with `pointsTo`). `direction` (`task`, `site` or `unclear`) is set only for `change-needed`. The report then carries `rerun: { treeChanged, timedOut }`, and the JSON wrapper's `untrusted` label reads `repository-provided and page-provided text`, because statements quote the page.
- `rerun` was added to schema 1 after the static audit shipped. A build that predates it rejects a report that has it, which fails closed.
- `notExamined` lists changed files near the tests that were not read: page objects, fixtures, JSX tests and any `playwright.config.*`.
- `values` (optional) on a changed test lists the literal values its new version asks for that the old did not (`added`) and the reverse (`removed`): expected values and locator names, at most 20 each, never typed values. `product` (optional) says where the pull request's product changes hold them: `literal` or `pieces` with `path` and `line`, `none`, or `no-literal`. The report's `productChanges` (optional) gives how many product files changed and whether their diff was `read` (false past 2000 files or 8 MiB). No exit code depends on these ([Product changes](audit.md#product-changes)). All three were added to schema 1 in December 2026; a build that predates them rejects a report that has them, which fails closed.
- With `--fail-on-weakening` or `--fail-on-change-needed`, the JSON object also carries `gate: { code, reason }`, the verdict the `Gate` line prints. With `--fail-on-change-needed` it adds `accept`: every pinned name (`<file>:<title>@<digest>` or `<path>@<digest>`) a reviewer could pass with `--accept` to change the verdict, already accepted ones left out. `.only` and unread tests are never in it.
- `otherRunner` and `outsidePaths` are optional. `otherRunner` lists changed files named as tests that import another test runner (vitest, Jest, mocha, `node:test` and the like) and no Playwright module, at base and at head wherever the file exists. They are not read and no gate counts them. `totals.otherRunner` counts them. With paths given, `outsidePaths` (optional) lists changed test files outside them, other runners' left out, and `totals.outsidePaths` counts them. Both were added to schema 1 later and are absent when there are none; a build that predates them rejects a report that has them, which fails closed.
- `totals.weakened` and `totals.changed` count tests, not findings. `totals.testFiles` counts every changed test file and `totals.notExamined` every file not examined, including any past the listing limits. `totals.unreadable` counts unreadable files, unreadable tests and test files past the limit.
- Past a limit (2000 test files read, 5000 listed, 2000 tests per file, 500 findings per test, 64 nested titles), the file carries `unreadable`, so nothing is dropped silently.

Titles, locators and expected values are quoted from the repository and are untrusted. Control, format and line-separator characters in them, and in paths, become spaces. The arguments of `fill`, `type`, `pressSequentially` and `press` are never included. Task, run, event and plan schema versions are unchanged.

## Turned-off tests (`agentpath ledger`, schema 1)

`agentpath ledger --json` prints one object: `{ "untrusted": "repository-provided text", "report": … }`. The report is `ledgerReportSchema` in `packages/contracts/src/ledger.ts`, validated before it is printed.

- `head` is the head commit, a full commit id. `since` is the start of the re-enable window, an ISO 8601 date counted back from the head commit's date. `suites` lists the suite directories read, and is empty when paths were given or no `playwright.config.*` exists.
- `disabled` lists the tests turned off at head. Each entry has:
  - `path`, `line` and `title`;
  - `how`: `skip`, `fixme` or `fail`;
  - `scope`: `test`, or `group` when an enclosing `describe` or group-level call turned it off;
  - optionally `since`, the turning-off commit; `ageDays`, counted to the head commit; and `appearedOff` when `since` added the test already turned off.
- `reenabled` lists tests turned off and back on, with the back-on commit inside the window. Each entry has `path`, `title`, `how`, the `disabled` and `enabled` commits (with `disabledAppeared` when `disabled` added the test already turned off), `days` between them, and `productFiles`: the files the re-enabling commit changed outside the suite.
- A commit is `{ commit, date, subject, automated, saysFlaky }`. `subject` is the message's first line, at most 300 characters. Author names and addresses are not included.
- `unreadable` lists `{ path, reason }` for files, tests and history that were not read. A shallow clone, or a history limit reached, has the path `.`.
- `totals` counts:
  - test files and tests read;
  - turned-off tests (`disabled`, `disabledSaysFlaky`, `disabledAutomated`, `disabledSinceUnknown`, and `disabledAppearedOff`, optional because earlier reports lack it). `disabledSaysFlaky` and `disabledAutomated` leave out tests whose `since` commit only added them already off, since that commit may not be the one that turned them off;
  - tests skipped only under a condition (`conditional`);
  - re-enables (`reenabled`, `reenabledWithProduct`);
  - `unreadable`.
- Lists stop at 5000 entries, and titles at 64 parts. A test nested deeper is listed under `unreadable`.

Titles, paths and commit subjects are quoted from the repository and are untrusted. Control, format and line-separator characters in them become spaces. Task, run, event and plan schema versions are unchanged.

## Playwright fixture record (`agentpath-live/1`)

The fixture writes `agentpath-live.json` next to Playwright's `error-context.md` for a test that failed unexpectedly. The schema is `liveFindingSchema` in `packages/contracts/src/playwright-live.ts`. Readers validate it strictly; a record that does not parse is reported as unreadable and never used as evidence.

- `observedAt` says where the page was read: `page-teardown` (Playwright's `page`, after `afterEach` hooks), `page-close` (a page the test opened itself, just before the test's own code closed it or its context) or `test-teardown` (a page the test left open, or none). `page-close` and `test-teardown` were added with reading pages the test opens itself. A build that predates them reads such a record as unreadable, which fails closed.
- `noPage: true` says the fixture ran for the failed test but found no open page of it to read. `explain` then reports `live: "no-page"`, with the record's `reason` as `liveReason`, and reads Playwright's files alone.
- `chain`, `target`, `valueTarget`, `similarValues`, `nearMatches`, `detachedLabels`, `lateCheck` and `failedRequests` are what the fixture saw on that page; `otherPages: true` means the test used more than one page, so nothing was compared.
