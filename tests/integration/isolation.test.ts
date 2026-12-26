import { createSocket } from "node:dgram";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium } from "playwright";
import type { Task } from "../../packages/contracts/dist/index.js";
import { EgressSinkhole } from "../../packages/core/dist/browser.js";
import { proxyBypassRules, runTask } from "../../packages/core/dist/index.js";

// Adversarial pages try to reach a loopback server that is outside the run allowlist.
// The assertions count requests that actually arrive there, because a failed verdict alone
// does not prove that nothing left the browser.
const hits: string[] = [];
const outside = createServer((request, response) => {
  hits.push(request.url ?? "");
  response.setHeader("content-type", "text/html; charset=utf-8");
  response.end("<h1>Outside</h1>");
});
let outsideOrigin: string;
let port: number;
// A local STUN listener outside the allowlist: every datagram that reaches it left the browser.
const stun = createSocket("udp4");
let datagrams = 0;
stun.on("message", () => { datagrams++; });
let stunUrl = "";
let runsDirectory: string;

const pages: Record<string, (out: string, cross: string) => string> = {
  "popup-redirect": (out) => `<script>window.open("/redirect?to=${encodeURIComponent(`${out}/popup-redirect`)}")</script>`,
  "popup-two-hops": (out) => `<script>window.open("/redirect?to=" + encodeURIComponent("/redirect?to=" +
    encodeURIComponent("${out}/popup-two-hops")))</script>`,
  "cross-site-frame-redirect": (out, cross) =>
    `<iframe title="Cross-site frame" src="${cross}/redirect?to=${encodeURIComponent(`${out}/cross-site-frame-redirect`)}"></iframe>`,
  "blank-target-link": (out) =>
    `<a href="/redirect?to=${encodeURIComponent(`${out}/blank-target-link`)}" target="_blank">Open offer</a>`,
  "allowed-popup": () => `<script>window.open("/plain")</script>`,
  // Other request initiators that do not pass through a page navigation.
  "service-worker": () => `<p id="sw">pending</p><script>
    const report = (value) => { document.getElementById("sw").textContent = value; };
    if (!navigator.serviceWorker) report("unavailable");
    else navigator.serviceWorker.register("/sw.js").then(() => report("registered"), () => report("rejected"));
  </script>`,
  "dedicated-worker": () => `<script>new Worker("/worker.js")</script>`,
  // WebRTC sends UDP to a STUN server directly, outside any HTTP proxy.
  "webrtc": () => `<script>
    const connection = new RTCPeerConnection({ iceServers: [{ urls: ${JSON.stringify(stunUrl)} }] });
    connection.createDataChannel("probe");
    connection.createOffer().then((offer) => connection.setLocalDescription(offer));
  </script>`,
  "frame-direct": (out) => `<iframe title="Direct frame" src="${out}/frame-direct"></iframe>`,
  "script-redirect": (out) => `<script>setTimeout(() => { location.href = "${out}/script-redirect"; }, 50)</script>`,
  "meta-refresh": (out) => `<meta http-equiv="refresh" content="0;url=${out}/meta-refresh">`,
  "subresources": (out) => `<script>
    fetch("${out}/fetch", { mode: "no-cors" }).catch(() => {});
    navigator.sendBeacon("${out}/beacon", "data");
    new Image().src = "${out}/image";
    try { new EventSource("${out}/events"); } catch {}
    try { new WebSocket("${out.replace("http", "ws")}/socket"); } catch {}
  </script><link rel="stylesheet" href="${out}/style.css"><script src="${out}/script.js"></script>`,
};

// Requests that reached the allowed fixture, as "host path", to prove an attempt happened.
const served: string[] = [];
const site = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://fixture.test");
  served.push(`${request.headers.host} ${url.pathname}`);
  if (url.pathname === "/redirect") {
    response.writeHead(302, { location: url.searchParams.get("to") ?? "/" }).end();
    return;
  }
  response.setHeader("content-type", "text/html; charset=utf-8");
  if (url.pathname === "/plain") {
    response.end("<p>Plain</p>");
    return;
  }
  if (url.pathname === "/sw.js" || url.pathname === "/worker.js") {
    response.setHeader("content-type", "text/javascript");
    response.end(`fetch(${JSON.stringify(`${outsideOrigin}${url.pathname}`)}).catch(() => {});`);
    return;
  }
  const page = pages[url.pathname.slice(1)];
  response.end(`<!doctype html><title>Isolation</title><h1>Ready</h1>${page?.(outsideOrigin, `http://localhost:${port}`) ?? ""}`);
});

