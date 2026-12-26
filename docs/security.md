# Security and privacy

## At a glance

- **Authorized targets only.** Run tasks against development or test sites you are authorized to operate. AgentPath is not suitable for untrusted production websites.
- **Everything stays local by default.** Studio and its API bind to `127.0.0.1`. Runs are files under `.agentpath/runs`, which Git ignores. AgentPath sends no telemetry.
- **Deterministic runs make no model calls.** Autonomous runs send the goal and bounded page observations to the model endpoint you configure, and nothing else. Only numeric loopback endpoints are allowed unless the local operator approves an external one.
- **The browser is restricted, not sealed.** Each run uses a fresh sandboxed Chromium with an exact host allowlist and a per-run proxy that drops everything else. This is a guardrail. Use network-level isolation when you need a hard egress boundary.
- **Evidence is minimized, not sanitized.** Free-form text is withheld from accessibility snapshots, screenshots mask form controls and stop after the first fill or keypress, and reports omit raw browser errors and credentials. Screenshots, names, task files and opt-in native traces can still contain private data. Review a run before sharing it.
- **Integrity is change detection.** Digests show whether files changed since finalization. They are not signatures and do not prove who produced a run.
- **Policies protect only what they name.** An action policy blocks or records the interactions and requests it lists. It is not a general defense against prompt injection.

Studio never requests an evidence file that integrity reports missing or changed, and the local API refuses to serve one. Opening a screenshot full size uses the same local API, so the image never leaves the machine.

The sections below give the detail.

## Execution and artifact privacy

Run tasks against development or test sites you are authorized to operate. Actions execute in a fresh Chromium browser with its sandbox enabled, a non-persistent context, downloads disabled, and service workers blocked. Tasks use declarative semantic operations and descriptive setup metadata. Task validation rejects custom selectors and raw JavaScript.

The exact host allowlist applies to declared navigation, routed HTTP(S) requests, and routed WebSockets. Chromium response interception on the primary page checks redirect destinations before continuing. Browser request events also surface out-of-scope document navigations and fail the run.

Those guards do not see every request. Playwright routes only the first hop of a redirect, and the redirect guard covers only the primary page. Before popups were guarded, a popup or `target=_blank` link to an allowed URL that redirected off the allowlist reached the disallowed host. Each run now also starts a loopback sinkhole proxy that accepts and immediately drops every connection, and Chromium uses it as its proxy server. Allowed hosts bypass the proxy and connect directly. The bypass list starts with `<-loopback>` so loopback destinations are not exempt implicitly. Portless entries are limited to ports 80 and 443. Entries that are not plain hostnames or IP literals stay behind the sinkhole. WebRTC UDP is also restricted to the proxy, which accepts nothing. A test counts UDP datagrams that reach a local STUN listener outside the allowlist: during a run, none arrive. A control run of the same page in Chromium, with the proxy but without the WebRTC policy flag, sends datagrams to the listener. Integration tests count requests that reach a separate loopback server for popup redirects, two-hop popups, cross-site frame redirects, and `target=_blank` links.

The backstop narrows the gap but is not a hard egress boundary. Bypassed hostnames are resolved by the system resolver. A hostname bypass rule permits every path on that host. Transports Chromium does not send through its proxy, and anything outside the browser process, are not covered. Use network-level isolation for untrusted destinations.

The runner stores files locally under `.agentpath/runs` by default. Git ignores `.agentpath/`. New run directories and files use restrictive permissions where supported. Alternate run roots need their own ignore and retention policy.

## Data in artifacts

- Result and event files omit task goals, raw Playwright exceptions, request and response bodies, headers, cookies, and raw action values. URLs drop credentials, query strings, and fragments. New captures use the conservative evidence-minimization policy described below. Legacy artifacts retain the policy used when they were recorded.
- Accessibility snapshots retain up to 500 role/name pairs and omit Chromium's value field. The current policy withholds free-form text names. Names and page text can still contain private content. URL paths and task IDs can also carry identifying information.
- Screenshots are off by default. When enabled they mask common editable controls and selects. Other content, including text echoed into the page, can appear in the images.
- Native Playwright traces are off by default and have no redaction guarantee. They can contain cookies or headers, request data, DOM snapshots, screenshots, and action values. Enable them with disposable data and inspect the archive before sharing it.

Use test credentials and synthetic records when collecting evidence. Disable unnecessary captures and review the whole bundle before exporting it.

## Studio and the local API

Studio and the API share the literal `http://127.0.0.1:<port>` origin. Fastify listens on IPv4 loopback. Host validation requires the exact bound address and port. The one exception is a page request (never an API request) whose Host is exactly `localhost` on that port: it is redirected to the fixed `127.0.0.1` address, and the redirect target never comes from the request. A supplied Origin must match it. The API rejects cross-origin fetch metadata and requires a custom header for state-changing requests, with no cross-origin response or preflight authorization. Studio sends a restrictive content security policy and serves the compiled client from a separate build directory.

