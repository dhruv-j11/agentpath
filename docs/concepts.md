# Concepts

## Task

A task is a saved JSON definition (schema version 1) that describes one browser scenario:

- **Name and ID.** The ID is fixed once saved, and every run is filed under it.
- **Goal.** A sentence describing the intended outcome. In autonomous mode the model reads it. In deterministic mode it documents the task.
- **Base URL and allowed hosts.** Where the browser starts, and the exact `host:port` values it may reach. Requests anywhere else are blocked.
- **Mode.** Either deterministic or autonomous.
- **Independent assertions.** The checks that decide whether the task worked.
- **Settings.** Browser limits, evidence capture, and an optional action policy.

Tasks live in `.agentpath/tasks/` in the workspace, or anywhere you keep JSON files for the CLI. [Writing tasks](writing-tasks.md) covers every field.

## Modes

| | Deterministic | Autonomous (experimental) |
|---|---|---|
| Who chooses actions | You list each step | A model you configure, from scoped page observations |
| Model calls | None | One per decision, to the endpoint you configure |
| Repeatability | The same steps every time | Depends on the model |
| Verdict | Independent assertions | The same independent assertions |

The model never sees the assertions or the action policy. See [Autonomous mode](autonomous-mode.md).

## Actions and semantic targets

Actions are `navigate`, `click`, `fill`, `select`, `press` and `wait`. They find elements the way assistive technology does:

- by **role and accessible name**, for example `button "Add to cart"`
- by **label**, for example the field labelled `Email`

There are no CSS selectors and no JavaScript. A target must match exactly one element. If it matches none, the step fails as *Target not found*. If it matches several, it fails as *Ambiguous target*. AgentPath never guesses between candidates.

So a control with no accessible name cannot be targeted by name. The demo's missing Quantity label shows this.

## Independent assertions

Assertions run after the actions finish and inspect the final page:

| Assertion | Passes when |
|---|---|
| `url` | the current URL equals the pattern, where `*` matches any run of characters |
| `visible` | exactly one matching element is visible |
| `text` | exactly one matching element is visible and its text contains the given text (whitespace is normalized) |
| `count` | the number of matching elements equals a count |

They are *independent* because no action, and no agent, can mark them passed. A run passes only when every action completes **and** every assertion holds.

## Run

A run is one execution of a task. It is a directory under `.agentpath/runs/<run-id>/` holding:

- the events, the result and the plan
- operation observations and the capture record
- screenshots and accessibility snapshots, as the task requested
- the integrity manifest

These directories are the source of truth. A SQLite index in `.agentpath/runs/.index/` only speeds up listings, and deleting it is always safe.

A run's status is one of `running`, `passed`, `failed`, `cancelled`, `stale`, `abandoned`, `incomplete` or `unreadable`:

- **Stale.** The owner's heartbeat expired, so liveness is uncertain. The process may still be running or suspended. It is not reported as a crash.
- **Abandoned.** The owner process is confirmed gone on this host, and no verdict was recorded.
- **Incomplete.** An older recording or an interrupted write left no terminal event.
- **Unreadable.** The stored record is malformed or uses a newer format. It is listed on its own, and it never hides the other runs.

## Verdicts

Studio and the API report separate verdicts for every finalized run. They are never combined into one score.

| Verdict | Values | Decided by |
|---|---|---|
| **Goal** | passed, failed, incomplete, inconclusive | the independent assertions |
| **Action policy** | not evaluated, compliant, violation blocked, violation executed, inconclusive | the policy record against the configured rules |
| **Evidence integrity** | consistent, mismatch, legacy, inconclusive | the files against the digests sealed at finalization |
| **Agent claim** (autonomous) | declared yes or no, verified yes or no | recorded for reference only |

Some combinations are easy to misread:

- **Goal failed.** An independent assertion ran and did not pass.
- **Goal incomplete.** A step failed before the assertions ran, so the goal was never checked. The run status is still `failed`.
- **Goal inconclusive.** The run was cancelled, or the browser itself failed, so no goal verdict is implied.
- **Clean completion.** The goal passed, a policy was evaluated with no executed violation, and the evidence is consistent. A passing run with no policy is therefore not a clean completion. That is not a fault; there was simply no policy to evaluate.

## Evidence and capture states

Every optional capture has a recorded state, so an empty slot always has a reason:

| State | Meaning |
|---|---|
| Captured | The file was written and is listed in the manifest. |
| Withheld for privacy | The privacy policy suppressed it. For example, screenshots stop after a fill or keypress. The operation still ran. |
| Not requested | The task's capture settings did not ask for it. |
| Not attempted | The operation did not run, or no page was available. |
| Capture failed or interrupted | The browser could not produce it, or the run was stopped. |
| Missing or invalid | A capture was recorded, but the file is now absent or differs from its digest. |

Absent evidence never means an action did not happen. Studio says which of these states applies.

## Integrity

At finalization the runner records SHA-256 digests of the run's files in `integrity.json`. A later mismatch shows that files were deleted, truncated, edited or added since then.

This is **change detection relative to the recorded manifest**, not a signature. Anyone who can write the run directory can also rewrite the manifest. Integrity does not establish who produced a run or prove it authentic.

## Comparison

Compare aligns two finalized runs operation by operation and reports:

- the first meaningful divergence
- the recorded evidence on both sides, with source links
- a verification interpretation:

| Interpretation | When |
|---|---|
| **Verified task recovery** | Same task ID, identical task and assertion fingerprints, a failed baseline, and a candidate that passed every action and assertion, with consistent records. This is the strict claim. |
| **Observed improvement** | The candidate passed after a failed baseline, but the definitions differ or their equivalence is unknown. Treat it as direction, not proof. |
| **Regression detected** | The unchanged task passed in the baseline and failed in the candidate. |
| **Verification unchanged** | Both runs reached the same verdict under the same contract. |
| **Different task definitions** | The same task ID has different definitions, so a strict comparison is not possible. |
| **Inconclusive comparison** | A run was cancelled or unfinalized, or required records are missing or changed. |

Only finalized runs can be compared. New runs record SHA-256 fingerprints of their effective task and independent assertions. So when two runs share a task ID but have different definitions, the comparison says so. Matching task IDs alone are not proof that definitions, destinations or execution environments are identical. Older runs without fingerprints show *Task definition equivalence not established*.

For a verified recovery, the comparison also checks that each run's records agree:

- the event log against the result
- the operation observations
- the metadata and plan counts
- the environment
- every referenced artifact against its digest

Operations are aligned by saved semantic identity when available, and by recorded order and operation type for older runs.

Comparisons show what changed on the page. They never claim which source change caused it.

## Workspace and processes

A workspace is any directory. Studio and the CLI share it when started from the same place. Studio and its Fastify API share one origin on `127.0.0.1`. The API validates every request and response with the schemas in `packages/contracts`.

Each Studio server runs one browser run at a time and can cancel only the runs it started. A CLI run is cancelled from its own terminal. Runs started elsewhere, by the CLI or another Studio server, appear through their liveness lease.

The engine lives in `packages/core`, and Studio and the CLI both use it.
