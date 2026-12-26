import { createSocket } from "node:dgram";
import { existsSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { firefox } from "playwright";
import type { LaunchOptions } from "playwright";
import { EgressSinkhole, NavigationGuard } from "../../packages/core/dist/browser.js";
import { firefoxEgressPrefs } from "../../packages/core/dist/index.js";

// Firefox egress, measured before any Firefox run exists. Runs are Chromium-only (their observation and artifacts
// use Chromium's DevTools protocol), so this checks only the launch and context layers a later engine option must use:
// the sinkhole proxy with firefoxEgressPrefs, plus the context route guard, without Chromium's redirect guard.
// Every test counts requests that reach an outside server, and every pass has a control that shows the same page leaks
// without the boundary, so a pass is not vacuous.
const installed = existsSync(firefox.executablePath());
if (!installed) console.warn("engine-egress: Playwright Firefox is not installed; these tests are skipped and show nothing.");

const hits: string[] = [];
const outside = createServer((request, response) => {
  hits.push(request.url ?? "");
  response.setHeader("content-type", "text/html; charset=utf-8");
  response.end("<h1>Outside</h1>");
});
let outsideOrigin = "";
let port = 0;

const redirectTo = (target: string) => `/redirect?to=${encodeURIComponent(target)}`;
const pages: Record<string, (out: string, cross: string) => string> = {
  "redirect-navigation": (out) => `<script>location.href = ${JSON.stringify(redirectTo(`${out}/redirect-navigation`))}</script>`,
  "popup-redirect": (out) => `<script>window.open(${JSON.stringify(redirectTo(`${out}/popup-redirect`))})</script>`,
  "popup-two-hops": (out) => `<script>window.open(${JSON.stringify(redirectTo(redirectTo(`${out}/popup-two-hops`)))})</script>`,
  // localhost is a different site from 127.0.0.1, so the frame's redirect runs on the second allowed host.
  "cross-site-frame-redirect": (out, cross) => `<iframe title="Frame" src="${cross}${redirectTo(`${out}/cross-site-frame-redirect`)}"></iframe>`,
  "fetch-redirect": (out) => `<script>fetch(${JSON.stringify(redirectTo(`${out}/fetch-redirect`))}).catch(() => {})</script>`,
  "image-redirect": (out) => `<img alt="" src="${redirectTo(`${out}/image-redirect`)}">`,
  "frame-direct": (out) => `<iframe title="Direct" src="${out}/frame-direct"></iframe>`,
  "dedicated-worker": () => `<script>new Worker("/worker.js")</script>`,
  "meta-refresh": (out) => `<meta http-equiv="refresh" content="0;url=${out}/meta-refresh">`,
  "subresources": (out) => `<script>
    fetch("${out}/fetch", { mode: "no-cors" }).catch(() => {});
    navigator.sendBeacon("${out}/beacon", "data");
    new Image().src = "${out}/image";
    try { new WebSocket("${out.replace("http", "ws")}/socket"); } catch {}
  </script><link rel="stylesheet" href="${out}/style.css"><script src="${out}/script.js"></script>`,
};
const redirecting = Object.keys(pages).filter((path) => path.includes("redirect") || path.includes("hops"));

const served: string[] = [];
const site = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://fixture.test");
  served.push(`${request.headers.host} ${url.pathname}`);
  if (url.pathname === "/redirect") return response.writeHead(302, { location: url.searchParams.get("to") ?? "/" }).end();
  if (url.pathname === "/worker.js") {
    response.setHeader("content-type", "text/javascript");
    return response.end(`fetch(${JSON.stringify(`${outsideOrigin}/worker`)}).catch(() => {});`);
  }
  response.setHeader("content-type", "text/html; charset=utf-8");
  const page = pages[url.pathname.slice(1)];
  response.end(`<!doctype html><title>Egress</title><h1>Ready</h1>${page?.(outsideOrigin, `http://localhost:${port}`) ?? ""}`);
});

beforeAll(async () => {
  outside.listen(0, "127.0.0.1");
  site.listen(0, "127.0.0.1");
  await Promise.all([once(outside, "listening"), once(site, "listening")]);
  outsideOrigin = `http://127.0.0.1:${(outside.address() as AddressInfo).port}`;
  port = (site.address() as AddressInfo).port;
});

