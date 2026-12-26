# Understanding results

Studio answers three questions about every run: what happened, why, and what to check next. This guide covers each part of Run Explorer and Compare, works through two real examples, and explains the less common run states and how to manage run history. The vocabulary is defined in [Concepts](concepts.md).

## Run Explorer

Open a run from **Runs**, from the Overview, or from the link `agentpath run` prints.

1. **Header.** The task name, the mode, the run status, when it started, how long it took, and the run ID with a copy button. **Open task** edits the definition. **Compare** starts a comparison from this run.
2. **Result summary.** One sentence saying what happened:
   - for a failure, the failed location, its planned intent and the failure category
   - **Expected** next to **Observed**
   - what to **Investigate**, and the **Root cause** status, which stays *Unconfirmed by the recorded evidence* unless the evidence establishes it
   - **Jump to failed step** selects the failing operation, and **Failure record** downloads the stored result
3. **Verdicts.** Separate verdicts for the goal, the action policy, the evidence integrity and, for autonomous runs, the agent's own claim. **Clean completion** is shown last, and its requirements are spelled out.
4. **Execution timeline.** Every planned action, then every independent assertion, with its status and duration. Operations that never ran say *Not run*. The up and down arrow keys move through the timeline.
5. **Operation detail.** For the selected operation:
   - the observed result, target query, match count, page URL and duration
   - its **Screenshot** and **Accessible page** evidence
   - its **Capture record**
6. **Run record.** Provenance for everything on the page:
   - the recorded task contract fingerprint
   - the integrity result
   - the browser environment and its error counts
   - privacy notes and the artifact manifest

Autonomous runs add an **Autonomous execution** panel, and runs with a policy add **Action policy evidence**. See [Autonomous mode](autonomous-mode.md).

### Reading the evidence

- **Screenshots.** Form controls are masked in magenta at capture time. The caption names the operation and the stored file. Files are numbered from 0, so `step-3-after.png` belongs to Step 4. **Enlarge** opens the image full size, and Escape closes it.
- **Accessible page.** The recorded accessibility tree, filtered to the target's role when there is one. Use **Show all** to see every entry. Names that match the target are highlighted. An observed empty name reads *(empty accessible name)*. A name the privacy policy withheld reads *(withheld for privacy)*. The two are never confused.
- **Empty slots.** An empty slot says why it is empty: withheld for privacy, not requested, not attempted, capture failed, or file unavailable. A missing file never means the operation did not run.

### What the evidence points to

A failed run carries more than the failing operation. Studio's failure panel and the CLI show whichever of these the run recorded:

- **After the timeout.** AgentPath keeps observing the same check for up to 5 seconds after a failure, without acting. *Passed 1493 ms after the operation started* means the page was slower than the task's timeout. *Still failed* means a longer timeout alone is unlikely to help. The verdict never changes.
- **Messages at failure.** Visible `alert` and `status` regions. Their text appears only when the operator ran with `--capture-text`; otherwise the role is listed and the text is marked not captured.
- **Observed text.** For a failed text assertion run with `--capture-text`, the text the target actually had, with every typed input value redacted.
- **Failed requests.** Same-origin and allowed-host requests that returned an HTTP error or failed on the network, such as a script that 404'd. Only a network error, a server error (5xx) or a missing resource (404, 410) points to the site. A refused sign-in, permission or rate limit (401, 403, 407, 429) usually means the test environment lacks credentials or quota, and other 4xx can answer input the task sent, so those are listed as facts.
- **A detached label.** A `<label>` with the requested text that is associated with no control.
- **Withheld near matches.** After input has been typed, names the task does not use are withheld, because a page can echo typed values. The output then says how many similar targets were not listed, for example *1 similar target was not listed*. This is a fact, not a diagnosis, and no change is suggested. Rerun with `--capture-text` on a test site to list them with typed values redacted. A similar target whose name contains a value the task types is counted separately (*not listed: its name contains a value the task types*); text capture does not list it either. In the Repair-or-Report v1 evaluation this was the main reason default output trailed `--capture-text`.

