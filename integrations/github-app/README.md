# AgentPath GitHub App: Accept buttons for code owners

**Status: a draft, tested only locally.** Every handler runs in `tests/unit/github-app.test.ts` against recorded payload shapes and a fake API. Nothing here has run against GitHub. Registering the App, hosting it and installing it are the owner's steps below.

## What it does

The gate (`agentpath audit --rerun --fail-on-change-needed --strict`) asks a person to accept some changes: a test changed to expect a new value, a weakened helper, a file it did not read. Today a reviewer copies `--accept` lines into an approving review. The App turns that into a button on the pull request:

1. The repository's gate workflow runs the gate and uploads its verdict as the artifact `agentpath-gate`.
2. The App reads it and writes the **AgentPath gate** check run on the pull request's head commit, with up to three **Accept** buttons, one per change the gate asks a person to accept.
3. A click counts only from a person with write access who owns the path in the base branch's `CODEOWNERS` (or, where no rule names an owner, anyone with write access). The pull request's author and bots are refused. The App records the acceptance as an **AgentPath acceptance** check run, pinned to that version of the change, and reruns the gate.
4. The gate workflow passes each acceptance the App recorded as `--accept`. A check run is attributed to the App that wrote it, so a workflow in the pull request cannot forge one.
5. After a new push, acceptances of the same pinned names are copied to the new commit. An edit to an accepted change gives it a new digest, so nothing carries over to an edit.

The App never reads or runs the repository's code, never approves or merges, and stores nothing of its own.

## What it guards against, and what it does not

- **A forged acceptance.** Only check runs written by this App count, and the App writes one only after checking the clicker's write access and code ownership on the base branch.
- **A forged gate result.** On `pull_request`, GitHub runs the workflow file from the pull request. If the pull request changes the workflow that produced the result, the App does not use the result and asks for a person (`action_required`). A pull request that changes more than 100 files gets the same answer, because the App cannot confirm the workflow is untouched.
- **Not guarded: code that runs in the gate's job.** `--rerun` runs the pull request's own code in the job that writes `gate.json`: `npm ci` (with install scripts), the Playwright configuration and the tests. Code written to tamper can write a passing `gate.json`. The App's checks stop an agent that edits the workflow to get green, not a contributor who writes code to attack the check. For that, run the gate only after a maintainer has read the pull request (GitHub's approval for workflows from forks and first-time contributors), or use the workflow-only recipe, where the required check is the job itself and an approval accepts what it lists ([Running AgentPath in CI](../../docs/ci.md#checking-test-changes-on-pull-requests)).
- **Not guarded either:** a change to the gate's command inside a file the workflow calls that the pull request does not show as a workflow change (for example a shared script). Protect those paths with `CODEOWNERS` and branch protection.
- **Not handled yet:** more than three changes to accept (the App shows the first three buttons; the check's text lists the rest, which the App cannot accept yet; the approval recipe in the CI guide can), and showing the old and new values beside each button.

## Setting it up

1. **Register the App** (GitHub → Settings → Developer settings → GitHub Apps → New GitHub App):
   - Webhook URL: where you host `server.mjs`. Webhook secret: a long random string.
   - Repository permissions: Checks **read and write**; Actions **read and write** (download the artifact, rerun the gate); Contents **read** (CODEOWNERS); Pull requests **read**; Metadata **read**. Organization permissions: Members **read** (team code owners).
   - Subscribe to events: **Check run**, **Workflow run**.
   - Generate a private key and note the App ID.
2. **Host the server.** Any host that runs Node 22 or later and can receive HTTPS: `node integrations/github-app/server.mjs` with `AGENTPATH_APP_ID`, `AGENTPATH_APP_PRIVATE_KEY` (the PEM text) and `AGENTPATH_WEBHOOK_SECRET` set, and `PORT` if not 3000. It has no dependencies beyond Node.
3. **Install the App** on one test repository first, add the workflow below, and open a pull request that changes a test's expected value. The check should show **Accept 1**.
4. **Require the check.** In branch protection or a ruleset, require **AgentPath gate**.

## The gate workflow

Replace `123456` with the App ID and `e2e` with your Playwright directory. The App reads the artifact `agentpath-gate`, file `gate.json`.

```yaml
name: test-changes
on: pull_request
permissions: { contents: read, checks: read }
jobs:
  agentpath:
    runs-on: ubuntu-24.04
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npm ci && npx playwright install --with-deps chromium
      - run: npm install --global --ignore-scripts agentpath@0.1.0-alpha.8
      - name: Gate, with the acceptances the App recorded
        env: { GH_TOKEN: "${{ github.token }}", HEAD_SHA: "${{ github.event.pull_request.head.sha }}", APP_ID: "123456" }
        run: |
          accepts=()
          while IFS= read -r name; do
            [ -n "$name" ] && accepts+=(--accept "$name")
          done < <(gh api "repos/$GITHUB_REPOSITORY/commits/$HEAD_SHA/check-runs?check_name=AgentPath%20acceptance" \
            --jq ".check_runs[] | select(.app.id == $APP_ID) | .external_id")
          code=0
          agentpath audit --base "origin/$GITHUB_BASE_REF" --rerun --fail-on-change-needed --strict \
            ${accepts[@]+"${accepts[@]}"} --json --summary "$GITHUB_STEP_SUMMARY" e2e > report.json || code=$?
          node -e '
            const fs = require("fs");
            let gate;
            try { gate = JSON.parse(fs.readFileSync("report.json", "utf8")).gate; } catch {}
            fs.writeFileSync("gate.json", JSON.stringify(gate ?? { code: 2, reason: "The gate printed no verdict.", accept: [] }));'
          exit $code
      - uses: actions/upload-artifact@v4
        if: always()
        with: { name: agentpath-gate, path: gate.json, retention-days: 7 }
```

Merge queues (`merge_group`) are not handled yet: the App writes its check only for pull request runs. Until then, require the job itself on `merge_group`, as [Running AgentPath in CI](../../docs/ci.md#checking-test-changes-on-pull-requests) describes.
