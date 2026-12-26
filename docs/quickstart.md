# Quickstart

This guide runs the bundled demo and walks you through a passing run, a failing run, a comparison, and a verified recovery. It takes about five minutes and needs no model, API key or network access beyond installing the package and Chromium.

## 1. Install and check

Follow [Installation](installation.md) for details. The short version:

```sh
npm install --global agentpath-full@next
agentpath browser install
agentpath doctor
```

`doctor` launches sandboxed Chromium against a synthetic page, checks that the workspace is writable, and checks that Studio can start. Up to two warnings about optional model services are normal: the demo does not use a model.

## 2. Start the demo

```sh
agentpath demo
```

The demo starts a synthetic shop and Studio on loopback addresses, and creates a temporary workspace. It then records four real deterministic runs:

| Run | What it shows |
|---|---|
| Passing cart | Adds two mugs to the cart. Every action completes and every independent assertion passes. |
| Missing-label evidence | The same scenario on a page whose quantity select has no accessible name. The run stops at step 4. |
| Workshop before | Reserves a seat while the synthetic reservation service is broken. The independent assertion fails. |
| Workshop after | The identical task after the demo repairs the service. It passes. |

Open the Studio URL it prints. Press Ctrl+C when you are finished. The workspace path is printed at startup, so you can reopen it later with `agentpath studio --workspace "<demo workspace>"`.

## 3. Follow the guided demo

The Overview shows a **Guided demo** with four steps. Each button opens a real recording from this workspace.

![Overview with the guided demo, recent runs and saved tasks](images/overview-desktop.jpg)

### Step 1: see a verified pass

Choose **Open run**. The result reads *All recorded actions and independent assertions passed*. Below it, separate verdicts report:

- the goal, decided by the independent assertions
- the action policy (none was configured, so it reads *Not evaluated*)
- the evidence integrity

### Step 2: find the broken control

Choose **Diagnose**. The failure diagnosis names the failed location and what was planned:

> Step 4 failed: select · combobox "Quantity"

It also puts **Expected** next to **Observed**. The step expected one combobox named "Quantity". It observed only a combobox with an empty accessible name.

![A failed run: the diagnosis, the timeline and the decisive evidence](images/run-failed-desktop.jpg)

Choose **Jump to failed step**. The evidence for step 4 is beside the timeline:

- **Screenshot.** The page after the step. Form controls are masked in magenta when they are captured, so the quantity control appears as a magenta box.
- **Accessible page.** The recorded accessibility tree, filtered to the target's role. The one combobox on the page has *(empty accessible name)*, which is why a name-based target could not find it.

The **Root cause** line says *Unconfirmed by the recorded evidence*. The browser shows the symptom, an unnamed control. It cannot show which source change removed the label.

### Step 3: compare the failure with the pass

Choose **Compare**. Studio opens the comparison with both runs selected. The first meaningful divergence is **Step 4 · failed → passed**.

The two cart tasks have different definitions: one targets the broken page and one targets the fixed page. So the interpretation is **Observed improvement**, which is useful direction but not proof that the same task now works.

![A scenario-variant comparison reporting an observed improvement](images/compare-variants-desktop.jpg)

### Step 4: verify a recovery

Choose **Verify**. This comparison uses the identical workshop task, run before and after the service was repaired. The task contract is *identical*, the baseline failed, and the candidate passed every action and independent assertion. So the interpretation is **Verified task recovery**.

![A comparison of the same task before and after a fix, reporting a verified task recovery](images/compare-recovery-desktop.jpg)

Choose **Inspect evidence** to see the recorded values on both sides. Each observation links to the file and JSON pointer it came from. Verified recovery means the task contract recovered. It does not claim which code change caused it.

## 4. Next steps

- Read [Concepts](concepts.md) for the vocabulary used above.
- Write a task for your own test site with [Writing tasks](writing-tasks.md).
- Learn every part of Run Explorer and Compare in [Understanding results](understanding-results.md).
