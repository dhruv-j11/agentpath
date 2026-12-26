# Autonomous mode (experimental)

In autonomous mode, a model you configure chooses the browser actions toward the task's goal. The browser host validates and runs each action. The same independent assertions as in deterministic mode then decide the verdict. Deterministic runs never call a model.

No model or paid account is bundled, and AgentPath never downloads a model or contacts a provider on its own. The results so far come from small synthetic fixtures. They do not establish broad reliability.

![An autonomous run: the model's work, its completion claim, and the independent verdict](images/run-autonomous-passed-desktop.jpg)

## What the model sees and does not see

The model receives:

- the goal, the initial URL and the allowed hosts
- bounded primary-page accessibility role and name pairs
- form-control affordances and optional value-free control state
- the observed effect of its last action

The model never receives:

- the independent assertions
- the action policy
- reference steps
- browser credentials, the DOM, screenshots or filesystem content

After a fill or keypress, free text is withheld. This deliberately limits some tasks. Page content is untrusted and can still influence the model's decisions. See [Security and privacy](security.md).

## Configure a task

1. **Start a model server.** Use a trusted, already installed local inference server. Ollama listens on `http://127.0.0.1:11434`. OpenAI-compatible servers use their root URL or their `/v1` base.
2. **Choose autonomous mode.** In Studio, open **Tasks → New task** and choose **Autonomous model execution**. Studio asks before it removes the deterministic action list.
3. **Set the model.** In the **Model** section, set the provider (Ollama or OpenAI compatible), the **Model endpoint** and the **Model name**.
4. **Add assertions.** Add independent assertions that prove the goal. They are the only thing that can make the run pass.
5. **Tune limits if needed.** Open **Advanced** for inference settings and limits:
   - temperature
   - Ollama thinking, and the Ollama decision format (JSON object or decision JSON schema)
   - maximum browser actions and model decisions
   - the token allowance, maximum response tokens and model request timeout
   - whether to store filtered model responses
6. **Run it.** Save and run. **Cancel** in the run header stops a running task.

In a source checkout, the examples in `examples/autonomous/` (`catalog.json`, `cart.json` and `workshop.json`) contain goals and assertions, with no reference steps. Replace `replace-with-installed-model` with a model you have installed. The CLI runs autonomous tasks with `agentpath run <task.json> --json`.

## Defaults and limits

| Limit | Default |
|---|---|
| Browser actions | 20 |
| Model decisions | 30 |
| Response tokens per request | 512 |
| Token allowance | 65,536 units |
| Model request timeout | 30 seconds |
| Overall run deadline | 120 seconds, set by the task's browser limits |

The token allowance is conservative. It reserves the input's UTF-8 byte count plus the maximum response tokens before each request, and grows if a provider reports more usage. It is not a billing counter or a tokenizer guarantee.

The run stops without retrying when any of these happens:

- the model returns an invalid response or declares it cannot continue
- a budget runs out
- the provider fails
- a browser action fails

## Endpoints and credentials

- **Default.** Only numeric loopback endpoints, `127.0.0.1` or `[::1]`, are allowed.
- **External endpoints.** An external endpoint requires the local operator to set `AGENTPATH_MODEL_ENDPOINT` to its exact normalized base URL, including a trailing slash when normalization adds one.
- **API key.** An optional `AGENTPATH_MODEL_API_KEY` is sent only to that approved endpoint. Keep credentials out of task JSON.
- **Cost and data.** Setting an external endpoint authorizes sending goals and bounded page observations to that service, and it may incur provider costs. AgentPath never makes this configuration itself.

**Protocols.** AgentPath supports non-streaming Chat Completions in JSON-object mode, and Ollama `/api/chat` with JSON-object output or the opt-in decision-schema format. Thinking output is never parsed as an action. Other dialects and the Responses API are not established.

## Reading an autonomous run

Run Explorer adds an **Autonomous execution** panel. It shows:

- the provider, the model and the endpoint origin
- the browser actions and model decisions recorded, and the token allowance charged
- the inference settings
- **Agent completion declared** next to **Independent verification** passed or failed
- a premature-completion warning when the model declared success but an assertion failed
- the **Model decision trace**: each proposal, its control reference, value-free control state, observed effect, rejections and policy outcomes

**Inspect step N** jumps from a decision to its browser step. A model's declaration is recorded for reference and never decides the verdict.

`agent.json` stores minimized, versioned decisions, observation and proposal digests, budgets, action references, and declaration against verification. Full response storage is off by default. Enabling it (`agent.storeMessages`) can keep sensitive material despite filtering.

## Controls, references and policies

Observations list form controls separately from page text. Each control has:

- an observation-local reference (`c1`, `c2`, …)
- its kind: native select, custom combobox or text input
- whether it is enabled, and the actions it supports
- for a native select, its bounded choices

A reference is valid only for the observation that issued it, and it is checked against the live page before use. Unknown, stale, disabled, ambiguous, wrong-type and unsupported targets fail with a named error instead of a guess. Decision protocol v2 names a select as `{ "action": "select", "control": …, "option": … }`, and v1 decisions are still accepted. See [contracts](contracts.md#grounding-and-action-policy).

An action policy (see [Writing tasks](writing-tasks.md#action-policy)) applies to model proposals. In enforce mode, a matching proposal is rejected before it runs. The model learns only that the action was rejected, never the rule.

## When a model is unavailable

Run `agentpath doctor` for endpoint checks. Verify that your trusted model service is running and that the task uses its endpoint and an installed model name. Save the corrected task and run it again. If you just want to try AgentPath, run `agentpath demo` for the deterministic walkthrough.

Review the [security and privacy limitations](security.md) before connecting any model.
