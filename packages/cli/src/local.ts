import { createServer } from "node:http";
import type { Server } from "node:http";
import { access, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { listenLocalApi, studioPort } from "@agentpath/server";
import { taskSchema } from "@agentpath/contracts";

const root = new URL("../../../", import.meta.url);
const studio = new URL("apps/studio/dist/", root);
export const demoPort = 4173;

export async function sample(name: string, baseUrl: string) {
  const task = JSON.parse(await readFile(new URL(`examples/tasks/${name}.json`, root), "utf8"));
  return taskSchema.parse({ ...task, baseUrl, allowedHosts: [new URL(baseUrl).host] });
}

export function portOption(value: string | undefined, fallback: number) {
  if (value === undefined) return fallback;
  const port = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("Use a port from 1 to 65535, or 0 to choose a free port automatically.");
  }
  return port;
}

export function errorCode(error: unknown) {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

export async function listenLoopback(server: Server, port: number) {
  await new Promise<void>((resolve, reject) => {
    function unavailable(error: Error) {
      server.off("listening", ready);
      reject(error);
    }
    function ready() {
      server.off("error", unavailable);
      resolve();
    }
    server.once("error", unavailable);
    server.listen(port, "127.0.0.1", ready);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Loopback listener did not report a TCP address.");
  return `http://127.0.0.1:${address.port}`;
}

export function closeLoopback(server: Server) {
  return new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

export async function startStudio(workspace: string | undefined, port = studioPort): ReturnType<typeof listenLocalApi> {
  await access(new URL("index.html", studio)).catch(() => {
    throw Object.assign(new Error("Studio assets are missing. Reinstall the tarball, or run pnpm build in a source checkout."), { code: "STUDIO_ASSETS_MISSING" });
  });
  return listenLocalApi({ workspace, port, studioDirectory: fileURLToPath(studio) });
}

export async function withShutdown(work: (signal: AbortSignal) => Promise<void>, closeOnInputEnd = false) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  if (closeOnInputEnd) {
    process.stdin.once("end", stop);
    process.stdin.resume();
  }
  try {
    await work(controller.signal);
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    if (closeOnInputEnd) {
      process.stdin.off("end", stop);
      process.stdin.pause();
    }
  }
  return 0;
}

export async function waitForShutdown(signal: AbortSignal) {
  if (!signal.aborted) {
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
  }
}

export async function checkPort(port: number) {
  const probe = createServer();
  await listenLoopback(probe, port);
  await closeLoopback(probe);
}

export function startupError(error: unknown, portFlag = "--port") {
  switch (errorCode(error)) {
    case "STUDIO_ASSETS_MISSING": return error as Error;
    case "EADDRINUSE": return new Error(`The loopback port is already in use. Choose another port with ${portFlag} or use 0 to select a free port.`);
    case "EACCES":
    case "EPERM":
    case "EROFS": return new Error("Permission denied while opening the workspace or listener. Choose a writable workspace and an unprivileged port.");
    case "ENOTDIR":
    case "EEXIST": return new Error("A workspace directory is blocked by an existing file. Choose a different --workspace directory.");
    default: {
      // Name the error code, never the raw message, which can carry local paths.
      const code = errorCode(error);
      return new Error(`Studio could not start${code && /^[A-Z_]{2,32}$/.test(code) ? ` (${code})` : ""}. Run agentpath doctor to check the installation and workspace.`);
    }
  }
}
