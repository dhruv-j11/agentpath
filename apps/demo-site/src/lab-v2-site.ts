import { createServer } from "node:http";
import type { Server } from "node:http";

/**
 * Repair-or-Report v2 lab: four large pages modelled on patterns from public practice sites (a long product grid,
 * a paged invoice table, a long settings form and a documentation site with a long side navigation). Each page can be
 * served healthy or with one injected site fault. The v1 lab (`lab-site.ts`) is separate and frozen.
 */
export const LAB_V2_FAULTS = [
  "catalog-button-unnamed", "catalog-duplicate-card", "catalog-cart-500",
  "invoices-duplicate-action", "invoices-page2-500", "invoices-mark-paid-noop",
  "settings-label-detached", "settings-overlay", "settings-status-missing",
  "docs-nav-link-removed", "docs-search-404", "docs-article-500",
] as const;
export type LabV2Fault = typeof LAB_V2_FAULTS[number];
type Build = "healthy" | LabV2Fault;
const builds = new Set<string>(["healthy", ...LAB_V2_FAULTS]);

export interface LabV2Origins { cdn: () => string }

const esc = (value: string) => value.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" })[c]!);

const style = `<style>
:root{color-scheme:light;--ink:#1d2433;--muted:#5b6475;--line:#d9dee7;--brand:#2f6b4f}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--ink);background:#f6f7f4}
header{display:flex;gap:1.5rem;align-items:center;padding:.75rem 1.5rem;background:#fff;border-bottom:1px solid var(--line)}
header nav a{margin-right:1rem;color:var(--muted);text-decoration:none}
main{max-width:72rem;margin:1.5rem auto;padding:1.5rem;background:#fff;border:1px solid var(--line);border-radius:10px}
h1{margin-top:0;font-size:1.4rem}label{display:block;margin-top:.6rem;font-weight:500}
input,select{font:inherit;padding:.35rem .5rem;border:1px solid var(--line);border-radius:6px;min-width:14rem}
button{font:inherit;padding:.35rem .8rem;border-radius:6px;border:1px solid var(--brand);background:var(--brand);color:#fff;cursor:pointer}
button.secondary{background:#fff;color:var(--brand)}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(13rem,1fr));gap:.75rem;margin-top:1rem}
.grid article{border:1px solid var(--line);border-radius:8px;padding:.75rem}.grid h2{font-size:1rem;margin:0}
table{border-collapse:collapse;width:100%;margin-top:1rem}td,th{text-align:left;padding:.35rem .5rem;border-bottom:1px solid var(--line)}
fieldset{border:1px solid var(--line);border-radius:8px;margin:1rem 0;padding:.5rem 1rem 1rem}.hint{color:var(--muted);font-size:.85rem;margin:0}
.docs{display:grid;grid-template-columns:16rem 1fr;gap:1.5rem}.docs nav ul{list-style:none;padding:0;margin:0 0 1rem}
.docs nav h2{font-size:.8rem;text-transform:uppercase;color:var(--muted);margin:.75rem 0 .25rem}
.layer{position:fixed;inset:0;background:rgba(255,255,255,.01)}
[role=status]{min-height:1.5rem;color:#1f7a3a}[role=alert]{color:#b3261e}
</style>`;

function shell(title: string, body: string, script = "", head = ""): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · Fieldline</title>${style}${head}</head><body>
<header><strong>Fieldline</strong><nav aria-label="Primary"><a href="catalog">Shop</a><a href="invoices">Invoices</a><a href="settings">Settings</a><a href="docs">Docs</a></nav></header>
<main>${body}</main>${script ? `<script>${script}</script>` : ""}</body></html>`;
}

// ---- Catalog: 120 product cards whose buttons are named per product -----------------------------------------
const adjectives = ["Granite", "Harbor", "Cedar", "Summit", "Meadow", "Copper", "Willow", "Canyon", "Aspen", "Fjord", "Prairie", "Juniper"];
const nouns = ["Kettle", "Mug", "Lantern", "Blanket", "Thermos", "Skillet", "Backpack", "Journal", "Candle", "Planter"];
const products = adjectives.flatMap((adjective, a) => nouns.map((noun, n) => ({
  name: `${adjective} ${noun}`, cents: 900 + ((a * 37 + n * 53) % 90) * 50,
})));

function card(product: { name: string; cents: number }, index: number, build: Build): string {
  const id = `p${index}`;
  const unnamed = build === "catalog-button-unnamed" && product.name === "Granite Kettle";
  const add = unnamed
    ? `<button data-add="${esc(product.name)}"><svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M7 1v12M1 7h12" stroke="currentColor" stroke-width="2"/></svg></button>`
    : `<button aria-label="Add ${esc(product.name)} to cart" data-add="${esc(product.name)}">Add to cart</button>`;
  return `<article aria-labelledby="${id}" data-cents="${product.cents}"><h2 id="${id}">${esc(product.name)}</h2>
<p>$${(product.cents / 100).toFixed(2)}</p>${add} <button class="secondary" aria-label="Save ${esc(product.name)}">Save</button></article>`;
}

