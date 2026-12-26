#!/usr/bin/env node
import { readFileSync } from "node:fs";

const { version, engines } = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"));
const args = process.argv.slice(2);
const doctor = args[0] === "doctor";
const [major, minor] = process.versions.node.split(".").map(Number);
const supported = major >= 24 || (major === 22 && minor >= 13);

function blocked(id, message, resolution) {
  if (doctor && args.includes("--json")) {
    console.log(JSON.stringify({
      schemaVersion: 1, version, ready: false,
      checks: [
        { id: "agentpath", status: "PASS", message: `AgentPath ${version}.`, resolution: "No action needed." },
        { id: "platform", status: "PASS", message: `${process.platform} / ${process.arch}.`, resolution: "No action needed." },
        ...(id === "dependencies" ? [{ id: "node", status: "PASS", message: `Node ${process.versions.node}.`, resolution: "No action needed." }] : []),
        { id, status: "FAIL", message, resolution },
      ],
    }));
  } else {
    console.error(`${doctor ? "FAIL " : ""}${message} ${resolution}`);
  }
  process.exitCode = 2;
}

if (args.length === 1 && ["--version", "-V"].includes(args[0])) {
  console.log(version);
} else if (!supported) {
  blocked("node", `Node ${process.versions.node} is unsupported.`, `Install Node ${engines.node} and retry.`);
} else {
  try {
    await import("../dist/main.js");
  } catch (error) {
    const missing = error?.code === "ERR_MODULE_NOT_FOUND";
    blocked("dependencies", missing ? "An AgentPath runtime module is missing." : "AgentPath could not load its runtime.",
      "Reinstall the complete tarball, or build the source checkout with pnpm build.");
  }
}
