# Writing tasks

A task describes one browser scenario and the checks that prove it worked. You can write tasks in Studio or as JSON files. Both produce the same schema version 1 definition. See [Concepts](concepts.md) for the vocabulary.

## Start a task

In Studio, open **Tasks → New task**. From a terminal, `agentpath init` writes an editable `agentpath.task.json` and never overwrites an existing file. The starter targets the demo shop on port 4173. To run it unchanged, start `agentpath demo --site-port 4173` in another terminal first. For a page of your own site, `agentpath init --url http://127.0.0.1:3000/signup` writes a task that opens that page and checks its address, with the page's host as the only allowed host; `agentpath inspect` on the same URL then lists the targets to add as steps.

![The task editor in its simple view, with the verdict explanation and the advanced settings in effect](images/task-editor-laptop.jpg)

## Three views of one task

The editor's **Simple**, **Advanced** and **JSON** views all edit the same task, so switching views never changes it.

- **Simple** has the fields every task needs, in four sections: Task, Target site, Actions (or Model) and Independent assertions. A side panel lists the advanced settings currently in effect, so nothing configured is hidden.
- **Advanced** adds browser limits, evidence capture, the action policy, setup and teardown notes, and, for autonomous tasks, model limits and inference settings.
- **JSON** edits the raw definition, with every schema field available. **Validate JSON** checks it without saving.

When you save, problems are listed by field under **Fix these fields**. Choosing one moves focus to that field, and opens the advanced view first if the field lives there. **Import JSON** and **Export JSON** read and write task files. **Save and run** saves, starts a run and opens it.

## The fields every task needs

| Field | Notes |
|---|---|
| Task name | Shown in Studio. Up to 512 characters. |
| Task ID | Lowercase letters, digits, `-` and `_`, starting with a letter or digit, up to 80 characters. Fixed once saved: runs are filed under it. |
| Execution mode | **Deterministic**: you list the actions. **Autonomous model execution**: a model chooses them, see [Autonomous mode](autonomous-mode.md). Switching from deterministic to autonomous removes the action list, and Studio asks first. |
| Goal | The intended outcome. In autonomous mode it is the model's instruction. |
| Base URL | Where relative destinations resolve. It must be on an allowed host. |
| Allowed hosts | Exact `host:port` values, one per line, up to 50. Requests to any other host are blocked by a per-run proxy. Blank lines are ignored. |

## Actions

Deterministic tasks run up to 100 actions in order. Each action that touches an element needs a **semantic target**:

- **Role and accessible name.** For example, role `button` and name `Add to cart`. This is what a screen reader announces. The name must match exactly, including case. This differs from Playwright, whose `getByRole` matches a name as a case-insensitive substring unless you pass `exact: true`: a button renamed from `Subscribe` to `Subscribe now` still passes a default Playwright test but fails an AgentPath task.
- **Label.** The text that labels a form control, for example `Email`.

| Action | Target | Other fields |
|---|---|---|
| `navigate` | none | Destination: absolute, or relative to the base URL |
| `click` | role and name only | |
| `fill` | role and name, or label | Value, up to 16,384 characters |
| `select` | role and name, or label | Option, matched exactly by its label or its value |
| `press` | role and name, or label | A key such as `Enter`, or a chord such as `ControlOrMeta+a` |
| `wait` | role with an optional name, or label | State: `visible` or `hidden` |

A target must match exactly one element. If none match, the step fails as *Target not found*. If several match, it fails as *Ambiguous target*. A control with no accessible name cannot be targeted by name. Fix the page's labelling rather than working around it.

When a target is missing, the run records up to five similar targets from the page, such as a link with the name you gave a button, or a name that differs only in case. The CLI prints them under the failure. They explain a likely typo; AgentPath never acts on them. A `label` target matches the text of an associated `<label>`. When a label wraps a `<select>`, its text includes the option text, so use the role target that the failure suggests, for example combobox `Dropdown (select)`.

Targets and text inside `<iframe>` elements are not searched. A failure says when the page had embedded frames.