afterAll(async () => {
  for (const server of [outside, site]) server.closeAllConnections();
  await Promise.all([outside, site].map((server) => new Promise<void>((done) => server.close(() => done()))));
});

beforeEach(() => { hits.length = 0; served.length = 0; });

const allowed = () => [`127.0.0.1:${port}`, `localhost:${port}`];

/** Opens `paths` in one Firefox, each in a fresh context with the route guard, and returns the outside hits per path. */
async function visit(paths: string[], launch: (sinkhole: EgressSinkhole) => Promise<LaunchOptions>, routeGuard = true) {
  const sinkhole = new EgressSinkhole();
  const browser = await firefox.launch(await launch(sinkhole));
  const result: Record<string, string[]> = {};
  try {
    for (const path of paths) {
      hits.length = 0;
      const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false });
      if (routeGuard) await new NavigationGuard(allowed()).install(context);
      const page = await context.newPage();
      await page.goto(`http://127.0.0.1:${port}/${path}`, { timeout: 5_000 }).catch(() => {});
      // Give popups, frames, workers and redirects time to issue their requests.
      await page.waitForTimeout(800);
      await context.close();
      result[path] = [...hits];
    }
  } finally {
    await browser.close();
    await sinkhole.close();
  }
  return result;
}

const guarded = async (sinkhole: EgressSinkhole, hosts = allowed()): Promise<LaunchOptions> =>
  ({ headless: true, proxy: { server: await sinkhole.start() }, firefoxUserPrefs: firefoxEgressPrefs(hosts) });

