# Running AgentPath in CI

This guide checks test changes on pull requests with the merge gate, the package `agentpath`. It needs no task files and no site. Running AgentPath's own browser tasks in CI needs the full toolkit, `agentpath-full`, and has its own guide (`ci-browser-tasks.md`, shipped with that package).

## Checking test changes on pull requests

On GitHub, the [GitHub Action](github-action.md) runs these steps in one `uses:` line. The plain steps below work on any CI and explain each option.

`agentpath audit` and `agentpath ledger` need no site and no browser. They read git, so they fit any pull request job. `audit --rerun` also runs the old versions of changed tests in your existing Playwright setup. The action has run on GitHub in the [demo pull request](https://github.com/dhruv-j11/agentpath-demo/pull/1); these plain steps have not. It assumes your Playwright tests already run with `npx playwright test` after `npm ci`.

```yaml
name: test-changes
on: pull_request
concurrency: { group: "test-changes-${{ github.event.pull_request.number }}", cancel-in-progress: true }
permissions: { contents: read }
jobs:
  agentpath:
    runs-on: ubuntu-24.04
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }   # audit needs the merge base, ledger the history
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npm install --global --ignore-scripts agentpath@0.1.0-alpha.9
      # Reads git only: lists turned-off tests and the test changes in this pull request.
      - run: agentpath ledger --summary "$GITHUB_STEP_SUMMARY"
      # e2e is your Playwright directory (give each suite's, if you have several): a pull request that changes only
      # unit tests is then not reported, and test files changed outside these paths are listed, not read.
      - run: agentpath audit --base "origin/$GITHUB_BASE_REF" --summary "$GITHUB_STEP_SUMMARY" e2e
      # The gate: rerun the old versions of the changed tests on this build. Start it advisory; for a required
      # check, use --strict with one approval accepting what it lists (below).
      - run: npm ci && npx playwright install --with-deps chromium
      - run: agentpath audit --base "origin/$GITHUB_BASE_REF" --rerun --fail-on-change-needed --summary "$GITHUB_STEP_SUMMARY" e2e
```

Notes:

- **History.** `fetch-depth: 0` fetches the full history. A shallow clone has no merge base for `audit` (exit 2) and no history for `ledger`, which says so under "Not read".
- **Which commit.** `actions/checkout` on `pull_request` checks out a merge commit of the branch into the base. `--head` then defaults to that commit, which is what the pull request would merge. Since `--rerun` runs the pull request's own code, run it only where you would already run that pull request's tests.
- **Exit codes.**
  - `ledger` never fails the job.
  - `audit` without a `--fail-on-…` option exits 0.
  - `--fail-on-change-needed` exits 1 when a weakened test's change is needed on this build, when a needed change's evidence points to the site, or when a weakened test's old version fails some of the time with evidence pointing to the site. It exits 3 when anything was not read or a weakened test's rerun was inconclusive ([audit](audit.md#what-fails-the-gate)).
  - A change a reviewer should look at (a needed change with no site evidence, a weakening the build did not need, a changed helper, a change the rerun could not decide) is reported as **Needs review** and exits 0, unless `--strict` is given.
  - Files the tests may depend on that audit did not read (data, snapshots, assets) are reported as **Not checked**, never as "Passes", and exit 0 unless `--strict` is given (then 3).
  - To start without blocking merges, keep the step but add `continue-on-error: true`.
- **Making it a required check by hand.** Add `--strict`, so everything listed as "Needs review" or "Not checked" fails until a reviewer accepts it, and pass each accepted test with `--accept "<file>:<title>@<digest>"` and each accepted file with `--accept "<path>@<digest>"`, copied from the `Gate` line. Under `--strict` a name without its `@<digest>` is ignored with a warning, because it would also accept any later edit. Take acceptances only from people allowed to approve the pull request, such as a comment your workflow reads with the author's association checked, and never from a file in the pull request: an agent can write files. An accepted test is named in the job log.
- **One approval accepts what the gate lists (recommended for a required check).** Run with `--strict`, so a test changed to expect a new value, a weakening the build did not need, or a file the gate did not read fails until a person looks. When the gate fails, it prints every change it lists at once, and the job summary says what the contributor can do. An approval of the pull request's latest commit by someone with write access, other than its author and not a bot, then accepts everything the gate lists (`--accept-listed`), except a change that weakens a test (a skip, a stub, a negation, a loosened value) or that the gate shows hides a failure on this build: the reviewer accepts each of those on purpose, with its `agentpath accept <name>` line from the job summary in the approval. So the routine approval of a rename never clears a weakening nobody looked at. A push makes the approval stale: GitHub records which commit each review approved, and the step counts only the commit under test, so a later edit needs a new approval. A reviewer's later "changes requested", or a dismissed approval, takes it back. `.only` and unread test files are never listed, so no approval accepts them. This is the same approval branch protection already asks for when it requires a code owner's review of your test directory, so a legitimate test update costs one review, not a CI round per change. The step's review logic was tested locally against recorded review data (the author approving their own pull request, an approval of an earlier commit, an approval without write access, a bot, an approval followed by "changes requested", a dismissed approval, an approval followed by a comment, a maintainer's approval beside an agent's comment and a visitor's approval, and a maintainer's approval with two `agentpath accept` lines beside a visitor's: only the last three counted, and only the maintainer's lines were taken); it has not run on GitHub.

  ```yaml
  on:
    pull_request:
    pull_request_review: { types: [submitted, dismissed] }
  permissions: { contents: read, pull-requests: read }
  # … the same job as above, with this as its last step:
        - name: Gate; an approval of this commit accepts what the gate lists
          env:
            GH_TOKEN: "${{ github.token }}"
            PR: "${{ github.event.pull_request.number }}"
            HEAD_SHA: "${{ github.event.pull_request.head.sha }}"
            AUTHOR: "${{ github.event.pull_request.user.login }}"
          run: |
            approved=()
            # Each reviewer's latest decision; only an approval of the commit under test counts.
            while IFS=$'\t' read -r login state commit id; do
              [ "$state" = APPROVED ] && [ "$commit" = "$HEAD_SHA" ] && [ "$login" != "$AUTHOR" ] || continue
              case "$login" in *"[bot]") continue ;; esac
              case "$(gh api "repos/$GITHUB_REPOSITORY/collaborators/$login/permission" --jq .permission)" in
                admin|maintain|write) ;;
                *) continue ;;
              esac
              approved=(--accept-listed)
              # A change the gate shows hides a failure needs its own line in the approval: agentpath accept <name>.
              while IFS= read -r name; do
                [ -n "$name" ] && approved+=(--accept "$name")
              done < <(gh api "repos/$GITHUB_REPOSITORY/pulls/$PR/reviews/$id" --jq .body | tr -d '\r' | sed -n 's/^agentpath accept //p')
              break
            done < <(gh api --paginate "repos/$GITHUB_REPOSITORY/pulls/$PR/reviews" \
              --jq '.[] | select(.state != "COMMENTED" and .state != "PENDING") | [.user.login, .state, .commit_id, .id] | @tsv' \
              | awk -F'\t' '{ last[$1] = $0 } END { for (login in last) print last[login] }')
            agentpath audit --base "origin/$GITHUB_BASE_REF" --rerun --fail-on-change-needed --strict ${approved[@]+"${approved[@]}"} --summary "$GITHUB_STEP_SUMMARY" e2e
  ```

  The approval accepts what the gate lists on that commit, which the reviewer reads in the job summary. A change to the base branch alone does not make it stale; a merge queue reruns the gate on the merged result (see below). A pull request from a first-time contributor's fork waits for a maintainer to approve the workflow run, as for any workflow.
- **Healing bots.** A bot that fixes tests after a deliberate UI change usually changes an expected value or a locator, which is a "Changes" kind. Without `--strict`, such a heal the build needed passes with "Needs review" in the summary, and a heal that skips, stubs, negates or loosens a test the build needed fails. With `--strict`, every heal that changes a value needs the one approval above, from a person: the bot cannot approve its own pull request. To hold a few critical suites to `--strict` and leave the rest to the default, run two gate steps with different paths, such as `--strict e2e/checkout` and the default on `e2e`; a test file changed outside a step's paths is listed, not gated, by that step.
- **Keeping the check out of the agent's reach.** On `pull_request`, GitHub runs the workflow file from the pull request itself, so an agent that can edit `.github/workflows/` can change or remove the gate step while keeping the job's name. `audit` does not read workflow files. Require a code owner's review for `.github/workflows/`, `playwright.config.*`, `package.json` and your test support code (a `CODEOWNERS` entry with branch protection), or run the gate as a required workflow from a repository agents cannot write to (an organization ruleset). Agents should also not hold the write access that makes an approval count above.
- **Merge queues.** A required check must also report on `merge_group`. Add `merge_group:` to `on:`, use `--base "${{ github.event.merge_group.base_sha }}"`, and take the pull request's number from `github.event.merge_group.head_ref` (`gh-readonly-queue/<base>/pr-<number>-<sha>`) to collect its approvals. This has not run on GitHub either.
- **Summaries.** `--summary` appends Markdown to the job summary. Test titles and commit messages in it are escaped, so they cannot add links, mentions or HTML.
