# Privacy

AgentPath has no service, no accounts and no telemetry. It collects nothing about you or your code. This covers the npm packages `agentpath` and `agentpath-full`, the GitHub Action, and the agent plugin and skill.

## What runs, and where

Everything runs on your machine or in your own CI.

- **`audit` and `ledger`** read your repository through git. They read commit authors only to tell commits from bots and agents apart, and never print or store names or email addresses.
- **`explain`** and the Playwright reporter read the files Playwright already wrote. They make no network requests.
- **`audit --rerun`** runs your own Playwright tests and web server, which reach whatever your tests reach.
- **Browser tasks, Studio and the MCP server** (`agentpath-full`) reach only the hosts the operator allows with `--allow`. Run evidence is written to a local run directory. Page text is left out unless the operator passes `--capture-text`, and typed values are always redacted.
- **The agent plugin and skill** are text only, with no server, hooks or scripts. They tell the agent which `agentpath` commands to run locally.
- **The GitHub Action** runs in your workflow and writes its results to the job summary, inside your GitHub account.

## Other services you may use with it

These are separate tools, with their own policies:
- **npm** downloads the package when you install it or run `npx`.
- **GitHub** hosts the source and runs the Action.
- **The `skills` installer** (`npx skills add`) sends anonymous usage data unless `DISABLE_TELEMETRY=1` is set.

## Contact

Report a problem as a [GitHub issue](https://github.com/dhruv-j11/agentpath/issues). Report security problems privately, as described in [SECURITY.md](SECURITY.md).
