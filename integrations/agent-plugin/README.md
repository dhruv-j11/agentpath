# AgentPath plugin

Coding agents are good at turning a red Playwright test green, and sometimes they do it by editing the test: a skip, a removed assertion, a looser expected value, a stubbed request. This plugin adds one skill, `playwright-test-changes`, that tells the agent to treat a failing test as a possible bug, and gives it three commands to check its own work.

- **When a test fails**, `agentpath explain` reads the files Playwright already wrote and says whether the evidence points to the test or the site.
- **Before a pull request that changes tests**, or when reviewing one, `agentpath audit` names each change that can let a failing test pass.
- **For tests left turned off**, `agentpath ledger` lists them with the commit that turned each one off.

## Install

```text
/plugin install agentpath --marketplace dhruv-j11/agentpath
```

That needs Claude Code 2.1.275 or later. For Codex, run `codex plugin marketplace add dhruv-j11/agentpath`, then `codex plugin add agentpath@agentpath`. For any agent that reads skills, run `npx skills add dhruv-j11/agentpath`.

## What runs on your machine

The plugin itself is text: no hook, no server and no script. When the skill applies, the agent runs the `agentpath` package from npm with `npx`, at the exact version named in the skill. Those commands read git history and Playwright's output, make no model calls and send no telemetry. Only `audit --rerun` runs repository code: your own Playwright tests and web server. The skill tells the agent to ask first when the code is not trusted.

You need Node.js 22.13 or later on the 22.x line, or 24 or later, and a git repository with Playwright tests.

## Limits

AgentPath is an early alpha. A list of test changes does not show that a change hid a bug, and a clean result covers only the tests it read. The skill is guidance that an agent can ignore, so use the [pull request check](https://github.com/dhruv-j11/agentpath/blob/main/docs/github-action.md) when you need enforcement.

[Source and documentation](https://github.com/dhruv-j11/agentpath) · [Report a problem](https://github.com/dhruv-j11/agentpath/issues) · [Privacy](https://github.com/dhruv-j11/agentpath/blob/main/PRIVACY.md) · Licence: FSL-1.1-ALv2
