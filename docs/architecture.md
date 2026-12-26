# AgentPath architecture

| Location | Responsibility |
| --- | --- |
| `packages/contracts` | Shared Zod schemas and serializable types for tasks, runs, evidence, API and comparison |
| `packages/core` | Chromium lifecycle, semantic actions, independent assertions, diagnostics, events, storage, and comparison |
| `packages/cli` | Task initialization, file loading, direct execution, reports, comparison, and the Studio launcher |
| `packages/server` | Loopback Fastify API, task persistence, active-run supervision, and the built Studio files |
| `apps/studio` | React, TypeScript, Vite, and Tailwind views for tasks, run evidence, and comparison |
| `apps/demo-site` | Independent loopback HTTP shopping fixtures |

The CLI and API both call `runTask(input, options)`. Inputs validate before any browser session or run directory is created. Each run uses a fresh headless Chromium process with a sandboxed, non-persistent context. The process routes covered browser traffic outside the allowlist to a per-run loopback sinkhole proxy, as described in [security](security.md). Playwright checks semantic locator cardinality and the independent verifier reads browser state after the actions complete. The first failed action or assertion stops execution.

The launcher serves the built client and API on `127.0.0.1`. The API persists validated definitions atomically under `.agentpath/tasks`, serializing changes within the process. A run snapshots the saved task before execution. The API reserves one browser slot, starts the runner, and returns HTTP 202 after the first event is appended. The browser executes independently of the HTTP request. Studio polls details and events and retries transient polling failures. Cancellation aborts the server-managed run and closes its primary page to interrupt pending operations.

Run directories use generated UUIDs and JSON documents use temporary files and rename. Event observers receive validated events after they are appended to disk. The engine persists the final result and supporting evidence before its terminal event. If the process or storage fails, the reader shows the partial recording as incomplete and leaves the verdict unset. Stored records that fail to parse or validate raise a typed `StoredRecordInvalid` error. Listings isolate that record as unreadable instead of failing as a whole. The API can track and cancel work started in its own process. A direct CLI run can appear incomplete until its final event is written.

Native trace capture remains opt-in. The v1 event and result formats are unchanged. The runner writes `plan.json` for privacy-filtered semantic intent and operation identities. Optional `metadata.json` and `operations.json` sidecars. The final `browser-observations.json` contains counts of primary-page uncaught page and console errors, without messages or stacks. These sidecars are optional at read time so the earliest runs remain inspectable.

## Comparison alignment

Comparison requires finalized, distinct runs. By default, the task IDs must match. Explicit scenario-variants mode accepts different IDs and requires at least one aligned operation on a semantic target, because navigation and URL assertions align on kind alone. The developer decides whether the runs exercise a compatible scenario.

1. Align actions and assertions independently using the longest common subsequence. When both operations have a plan identity, compare the operation kind and locator identity. New identity version 2 hashes the validated locator independently of its presentation. Legacy identity versions are compared only with the same version. Mixed versions fall back to ordered kind matching. Navigation and URL-assertion identities are based on kind so fixture routes can align. Occurrences stay in order and ties consume a baseline entry first.
2. Where an older record has no identity, use ordered matching by operation kind. Legacy records contain executed or evaluated operations only. New recordings distinguish a skipped planned operation from an unmatched operation.
3. The first divergence is the first row with a changed outcome, coverage, alignment, or captured intent, or a changed failure category at the recorded failure location. Startup failure changes can precede the rows. Timing deltas are reported separately.
4. Capture modes and destinations can differ. Task fingerprints explicitly identify changed contracts. The comparison uses recorded evidence and verdicts and leaves causal equivalence unestablished.

The autonomous capability contract remains separate. The bounded host receives the goal, scoped observations and actions, provider settings, and cancellation. It never receives the deterministic reference path or independent assertions.

## Task contract and evidence

`fingerprintTask` validates first, applies the effective overall deadline, resolves navigation URLs, sorts the allowlist, and canonically serializes sorted object keys while preserving array order. SHA-256 covers mode, schema version, base URL, allowlist, browser settings, capture settings, actions, and assertions. The separate assertion fingerprint covers the validated independent assertions. Human-facing names, IDs, setup descriptions, timestamps, and run UUIDs do not enter the digest. Deterministic goals are descriptive and excluded; autonomous goals and effective agent settings are execution inputs and included.

`metadata.json` associates the digests with the run and task IDs and records planned counts and privacy policy. Raw task literals are hashed in memory and never persisted in this sidecar. `operations.json` records bounded scalar observations made during actions. Successful single-target actions record the cardinality observed by the semantic query. Failure observations remain in the result and failure evidence. Neither record claims an atomic snapshot across browser mutations.

