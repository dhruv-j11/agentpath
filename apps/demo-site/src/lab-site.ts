import { createServer } from "node:http";
import type { Server } from "node:http";

/**
 * The "Northwind" lab app for the Repair-or-Report benchmark.
 *
 * Every page is served under a build prefix: `/b/healthy/<page>` is the working site, and
 * `/b/<fault>/<page>` serves the same page with one injected site defect. A task's base URL selects the
 * build, so a benchmark case pairs a task with the site it runs against. Faults are real browser-visible
 * defects (a detached label, an unwired handler, a wrong computed total, an off-site redirect), never
 * changes that a reasonable team would accept as intended.
 */
export const LAB_FAULTS = [
  "invite-send-disabled",
  "settings-label-detached",
  "settings-save-unwired",
  "billing-total-wrong",
  "billing-offsite-redirect",
  "catalog-add-noop",
  "report-service-error",
  "status-widget-404",
  "project-panel-empty",
  "onboarding-next-noop",
  "notifications-save-error",
  // Confirmation set (added after v1 results; v1 pages are unchanged).
  "profile-save-error",
  "checkout-place-disabled",
  "checkout-shipping-wrong",
  "support-label-detached",
] as const;
export type LabFault = typeof LAB_FAULTS[number];
export type LabBuild = "healthy" | LabFault;

type Origins = { cdn: () => string; elsewhere: () => string };

const style = `<style>
:root{color-scheme:light;--ink:#1d2433;--muted:#5b6475;--line:#d9dee7;--brand:#3f51d6}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--ink);background:#f6f7fb}
header{display:flex;gap:1.5rem;align-items:center;padding:.75rem 1.5rem;background:#fff;border-bottom:1px solid var(--line)}
header strong{font-size:1rem}nav a{margin-right:1rem;color:var(--muted);text-decoration:none}nav a:hover{color:var(--brand)}
main{max-width:46rem;margin:2rem auto;padding:1.5rem;background:#fff;border:1px solid var(--line);border-radius:12px}
h1{margin-top:0;font-size:1.4rem}label{display:block;margin-top:.75rem;font-weight:500}
input,select{font:inherit;padding:.4rem .5rem;border:1px solid var(--line);border-radius:6px;min-width:16rem}
input[type=checkbox],input[type=radio]{min-width:0}
button{font:inherit;margin-top:1rem;padding:.45rem .9rem;border-radius:6px;border:1px solid var(--brand);background:var(--brand);color:#fff;cursor:pointer}
button[disabled]{opacity:.5;cursor:not-allowed}button.secondary{background:#fff;color:var(--brand)}
table{border-collapse:collapse;width:100%;margin-top:1rem}td,th{text-align:left;padding:.5rem;border-bottom:1px solid var(--line)}
td button{margin:0;padding:.2rem .6rem;background:#fff;color:#b3261e;border-color:#e3b9b6}
[role=status]{min-height:1.5rem;color:#1f7a3a}[role=alert]{color:#b3261e}
ul.results{list-style:none;padding:0}ul.results li{display:flex;justify-content:space-between;align-items:center;padding:.5rem 0;border-bottom:1px solid var(--line)}
ul.results button{margin:0}[role=tablist]{display:flex;gap:.25rem;border-bottom:1px solid var(--line)}
[role=tab]{margin:0;background:#fff;color:var(--muted);border:0;border-bottom:2px solid transparent;border-radius:0}
[role=tab][aria-selected=true]{color:var(--brand);border-bottom-color:var(--brand)}
dialog{border:1px solid var(--line);border-radius:12px;padding:1.5rem;min-width:24rem}
</style>`;

function shell(title: string, body: string, script = ""): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · Northwind</title>${style}</head><body>
<header><strong>Northwind</strong><nav aria-label="Primary"><a href="team">Team</a><a href="settings">Settings</a><a href="billing">Billing</a><a href="catalog">Catalog</a><a href="reports">Reports</a><a href="project">Project</a></nav></header>
<main>${body}</main>${script ? `<script>${script}</script>` : ""}</body></html>`;
}

const delay = (ms: number, code: string) => `setTimeout(() => { ${code} }, ${ms});`;

type Page = (build: LabBuild, origins: Origins, query: URLSearchParams) => string;

const pages: Record<string, Page> = {
  team: (build) => shell("Team", `<h1>Team</h1>