function catalog(build: Build): string {
  const list = [...products];
  if (build === "catalog-duplicate-card") list.splice(40, 0, products[0]!);
  const cards = list.map((product, index) => card(product, index, build)).join("\n");
  return shell("Shop", `<h1>Shop</h1><p>${products.length} products for the outdoors and the kitchen.</p>
<label for="sort">Sort by</label><select id="sort"><option>Featured</option><option>Price: low to high</option><option>Price: high to low</option><option>Name</option></select>
<p role="status" id="cart-status"></p><div role="alert" id="cart-error"></div>
<div class="grid" id="grid">${cards}</div>`, `
const grid=document.getElementById("grid");
document.getElementById("sort").addEventListener("change",(event)=>{
  const items=[...grid.children];const v=event.target.value;
  const by=v==="Price: low to high"?(a,b)=>a.dataset.cents-b.dataset.cents:v==="Price: high to low"?(a,b)=>b.dataset.cents-a.dataset.cents:v==="Name"?(a,b)=>a.textContent.localeCompare(b.textContent):null;
  if(by)items.sort(by).forEach((item)=>grid.append(item));
});
grid.addEventListener("click",async(event)=>{
  const button=event.target.closest("[data-add]");if(!button)return;
  const name=button.dataset.add;
  const response=await fetch("api/cart",{method:"POST",body:name});
  if(response.ok)document.getElementById("cart-status").textContent="Added "+name+" to your cart.";
  else document.getElementById("cart-error").textContent="Could not add "+name+" to your cart.";
});`);
}

// ---- Invoices: 300 invoices, 60 per page; page 2 and filters load from JSON ---------------------------------
const customers = ["Acme Robotics", "Blue Harbor", "Cobalt Labs", "Delta Freight", "Evergreen Co", "Foxglove Studio", "Granite Works", "Helios Energy"];
const STATUSES = ["Paid", "Overdue", "Open"] as const;
const invoices = Array.from({ length: 300 }, (_, i) => ({
  number: `INV-${1000 + i}`, customer: customers[i % customers.length]!, cents: 12_000 + ((i * 7919) % 480) * 100, status: STATUSES[i % 3]!,
}));
const PAGE = 60;

function invoicePage(status: string, page: number, build: Build) {
  const all = status === "All" ? invoices : invoices.filter((invoice) => invoice.status === status);
  const rows = all.slice((page - 1) * PAGE, page * PAGE).map((invoice) => ({
    ...invoice, action: invoice.status === "Paid" ? undefined
      : build === "invoices-duplicate-action" && invoice.number === "INV-1184" ? "Mark INV-1187 as paid" : `Mark ${invoice.number} as paid`,
  }));
  return { rows, page, pages: Math.ceil(all.length / PAGE) };
}

function invoiceRow(row: ReturnType<typeof invoicePage>["rows"][number]): string {
  return `<tr><td>${row.number}</td><td>${esc(row.customer)}</td><td>$${(row.cents / 100).toFixed(2)}</td><td>${row.status}</td><td>${row.action ? `<button data-mark="${row.number}">${row.action}</button> ` : ""}<button class="secondary">Download ${row.number}</button></td></tr>`;
}