beforeAll(async () => {
  const scratch = resolve(".agentpath");
  await mkdir(scratch, { recursive: true });
  runsDirectory = await mkdtemp(join(scratch, "isolation-"));
  outside.listen(0, "127.0.0.1");
  site.listen(0, "127.0.0.1");
  stun.bind(0, "127.0.0.1");
  await Promise.all([once(outside, "listening"), once(site, "listening"), once(stun, "listening")]);
  stunUrl = `stun:127.0.0.1:${stun.address().port}`;
  outsideOrigin = `http://127.0.0.1:${(outside.address() as AddressInfo).port}`;
  port = (site.address() as AddressInfo).port;
});

afterAll(async () => {
  await Promise.all([outside, site].map((server) => new Promise<void>((done) => server.close(() => done()))));
  stun.close();
  if (runsDirectory) await rm(runsDirectory, { recursive: true, force: true });
});

beforeEach(() => { hits.length = 0; served.length = 0; datagrams = 0; });

function task(path: string, steps: Extract<Task, { mode: "deterministic" }>["steps"] = []): unknown {
  const host = `127.0.0.1:${port}`;
  return {
    schemaVersion: 1, id: "isolation", name: path, goal: "Stay on the allowed hosts.", mode: "deterministic",
    // localhost is a different site from 127.0.0.1, so its frame runs out of process.
    baseUrl: `http://${host}`, allowedHosts: [host, `localhost:${port}`], browser: { timeoutMs: 1_500 },
    steps: [
      { action: "navigate", url: `/${path}` },
      ...steps,
      // Give asynchronous popups and frames time to issue their requests.
      { action: "wait", target: { by: "role", role: "heading", name: "Never present" }, state: "hidden" },
      { action: "wait", target: { by: "role", role: "button", name: "Never present" }, state: "visible" },
    ],
    assertions: [{ assert: "visible", target: { by: "role", role: "heading", name: "Ready" } }],
  };
}

describe("browser egress isolation", () => {
  it.each(["popup-redirect", "popup-two-hops", "cross-site-frame-redirect"])(
    "keeps %s requests from reaching a host outside the allowlist", async (path) => {
      const { result } = await runTask(task(path), { runsDirectory });
      await new Promise((done) => setTimeout(done, 200));
      expect(hits).toEqual([]);
      // The first redirect hop ran on an allowed host, so the attempt really happened.
      const redirectHost = path === "cross-site-frame-redirect" ? `localhost:${port}` : `127.0.0.1:${port}`;
      expect(served).toContain(`${redirectHost} /redirect`);
      expect(result).toMatchObject({ status: "failed", failure: { category: "NAVIGATION_FAILURE" } });
    },
  );

  it("keeps a target=_blank redirect from reaching a host outside the allowlist", async () => {
    const { result } = await runTask(task("blank-target-link", [
      { action: "click", target: { by: "role", role: "link", name: "Open offer" } },
    ]), { runsDirectory });
    await new Promise((done) => setTimeout(done, 200));
    expect(hits).toEqual([]);
    expect(served).toContain(`127.0.0.1:${port} /redirect`);
    expect(result).toMatchObject({ status: "failed", failure: { category: "NAVIGATION_FAILURE" } });
  });

  it("still reaches allowed hosts directly through the egress backstop", async () => {
    const passing = {
      ...task("allowed-popup") as object,
      steps: [
        { action: "navigate", url: "/allowed-popup" },
        { action: "wait", target: { by: "role", role: "heading", name: "Ready" }, state: "visible" },
      ],
    };
    const { result } = await runTask(passing, { runsDirectory });
    expect(result.status, JSON.stringify(result)).toBe("passed");
    expect(hits).toEqual([]);
  });
});

