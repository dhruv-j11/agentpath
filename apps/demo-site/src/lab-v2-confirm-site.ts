import { createServer } from "node:http";
import type { Server } from "node:http";

/**
 * Repair-or-Report v2 confirmation lab: three large pages of repeated, similarly named records, written after
 * the wrong-record guard to confirm it on fresh cases.
 * The v1 lab and the v2 lab are separate and frozen.
 */
export const LAB_V2_CONFIRM_FAULTS = [
  "orders-row-missing", "people-member-missing", "files-download-404", "files-folder-link-removed",
] as const;
export type LabV2ConfirmFault = typeof LAB_V2_CONFIRM_FAULTS[number];
type Build = "healthy" | LabV2ConfirmFault;
const builds = new Set<string>(["healthy", ...LAB_V2_CONFIRM_FAULTS]);

const esc = (value: string) => value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[c]!);

const style = `<style>
:root{color-scheme:light;--ink:#20242c;--muted:#5d6472;--line:#dde1e8;--brand:#3a5ba0}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--ink);background:#f5f6f8}
header{display:flex;gap:1.5rem;align-items:center;padding:.75rem 1.5rem;background:#fff;border-bottom:1px solid var(--line)}
header nav a{margin-right:1rem;color:var(--muted);text-decoration:none}
main{max-width:72rem;margin:1.5rem auto;padding:1.5rem;background:#fff;border:1px solid var(--line);border-radius:10px}
h1{margin-top:0;font-size:1.4rem}label{font-weight:500;margin-right:.5rem}
select{font:inherit;padding:.3rem .5rem;border:1px solid var(--line);border-radius:6px}
button{font:inherit;padding:.3rem .7rem;border-radius:6px;border:1px solid var(--brand);background:#fff;color:var(--brand);cursor:pointer}
table{border-collapse:collapse;width:100%;margin-top:1rem}td,th{text-align:left;padding:.3rem .5rem;border-bottom:1px solid var(--line)}
tr[hidden]{display:none}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(14rem,1fr));gap:.75rem;margin-top:1rem}
.cards article{border:1px solid var(--line);border-radius:8px;padding:.75rem}.cards h2{font-size:1rem;margin:0}.muted{color:var(--muted);margin:.2rem 0 .5rem}
.drive{display:grid;grid-template-columns:14rem 1fr;gap:1.5rem}.drive nav ul{list-style:none;padding:0;margin:0}.drive nav li{margin:.2rem 0}
.files li{display:flex;justify-content:space-between;padding:.25rem 0;border-bottom:1px solid var(--line)}
dialog{border:1px solid var(--line);border-radius:10px;padding:1.25rem}
[role=status]{min-height:1.5rem;color:#1f7a3a}[role=alert]{color:#b3261e}
</style>`;

function shell(title: string, body: string, script = ""): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · Larkspur</title>${style}</head><body>
<header><strong>Larkspur</strong><nav aria-label="Primary"><a href="orders">Orders</a><a href="people">People</a><a href="files">Files</a></nav></header>
<main>${body}</main>${script ? `<script>${script}</script>` : ""}</body></html>`;
}

// ---- Orders: 160 rows, one refund button per order, filtered by status ---------------------------------------
const statuses = ["Shipped", "Delivered", "Returned", "Processing"];
const customers = ["Ada Brooks", "Bo Lindqvist", "Chen Wei", "Dara Okafor", "Eli Novak", "Farah Haddad", "Gus Moreno", "Hana Sato"];
// Order numbers are not contiguous, as in real systems: a deterministic walk through 48000-48999.
const orderNumbers = (() => {
  const numbers = new Set<number>([48213]);
  let value = 48007;
  while (numbers.size < 160) { value = 48000 + ((value - 48000) * 41 + 11) % 1000; if (value !== 48231) numbers.add(value); }
  return [...numbers].sort((a, b) => a - b);
})();
const orders = orderNumbers.map((number, index) => ({
  id: `ORD-${number}`, customer: customers[index % customers.length]!,
  total: (19 + (index * 13) % 180).toFixed(2), status: number === 48213 ? "Delivered" : statuses[index % statuses.length]!,
}));

function ordersPage(build: Build): string {
  const rows = orders.filter((order) => !(build === "orders-row-missing" && order.id === "ORD-48213")).map((order) => `<tr data-status="${order.status}">
<td>${order.id}</td><td>${esc(order.customer)}</td><td>$${order.total}</td><td>${order.status}</td>
<td><button type="button" data-order="${order.id}">Refund ${order.id}</button></td></tr>`).join("");
  return shell("Orders", `<h1>Orders</h1>
<label for="status">Status</label><select id="status"><option>All</option>${statuses.map((s) => `<option>${s}</option>`).join("")}</select>
<table><thead><tr><th>Order</th><th>Customer</th><th>Total</th><th>Status</th><th>Action</th></tr></thead><tbody>${rows}</tbody></table>
<p role="status" id="orders-status"></p>`, `
document.getElementById("status").addEventListener("change",(e)=>{const v=e.target.value;
  for(const row of document.querySelectorAll("tbody tr")) row.hidden = v!=="All" && row.dataset.status!==v;});