describe.skipIf(!installed)("Firefox egress boundary (launch and context layers)", () => {
  it("keeps every adversarial request pattern from reaching a host outside the allowlist", async () => {
    const result = await visit(Object.keys(pages), (sinkhole) => guarded(sinkhole));
    expect(result).toEqual(Object.fromEntries(Object.keys(pages).map((path) => [path, []])));
    // Each attempt really happened on an allowed host.
    for (const path of Object.keys(pages)) expect(served).toContain(`127.0.0.1:${port} /${path}`);
    expect(served).toContain(`127.0.0.1:${port} /redirect`);
    expect(served).toContain(`localhost:${port} /redirect`);
    expect(served).toContain(`127.0.0.1:${port} /worker.js`);
  }, 120_000);

  it("holds with the sinkhole alone, since Firefox has no redirect guard to back it up", async () => {
    const result = await visit(Object.keys(pages), (sinkhole) => guarded(sinkhole), false);
    expect(result).toEqual(Object.fromEntries(Object.keys(pages).map((path) => [path, []])));
    for (const path of Object.keys(pages)) expect(served).toContain(`127.0.0.1:${port} /${path}`);
  }, 120_000);

  it("reaches the outside server on every pattern in a bare Firefox, so each pass above can fail", async () => {
    const result = await visit(Object.keys(pages), async () => ({ headless: true }), false);
    for (const path of Object.keys(pages)) expect(result[path], path).not.toEqual([]);
  }, 120_000);

  it("leaks the redirect patterns without the sinkhole, so the route guard alone is not a boundary", async () => {
    const result = await visit(redirecting, async () => ({ headless: true }));
    for (const path of redirecting) expect(result[path], path).not.toEqual([]);
  }, 120_000);

  it("leaks other loopback ports when Firefox is allowed to bypass the proxy for localhost", async () => {
    const result = await visit(["redirect-navigation"], async (sinkhole) => ({
      headless: true, proxy: { server: await sinkhole.start() },
      firefoxUserPrefs: { ...firefoxEgressPrefs(allowed()), "network.proxy.allow_hijacking_localhost": false },
    }));
    expect(result["redirect-navigation"]).not.toEqual([]);
  }, 60_000);

  it("pins a portless allowlist entry to ports 80 and 443 instead of opening every port", async () => {
    expect(firefoxEgressPrefs(["127.0.0.1", "staging.example.test:8443", "*", "a,b"])["network.proxy.no_proxies_on"])
      .toBe("127.0.0.1:80,127.0.0.1:443,staging.example.test:8443");
    // Navigate straight to the outside port: a raw portless entry, as Firefox reads it, opens that port too.
    const direct = async (prefs: Record<string, string | boolean>) => {
      const sinkhole = new EgressSinkhole();
      const browser = await firefox.launch({ headless: true, proxy: { server: await sinkhole.start() }, firefoxUserPrefs: prefs });
      hits.length = 0;
      try {
        await (await browser.newPage()).goto(`${outsideOrigin}/direct`, { timeout: 5_000 }).catch(() => {});
        return [...hits];
      } finally {
        await browser.close();
        await sinkhole.close();
      }
    };
    expect(await direct({ ...firefoxEgressPrefs([]), "network.proxy.no_proxies_on": "127.0.0.1" })).toContain("/direct");
    expect(await direct(firefoxEgressPrefs(["127.0.0.1"]))).toEqual([]);
  }, 60_000);

  it("gathers no WebRTC candidates with the proxy-only preference, and does without it", async () => {
    const candidates = async (proxyOnly: boolean) => {
      const sinkhole = new EgressSinkhole();
      // Firefox leaves loopback out of ICE by default, so the STUN listener on 127.0.0.1 is reachable only with
      // loopback allowed. Both arms allow it, so the only difference is the proxy-only preference.
      const prefs = { ...firefoxEgressPrefs(allowed()), "media.peerconnection.ice.loopback": true, "media.peerconnection.ice.proxy_only": proxyOnly };
      const browser = await firefox.launch({ headless: true, proxy: { server: await sinkhole.start() }, firefoxUserPrefs: prefs });
      try {
        const page = await browser.newPage();
        await page.goto(`http://127.0.0.1:${port}/plain`);
        return await page.evaluate(() => new Promise<string[]>((done) => {
          const found: string[] = [];
          const connection = new RTCPeerConnection({ iceServers: [] });
          connection.createDataChannel("probe");
          connection.onicecandidate = (event) => { if (event.candidate?.candidate) found.push(event.candidate.type ?? "unknown"); };
          void connection.createOffer().then((offer) => connection.setLocalDescription(offer));
          setTimeout(() => { connection.close(); done(found); }, 2_000);
        }));
      } finally {
        await browser.close();
        await sinkhole.close();
      }
    };
    expect(await candidates(false)).not.toEqual([]);
    expect(await candidates(true)).toEqual([]);
  }, 60_000);

  it("sends no WebRTC datagram to a STUN server with the proxy-only preference, and does without it", async () => {
    // Counts UDP datagrams that reach a local STUN listener, not just gathered candidates.
    const datagrams = async (proxyOnly: boolean) => {
      const socket = createSocket("udp4");
      let received = 0;
      socket.on("message", () => { received++; });
      socket.bind(0, "127.0.0.1");
      await once(socket, "listening");
      const stun = `stun:127.0.0.1:${socket.address().port}`;
      const sinkhole = new EgressSinkhole();
      // Firefox leaves loopback out of ICE by default, so the STUN listener on 127.0.0.1 is reachable only with
      // loopback allowed. Both arms allow it, so the only difference is the proxy-only preference.
      const prefs = { ...firefoxEgressPrefs(allowed()), "media.peerconnection.ice.loopback": true, "media.peerconnection.ice.proxy_only": proxyOnly };
      const browser = await firefox.launch({ headless: true, proxy: { server: await sinkhole.start() }, firefoxUserPrefs: prefs });
      try {
        const page = await browser.newPage();
        await page.goto(`http://127.0.0.1:${port}/plain`);
        await page.evaluate((url) => new Promise<void>((done) => {
          const connection = new RTCPeerConnection({ iceServers: [{ urls: url }] });
          connection.createDataChannel("probe");
          void connection.createOffer().then((offer) => connection.setLocalDescription(offer));
          setTimeout(() => { connection.close(); done(); }, 3_000);
        }), stun);
        return received;
      } finally {
        await browser.close();
        await sinkhole.close();
        socket.close();
      }
    };
    expect(await datagrams(false)).toBeGreaterThan(0);
    expect(await datagrams(true)).toBe(0);
  }, 60_000);
});