<table><caption>Members</caption><thead><tr><th>Name</th><th>Role</th><th>Actions</th></tr></thead><tbody>
<tr><td>Ada Park</td><td>Owner</td><td><button type="button">Remove</button></td></tr>
<tr><td>Lin Okafor</td><td>Editor</td><td><button type="button">Remove</button></td></tr>
<tr><td>Sam Reyes</td><td>Viewer</td><td><button type="button">Remove</button></td></tr></tbody></table>
<button type="button" id="invite">Invite member</button>
<dialog id="dialog" aria-labelledby="dialog-title"><h2 id="dialog-title">Invite a member</h2>
<label for="email">Email address</label><input id="email" type="email" autocomplete="off">
<label for="role">Role</label><select id="role"><option>Viewer</option><option>Editor</option><option>Admin</option></select>
<div><button type="button" id="send" disabled>Send invite</button> <button type="button" class="secondary" id="cancel">Cancel</button></div></dialog>
<p role="status" id="status"></p>`, `
const dialog = document.getElementById("dialog"), email = document.getElementById("email"), send = document.getElementById("send");
document.getElementById("invite").onclick = () => dialog.showModal();
document.getElementById("cancel").onclick = () => dialog.close();
email.oninput = () => { send.disabled = ${build === "invite-send-disabled" ? "true" : "!email.value.includes(\"@\")"}; };
send.onclick = () => { const to = email.value, role = document.getElementById("role").value; dialog.close();
  ${delay(600, "document.getElementById('status').textContent = 'Invitation sent to ' + to + ' as ' + role + '.';")} };`),

  settings: (build) => shell("Settings", `<h1>Workspace settings</h1>
<form aria-label="Workspace settings" onsubmit="return false">
${build === "settings-label-detached" ? `<label>Workspace name</label>` : `<label for="workspace">Workspace name</label>`}<input id="workspace" placeholder="Acme Inc">
<label for="zone">Time zone</label><select id="zone"><option>UTC</option><option>Eastern Time (US)</option><option>Pacific Time (US)</option></select>
<label><input type="checkbox" id="digest"> Weekly email digest</label>
<button type="button" id="save">Save changes</button></form>
<p role="status" id="status"></p>`, build === "settings-save-unwired" ? "" : `
document.getElementById("save").onclick = () => { const name = document.getElementById("workspace").value || "Untitled";
  const zone = document.getElementById("zone").value;
  ${delay(800, "document.getElementById('status').textContent = 'Saved ' + name + ' (' + zone + ').';")} };`),

  billing: (build, origins) => shell("Billing", `<h1>Billing</h1>
<fieldset><legend>Plan</legend><label><input type="radio" name="plan" value="Starter" checked> Starter</label>
<label><input type="radio" name="plan" value="Pro"> Pro</label></fieldset>
<label for="seats">Seats</label><input id="seats" type="number" min="1" max="500" value="3">
<p id="total">Total: $36 / month</p><button type="button" id="update">Update plan</button>`, `
const price = { Starter: 12, Pro: ${build === "billing-total-wrong" ? 10 : 20} };
const current = () => ({ plan: document.querySelector("input[name=plan]:checked").value, seats: Number(document.getElementById("seats").value) || 0 });
const render = () => { const { plan, seats } = current(); document.getElementById("total").textContent = "Total: $" + price[plan] * seats + " / month"; };
document.querySelectorAll("input").forEach((input) => input.addEventListener("input", render));
document.getElementById("update").onclick = () => { const { plan, seats } = current();
  const params = "?plan=" + plan + "&seats=" + seats + "&total=" + price[plan] * seats;
  location.href = ${build === "billing-offsite-redirect" ? `${JSON.stringify(origins.elsewhere() + "/billing/confirmed")} + params` : `"billing-confirmed" + params`}; };`),

  "billing-confirmed": (_build, _origins, query) => {
    const text = (key: string) => (query.get(key) ?? "").replace(/[^A-Za-z0-9 ]/g, "").slice(0, 20);
    return shell("Plan updated", `<h1>Plan updated</h1><p role="status">${text("plan")} plan, ${text("seats")} seats, $${text("total")} / month.</p>`);
  },

  catalog: (build) => shell("Catalog", `<h1>Catalog</h1>
