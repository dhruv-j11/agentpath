# Security policy

## Reporting a vulnerability

Please report security problems privately, through GitHub's private vulnerability reporting: open the repository's **Security** tab and choose **Report a vulnerability**. Do not open a public issue for a security problem.

Include what you ran (version, command or API call), what happened, and what you expected. A task file or a minimal page that reproduces it helps most. You will get an acknowledgement, and we will tell you what we plan to do and when it is fixed. Credit is given in the release notes unless you ask otherwise.

## Supported versions

AgentPath is in an early alpha. Only the latest release receives fixes.

## What we most want to hear about

These are the boundaries AgentPath promises to hold ([Security and privacy](docs/security.md) describes each one):

- **The egress boundary.** A page under test, a redirect, a popup, a WebSocket or WebRTC reaching a host outside the run's allowlist.
- **The operator's boundary in `agentpath mcp`.** A calling agent widening `--allow`, choosing the runs directory or turning on text capture, or reading files outside the run store.
- **The local API and Studio.** A web page in another tab driving the API (cross-site requests, DNS rebinding), or the API reading or writing outside the workspace store.
- **Untrusted files.** A Playwright output directory, trace, task file or stored run that makes `explain`, the reporter or the fixture execute code, read outside its directory, or exhaust memory.
- **Evidence privacy.** Typed values or page text reaching stored evidence when text capture is off.
- **Retention.** `agentpath runs prune` deleting an active run, following a symbolic link, or deleting outside the runs directory.

## Out of scope

- Running AgentPath against sites you are not authorized to test.
- Vulnerabilities in the sites under test themselves.
- Local processes running as the same user: the local API and run store trust the local user, as documented.
- The Playwright fixture's lack of an egress boundary: it uses the test's own browser as configured, by design.