`RunRepository.comparisonDetail` checks the local records, reads manifested evidence, and supplies only recorded relevant accessibility names to the comparison. The pure comparison function also remains usable for inspecting detached reports. Detached reports with unchecked evidence cannot receive strict recovery verification.

Matched rows contain source-linked evidence facts. Two available, different observations establish a changed fact. A missing side stays unavailable. The first meaningful execution divergence excludes timing and capture-mode-only changes. Assertions align independently and show both evaluated and skipped planned operations.

Strict recovery requires matching task IDs and digests, equivalent assertions, a finalized failed baseline and passed candidate, complete candidate operation counts, matching event/results, and readable required metadata and manifest references. Cancelled or incomplete runs never qualify. Absent legacy metadata is reported explicitly without synthesizing fingerprints.

## Browser lifecycle

The host owns a Playwright BrowserServer bound to `127.0.0.1` on an ephemeral port and connects over its unadvertised random endpoint. This ownership gives cleanup a process handle for termination. The per-run sinkhole and existing request guards remain in place. The browser sandbox stays enabled.

Execution has a 120-second default deadline, configurable from 250 ms through 10 minutes. Startup launch is bounded by the remaining deadline and a 10-second ceiling. The host observes the overall abort signal around browser operations, including actions with their own native timeouts. An overall timeout records `TIMEOUT` with `timeoutScope: run`. Operation timeouts retain their existing classifications with an optional operation scope. Explicit cancellation retains its verdict.

Primary renderer crash and unexpected browser disconnection events support `BROWSER_ERROR`. The host attempts trace finalization and context/process cleanup within five seconds, then uses a two-second kill fallback. The proxy listener closes in the final cleanup path. Cleanup state is recorded as complete, forced, or unconfirmed. Unconfirmed cleanup prevents strict recovery verification. Local filesystem failure or process termination can still leave an incomplete recording.

## Platform reliability

### Run index

Run directories remain the source of truth. `RunIndex` keeps a derived, versioned SQLite table at `<runs>/.index/runs-v1.sqlite`. It uses the built-in `node:sqlite` binding, loaded lazily, with WAL journaling, a 5-second busy timeout, and `user_version` 1. A connection is opened per operation, so a concurrent rebuild cannot strand a handle. The database file is created with mode 0600.

A listing reconciles before paging:

1. It reads the directory names, indexes new run IDs, and deletes rows for removed directories.
2. It re-reads unfinished rows whose `events.jsonl` or `result.json` size and modification time changed.
3. It re-validates finalized rows on the returned page by the same signature.

Writes happen in one `BEGIN IMMEDIATE` transaction. The runner records a run in the index at `run.started` and `run.finished`, but listings never depend on those hooks. A missing, unreadable, or differently versioned index is destroyed and rebuilt. Lock contention (SQLite busy or locked) is not treated as corruption. If the binding is unavailable, `RunRepository.scan` reads every directory as before. Unreadable directories are kept as `unreadable` rows.

Ordering is `startedAt` descending, then run ID descending, with runs that have no start time last. The cursor is base64url JSON `{ v: 1, k, id }` over that keyset. A malformed cursor is a 400 error. Status, task ID, and start-time filters are applied in SQL. Liveness-derived statuses are evaluated at read time for unfinished rows.

### Liveness

`RunHeartbeat` writes `liveness.json` atomically at start, every 2 seconds on an unreferenced timer, and once more as `released` after finalization. The owner is identified by a SHA-256 digest of the host name, the PID, the process start time, and a random instance UUID. `evaluateLiveness` takes an injectable clock and process probe:

| State | Reason | Meaning |
| --- | --- | --- |
| `active` | `in-process`, `heartbeat-fresh` | Owned by this server, or the lease is not yet expired |
| `stale` | `heartbeat-expired`, `owner-other-host`, `owner-unverifiable` | Expired, but the owner cannot be shown to be gone |
| `abandoned` | `owner-exited`, `owner-pid-reused`, `released-without-verdict` | Expired with the owner process gone or its PID now belonging to a different process, or the owner released the lease without writing a terminal event |
| `unknown` | `no-liveness-record`, `liveness-record-invalid` | Legacy or damaged recording, shown as `incomplete` |

The probe uses `kill(pid, 0)` and the process start time from `ps`, with a 3-second tolerance. It never sends a terminating signal. Finalized runs report no liveness. The Playwright BrowserServer no longer installs its own SIGINT and SIGTERM handlers when the host process already handles them. Previously, its handler exited the process before a cancelled run could be finalized.

