#!/usr/bin/env node
// The merge gate's command line: audit, ledger and explain only. It loads no browser, server or Studio code, so the
// gate's package installs without them. The full command line (packages/cli/src/main.ts) offers the same commands.
import { auditCommand } from "./audit.js";
import { gateHelp, gateUsage } from "./help.js";
import { ledgerCommand } from "./ledger.js";

const errorCode = (error: unknown) => error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined;

async function main(args: string[]): Promise<number> {
  if (args.length === 0 || (args.length === 1 && ["--help", "-h"].includes(args[0] ?? ""))) {
    console.log(gateUsage());
    return 0;
  }
  const [command, ...rest] = args;
  if (command === "help" || rest.some((arg) => arg === "--help" || arg === "-h")) {
    const topic = command === "help" ? rest[0] : command;
    const help = topic === undefined ? gateUsage() : gateHelp(topic);
    if (!help) throw new Error(`Unknown command ${JSON.stringify(topic)}. This package has audit, ledger and explain; browser tasks, Studio, watch and the MCP server are in the package agentpath-full. See --help.`);
    console.log(help);
    return 0;
  }
  if (command === "audit") return auditCommand(rest);
  if (command === "ledger") return ledgerCommand(rest);
  // explain loads Playwright's error classes, so it is imported only when asked for: audit and ledger never need them.
  if (command === "explain") return (await import("./explain.js")).explainCommand(rest);
  throw new Error(`Unknown command ${JSON.stringify(command)}. This package has audit, ledger and explain; browser tasks, Studio, watch and the MCP server are in the package agentpath-full. See --help.`);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  const code = errorCode(error);
  if (code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" || code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE" || code === "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL") {
    const option = /'([^']+)'/.exec(error instanceof Error ? error.message : "")?.[1];
    console.error(`${code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" ? "Unknown option" : code === "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL" ? "Unexpected argument" : "Invalid value for"}${option ? ` ${option}` : ""}. See --help.`);
  } else if (code === "ERR_MODULE_NOT_FOUND") {
    console.error("explain reads Playwright's error classes: install Playwright in this project (npm install -D @playwright/test), then retry.");
  } else {
    console.error(error instanceof Error ? error.message : "AgentPath could not complete the command.");
  }
  process.exitCode = 2;
}
