# AgentPath product specification

AgentPath helps developers reproduce browser-agent task failures on their own sites and verify fixes. A developer supplies a goal, a semantic task, independent success conditions, and the set of hosts the browser may use. The runner executes the task, records evidence, and identifies the first failed action or assertion.

## Execution modes

Deterministic execution runs a declared sequence in Chromium. A passing run means each action completed and each independent assertion passed at evaluation time. The runner uses exact Playwright role/name and label queries. The task can observe a URL, visibility, visible text, or the count of semantic matches.

Experimental autonomous execution gives the bounded model host a goal, browser observations, and constrained actions. The host keeps the verifier and its assertions outside the adapter input. Autonomous task definitions omit the deterministic action sequence. Live local inference is verified on controlled synthetic fixtures, which does not establish broad real-world reliability.

## Diagnostic workflow

1. Open the demo or a development site and configure a task.
2. Run the task and read its timeline and outcome.
3. Inspect the first failed operation, the observed and expected conditions, and its evidence.
4. Fix the site and run the same task again.

The shopping fixtures exercise a real listing, detail view, quantity control, form submission, and visible cart update. The broken and fixed quantity controls differ in their label association. A separate fixture introduces a duplicate action target, and the assertion-failure task runs on the fixed site with an independent incorrect expectation.

Studio and the local API now support task authoring, Chromium execution, evidence inspection, and run comparison. The CLI supports direct execution and reads the same local run store.
