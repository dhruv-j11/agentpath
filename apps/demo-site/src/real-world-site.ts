import { createServer } from "node:http";

/**
 * Real-world pattern fixtures. Each page reproduces a pattern the real-world benchmark met on public practice sites,
 * so the diagnostics stay covered without network access.
 */
const pages: Record<string, (outside: string) => string> = {
  // A responsive header: below 700 px the links collapse behind a Menu button, and the page reports the input type.
  "/responsive": (outside) => `<img alt="" src="${outside}/pixel.gif" width="1" height="1"><meta name="viewport" content="width=device-width, initial-scale=1"><style>.links{display:flex;gap:12px}#menu{display:none}
    @media (max-width:700px){.links{display:none}.links.open{display:flex;flex-direction:column}#menu{display:inline-block}}</style>
    <header><nav aria-label="Main"><button id="menu" aria-expanded="false">Menu</button>
    <div class="links" id="links"><a href="#settings">Settings</a><a href="#billing">Billing</a></div></nav></header>
    <main><h1>Account</h1><p role="status" id="input">Checking input</p></main>
    <script>const links=document.getElementById("links"),menu=document.getElementById("menu");
    menu.onclick=()=>{const open=links.classList.toggle("open");menu.setAttribute("aria-expanded",String(open));};
    document.getElementById("input").textContent=matchMedia("(pointer: coarse)").matches&&navigator.maxTouchPoints>0?"Touch input":"Mouse input";
    addEventListener("hashchange",()=>{document.querySelector("h1").textContent=location.hash==="#settings"?"Settings":"Account";});</script>`,
  // A public practice page: an example link whose name is easy to mistype.
  "/examples": () => `<main><h1>Examples</h1><ul>
    <li><a href="/examples/add-remove">Add/Remove Elements</a></li>
    <li><a href="/examples/checkboxes">Checkboxes</a></li></ul>
    <label>Search examples <input type="search"></label></main>`,
  // A public practice page: a call to action that is a link, not a button.
  "/docs-home": () => `<main><h1>Docs</h1><a href="/docs/intro">Get started</a></main>`,
  // A public practice page: a select wrapped by its label, whose text includes the option text.
  "/wrapped-select": () => `<main><h1>Web form</h1>
    <label>Dropdown (select)<select><option>Open this select menu</option><option>One</option><option>Two</option></select></label></main>`,
  // A public practice page: plain text beside checkboxes instead of associated labels.
  // A subscribe form whose confirmation stays empty: the status element exists but has no text and no size.
  "/empty-status": () => `<main><h1>Newsletter</h1><button type="button">Subscribe</button><p role="status" id="note"></p></main>`,
  // The same status with text but no height: not visible, yet not empty.
  "/collapsed-status": () => `<main><h1>Newsletter</h1><button type="button">Subscribe</button><p role="status" style="height:0;overflow:hidden;margin:0;padding:0">You are subscribed</p></main>`,
  "/unnamed-checkboxes": () => `<main><h1>Checkboxes</h1><input type="checkbox"> checkbox 1<br><input type="checkbox" checked> checkbox 2</main>`,
  // Result text in an unnamed main region, and two unnamed lists, as in common to-do demos.
  "/unnamed-regions": () => `<main><h1>Result</h1><p>You successfully clicked an alert</p>
    <ul><li>Buy oat milk</li></ul><ul><li><a href="#/">All</a></li></ul></main>`,
  // A public practice page: visible text that lives inside an embedded frame.
  "/framed-text": () => `<main><h1>Editor</h1><iframe title="Editor" srcdoc="<p>Your content goes here.</p>"></iframe></main>`,
  // To-do demos and many lists: repeated control names, plus names with hidden characters and a very long name.
  "/repeated-names": () => `<main><h1>Todos</h1><ul>
    <li>Buy oat milk <button type="button">Delete</button></li><li>Walk <button type="button">Delete</button></li></ul>
    <a href="/pay">Pay&#x200b;now&#x1b;[31m</a>
    <button type="button">${"Very long control name ".repeat(10).trim()}</button>
    <label for="email">Email</label><input id="email" type="email"><input aria-label="Email" type="text"></main>`,
  // A public practice page: a page whose behaviour depends on a script from another host.
  "/cdn-script": (outside) => `<main><h1>Visibility</h1><button type="button" id="hide">Hide</button>
    <button type="button" id="target">Display None</button></main>
    <script src="${outside}/jquery.js"></script>`,
};

export function createRealWorldSite(outsideOrigin: () => string) {
  return createServer((request, response) => {
    const path = request.url?.split("?")[0] ?? "";
    response.setHeader("cache-control", "no-store");
    // A public practice page: a redirect to a host the task did not allow.
    if (path === "/leave") {
      response.writeHead(302, { location: `${outsideOrigin()}/elsewhere` }).end();
      return;
    }
    // A page that never responds, for cancelling an inspection while it loads.
    if (path === "/hang") return;
    const page = pages[path];
    if (!page) {
      response.writeHead(404).end("Not found");
      return;
    }
    response.setHeader("content-type", "text/html; charset=utf-8");
    response.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Real-world patterns</title>${page(outsideOrigin())}</html>`);
  });
}
