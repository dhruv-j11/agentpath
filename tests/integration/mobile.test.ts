import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Task } from "../../packages/contracts/dist/index.js";
import { taskSchema } from "../../packages/contracts/dist/index.js";
import { inspectPage, runTask } from "../../packages/core/dist/index.js";
import { fingerprintTask } from "../../packages/core/dist/task-fingerprint.js";
import { createRealWorldSite } from "../../apps/demo-site/dist/real-world-site.js";

// Phone emulation (`browser.mobile`) in real Chromium, on a header that collapses behind a Menu button below 700 px.
const outsideHits: string[] = [];
const outside = createServer((request, response) => { outsideHits.push(request.url ?? ""); response.end(); });
let site: Server;
let host = "";
let runsDirectory = "";

async function listen(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  const outsideOrigin = `http://${await listen(outside)}`;
  site = createRealWorldSite(() => outsideOrigin);
  host = await listen(site);
  runsDirectory = await mkdtemp(join(tmpdir(), "agentpath-mobile-"));
});

afterAll(async () => {
  await Promise.all([site, outside].map((server) => new Promise<void>((done) => server.close(() => done()))));
  await rm(runsDirectory, { recursive: true, force: true });
});

const settings = { action: "click", target: { by: "role", role: "link", name: "Settings" } };
const menu = { action: "click", target: { by: "role", role: "button", name: "Menu" } };

function task(browser: Record<string, unknown>, steps: unknown[], input: "Touch input" | "Mouse input"): Task {
  return taskSchema.parse({
    schemaVersion: 1, id: "responsive-settings", name: "Open settings", mode: "deterministic", goal: "Open the settings page.",
    baseUrl: `http://${host}`, allowedHosts: [host], browser: { timeoutMs: 1_200, ...browser },
    steps: [{ action: "navigate", url: "/responsive" }, ...steps],
    assertions: [
      { assert: "visible", target: { by: "role", role: "heading", name: "Settings" } },
      { assert: "text", target: { by: "role", role: "status" }, contains: input },
    ],
  });
}

describe("phone emulation", () => {
  it("leaves tasks without the setting unchanged, fingerprint included", () => {
    const plain = task({ viewport: { width: 390, height: 844 } }, [settings], "Mouse input");
    expect("mobile" in plain.browser).toBe(false);
    expect(fingerprintTask(task({ mobile: true }, [settings], "Touch input")).definitionFingerprint)
      .not.toBe(fingerprintTask(task({}, [settings], "Touch input")).definitionFingerprint);
  });

  it("runs the desktop layout with a mouse by default", async () => {
    const { result } = await runTask(task({}, [settings], "Mouse input"), { runsDirectory });
    expect(result.status, JSON.stringify(result)).toBe("passed");
  });

  it("emulates touch and a phone layout, where the link is behind the menu", async () => {
    const phone = { viewport: { width: 390, height: 844 }, mobile: true };
    const direct = await runTask(task(phone, [settings], "Touch input"), { runsDirectory });
    expect(direct.result.status).toBe("failed");
    if (direct.result.status !== "failed") throw new Error("unreachable");
    expect(direct.result.failure.category).toBe("TARGET_NOT_FOUND");

    const viaMenu = await runTask(task(phone, [menu, settings], "Touch input"), { runsDirectory });
    expect(viaMenu.result.status, JSON.stringify(viaMenu.result)).toBe("passed");
    const environment = JSON.parse(await readFile(join(viaMenu.directory, "environment.json"), "utf8"));
    expect(environment.browser).toMatchObject({ mobile: true, viewport: { width: 390, height: 844 } });
    // The page loads an image from a host outside the allowlist; emulation must not widen egress.
    expect(outsideHits).toEqual([]);
  });

  it("does not report touch for a narrow viewport without emulation", async () => {
    const { result } = await runTask(task({ viewport: { width: 390, height: 844 } }, [menu, settings], "Mouse input"), { runsDirectory });
    expect(result.status, JSON.stringify(result)).toBe("passed");
  });

  it("inspects as a phone when asked, so an agent can find the menu", async () => {
    const request = { url: `http://${host}/responsive`, allowedHosts: [host] };
    const names = async (mobile: boolean) => (await inspectPage(request, { mobile })).targets.map((target: { name?: string }) => target.name);
    expect(await names(false)).not.toContain("Menu");
    expect(await names(true)).toContain("Menu");
    expect(outsideHits).toEqual([]);
  });
});
