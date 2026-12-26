// Captures Studio screenshots from a running AgentPath demo for design review.
// Usage: node scripts/capture-studio.mjs <studio-url> <demo-log-or-urls.json> <output-directory>
// The demo log is the stdout of `agentpath demo`; run IDs are read from its printed links.
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";

const [studio, log, output] = process.argv.slice(2);
if (!studio || !log || !output) throw new Error("Usage: capture-studio.mjs <studio-url> <demo-log> <output-dir>");
const text = await readFile(log, "utf8");
// Links keep their route but point at the Studio being captured, which may differ from the one that recorded the demo.
const link = (label) => { const found = text.match(new RegExp(`${label}: (\\S+)`))?.[1]; return found && studio + found.slice(new URL(found).origin.length); };
// A fixtures.json from tests/support/studio-fixtures.ts names run IDs for the less common run states.
const fixtures = log.endsWith(".json") ? JSON.parse(text) : undefined;
const runRoute = (id) => id && `${studio}/#/runs/${id}`;
const routes = fixtures ? {
  "fixture-overview": `${studio}/#/overview`,
  "fixture-runs": `${studio}/#/runs`,
  "run-ambiguous": runRoute(fixtures.ambiguous),
  "run-policy-enforced": runRoute(fixtures.policyEnforced),
  "run-policy-audit": runRoute(fixtures.policyAudit),
  "run-cancelled": runRoute(fixtures.cancelled),
  "run-autonomous-passed": runRoute(fixtures.autonomousPassed),
  "run-autonomous-reference": runRoute(fixtures.autonomousReference),
  "run-autonomous-unavailable": runRoute(fixtures.autonomousUnavailable),
  "run-missing-artifact": runRoute(fixtures.missingArtifact),
  "run-stale": runRoute(fixtures.stale),
  "run-unreadable": runRoute(fixtures.unreadable),
  "compare-policy": `${studio}/#/compare?baseline=${fixtures.passingCart}&candidate=${fixtures.policyEnforced}&mode=scenario-variants`,
  "task-editor-autonomous": `${studio}/#/tasks/newsletter-agent`,
} : {
  overview: `${studio}/#/overview`,
  tasks: `${studio}/#/tasks`,
  "task-editor": `${studio}/#/tasks/demo-broken`,
  "new-task": `${studio}/#/tasks?create`,
  runs: `${studio}/#/runs`,
  "run-failed": link("Missing-label evidence"),
  "run-passed": link("Passing cart"),
  "compare-variants": link("Compare cart variants"),
  "compare-recovery": link("Compare workshop recovery"),
};
const widths = { desktop: [1440, 900], laptop: [1280, 800], tablet: [768, 1024], mobile: [390, 844] };
const only = process.env.CAPTURE_ONLY?.split(",");
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ chromiumSandbox: true });
const report = [];
try {
  for (const [size, [width, height]] of Object.entries(widths)) {
    if (only && !only.includes(size)) continue;
    const page = await browser.newPage({ viewport: { width, height }, colorScheme: "dark" });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
    for (const [name, url] of Object.entries(routes)) {
      if (!url) continue;
      await page.goto("about:blank");
      await page.goto(url);
      await page.waitForLoadState("networkidle");
      if (name.startsWith("compare")) {
        const button = page.getByRole("button", { name: "Compare runs" });
        if (await button.isEnabled().catch(() => false)) {
          await button.click();
          await page.waitForLoadState("networkidle");
        }
      }
      await page.waitForTimeout(400);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      await page.screenshot({ path: join(output, `${name}-${size}.png`), fullPage: true });
      report.push({ name, size, overflow });
    }
    if (errors.length) report.push({ size, errors });
    await page.close();
  }
} finally {
  await browser.close();
}
console.log(JSON.stringify(report, null, 1));