function invoicesPage(build: Build): string {
  const first = invoicePage("All", 1, build);
  return shell("Invoices", `<h1>Invoices</h1><p>${invoices.length} invoices this year.</p>
<label for="status-filter">Status</label><select id="status-filter"><option>All</option><option>Open</option><option>Overdue</option><option>Paid</option></select>
<p role="status" id="invoice-status"></p><div role="alert" id="invoice-error"></div>
<table><caption>Invoices</caption><thead><tr><th>Number</th><th>Customer</th><th>Amount</th><th>Status</th><th>Actions</th></tr></thead>
<tbody id="rows">${first.rows.map(invoiceRow).join("\n")}</tbody></table>
<p id="pager">Page <span id="page">1</span> of <span id="pages">${first.pages}</span></p><button id="next">Next page</button>`, `
const state={status:"All",page:1};const tbody=document.getElementById("rows");
const esc=(v)=>String(v).replace(/[&<>"]/g,(c)=>({"&":"&amp;","<":"&lt;",">":"&gt;","\\"":"&quot;"})[c]);
const row=(r)=>"<tr><td>"+r.number+"</td><td>"+esc(r.customer)+"</td><td>$"+(r.cents/100).toFixed(2)+"</td><td>"+r.status+"</td><td>"+(r.action?"<button data-mark=\\""+r.number+"\\">"+r.action+"</button> ":"")+"<button class=\\"secondary\\">Download "+r.number+"</button></td></tr>";
async function load(){
  const response=await fetch("api/invoices?status="+encodeURIComponent(state.status)+"&page="+state.page);
  if(!response.ok){document.getElementById("invoice-error").textContent="Could not load invoices.";return;}
  const data=await response.json();tbody.innerHTML=data.rows.map(row).join("");
  document.getElementById("page").textContent=data.page;document.getElementById("pages").textContent=data.pages;
}
document.getElementById("status-filter").addEventListener("change",(event)=>{state.status=event.target.value;state.page=1;load();});
document.getElementById("next").addEventListener("click",()=>{state.page+=1;load();});
tbody.addEventListener("click",(event)=>{
  const button=event.target.closest("[data-mark]");if(!button)return;
  ${build === "invoices-mark-paid-noop" ? "return;" : ""}
  document.getElementById("invoice-status").textContent=button.dataset.mark+" marked as paid.";
});`);
}

// ---- Settings: 60 labelled fields in six fieldsets ---------------------------------------------------------
const sections: [string, string[]][] = [
  ["Profile", ["Display name", "Job title", "Department", "Office location", "Pronouns", "Short bio", "Profile website", "Manager name", "Start date", "Employee number"]],
  ["Contact", ["Work email", "Personal email", "Work phone", "Mobile phone", "Emergency contact", "Emergency phone", "Mailing street", "Mailing city", "Mailing postcode", "Mailing country"]],
  ["Billing", ["Billing email", "Company name", "VAT number", "Billing street", "Billing city", "Billing postcode", "Billing country", "Purchase order", "Cost center", "Invoice notes"]],
  ["Notifications", ["Digest frequency", "Quiet hours start", "Quiet hours end", "Mention alerts", "Comment alerts", "Deploy alerts", "Incident alerts", "Billing alerts", "Weekly report", "Product news"]],
  ["Security", ["Recovery email", "Recovery phone", "Session length", "Trusted network", "Login alerts", "API token name", "Token expiry", "SSH key label", "Audit contact", "Security notes"]],
  ["Regional", ["Time zone", "Date format", "Number format", "First day of week", "Currency", "Measurement units", "Calendar region", "Holiday region", "Fiscal year start", "Keyboard layout"]],
];
const slug = (label: string) => label.toLowerCase().replace(/[^a-z0-9]+/g, "-");

function settings(build: Build): string {
  const fieldsets = sections.map(([legend, labels]) => `<fieldset><legend>${legend}</legend>${labels.map((label) => {
    const id = slug(label);
    const forId = build === "settings-label-detached" && label === "Billing email" ? "billing-email-field" : id;
    return `<label for="${forId}">${label}</label><input id="${id}" aria-describedby="${id}-hint"><p class="hint" id="${id}-hint">Shown to admins in ${legend.toLowerCase()} reports.</p>`;
  }).join("")}</fieldset>`).join("\n");
  return shell("Settings", `<h1>Account settings</h1><form id="form">${fieldsets}
<label for="language">Language</label><select id="language"><option>English</option><option>Deutsch</option><option>Francais</option><option>Espanol</option></select>
<p><button type="submit">Save settings</button></p></form><p role="status" id="save-status"></p>
${build === "settings-overlay" ? `<div class="layer" id="loading-layer"></div>` : ""}`, `
document.getElementById("form").addEventListener("submit",(event)=>{event.preventDefault();
  ${build === "settings-status-missing" ? "" : `document.getElementById("save-status").textContent="Settings saved.";`}
});`);
}

