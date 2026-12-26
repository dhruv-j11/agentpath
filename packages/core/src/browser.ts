import { once } from "node:events";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { allowedUrl, httpUrl } from "@agentpath/contracts";
import type { DeterministicTask, Observation } from "@agentpath/contracts";
import { chromium } from "playwright";
import type { BrowserContext, BrowserServer, Page, Request } from "playwright";

const TRACKED_BLOCKED_HOSTS = 200;

export class NavigationGuard {
  #violation?: Observation;
  readonly #blocked = new Map<string, number>();
  #untracked = false;

  /** `label` turns a blocked host into its recorded form when the request is blocked, such as after privacy rules. */
  constructor(readonly hosts: readonly string[], private readonly label: (host: string) => string = (host) => host) {}

  /** Records a blocked request's host. Recording never changes whether a request is blocked. */
  private count(raw: string): void {
    try {
      const url = httpUrl(raw);
      const host = this.label(url?.host ?? "[non-HTTP destination]");
      if (this.#blocked.has(host) || this.#blocked.size < TRACKED_BLOCKED_HOSTS) this.#blocked.set(host, (this.#blocked.get(host) ?? 0) + 1);
      else this.#untracked = true;
    } catch {
      this.#untracked = true;
    }
  }

  /** Hosts outside the allowlist whose requests the guard blocked, most requested first. */
  blockedHosts(limit: number): { hosts: { host: string; requests: number }[]; truncated: boolean } {
    const hosts = [...this.#blocked].map(([host, requests]) => ({ host, requests }))
      .sort((a, b) => b.requests - a.requests || a.host.localeCompare(b.host));
    return { hosts: hosts.slice(0, limit), truncated: this.#untracked || hosts.length > limit };
  }

  private permits(raw: string): boolean {
    const url = httpUrl(raw);
    return url !== undefined && allowedUrl(url, this.hosts);
  }

  private block(raw: string): void {
    this.#violation ??= { disallowedHost: httpUrl(raw)?.host ?? "[non-HTTP destination]" };
  }

  /** `deliberate` identifies requests a trusted action policy aborted, which are not navigation failures. */
  async install(context: BrowserContext, deliberate: (request: Request) => boolean = () => false): Promise<void> {
    await context.route("**/*", async (route) => {
      try {
        if (this.permits(route.request().url())) await route.continue();
        else {
          this.count(route.request().url());
          await route.abort("blockedbyclient");
        }
      } catch {
        // The page or context can close while a request is being handled.
      }
    });

    await context.routeWebSocket("**/*", (socket) => {
      const url = new URL(socket.url());
      url.protocol = url.protocol === "wss:" ? "https:" : "http:";
      if (this.permits(url.href)) socket.connectToServer();
      else {
        this.count(url.href);
        void socket.close({ code: 1008, reason: "Host is outside the run allowlist" }).catch(() => {});
      }
    });

    // Also observe navigation events on targets outside the primary CDP session.
    context.on("request", (request) => {
      if (request.isNavigationRequest() && !this.permits(request.url())) this.block(request.url());
    });
    context.on("response", (response) => {
      if (response.status() >= 400 && isTopNavigation(response.request())) {
        this.#violation ??= { httpStatus: response.status() };
      }
    });
    context.on("requestfailed", (request) => {
      if (isTopNavigation(request) && request.failure()?.errorText !== "net::ERR_ABORTED" && !deliberate(request)) {
        this.#violation ??= { errorKind: "navigation" };
      }
    });
  }

  async installRedirectGuard(page: Page): Promise<void> {
    const session = await page.context().newCDPSession(page);
    session.on("Fetch.requestPaused", (event) => {
      const status = event.responseStatusCode ?? 0;
      const location = status >= 300 && status < 400
        ? event.responseHeaders?.find(({ name }) => name.toLowerCase() === "location")?.value
        : undefined;
      const target = location ? httpUrl(location, event.request.url) : undefined;
      if (location && (!target || !allowedUrl(target, this.hosts))) {
        if (event.resourceType === "Document") this.block(target?.href ?? location);
        void session.send("Fetch.failRequest", { requestId: event.requestId, errorReason: "BlockedByClient" }).catch(() => {});
      } else {
        void session.send("Fetch.continueRequest", { requestId: event.requestId }).catch(() => {});
      }
    });

    // Playwright's request routes only handle the first hop of HTTP redirects.
    await session.send("Fetch.enable", { patterns: [{ urlPattern: "http*", requestStage: "Response" }] });
  }

  check(page: Page): Observation | undefined {
    if (page.url() !== "about:blank" && !this.permits(page.url())) this.block(page.url());
    return this.#violation;
  }
}

function isTopNavigation(request: Request): boolean {
  if (!request.isNavigationRequest()) return false;
  try {
    return request.frame().parentFrame() === null;
  } catch {
    return false;
  }
}

// Only plain hostnames, IPv4 literals, and bracketed IPv6 literals become proxy bypass rules.
// Anything else (for example a literal "*" or a comma) stays behind the sinkhole and fails closed.
const bypassHost = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])$/;

function bypassEntries(hosts: readonly string[]): string[] {
  return hosts.flatMap((entry) => {
    const url = httpUrl(`http://${entry}`);
    if (!url || url.host !== entry || !bypassHost.test(url.hostname)) return [];
    // A portless allowlist entry means the scheme's default port, not every port.
    return url.port ? [entry] : [`${entry}:80`, `${entry}:443`];
  });
}

export function proxyBypassRules(hosts: readonly string[]): string {
  // Chromium applies the later rule, so "<-loopback>" must precede the allowed loopback hosts.
  return ["<-loopback>", ...bypassEntries(hosts)].join(",");
}

/**
 * Firefox preferences that put the sinkhole in front of everything outside `hosts`. Not used by runs yet: runs are
 * Chromium-only. The egress tests launch Firefox with exactly these, so the tested configuration is the one a later
 * engine option must use.
 * - Firefox never proxies loopback unless `allow_hijacking_localhost` is set, so other local ports would be reachable.
 * - A portless `no_proxies_on` entry opens every port of that host, so portless allowlist entries are pinned to 80 and 443.
 * - `ice.proxy_only` keeps WebRTC from gathering candidates outside the proxy, which accepts none.
 */
export function firefoxEgressPrefs(hosts: readonly string[]): Record<string, string | boolean> {
  return {
    "network.proxy.allow_hijacking_localhost": true,
    "network.proxy.no_proxies_on": bypassEntries(hosts).join(","),
    "media.peerconnection.ice.proxy_only": true,
  };
}

/**
 * A local proxy that accepts and immediately drops every connection. Chromium sends all traffic
 * outside the allowlist to it, which backs up the route and redirect guards for requests they do
 * not see, such as later redirect hops in popups and out-of-process frames.
 */
export class EgressSinkhole {
  readonly #server = createServer((socket) => socket.destroy());

