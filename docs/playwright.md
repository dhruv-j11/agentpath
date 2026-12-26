# Explaining Playwright failures

`agentpath explain`, the Playwright reporter and the Playwright fixture explain failures in a suite you already have, without task files and without changing a test. Each says, for a failed locator, whether the page points to the test or the site. None of them re-runs a test or applies a suggestion.

## Reading a run's output: `agentpath explain`

`agentpath explain` reads the output directory a Playwright run already wrote (`test-results` by default). It does not need task files and runs nothing:

```sh
npx playwright test --trace retain-on-failure   # traces are optional; they add failed requests
agentpath explain test-results          # one explanation per failed test
agentpath explain test-results --json   # { untrusted, results: [{ status, locator, guidance, suggestedLocators, ... }] }
```

In `--json`, finding statements carry the same test wording as the text output, and `pointsTo: "task"` means the test.

- **Locators it handles.** Page-level `getByRole` with a string name, and `getByLabel`. Chained, scoped and regular-expression locators are reported as `unsupported-locator`, not guessed.
- **A field with no name.** When a `getByLabel` target is missing and Playwright's snapshot shows the requested text as plain text directly beside a form field that has no accessible name (before the field, or after a checkbox, radio or switch), the finding points to the site: the field lost its label. The snapshot cannot show whether the text is a `<label>` element, so the statement says only what it shows. No locator is suggested.
- **Suggestions.** Printed as Playwright locators with `exact: true`. Never applied.
- **Evidence boundary.** It reads Playwright's files only: there is no late re-check and no egress boundary, so a slow page shows only as a target present in the snapshot taken at the failure. Names and paths in the output are untrusted text from the page under test.
- **Coverage on a real suite.** On a large open-source end-to-end suite it read 42% of failures in a mechanical sample; the measurement records are not published.

## Inside every run: the reporter

So that an agent sees the explanation without knowing to run another command, add the reporter to the project's `playwright.config`. AgentPath must be installed in the project (`npm install --save-dev agentpath@next`), because Playwright resolves reporters from the project:

```js
// playwright.config.ts
reporter: [["list"], ["agentpath/playwright-reporter"]],
// or, to choose where the JSON goes:
reporter: [["list"], ["agentpath/playwright-reporter", { outputFile: "agentpath-explain.json" }]],
```

When the run ends with failures, the reporter prints the same explanations as `agentpath explain` after Playwright's own output, and writes them as JSON (default `test-results/agentpath-explain.json`). It prints nothing when every test passes. It reads only the files the run wrote, so it changes no verdict, acts on no page and applies nothing. Without changing the config, `npx playwright test --reporter=list,agentpath/playwright-reporter` does the same for one run.

## Inside every test: the fixture

The reporter and `explain` read only what Playwright wrote, so they refuse chained, CSS, placeholder and test-id locators, and they cannot tell a slow page from a missing control. The fixture reads the page itself while it is still open. Wrap the project's own `test` once, where the project defines it (or in each spec file that imports `test` from `@playwright/test`):

```js
import { test as base } from "@playwright/test";
import { withAgentPath } from "agentpath/playwright-fixture";
export const test = withAgentPath(base);
```

When a test fails, the fixture reads the test's page while it is still open. It finds the page in one of three ways:

- Playwright's own `page`, when that fixture is torn down after the test and its `afterEach` hooks.
- A page the test opened itself with `browser.newPage()` or `browser.newContext()`, as many suites do in `beforeEach`. The fixture reads it just before the test's own code closes the page or its context, once the test has failed (a failure in `beforeEach` included).
- A page the test opened itself and left open, for example one shared from `beforeAll`, when the test's fixtures are torn down.

On that page the fixture:

- **rebuilds the failed locator** from the form Playwright printed, step by step, and counts each step's matches, so a chain that stops at `locator('#settings')` says so. It reads only literals (strings, regular expressions, numbers, `true`/`false`) for `locator`, the `getBy…` methods, `first`, `last`, `nth`, `filter` with text or `visible`, and `contentFrame`. A nested locator (`filter({ has })`, `and`, `or`) is refused, not guessed.
- **searches near matches inside the scope that resolved**, never the whole page, so a control in a neighbouring section is not suggested. Suggestions keep the chain: `page.locator('#alpha').getByRole('button', { name: 'Star', exact: true })`. A `getByRole` with a string name and a `getByLabel` are compared with the scope's accessible names, as `explain` does. A `getByPlaceholder`, `getByTestId`, `getByTitle`, `getByAltText` or `getByText` with a string is compared with the same kind of value in the scope (for `getByText`, only short visible texts, and only inside a resolved scope: a page-wide `getByText` has too many candidates of any kind, so it gets facts only). The same guards apply: a value that differs by an identifier or a whole word, or looks like an untranslated message key, is stated as a fact and never suggested. A CSS step and a regular expression are counted but not compared.
- **repeats the failed lookup without acting** for up to 5 seconds. A target that turns up is reported as a slow page; one that never does is reported as such.
- **lists labels that label no control** and **records failed requests** on the test's own page hosts while it runs, so a detached label or a missing bundle points to the site with no trace recorded.

It writes `agentpath-live.json` next to Playwright's `error-context.md`; `agentpath explain` and the reporter read it as untrusted data. It does nothing for a test that passed or was expected to fail, never acts on the page, and never changes a result.

- **A test timeout hides the locator.** When a test dies on the test timeout (no `actionTimeout`), Playwright names the pending locator only after the page is closed. The fixture then records only the locator-free facts (failed requests, detached labels), and the late check is marked not run. Setting `actionTimeout` in `use` gives every failed action its locator while the page is open.
- **One page.** The error does not say which page a locator ran on. A test that opened a second page (a popup, `context.newPage()`) is reported as not compared, by the fixture and by `explain`.
- **When it reads.** Playwright's `page` is read after the test's `afterEach` hooks, so a hook that navigates or logs out changes what the fixture sees. A page the test opened itself is read inside the test's own close call, which spends the test's own time. Playwright gives `afterEach` hooks and teardown their own time, equal to the test's timeout, and a soft assertion can fail a test while its body still runs. The fixture cannot see which of these it is in, so it counts the time left from the earliest moment the current stretch could have begun, which never overstates it, and reads for at most 8 seconds of that, keeping 2 in reserve. It skips the reading when less than 1.5 seconds would be left.
- **No page.** A test that failed with no page read gets a record saying why: it closed the page before the failure was known, never opened one, or had too little of its timeout left for a reading. `explain` then reads Playwright's files alone.
- **How it finds the test's own pages.** It wraps `newContext` on the test's `browser`, and `close` on the contexts and pages opened through it, for the run of the worker. Those are public Playwright methods. It does not wrap locators or the test runner's internals.
- **No egress boundary.** The test's own browser is used as configured.
- **Measured on one unseen suite, then changed.** On a second open-source suite, every test opens its own pages with `browser.newPage()`, which the fixture did not read then, so it explained no more than `explain` alone. Reading such pages came after that result, so that suite is a development set for it. The reporter is the recommended install; the fixture is optional.