// ---- Docs: a 150-link side navigation, an article loaded on demand, search from a CDN script ------------------
const docSections: [string, string[]][] = [
  ["Getting started", ["Introduction", "Quickstart", "Installation", "Authentication", "First request", "SDKs", "Environments", "Glossary", "Changelog", "Support"]],
  ["Core concepts", ["Accounts", "Projects", "Members", "Roles", "Permissions", "Tokens", "Scopes", "Sessions", "Audit log", "Data residency"]],
  ["API reference", ["Pagination", "Errors", "Idempotency", "Rate limits", "Versioning", "Filtering", "Sorting", "Expanding objects", "Metadata", "Request IDs"]],
  ["Billing", ["Plans", "Invoices", "Payment methods", "Taxes", "Credits", "Refunds", "Usage records", "Price changes", "Billing alerts", "Receipts"]],
  ["Webhooks", ["Webhook overview", "Event types", "Webhook signatures", "Delivery attempts", "Retries", "Replay events", "Endpoint health", "Testing webhooks", "IP allowlists", "Webhook logs"]],
  ["Guides", ["Migrating data", "Bulk imports", "Exports", "Single sign-on", "SCIM provisioning", "Custom domains", "Branding", "Localization", "Accessibility", "Offline mode"]],
  ["Integrations", ["Slack", "Email", "Calendar", "Storage", "Analytics", "Issue trackers", "Chat bots", "Spreadsheets", "Zapier-style automations", "Custom apps"]],
  ["Operations", ["Status page", "Incidents", "Maintenance windows", "Backups", "Disaster recovery", "Monitoring", "Alerting", "Runbooks", "On-call", "Postmortems"]],
  ["Security", ["Encryption", "Key management", "Vulnerability reports", "Penetration tests", "Compliance", "Data deletion", "Access reviews", "Secrets", "Network security", "Device policy"]],
  ["Reference", ["CLI", "Configuration file", "Environment variables", "Limits", "Regions", "Time formats", "Currencies", "Country codes", "Language codes", "Deprecations"]],
  ["Recipes", ["Retry with backoff", "Batch requests", "Streaming results", "Uploading files", "Signed URLs", "Caching", "Search syntax", "Partial updates", "Optimistic locking", "Soft deletes"]],
  ["Resources", ["Blog", "Community", "Events", "Case studies", "Templates", "Sample apps", "Video tutorials", "Office hours", "Roadmap", "Legal"]],
  ["Account", ["Profile", "Notifications", "Two-factor", "API keys", "Usage", "Billing contacts", "Teams", "Transfer ownership", "Close account", "Data export"]],
  ["Platform", ["Architecture", "Regions and zones", "Service limits", "Quotas", "Throughput", "Latency", "Availability", "Dependencies", "SLA", "Status history"]],
  ["SDK guides", ["JavaScript", "Python", "Go", "Ruby", "Java", "PHP", ".NET", "Swift", "Kotlin", "Rust"]],
];

function docs(build: Build, origins: LabV2Origins): string {
  const nav = docSections.map(([heading, links]) => `<h2>${heading}</h2><ul>${links
    .filter((link) => !(build === "docs-nav-link-removed" && link === "Rate limits"))
    .map((link) => `<li><a href="#${slug(link)}" data-article="${slug(link)}">${esc(link)}</a></li>`).join("")}</ul>`).join("");
  return shell("Docs", `<div class="docs"><nav aria-label="Documentation">${nav}</nav>
<div><h1 id="title">Documentation</h1><div id="article"><p>Choose a page from the navigation.</p></div><div role="alert" id="docs-error"></div>
<label for="docs-search">Search docs</label><input id="docs-search" type="search"> <button id="search-button">Search</button>
<p role="status" id="search-status"></p><ul id="results"></ul></div></div>`, `
document.querySelector("nav[aria-label=Documentation]").addEventListener("click",async(event)=>{
  const link=event.target.closest("[data-article]");if(!link)return;
  const response=await fetch("api/article/"+link.dataset.article);
  if(!response.ok){document.getElementById("docs-error").textContent="Could not load this page.";return;}
  const data=await response.json();document.getElementById("title").textContent=data.title;document.getElementById("article").innerHTML="<p>"+data.body+"</p>";
});
document.getElementById("search-button").addEventListener("click",()=>{ if(window.docsSearch) window.docsSearch(document.getElementById("docs-search").value); });`,
  `<script src="${origins.cdn()}/docs/search-index.js" defer></script>`);
}