From those facts AgentPath derives **What the evidence points to**: each finding is marked *task* (the page is consistent with the task being out of date), *site* (the page itself is broken in a way the task cannot fix), or *fact* (relevant, but neither). When evidence points to the task, Studio lists **possible task changes** as JSON Patch operations against the task file, with the path of the failed operation (for example `/steps/2`). They are never applied automatically, and each assumes the page is correct. When the evidence points to the site, no change is suggested. See [Using AgentPath from a coding agent](coding-agents.md) for the repair loop.

## Walkthrough: the missing Quantity label

The demo's **Missing-label evidence** run, from `examples/tasks/broken.json`, shows a failure the page's markup causes.

![Run Explorer for the missing-label failure](images/run-failed-desktop.jpg)

1. **The summary names the failure.** It reads *Step 4 failed: select · combobox "Quantity"*, with the category *Target not found* (`TARGET_NOT_FOUND`).
2. **Expected versus observed.** The step expected one combobox with the requested accessible name. It observed no exact match: the only combobox in scope had an empty accessible name.
3. **The verdicts agree.** The run status is *failed*, but the goal verdict is *Goal incomplete*. A step failed before the assertions could run, so the goal was never checked. That is different from an assertion failing.
4. **The timeline shows how far it got.** Steps 1–3 passed. Step 4 failed. Step 5 and all four assertions say *Not run*.
5. **The evidence confirms the symptom.** Choose **Jump to failed step**. The screenshot shows the quantity control masked in magenta beside the visible text "Quantity". The accessible page, filtered to `combobox`, shows one entry with *(empty accessible name)*. The visible text is not associated with the control, so assistive technology, and AgentPath, cannot find it by name.
6. **The cause stays unconfirmed.** The browser evidence shows an unnamed control. It cannot say which source change removed the label, so Studio does not claim one.

The fix belongs in the page: associate the label with the select. The same run on narrow screens:

![The same failure at 390 px wide](images/run-failed-mobile.jpg)

## Compare

Open **Compare** from the navigation or from a run's header, choose a **Baseline run** and a **Candidate run**, then choose **Compare runs**. A link that names both runs, like the ones the Overview guide uses, compares them as soon as it opens.

By default both runs must share a task ID. Select **Compare compatible scenario variants** for runs that exercise the same scenario through different definitions; those results are directional evidence only.

The verdict and first meaningful divergence appear above the run selectors. Choose **Inspect evidence** to jump to the recorded differences. Change either selector and use **Compare runs** for a new pair.

Below the selectors, the run cards show the task contract, fingerprints, failure categories and timing. Goal, policy and evidence outcomes are shown separately for each run. Relative timing and capture differences alone do not count as a meaningful divergence.

The operation alignment pairs planned operations using saved semantic identity, with recorded order as a fallback for older runs. *Planned · skipped* marks an operation that never ran. Evidence can include both screenshots, both accessible pages and a table of observations. **Changed only** hides unchanged observations. Links point to the recorded source file and JSON pointer.

## Walkthrough: verified task recovery

The demo records `examples/tasks/recovery.json` twice. The first run is against a broken reservation service, and the second is after the demo repairs it. The task definition does not change.

![Compare reporting a verified task recovery](images/compare-recovery-desktop.jpg)

1. **Identical contract.** *Task contract · identical*: the task and its assertions have the same recorded fingerprints in both runs.
2. **The interpretation is strict.** The baseline failed, and the candidate completed every action and passed every independent assertion. The records are consistent, so the result is **Verified task recovery**.
3. **The divergence is at the assertion.** The first divergence is *Assertion 1 · failed → passed*. The actions behaved the same; the reservation status changed.
4. **The evidence shows the change.** **Inspect evidence** shows the baseline's observed text, *The visible text did not contain the expected substring*, against the candidate's *Independent assertion satisfied*. Both link to `result.json`. The screenshots show "Reservation is unavailable." and "Reserved successfully.".
5. **The claim stays scoped.** Verified recovery means this task contract recovered. It does not establish which source change caused the recovery.

Compare that with the cart variants, where the definitions differ. The same failed → passed pattern is only an **Observed improvement**.

To reproduce the recovery from a source checkout:

1. Run `pnpm demo` and `pnpm dev`.
2. Import `examples/tasks/recovery.json`, then save and run it. The assertion fails.
3. Restart the site with `AGENTPATH_DEMO_RELEASE=fixed pnpm demo`.
4. Run the same saved task again, then compare the two runs in same-task mode.

## Less common states