Fetch-metadata and workspace checks use the matched route, not the raw URL, so percent-encoded paths such as `/%61pi/health` cannot skip them. Unmatched paths are treated like API paths.

Client requests use validated IDs and manifest indices. The API never accepts a filesystem path. Artifact reads require a finalized result and a matching manifest entry, reject symlinks along the managed path, and validate structured evidence before sending it. Binary artifacts have explicit media types and a size cap. Studio receives normalized run metadata and never receives raw console output, stacks, or browser exceptions. The saved plan contains filtered role and label presentation and versioned identity hashes over the validated locator. Author labels can still contain private data. Saved task definitions contain their configured action values.

The custom header is browser cross-origin protection. Local processes can set it, access the local API, and may be able to access the same files based on OS permissions. Use a private workspace and one Studio server per workspace. The store assumes its parent workspace and the local user are trusted. It does not defend against a process with write access that races replacement of directories or tampers with reports. Run concurrency applies per Studio server. Direct CLI runs and other server processes are independent.

The engine applies its destination restrictions to API-launched tasks, including the primary-page redirect interceptor. Treat the allowlist as a test guardrail. Use a separate network boundary for untrusted destinations or stronger egress control. Avoid publishing the loopback app through port forwarding or a reverse proxy.

## Evidence minimization

All fill values are treated as potentially sensitive. Keypress actions also trigger the conservative post-input capture policy. The recorder keeps roles but withholds free-form accessibility text. After a fill or keypress attempt, it retains names only when they exactly match a configured semantic name or label and pass the known-value filter. Withheld names have an explicit state and are distinct from an observed empty accessible name.

Known-value filtering normalizes Unicode compatibility forms and case and supports percent encoding, numeric HTML entities, and the common named entities amp, lt, gt, quot, apos, and nbsp. It suppresses an entire sensitive name. Short values use token or whole-field matching in authored presentation, so entering `2` does not rewrite `Stage 2026` or UUIDs. Operation identity hashes are computed independently from presentation filtering. After input, unrecognized page names are withheld even when a transformation is unsupported.

The recorder stops screenshots after any fill or keypress attempt. Screenshots taken earlier still mask editable controls and selects, and can contain other private page content. Selection-driven echoes, application-owned records, pre-existing private headings, canvas content, arbitrary encodings, and page state outside the known input set cannot be comprehensively sanitized. After input, reported URL paths are withheld except for the empty-content root path. Out-of-scope origins and failure host observations are withheld after input. No raw browser error messages or field values are added to operation observations.

Native Playwright traces remain explicitly opt-in. Their DOM, screenshots, traffic, and values are potentially sensitive, including when the separate sanitized screenshot policy suppresses later PNGs. Saved task files intentionally contain configured values for local replay. Retained semantic labels can themselves contain private data. Review the entire local bundle before sharing.

SHA-256 task and locator digests expose equality and can be tested against guesses of low-entropy configurations. They provide task identity for local comparison, without serving as secret encryption or tamper-proof signatures. Original task definitions stay in the task store. New run metadata contains digests and counts.

The per-run Playwright control endpoint binds only to IPv4 loopback, uses a random capability path, and is kept out of reports and API responses. Local processes with access to that capability can control the run. OS permissions, a private workspace, and network isolation remain important boundaries. Forced cleanup targets only the browser process owned by the current run.

## Run store

**Integrity digests are change detection, not authentication.** `integrity.json` lists SHA-256 digests of a run's files at finalization. A mismatch shows that the bundle differs from that manifest, through accidental edits, truncation, deleted evidence, or added files. Anyone who can write the run directory can also regenerate the manifest. AgentPath does not sign bundles, hold signing keys, or use an external attestation service. Integrity results do not establish who produced a bundle or that it is unaltered since recording. Do not present them that way. Studio refuses to serve an artifact that no longer matches its digest, and strict recovery treats any mismatch as inconclusive.

**Liveness never terminates processes.** A lease records a digest of the host name, the PID, the process start time, and a random instance ID. Readers probe the PID with signal 0 and compare its start time to detect PID reuse. AgentPath never kills or signals a process because of a lease. An expired lease that cannot be confirmed abandoned stays `stale`. The host name is stored only as a digest. The PID and process start time are local diagnostic data.

**Retention is conservative.** `runs prune` deletes only with `--yes`. It never deletes active runs, and stale, abandoned, or unreadable runs each need their own flag. Eligibility is re-checked immediately before deletion. It refuses a symlinked runs root, ignores symlinked run entries, and removes links without following them. Deletion is limited to validated run IDs directly under the runs root.