const articleBody = (name: string) => name === "rate-limits"
  ? "The API allows 600 requests per minute per token. Responses over the limit return HTTP 429 with a Retry-After header."
  : "This page describes the feature in detail.";

const pages: Record<string, (build: Build, origins: LabV2Origins) => string> = {
  catalog: (build) => catalog(build), invoices: (build) => invoicesPage(build), settings: (build) => settings(build), docs,
};

const searchHits = ["Retry with backoff", "Retries", "Delivery attempts"];

function api(build: Build, rest: string[], url: URL, request: { method?: string }, response: import("node:http").ServerResponse) {
  const json = (status: number, body: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  const [kind, name] = rest;
  if (kind === "cart" && request.method === "POST") return build === "catalog-cart-500" ? json(500, { error: "unavailable" }) : json(200, { ok: true });
  if (kind === "invoices") {
    const page = Math.max(1, Number(url.searchParams.get("page") ?? 1));
    if (page === 2 && build === "invoices-page2-500") return json(500, { error: "unavailable" });
    const body = invoicePage(url.searchParams.get("status") ?? "All", page, build);
    // Page 2 and beyond come from a slower archive query.
    if (page >= 2) { setTimeout(() => json(200, body), 1_500); return; }
    return json(200, body);
  }
  if (kind === "article" && name) {
    if (build === "docs-article-500") return json(500, { error: "unavailable" });
    const title = docSections.flatMap(([, links]) => links).find((link) => slug(link) === name);
    return title ? json(200, { title, body: articleBody(name) }) : json(404, { error: "not found" });
  }
  if (kind === "search") {
    if (build === "docs-search-404") return response.writeHead(404, { "content-type": "text/plain" }).end("Not found");
    const q = (url.searchParams.get("q") ?? "").toLowerCase();
    const hits = q ? searchHits : [];
    setTimeout(() => json(200, { query: q, hits }), 1_200);
    return;
  }
  response.writeHead(404, { "content-type": "text/plain" }).end("Not found");
}

/** Serves `/b/<build or alias>/<page>` and `/b/<build or alias>/api/...`. */
export function createLabV2Site(origins: LabV2Origins, aliases: Record<string, string> = {}): Server {
  return createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://lab.invalid");
    const [, prefix, segment, name, ...rest] = url.pathname.split("/");
    const build = segment && Object.hasOwn(aliases, segment) ? aliases[segment] : segment;
    response.setHeader("cache-control", "no-store");
    if (prefix !== "b" || !build || !builds.has(build) || !name) {
      response.writeHead(404, { "content-type": "text/plain" }).end("Not found");
      return;
    }
    if (name === "api") return api(build as Build, rest, url, request, response);
    const page = pages[name];
    if (!page || rest.length) {
      response.writeHead(404, { "content-type": "text/plain" }).end("Not found");
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(page(build as Build, origins));
  });
}

/** The CDN host for the v2 lab: serves the docs search script, 404s everything else. */
export function createLabV2Outside(onRequest: (path: string) => void = () => undefined): Server {
  return createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://outside.invalid").pathname;
    onRequest(path);
    response.setHeader("cache-control", "no-store");
    if (path === "/docs/search-index.js") {
      response.writeHead(200, { "content-type": "text/javascript" });
      response.end(`window.docsSearch=async(q)=>{
  const response=await fetch("api/search?q="+encodeURIComponent(q));
  if(!response.ok){document.getElementById("docs-error").textContent="Search is unavailable.";return;}
  const data=await response.json();
  document.getElementById("results").innerHTML=data.hits.map((hit)=>"<li>"+hit+"</li>").join("");
  document.getElementById("search-status").textContent="Found "+data.hits.length+" results for "+q+".";
};`);
      return;
    }
    response.writeHead(404, { "content-type": "text/plain" }).end("Not found");
  });
}