| What you see | Meaning | What to do |
|---|---|---|
| **Cancelled.** *No goal verdict is implied.* | Someone stopped the run. The actions recorded before the stop are shown. | Run it again. |
| **Stale · liveness uncertain** | The owner process stopped renewing its heartbeat. It may still be running or suspended. It is not reported as a crash. | Wait, or check the process that started it. AgentPath never signals a process because of a lease. |
| **Abandoned** | The owner process is confirmed gone on this host, and no verdict was recorded. | Run it again. |
| **Incomplete run** | The recording has no terminal event, for example an older run or an interrupted write. Only the recorded events are shown. | Treat it as unverified. |
| **Evidence integrity: Mismatch** | A file differs from the digest recorded at finalization. Studio will not serve the changed file, and the empty slot says *file unavailable*. | Run `agentpath runs verify <run-id>` to list the files. Strict recovery treats a mismatch as inconclusive. |
| **Run unavailable** | The stored record is unreadable or uses a newer format. Other runs still list normally. | Inspect or move `.agentpath/runs/<run-id>`, then reload. |
| **Withheld for privacy** | A capture was suppressed on purpose, for example screenshots after a fill. | Nothing; the operation still ran. |

![A run whose captured screenshot was removed after finalization: evidence integrity reports a mismatch](images/run-missing-artifact-desktop.jpg)

## From the CLI

`agentpath run` prints the failed operation, what was observed and expected, and any recorded findings that help you act:

```text
FAILED rw-diag-name-typo (deterministic)
TARGET_NOT_FOUND at step 2
No exact match within the 5000 ms operation timeout. Similar targets were on the page.
Expected One link with the requested accessible name.
Similar targets on the page (not used; names must match exactly):
  link "Add/Remove Elements" — similar name
Next: Compare the requested role and name with the similar targets recorded on the page. Names match exactly, including case.
```

It also reports blocked requests to hosts outside `allowedHosts`. A page that loads its scripts from a CDN, for example, can render buttons that do nothing until that host is allowed. A blocked host is not necessarily the cause, so allow it only if the page needs it and you trust it.

```sh
agentpath report <run-id>
agentpath compare <baseline-id> <candidate-id>
agentpath compare <baseline-id> <candidate-id> --variants
```

`report` prints a short summary: the verdict, how many steps and assertions passed, and for a failure the same diagnosis `run` prints. `compare` prints the interpretation and the first difference. Add `--json` to either for the full record. Reports and comparisons exit 0 when they are generated. Pass `--runs-dir "<workspace>/.agentpath/runs"` to read another workspace, such as the demo's.

## Managing run history

```sh
agentpath runs list --status failed,stale --task demo-broken --limit 20
agentpath runs list --cursor <next-cursor> --json
agentpath runs verify <run-id>
agentpath runs reindex
agentpath runs prune --older-than 30d
agentpath runs prune --older-than 30d --yes
```

- **Listing.** `runs list` pages newest first: 50 runs by default and 200 at most. It filters by status, task, `--since` and `--until`, using ISO timestamps. Studio's **Runs** page uses the same pages.
- **Index.** Listings read a derived SQLite index at `<runs>/.index/runs-v1.sqlite`, built with Node's `node:sqlite`. A missing, corrupt or newer-version index is rebuilt automatically, and `runs reindex` rebuilds it on demand. Deleting `.index` is always safe. Without `node:sqlite`, listings scan the directories instead.
- **Liveness.** A running process renews a lease in `liveness.json` every 2 seconds. The lease expires 15 seconds after the last heartbeat.
- **Integrity.** `runs verify` reports `consistent`, `mismatch`, `legacy`, `unsealed`, `sidecar-missing` or `sidecar-invalid`. It exits 1 for anything other than consistent or legacy.
- **Retention.** `runs prune` only previews unless you pass `--yes`. It considers finalized runs that started before the cutoff, given in `m`, `h`, `d` or `w`, and never deletes active runs. Stale, abandoned and unreadable runs each need their own flag: `--include-stale`, `--include-abandoned`, `--include-unreadable`. Eligibility is checked again just before each deletion, and symbolic links are never followed.

To open a native trace you enabled, run:

```sh
pnpm exec playwright show-trace .agentpath/runs/<run-id>/trace.zip
```

Traces can contain unredacted page data. See [Security and privacy](security.md).