<label for="search">Search products</label><input id="search" type="search"> <button type="button" id="go">Search</button>
<ul class="results" aria-label="Results">
<li data-name="Trail Mug"><span>Trail Mug · $18</span><button type="button" aria-label="Add Trail Mug to cart">Add to cart</button></li>
<li data-name="Summit Bottle"><span>Summit Bottle · $24</span><button type="button" aria-label="Add Summit Bottle to cart">Add to cart</button></li>
<li data-name="Camp Lantern"><span>Camp Lantern · $42</span><button type="button" aria-label="Add Camp Lantern to cart">Add to cart</button></li></ul>
<p role="status" id="status"></p><a href="cart">Cart</a>`, `
document.getElementById("go").onclick = () => { const term = document.getElementById("search").value.toLowerCase();
  ${delay(300, "document.querySelectorAll('ul.results li').forEach((item) => { item.hidden = !item.dataset.name.toLowerCase().includes(term); });")} };
document.querySelectorAll("ul.results button").forEach((button) => { button.onclick = () => {
  ${build === "catalog-add-noop" ? "" : "document.getElementById('status').textContent = 'Added ' + button.closest('li').dataset.name + ' to your cart.';"} }; });`),

  reports: (build) => shell("Reports", `<h1>Reports</h1><button type="button" id="generate">Generate report</button>
<div id="out"></div>`, `
document.getElementById("generate").onclick = () => { const out = document.getElementById("out");
  out.innerHTML = '<p role="status">Generating report…</p>';
  ${build === "report-service-error"
    ? delay(700, "out.innerHTML = '<p role=\"alert\">The report service is unavailable. Try again later.</p>';")
    : delay(1500, "out.innerHTML = '<h2>Report ready</h2><p>Revenue grew 12% this quarter.</p>';")} };`),

  status: (build, origins) => shell("Status", `<h1>System status</h1><section aria-label="Service health" id="health"><p>Loading status…</p></section>`)
    .replace("</body>", `<script src="${origins.cdn()}/${build === "status-widget-404" ? "widgets/v3/health.js" : "widgets/v2/health.js"}"></script></body>`),

  project: (build) => shell("Project", `<h1>Project Atlas</h1>
<div role="tablist" aria-label="Project views"><button type="button" role="tab" id="tab-overview" aria-selected="true" aria-controls="panel-overview">Overview</button>
<button type="button" role="tab" id="tab-activity" aria-selected="false" aria-controls="panel-activity">Activity</button></div>
<section role="tabpanel" id="panel-overview" aria-labelledby="tab-overview"><p>Atlas ships the new onboarding flow.</p></section>
<section role="tabpanel" id="panel-activity" aria-labelledby="tab-activity" hidden></section>`, `
const tabs = [...document.querySelectorAll("[role=tab]")];
tabs.forEach((tab) => tab.onclick = () => { tabs.forEach((other) => { other.setAttribute("aria-selected", String(other === tab));
  document.getElementById(other.getAttribute("aria-controls")).hidden = other !== tab; });
  if (tab.id === "tab-activity") ${delay(200, build === "project-panel-empty" ? "" : "document.getElementById('panel-activity').innerHTML = '<p>3 deploys this week.</p>';")} });`),

  // Held-out pages: authored with the rest of the fixture, but their cases run once, at the end.
  onboarding: (build) => shell("Onboarding", `<h1>Set up your workspace</h1>
<section id="step-1" aria-label="Step 1 of 2"><label for="company">Company name</label><input id="company">
<button type="button" id="next">Next</button></section>
<section id="step-2" aria-label="Step 2 of 2" hidden><label for="size">Team size</label>
<select id="size"><option>1–10</option><option>11–50</option><option>51–200</option></select>
<button type="button" id="finish">Finish setup</button></section><div id="done"></div>`, `
document.getElementById("next").onclick = () => { ${build === "onboarding-next-noop" ? "" : "document.getElementById('step-1').hidden = true; document.getElementById('step-2').hidden = false;"} };
document.getElementById("finish").onclick = () => { document.getElementById("step-2").hidden = true;
  document.getElementById("done").innerHTML = "<h2>You're all set</h2>"; };`),

  notifications: (build) => shell("Notifications", `<h1>Notification preferences</h1>
<fieldset><legend>Email me about</legend><label><input type="checkbox" id="product"> Product updates</label>
<label><input type="checkbox" id="security" checked> Security alerts</label></fieldset>
<button type="button" id="save">Save preferences</button><div id="result"></div>`, `
document.getElementById("save").onclick = () => { const result = document.getElementById("result");
  result.innerHTML = '<p role="status">Saving…</p>';
  ${build === "notifications-save-error"
    ? delay(500, "result.innerHTML = '<p role=\"alert\">Could not save preferences. The server returned an error.</p>';")
    : delay(1200, "result.innerHTML = '<p role=\"status\">Preferences saved.</p>';")} };`),

  // Confirmation-set pages. Every interaction on them follows a fill, so they exercise evidence after input.
  profile: (build) => shell("Profile", `<h1>Your profile</h1>