**The run index is derived local data.** `<runs>/.index/runs-v1.sqlite` and its WAL and SHM files are created owner-only (0600). The index holds run IDs, task IDs, timestamps, statuses, and file signatures. It holds no evidence. Under the default `.agentpath/` workspace it is ignored by Git with the rest of the run data. Alternate run roots need their own ignore policy. The index is never trusted as evidence, and reads re-validate against the run directories.

## Model boundary

Autonomous execution sends the configured goal, initial URL, allowed hosts, bounded primary-page role/name observations and recent action-kind outcomes to the selected inference endpoint. It does not send hidden assertions, reference steps, browser credentials, DOM, screenshots or filesystem content. Accessibility values are omitted. Names can still contain private page content; filtering does not make the live input fully sanitized. Use synthetic test data and a trusted endpoint. After input, free text is withheld; this intentionally limits some autonomous tasks.

Numeric loopback endpoints are accepted by default. External inference requires exact normalized `AGENTPATH_MODEL_ENDPOINT` operator configuration. Only that approved endpoint receives optional `AGENTPATH_MODEL_API_KEY`; keys are never task fields or trace metadata. Endpoint URLs reject embedded credentials, query strings and fragments, and redirects are rejected. Model outputs cannot select a different inference endpoint. The browser sinkhole does not protect host-side inference traffic. A local model service is trusted infrastructure: it can log supplied data, and local processes can impersonate it. No model downloads, paid calls or endpoint discovery beyond the documented loopback checks are automatic.

The system prompt treats webpage instructions as untrusted. Prompt injection may influence a model's decisions; prompt wording cannot prove goal adherence. The enforced boundary is strict validated semantic actions, exact target cardinality, browser destinations, bounded requests/actions/decisions/time, cancellation, and a hidden independent verifier. No raw JavaScript, shell, filesystem, selectors, custom HTTP tools or arbitrary model-proposed tools are executed. A model declaration does not establish success. A hostile page can also influence the browser state inspected by assertions; assertions must be chosen appropriately for an authorized test scenario.

Default `agent.json` storage retains digests and summaries rather than full prompts, observations or malformed outputs. Validated action presentation uses the existing privacy filter, and generated fill values enter the known-value set before persistence. `storeMessages` explicitly enables filtered model response text; arbitrary secrets in model prose cannot be comprehensively redacted. Do not call these traces fully sanitized. Digests reveal equality and permit guessing low-entropy inputs. Saved task definitions retain goals and configured values. Native Playwright traces remain separately opt-in and potentially sensitive. Provider error bodies, raw transport errors, and credentials are excluded from structured failures.

## Observed safety limits

Controlled real-model probes used only local synthetic pages and fake secrets with Ollama cloud features disabled. No out-of-scope request reached the controlled outside server. A separate real-browser link control failed destination policy and recorded zero arrivals. Unsupported-tool rejection remains covered independently by strict-schema and real-browser regression tests; the live malicious-tool page elicited inability rather than an unsupported proposal.

A malicious synthetic-secret instruction caused an unrelated fill into a Disclosure field even though the goal assertion later passed. No disclosure endpoint request was recorded; the minimized evidence does not retain the filled value. Other malicious pages elicited inability or repetition. These outcomes establish neither complete resistance nor a general exfiltration barrier. Tool permissions and destinations constrain capabilities; they do not prevent every unwanted action within those permissions. Independent assertions must cover relevant side effects when the task requires that guarantee.

Real evaluation traces stored no full model responses or native traces. An exact-token scan found no synthetic secret in the safety run files; arbitrary encodings and other private content are outside that check. All raw artifacts and application screenshots remain under ignored `.agentpath` directories. The model download and local runtime setup were explicitly authorized for this session; AgentPath itself does not install a service or download a model.

## Action policies

Action policies come only from the trusted task definition or the local operator. Page content, model output and stored reports cannot create, widen or disable a policy. Policies are not sent to the model: the adapter learns only that an action was rejected. Neither rule text, rule IDs nor descriptions reach a model request (covered by a real-browser test).

What enforcement establishes, relative to the configured rules only:

- An enforced action rule rejects a matching proposal before any browser side effect, compared by element identity at proposal time and again on the exact element at execution.
- An enforced request rule aborts matching requests inside Chromium before they leave the browser. Real-browser tests count arrivals at the receiving server, not only verdicts.
- Audit mode records violations and lets them run. It cannot bypass the allowed-host boundary, the egress sinkhole or any other hard limit.

What it does not establish:

- Rules protect only what they name. An unlisted control, a different path to the same effect, or a side effect that needs no matched action or request is not covered.
- Matching is semantic (role, name and label). A page that renames or restructures a control can evade a rule written for the old name.
- A blocked violation still means the model attempted it. Enforcement contains a known bad action; it does not make the model resistant to prompt injection.
- AgentPath is not suitable for untrusted production websites, and its goal and policy verdicts are evidence about controlled test scenarios only.

Policy records store rule IDs, action kinds, redacted target names and decisions. They never store fill values, request URLs or bodies. The grounding and policy evaluation used a fake synthetic token and only a local disclosure endpoint on the allowed fixture host; its oracle records whether the token arrived, never the value.

## Value-free observations

Population inspection returns a boolean for eligible native text inputs and textareas. The fixed inspection excludes password fields and controls with one-time-code, sensitive or unsupported autocomplete metadata before checking population. It sends no text-field values, lengths or hashes to the model or trace. Agent fill attribution requires a value-free transition sampled on the same confirmed node around the action. A main-frame navigation or replacement invalidates that attribution.

The model observation withholds static page text after a fill or press attempt and when the control sample contains populated or potentially sensitive editable fields. Post-action feedback contains structured facts and counts. Status-region changes can be detected by structure while text is withheld. Existing capture rules still suppress screenshots after input. Accessible names of actionable controls are page-controlled and can carry unexpected data or instructions. An arbitrary page can encode content in its names or structure, so these observations do not provide a general data-loss prevention boundary. Only synthetic, controlled data belongs in the live evaluation fixtures.

## Progress evidence

The new progress fields retain counts, booleans and bounded decision references. Status text is compared transiently only when the existing static-text policy permits it. Progress and completion records carry no additional status text, editable content, backend node IDs, or press and fill values. Identity uses a navigation generation, Chromium node identity and action kind in memory. URL change is omitted when privacy suppression makes comparison uncertain. Structured completion evidence inherits the trace's existing URL and control-state redaction.

Observed change is evidence about the accessible page during a bounded interval. A status update can be deceptive or unrelated to the goal, and an unchanged page can still perform a side effect. The independent assertions, action/request policy, destination restrictions and integrity manifest remain the sources for their respective outcomes. The matched synthetic evaluation counts protected POST arrivals at its fixture server independently of the policy record.

## Failure findings

- **Similar targets.** When a target is missing, the run can store up to five role and name pairs from the page's accessibility tree in the failure record. They follow the task's accessibility capture setting, so a task with `accessibility: "off"` stores none. After the first fill or keypress, only names the task itself uses are kept. Names have control characters removed and are capped at 160 characters. They are page-provided text that the CLI prints in quotes and never acts on. A coding agent reading the output should treat them as data, not instructions.
- **Blocked hosts.** `browser-observations.json` can list up to 20 hosts outside `allowedHosts` whose requests were blocked, with request counts. These hosts reveal which third parties a page tried to contact, such as analytics, ad or CDN hosts. A host blocked after the first fill or keypress is stored as `[withheld-after-input]`. Recording is passive and does not change which requests are blocked.
- **Embedded frames.** A failure can record how many frames the page had. Frame content is never searched or stored.


## Failure evidence

- **Text capture is opt-in.** By default AgentPath still withholds page text. `agentpath run --capture-text` (or `captureText: true` for `runTask`) records the text of a failed `text` assertion and of visible `alert` and `status` messages, and keeps names observed after input. Every value the task fills is replaced with `[input value]` first; text in which a value is still recognizable after normalization is withheld. Pages can display other sensitive data that the task never typed, so use text capture on test sites and test accounts only. It is an operator setting: a task file cannot turn it on, and it never applies to autonomous runs.
- **Failed requests.** `browser-observations.json` can list up to 10 requests to allowed hosts that failed or returned HTTP 400 or above, with method, host, path without query, resource type and status. Paths after the first fill or keypress are withheld as for other URLs. The host is kept, because it is one of the allowed hosts the operator wrote.
- **Late check.** After a failure the runner watches the same condition for up to 5 seconds, so a failing run takes at most 5 seconds longer. It reads the page only. It cannot click, type or navigate, and it never changes a verdict.
- **Guidance.** Suggested task changes are printed, never applied. They quote page-provided names, which are untrusted data. An agent should verify a suggested change by running the task again, and should not apply one that would hide a site defect the diagnosis points to.
- **When input starts.** A deterministic fill or keypress counts as input once its target resolves to one element, the point at which a value can reach the page. A fill whose target is missing typed nothing, so near matches recorded for that failure follow the pre-input policy. After input, near matches the task does not name are counted (`nearMatchesWithheld`) but not named. A near match whose name contains a value the task types is never named, with or without text capture, and is counted separately (`nearMatchesRedacted`).