  async start(): Promise<string> {
    this.#server.listen(0, "127.0.0.1");
    await once(this.#server, "listening");
    const address = this.#server.address() as AddressInfo;
    return `http://127.0.0.1:${address.port}`;
  }

  async close(): Promise<void> {
    if (!this.#server.listening) return;
    await new Promise<void>((done) => this.#server.close(() => done()));
  }
}

/**
 * Launches sandboxed headless Chromium whose traffic outside `hosts` goes to the sinkhole. Every AgentPath browser
 * starts here; callers then install a NavigationGuard on the context and its redirect guard on each page.
 */
export async function launchGuardedBrowser(hosts: readonly string[], sinkhole: EgressSinkhole, timeoutMs: () => number): Promise<BrowserServer> {
  const proxy = { server: await sinkhole.start(), bypass: proxyBypassRules(hosts) };
  return chromium.launchServer({
    host: "127.0.0.1", port: 0, headless: true, chromiumSandbox: true,
    timeout: timeoutMs(), proxy,
    // Playwright's own handlers call process.exit after closing the browser, which would discard the final
    // record. When the host already handles a signal (the CLI and Studio abort the run), defer to it.
    handleSIGINT: process.listenerCount("SIGINT") === 0, handleSIGTERM: process.listenerCount("SIGTERM") === 0,
    // Keep WebRTC UDP behind the proxy, which accepts none.
    args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
  });
}

/** An Android Chrome user agent string (fixed; not updated with the bundled Chromium). Pages read it to choose a mobile layout; the engine is still desktop Chromium. */
export const MOBILE_USER_AGENT = "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

export function browserContextOptions(viewport: DeterministicTask["browser"]["viewport"], mobile = false) {
  return {
    viewport,
    serviceWorkers: "block",
    acceptDownloads: false,
    ...(mobile ? { isMobile: true, hasTouch: true, deviceScaleFactor: 3, userAgent: MOBILE_USER_AGENT } : {}),
  } as const;
}