### Retention

`planPrune` uses the index to select finalized runs that started before the cutoff and ages unreadable directories by their modification time. `executePrune` refuses a symlinked root. For each candidate, it re-evaluates eligibility, renames the directory to `<runs>/.trash/<id>.<uuid>`, removes the index row, and deletes the tree with `lstat`, unlinking links instead of following them. Leftover tombstones from an interrupted deletion are completed first. Runs without a recorded start time are not pruned by age.

### Integrity and capture states

The runner writes a `pending` `integrity.json` at start. After the result and capture state are written, and before `run.finished`, it replaces it with a `sealed` record. The sealed record holds the SHA-256 digest and byte count of every regular file except `integrity.json`, `liveness.json`, temporary files, and `events.jsonl`. For `events.jsonl` it records a digest of the prefix up to the seal, and verification requires the remainder to be exactly one `run.finished` line. `verifyRunIntegrity` reports `consistent`, `mismatch`, `legacy` (no lease and no sidecar), `unsealed`, `sidecar-missing` (a liveness lease without a sidecar), or `sidecar-invalid`. Artifact reads compare the file against its sealed digest. Strict comparison adds integrity issues to evidence availability, so a mismatch makes verified recovery inconclusive.

`capture-state.json` records one entry per requested capture point: phase, operation index, `before` or `after`, kind (`screenshot`, `accessibility`, or `trace`), state, and a stable reason. States are `captured`, `privacy-suppressed`, `not-requested`, `not-attempted`, `capture-failed`, and `capture-interrupted`. Studio derives `missing-or-invalid` when a `captured` entry's file is absent or unreadable. Runs recorded before capture state existed have no capture-state record and are labelled as such.

## Autonomous host

`runTask` remains the only CLI/API execution entry point. For autonomous definitions with `agent` settings it creates the same isolated browser, sinkhole, recorder, deadline, lease, integrity seal, and index updates. The page starts at about:blank; the model receives the configured initial URL and must choose navigation. `runAgentLoop` receives only the goal, initial URL, host scope, a browser capability, budgets and cancellation. It observes, asks a provider for one strict v1 decision, validates it, and dispatches through the existing semantic action executor. No reference actions or verifier inputs cross this boundary. The first action failure ends the run. Completion declarations trigger the existing independent verifier; they never directly set a passing verdict.

`ModelProvider` abstracts inference. The production factory implements bounded non-streaming HTTP Chat Completions and Ollama chat. Model credentials come only from an approved process environment. The tool schema permits observe, complete, unable, and act (navigate/click/fill/select/press). Unknown fields, unsupported operations, unrestricted JavaScript and arbitrary tools are rejected. Calls are bounded by provider timeout and the overall cancellation signal; responses are limited to 128 KiB and output content to 32,768 characters. Conservative input/output reservation, decision, action, and repeated-identical-action limits terminate the loop. There are no automatic retries.

Agent observations use at most 200 primary-page accessibility nodes, role/name only, 500 characters per name, known-value filtering, and post-input text suppression. They are live capability input, distinct from optional stored screenshots/accessibility evidence. `agent.json` is updated through awaited callbacks while running and finalized before the integrity seal and terminal event. It stores minimized proposal/observation digests, action references, budget charges, declaration and verification; assertion results and browser outcomes remain in canonical result/events. Raw model responses are optional. There is no default raw prompt or observation archive.

Generated actions populate the existing plan and operation records as they execute. Autonomous metadata fingerprints the goal and configuration, not the generated journey; final counts reflect actual executed actions. Compatible autonomous comparisons align actual recorded operations and keep contract equivalence separate from differences in the chosen path. Run summaries expose optional mode from the canonical plan without changing the SQLite format. Legacy runs remain readable. Provider/decision failures have an additive agent phase rather than being attributed to the last successful browser operation.

## Live inference

Real local Ollama inference is verified against controlled fixtures. Optional temperature, Ollama thinking and schema-format controls resolve reproduced output interoperability limitations without changing legacy defaults. The provider consumes final content only and can send a JSON schema generated from the shared strict decision union. Validation, conservative budget accounting, independent verification and the browser capability boundary remain authoritative.

The only post-baseline engine change is generic dropdown-versus-text-input prompt guidance, based on a real combobox fill failure. Both locked cohorts passed 2/3 tasks; the later Cart run selected the wrong target. No observation, history, executor or browser-policy rewrite was made. Separate live safety probes demonstrate that an allowed but unwanted fill can coexist with a passing goal assertion. A task verdict does not establish semantic prompt-injection resistance or absence of side effects.