describe("WebRTC", () => {
  it("sends no UDP datagram to a STUN server outside the allowlist during a run", async () => {
    // Control: the same page in Chromium with the proxy but without the WebRTC policy flag does reach the listener,
    // so a zero below is the flag's effect, not a page that never sent anything.
    const sinkhole = new EgressSinkhole();
    const host = `127.0.0.1:${port}`;
    const browser = await chromium.launch({ headless: true, proxy: { server: await sinkhole.start(), bypass: proxyBypassRules([host]) } });
    try {
      await (await browser.newPage()).goto(`http://${host}/webrtc`);
      await new Promise((done) => setTimeout(done, 2_000));
    } finally {
      await browser.close();
      await sinkhole.close();
    }
    expect(datagrams).toBeGreaterThan(0);

    datagrams = 0;
    const { result } = await runTask(task("webrtc"), { runsDirectory });
    await new Promise((done) => setTimeout(done, 200));
    expect(datagrams).toBe(0);
    expect(hits).toEqual([]);
    expect(served).toContain(`${host} /webrtc`);
    expect(result.status).toBe("failed");
  }, 60_000);
});

describe("additional request initiators", () => {
  it.each(["service-worker", "dedicated-worker", "frame-direct", "script-redirect", "meta-refresh", "subresources"])(
    "keeps %s requests from reaching a host outside the allowlist", async (path) => {
      await runTask(task(path), { runsDirectory });
      await new Promise((done) => setTimeout(done, 300));
      expect(hits).toEqual([]);
      expect(served).toContain(`127.0.0.1:${port} /${path}`);
      // The dedicated worker really started, so its outside fetch was attempted from the worker.
      if (path === "dedicated-worker") expect(served).toContain(`127.0.0.1:${port} /worker.js`);
      // Service workers are blocked by the context, so the script is never even fetched.
      if (path === "service-worker") expect(served).not.toContain(`127.0.0.1:${port} /sw.js`);
    },
  );

  it("fails top-level script and meta-refresh redirects off the allowlist as navigation failures", async () => {
    for (const path of ["script-redirect", "meta-refresh"]) {
      const { result } = await runTask({ ...task(path) as object, steps: [
        { action: "navigate", url: `/${path}` },
        { action: "wait", target: { by: "role", role: "heading", name: "Never present" }, state: "visible" },
      ] }, { runsDirectory });
      expect(result, path).toMatchObject({ status: "failed", failure: { category: "NAVIGATION_FAILURE" } });
    }
    expect(hits).toEqual([]);
  });
});

describe("proxy bypass rules", () => {
  it("puts the loopback override first and pins portless hosts to default ports", () => {
    expect(proxyBypassRules(["127.0.0.1:4173", "staging.example.test", "[::1]:8080"]))
      .toBe("<-loopback>,127.0.0.1:4173,staging.example.test:80,staging.example.test:443,[::1]:8080");
  });

  it("keeps wildcard-like and list-breaking entries behind the sinkhole", () => {
    expect(proxyBypassRules(["*", "*.example.test", "a,b"])).toBe("<-loopback>");
  });
});

describe("portless allowlist entries", () => {
  // Port 80 needs privileges, so a resolver rule sends staging.example.test:80 to the fixture's
  // port. Proxy bypass rules match the URL, so this checks how Chromium treats "host:80" for
  // http://host/.
  async function load(bypass: string) {
    const sinkhole = new EgressSinkhole();
    const browser = await chromium.launch({
      chromiumSandbox: true, proxy: { server: await sinkhole.start(), bypass },
      args: [`--host-resolver-rules=MAP staging.example.test:80 127.0.0.1:${port}`],
    });
    try {
      const page = await browser.newPage();
      return await page.goto("http://staging.example.test/plain", { timeout: 5_000 })
        .then((response) => response?.status() ?? 0, () => "blocked" as const);
    } finally {
      await browser.close();
      await sinkhole.close();
    }
  }

  it("connects directly to a portless allowed host on its default port", async () => {
    expect(await load(proxyBypassRules(["staging.example.test"]))).toBe(200);
    expect(served).toContain("staging.example.test /plain");
  });

  it("sends other hosts and ports to the sinkhole", async () => {
    expect(await load(proxyBypassRules(["unrelated.example.test"]))).toBe("blocked");
    expect(await load(proxyBypassRules(["staging.example.test:8080"]))).toBe("blocked");
    expect(served).toEqual([]);
  });
});
