#!/usr/bin/env node
import { readFileSync } from "node:fs";

// The gate's launcher: the same version and Node checks as agentpath.js, then the gate-only command line.
const { version, engines } = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"));
const args = process.argv.slice(2);
const [major, minor] = process.versions.node.split(".").map(Number);
const supported = major >= 24 || (major === 22 && minor >= 13);

if (args.length === 1 && ["--version", "-V"].includes(args[0])) {
  console.log(version);
} else if (!supported) {
  console.error(`Node ${process.versions.node} is unsupported. Install Node ${engines.node} and retry.`);
  process.exitCode = 2;
} else {
  try {
    await import("../dist/gate-main.js");
  } catch (error) {
    const missing = error?.code === "ERR_MODULE_NOT_FOUND";
    console.error(`${missing ? "An AgentPath runtime module is missing." : "AgentPath could not load its runtime."} Reinstall the package, or build the source checkout with pnpm build.`);
    process.exitCode = 2;
  }
}