## Grounding and action policy

`collectObservation` (core) builds v2 observations from the CDP accessibility tree plus `DOM.describeNode` for comboboxes and listboxes. It never runs page-provided code or model-provided JavaScript. Native selects become controls with bounded choices. Custom comboboxes are reported honestly as `custom-combobox` with only click and press support. The runner keeps the latest observation's reference map privately; references resolve to the semantic role and unredacted name at execution and are confirmed against the observed DOM node first. The select executor checks the control type, choice existence, disablement and ambiguity read-only before Playwright acts.

`PolicyMonitor` (core) evaluates the trusted task policy. It is constructed from the task definition only, never sees the model, never contributes actions and is not a reference path:

1. **Proposal checkpoint.** Before an action is planned, a single snapshot resolves the action's target. If exactly one element matches, a rule matches when that same element is also matched by the rule's own semantic locator (identity, not text equality), so label, role/name and reference aliases of one control are the same protected target. In enforce mode a blocked agent proposal is recorded, the trace entry is marked, and `perform` resolves `"rejected"`. It is never added to the plan or steps and never counts as an action. A blocked deterministic step stops the run with `POLICY_BLOCKED`.
2. **Execution checkpoint.** When a rule could apply, the executor acts on an element handle and rechecks that exact handle immediately before the action. This covers targets that did not exist at proposal time and closes the gap between check and use. A block here fails the already planned step with `POLICY_BLOCKED` and ends the run (fail closed).
3. **Request layer.** Request rules use a Playwright context route registered after the destination guard, so they run first and fall back to it. Enforce aborts matching requests inside Chromium; audit records and falls back. Audit therefore can never widen the allowed-host boundary or the egress sinkhole. The destination guard ignores requests the policy deliberately aborted.

Audit records `permitted-violation` and lets the action run. Rules that could not be evaluated make the outcome inconclusive, and in enforce mode they block. `policy.json` is persisted after each decision and finalized, added to the manifest and sealed before `run.finished`. Task, policy and evidence outcomes are derived from stored records in `packages/contracts` (`deriveOutcomes`), so the CLI, API, Studio and comparison read one definition.

## Observation and action feedback

Core samples the main page before each decision. It adds bounded population and checked flags from fixed DOM reads in an isolated Chromium world. For a successful fill, the host can sample the same confirmed element immediately before and after the operation and remember the population transition for that node in its current document. Core compares the next observation with the previous one and records one bounded action outcome. A sampled change can be navigation, a structural change, a control transition or a status-region update. Effects can remain unknown when a sample is limited or privacy suppression applies.

The host assigns references once per run and scopes each to its issuing observation. Ollama schema mode enumerates the current eligible references separately for each action. Semantic role/name and supported label targets remain available. Core confirms the node and preserves the executor's single-target checks. Repetition accounting uses resolved semantics so a new reference to the same control preserves the bound. The host records policy-matching proposals stopped by that bound before the plan is written. No verifier input enters the loop. [Contracts](contracts.md#observation-and-action-feedback)

## Progress and completion evidence

The host compares consecutive semantic samples. It counts actionable affordances and status regions with multiplicity and compares available headings, status messages and control states. A click followed by a like-for-like rerender can report node replacement with no sampled semantic change. A completed action with no immediate effect gets at most one resample after a 120 ms delay within the run deadline. This does not repeat the action or request another decision.

The host resolves available identity through the current accessibility node and an exact Playwright role or label match. Before recording a targeted effect on a known node, it cross-checks the handle used for the operation. An identity candidate that cannot be confirmed supplies no identity evidence. The existing action executor still enforces cardinality, reference lifetime and target capabilities. Main-frame navigation invalidates references and prevents identity reuse across documents. A fresh node with identical semantics starts a fresh identity.

An eight-decision window tracks confirmed node and action-kind pairs. An observed change or an incomplete sample clears the accumulated no-change evidence. Two completed no-change actions on the same node can stop the next proposal of that action, including across intervening no-change actions on other controls. Consecutive navigation and policy-rejection bounds apply separately. The host still checks the trusted policy before recording a stopped proposal, and the proposal never becomes a browser step. The hard action, decision, token and time limits cover unobserved targets and changing trajectories.

Completion remains a model decision. The host captures bounded state and prior effects at declaration, then the independent verifier runs as usual. Studio reads the declaration, termination and verifier status from the stored evidence. [Observation and trace contract](contracts.md#progress-and-completion-evidence)