<form aria-label="Profile" onsubmit="return false">
<label for="fullname">Full name</label><input id="fullname" autocomplete="off">
<label for="email">Email</label><input id="email" type="email" autocomplete="off">
<label for="country">Country</label><select id="country"><option>Canada</option><option>United States</option><option>United Kingdom</option></select>
<button type="button" id="save">Save profile</button></form>
<div id="result"></div>`, `
document.getElementById("save").onclick = () => { const name = document.getElementById("fullname").value; const result = document.getElementById("result");
  ${build === "profile-save-error"
    ? delay(400, "result.innerHTML = '<p role=\"alert\">Could not save your profile. Please try again.</p>';")
    : delay(400, "result.innerHTML = '<p role=\"status\"></p>'; result.firstChild.textContent = 'Profile saved for ' + name + '.';")} };`),

  checkout: (build) => shell("Checkout", `<h1>Checkout</h1>
<label for="address">Address</label><input id="address" autocomplete="off">
<fieldset><legend>Shipping</legend><label><input type="radio" name="ship" value="Standard" checked> Standard</label>
<label><input type="radio" name="ship" value="Express"> Express</label></fieldset>
<button type="button" id="place">Place order</button><p role="status" id="status"></p>`, `
const place = document.getElementById("place");
${build === "checkout-place-disabled" ? "place.disabled = true;" : ""}
place.onclick = () => { const ship = ${build === "checkout-shipping-wrong" ? "\"Standard\"" : "document.querySelector('input[name=ship]:checked').value"};
  ${delay(300, "document.getElementById('status').textContent = 'Order placed with ' + ship + ' shipping.';")} };`),

  support: (build) => shell("Support", `<h1>Contact support</h1>
<label for="subject">Subject</label><input id="subject" autocomplete="off">
<label for="message">Message</label><textarea id="message" rows="3" style="font:inherit;display:block;min-width:16rem"></textarea>
${build === "support-label-detached" ? `<label>Priority</label>` : `<label for="priority">Priority</label>`}<select id="priority"><option>Low</option><option selected>Normal</option><option>Urgent</option></select>
<button type="button" id="send">Send request</button><div id="result"></div>`, `
document.getElementById("send").onclick = () => { const result = document.getElementById("result");
  result.innerHTML = '<p role="status">Sending…</p>';
  ${delay(900, "result.innerHTML = '<p role=\"status\">Request sent. We will reply within one business day.</p>';")} };`),
};

const builds = new Set<string>(["healthy", ...LAB_FAULTS]);

/**
 * The lab app. `/b/<build>/<page>` serves a page; anything else is 404. `aliases` maps opaque build tokens
 * to builds, so a benchmark task's base URL does not reveal whether its build is healthy or which fault it has.
 */
export function createLabSite(origins: Origins, aliases: Record<string, string> = {}): Server {
  return createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://lab.invalid");
    const [, prefix, segment, name, extra] = url.pathname.split("/");
    const build = segment && Object.hasOwn(aliases, segment) ? aliases[segment] : segment;
    response.setHeader("cache-control", "no-store");
    const page = name ? pages[name] : undefined;
    if (prefix !== "b" || !build || !builds.has(build) || !page || extra !== undefined) {
      response.writeHead(404, { "content-type": "text/plain" }).end("Not found");
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(page(build as LabBuild, origins, url.searchParams));
  });
}

/** The CDN and "elsewhere" host for the lab: serves the v2 status widget, 404s everything else. */
export function createLabOutside(onRequest: (path: string) => void = () => undefined): Server {
  return createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://outside.invalid").pathname;
    onRequest(path);
    response.setHeader("cache-control", "no-store");
    if (path === "/widgets/v2/health.js") {
      response.writeHead(200, { "content-type": "text/javascript" });
      response.end("document.getElementById('health').innerHTML = '<p>All systems operational.</p>';");
      return;
    }
    if (path === "/billing/confirmed") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end("<!doctype html><html lang=\"en\"><title>Moved</title><main><h1>This page has moved</h1></main></html>");
      return;
    }
    response.writeHead(404, { "content-type": "text/plain" }).end("Not found");
  });
}