document.querySelector("tbody").addEventListener("click",(e)=>{const id=e.target.dataset&&e.target.dataset.order;
  if(id) document.getElementById("orders-status").textContent="Refund started for "+id+".";});`);
}

// ---- People: 96 member cards, one remove button per member, with a confirmation dialog -----------------------
const firsts = ["Priya", "Ravi", "Maya", "Jonas", "Lena", "Omar", "Sofia", "Tariq", "Uma", "Victor", "Wen", "Yara"];
const lasts = ["Shah", "Patel", "Kim", "Okoye", "Berg", "Silva", "Novak", "Reyes"];
const people = firsts.flatMap((first, f) => lasts.map((last, l) => ({ name: `${first} ${last}`, team: ["Design", "Platform", "Support", "Sales"][(f + l) % 4]! })));

function peoplePage(build: Build): string {
  const cards = people.filter((person) => !(build === "people-member-missing" && person.name === "Priya Shah")).map((person) => `<article>
<h2>${person.name}</h2><p class="muted">${person.team}</p><button type="button" data-name="${person.name}">Remove ${person.name}</button></article>`).join("");
  return shell("People", `<h1>People</h1><p>${people.length} members in this workspace.</p><div class="cards">${cards}</div>
<dialog id="confirm" aria-labelledby="confirm-title"><h2 id="confirm-title">Remove member</h2><p id="confirm-text"></p>
<button type="button" id="confirm-yes">Confirm removal</button> <button type="button" id="confirm-no">Cancel</button></dialog>
<p role="status" id="people-status"></p>`, `
let pending="";
const dialog=document.getElementById("confirm");
document.querySelector(".cards").addEventListener("click",(e)=>{const name=e.target.dataset&&e.target.dataset.name;
  if(!name)return;pending=name;document.getElementById("confirm-text").textContent="Remove "+name+" from this workspace?";dialog.showModal();});
document.getElementById("confirm-no").addEventListener("click",()=>dialog.close());
document.getElementById("confirm-yes").addEventListener("click",()=>{dialog.close();
  document.getElementById("people-status").textContent=pending+" was removed.";});`);
}

// ---- Files: a folder navigation and 120 files per folder, loaded after a delay -------------------------------
const folders = ["My files", "Shared with me", "Shared drives", "Recent", "Starred", "Archive", "Templates", "Photos", "Invoices", "Contracts",
  "Marketing", "Engineering", "Design", "Research", "Hiring", "Finance", "Legal", "Trash"];
const stems = ["design-review-notes", "budget", "roadmap", "launch-plan", "retro", "hiring-plan", "q3-report", "vendor-list", "style-guide", "onboarding"];
const files = stems.flatMap((stem) => ["", "-v2", "-draft", "-2024", "-final", "-old", "-copy", "-2025", "-summary", "-appendix", "-v3", "-notes"]
  .map((suffix) => `${stem}${suffix}.pdf`));

function filesPage(build: Build): string {
  const nav = folders.filter((folder) => !(build === "files-folder-link-removed" && folder === "Shared with me"))
    .map((folder) => `<li><a href="#${folder.toLowerCase().replace(/\s+/g, "-")}" data-folder="${folder}">${folder}</a></li>`).join("");
  return shell("Files", `<h1>Files</h1><div class="drive"><nav aria-label="Folders"><ul>${nav}</ul></nav>
<section><h2 id="folder-title">Choose a folder</h2><ul class="files" id="files"></ul><p role="status" id="files-status"></p><p role="alert" id="files-error"></p></section></div>`, `
const names=${JSON.stringify(files)};
document.querySelector(".drive nav").addEventListener("click",(e)=>{const folder=e.target.dataset&&e.target.dataset.folder;
  if(!folder)return;e.preventDefault();document.getElementById("folder-title").textContent=folder;document.getElementById("files").innerHTML="";
  setTimeout(()=>{document.getElementById("files").innerHTML=names.map((n)=>"<li><span>"+n+"</span><button type=button data-file="+n+">Download "+n+"</button></li>").join("");},1500);});
document.getElementById("files").addEventListener("click",async(e)=>{const file=e.target.dataset&&e.target.dataset.file;
  if(!file)return;const response=await fetch("api/download/"+encodeURIComponent(file));
  if(!response.ok){document.getElementById("files-error").textContent="Download failed.";return;}
  document.getElementById("files-status").textContent="Downloading "+file+".";});`);
}

const pages: Record<string, (build: Build) => string> = { orders: ordersPage, people: peoplePage, files: filesPage };

/** Serves `/b/<build or alias>/<page>` and `/b/<build or alias>/api/download/<file>`. */
export function createLabV2ConfirmSite(_origins: unknown = {}, aliases: Record<string, string> = {}): Server {
  return createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://lab.invalid");
    const [, prefix, segment, name, ...rest] = url.pathname.split("/");
    const build = segment && Object.hasOwn(aliases, segment) ? aliases[segment] : segment;
    response.setHeader("cache-control", "no-store");
    if (prefix !== "b" || !build || !builds.has(build) || !name) {
      response.writeHead(404, { "content-type": "text/plain" }).end("Not found");
      return;
    }
    if (name === "api" && rest[0] === "download" && rest[1]) {
      const file = decodeURIComponent(rest[1]);
      if (build === "files-download-404" || !files.includes(file)) return response.writeHead(404, { "content-type": "text/plain" }).end("Not found");
      return response.writeHead(200, { "content-type": "application/pdf" }).end("%PDF-1.4\n");
    }
    const page = pages[name];
    if (!page || rest.length) {
      response.writeHead(404, { "content-type": "text/plain" }).end("Not found");
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(page(build as Build));
  });
}

/** No outside host is used by the confirmation pages; this one answers 404 so the harness shape stays the same. */
export function createLabV2ConfirmOutside(onRequest: (path: string) => void = () => undefined): Server {
  return createServer((request, response) => {
    onRequest(new URL(request.url ?? "/", "http://outside.invalid").pathname);
    response.writeHead(404, { "content-type": "text/plain" }).end("Not found");
  });
}