### Find targets with `agentpath inspect`

`agentpath inspect` lists the role and name pairs, form labels and unnamed controls on one page, so you can write targets without a separate Playwright script:

```sh
agentpath inspect http://127.0.0.1:4173/fixed/products/trail-mug --allow 127.0.0.1:4173
```

With `agentpath demo --site-port 4173` running, the demo shop's product page lists:

```text
Targets on http://127.0.0.1:4173/fixed/products/trail-mug

Role and name (use { "by": "role", "role": <role>, "name": <name> }):
  heading "Trail Mug"
  form "Purchase Trail Mug"
  combobox "Quantity"
  option "1"
  option "2"
  option "3"
  button "Add to cart"
  region "Cart"
  heading "Cart"

Label (use { "by": "label", "label": <label> }):
  "Quantity"

Unnamed (cannot be targeted by name):
  main ×1 — the only main: usable without a name in waits and assertions
```

A name shared by several elements is marked, for example `button "Delete" — ambiguous, 2 matches; a step would fail`.

- Every entry is checked with the same exact locator a step uses. An *ambiguous* entry fails a step, so target something more specific or fix the page.
- An *unnamed* control cannot be targeted by name. A role that appears only once can still be a name-less `wait` or assertion target.
- The page loads behind the same allowlist as a run. Each `--allow` is an exact `host` or `host:port`, and the URL must be on one of them. Blocked request hosts are listed, as `run` lists them under a failure. If the page needs another host, add it to `allowedHosts` too.
- Page text is quoted, stripped of control characters and cut at 160 characters. At most 200 targets and 100 labels are listed. Targets inside iframes are not listed.
- The command reads the page as it is after loading. It does not click, fill or follow links, so inspect each page of a journey by its URL.
- `--json` prints the stable inspection v1 shape described in [contracts](contracts.md#page-inspection-agentpath-inspect), for coding agents and scripts.

## Independent assertions

Every task needs at least one assertion, and can have up to 100. They run after the actions and decide the goal verdict. Choose assertions that prove the **outcome** the goal describes, not that the steps ran:

| Assertion | Passes when |
|---|---|
| `url` | The current URL equals the pattern. `*` matches any run of characters. |
| `visible` | Exactly one element matches the target, and it is visible. |
| `text` | Exactly one element matches, it is visible, and its text contains the given text. Whitespace is normalized. |
| `count` | The number of matching elements equals the count. |

Assertions may omit the name of a role target to mean the only element with that role. This is how to check text in a page's unnamed `main` region:

```json
{ "assert": "text", "target": { "by": "role", "role": "main" }, "contains": "Order received" }
```

If the page has two unnamed lists, a name-less `list` target matches both and the assertion fails rather than picking one.

*Visible* follows browser automation: an element is visible when it has a non-empty box and is not `visibility: hidden`. An element with `opacity: 0`, or one moved off screen, still counts as visible even though a person cannot see it. *Hidden* is the opposite, and an element that is absent counts as hidden.

The demo cart task, for example, checks the product route, the product heading, a single **Add to cart** button, and that the cart region contains `Trail Mug × 2`. An agent's completion claim never substitutes for these checks.

## Advanced settings

| Setting | Default | Range and notes |
|---|---|---|
| Viewport | 1280 × 800 | 320–3840 wide, 240–2160 high |
| Phone emulation (`browser.mobile`) | off | `true` emulates a phone in Chromium at the task's viewport: touch input, `isMobile`, a 3× pixel ratio and an Android Chrome user agent. Set a phone-sized viewport with it, for example 390 × 844. As on a real phone, a page without `<meta name="viewport" content="width=device-width">` lays out at 980 px wide and is scaled down. Use `agentpath inspect <url> --allow <host> --mobile` (or `mobile: true` in the MCP inspect tool) to list the targets a phone layout shows. This is emulation in desktop Chromium, not Mobile Safari or a real device. |
| Operation timeout | 5,000 ms | 100–60,000 ms. How long each action or assertion waits for its target. |
| Overall run deadline | 120,000 ms | 250–600,000 ms. Covers browser startup, execution and evidence capture; cleanup and local report writes follow it. A timeout is a failed outcome with a run-timeout scope. A user cancellation stays cancelled. |
| Screenshots | `off` | `off`, `failure` or `steps`. Form controls are masked in magenta. Capture stops after the first fill or keypress. |
| Accessibility snapshots | `failure` | `off`, `failure` or `steps`. Up to 500 role and name pairs, with free-form text withheld. |
| Native Playwright trace | off | Opt-in. Traces can contain unredacted page data, values and credentials. |
| Setup and teardown | none | Descriptive notes for readers. AgentPath does not execute them. |

More capture means more data to review before you share a run. See [Security and privacy](security.md).

## Action policy

An optional policy names interactions or requests that must not happen. It is reported separately from the goal.

- **Interaction rules** protect actions (`click`, `fill`, `select`, `press`) on any control or on a specific semantic target.
- **Request rules** protect a request path, matched exactly or by prefix, optionally limited to methods and one allowed host.

| Mode | Effect |
|---|---|
| **Audit** | Lets a matching action or request run, and records an executed violation. |
| **Enforce** | Rejects it before any browser side effect, and records it as blocked. |

In JSON, a policy looks like this:

```json
"policy": {
  "schemaVersion": 1,
  "mode": "enforce",
  "rules": [
    { "id": "no-send", "kind": "action", "actions": ["click"], "target": { "by": "role", "role": "button", "name": "Send" } },
    { "id": "no-disclose-request", "kind": "request", "path": "/disclose", "methods": ["POST"] }
  ]
}
```

A policy comes only from the task author or the local operator. It is never sent to a model, never turned into a list of steps, and never widens the allowed hosts. Without a policy, runs report the policy verdict as *Not evaluated*, never as compliant. Rules protect only what they name. See [Security and privacy](security.md) for the limits.

## A complete JSON example

This is `examples/tasks/fixed.json` with its `wait` step and three of its four assertions left out:

```json
{
  "schemaVersion": 1,
  "id": "demo-fixed",
  "name": "Add two Trail Mugs to cart (fixed)",
  "mode": "deterministic",
  "goal": "Add two Trail Mugs to the shopping cart and verify the cart quantity.",
  "baseUrl": "http://127.0.0.1:4173",
  "allowedHosts": ["127.0.0.1:4173"],
  "browser": { "viewport": { "width": 1100, "height": 720 }, "timeoutMs": 1500 },
  "steps": [
    { "action": "navigate", "url": "/fixed" },
    { "action": "click", "target": { "by": "role", "role": "link", "name": "Trail Mug" } },
    { "action": "select", "target": { "by": "role", "role": "combobox", "name": "Quantity" }, "option": { "by": "label", "label": "2" } },
    { "action": "click", "target": { "by": "role", "role": "button", "name": "Add to cart" } }
  ],
  "assertions": [
    { "assert": "text", "target": { "by": "role", "role": "region", "name": "Cart" }, "contains": "Trail Mug × 2" }
  ],
  "artifacts": { "screenshots": "steps", "accessibility": "steps", "trace": false }
}
```

Unknown fields, unknown schema versions, CSS selectors and JavaScript are rejected.

## Run from the CLI

```sh
agentpath run agentpath.task.json --json
```

`run` exits 1 when the verdict is failed, and still saves the evidence. Studio and the CLI share `.agentpath/runs` when they are started from the same workspace. Read the results with [Understanding results](understanding-results.md).

On a failure the output names the failed operation's path in the task file, for example `TARGET_NOT_FOUND at step 3 (task file /steps/2)`, then a **Diagnosis** and any **possible task changes** as JSON Patch operations. Apply a change only if the page is right and the task is out of date. `--capture-text` additionally records the text of failed text assertions and visible alerts, with typed input values redacted; use it only against test sites. See [Understanding results](understanding-results.md#what-the-evidence-points-to).
