import { createServer } from "node:http";

const product = "Trail Mug";

function layout(title: string, content: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} | AgentPath Demo Shop</title>
  <link rel="stylesheet" href="/shop.css">
</head>
<body>
  <header><strong>AgentPath Demo Shop</strong></header>
  <main><h1>${title}</h1>${content}</main>
</body>
</html>`;
}

function listing(variant: string): string {
  return layout("Products", `<ul><li><a href="/${variant}/products/trail-mug">${product}</a> <span>$16.00</span></li></ul>`);
}

function detail(variant: string): string {
  const label = variant === "broken" ? '<span>Quantity</span>' : '<label for="quantity">Quantity</label>';
  const extraButton = variant === "ambiguous" ? '<button type="submit">Add to cart</button>' : "";
  return layout(product, `
    <p>Insulated stainless steel mug for the trail. <strong>$16.00</strong></p>
    <form aria-label="Purchase Trail Mug">
      <div>${label} <select id="quantity" name="quantity">
        <option value="1">1</option>
        <option value="2">2</option>
        <option value="3">3</option>
      </select></div>
      <button type="submit">Add to cart</button>
      ${extraButton}
    </form>
    <section aria-label="Cart" aria-live="polite"><h2>Cart</h2><p>Cart is empty.</p></section>
    <script src="/cart.js" defer></script>`);
}

const cart = `
const form = document.querySelector("form");
const message = document.querySelector("section p");
let total = 0;
form.addEventListener("submit", (event) => {
  event.preventDefault();
  total += Number(new FormData(form).get("quantity"));
  message.textContent = "Trail Mug × " + total;
});`;

const css = `
:root { font: 1rem/1.6 system-ui, sans-serif; color: #19352e; background: #f4f6f2; }
body { max-width: 50rem; margin: 0 auto; padding: 2rem 1.25rem; }
header { border-bottom: 1px solid #b8c8bd; padding-bottom: 1rem; }
main { margin-top: 2rem; }
form, section { background: white; padding: 1rem 1.25rem; margin-top: 1.25rem; border: 1px solid #b8c8bd; border-radius: .5rem; }
button, select { font: inherit; padding: .25rem .5rem; }
button { display: inline-block; margin-top: .75rem; }
a { color: #2f5e4d; } a:hover { text-decoration-thickness: .15em; }
h2 { margin: 0; }
`;

export function createDemoServer(options: { recoveryReady?: () => boolean } = {}) {
  return createServer((request, response) => {
    const path = (request.url ?? "/").split("?")[0];
    response.setHeader("cache-control", "no-store");
    if (path === "/cart.js" || path === "/shop.css") {
      response.setHeader("content-type", path === "/cart.js" ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8");
      response.end(path === "/cart.js" ? cart : css);
      return;
    }

    response.setHeader("content-type", "text/html; charset=utf-8");
    const match = /^\/(fixed|broken|ambiguous)(\/products\/trail-mug)?\/?$/.exec(path ?? "");
    if (path === "/recovery") {
      const message = options.recoveryReady?.() ? "Reserved successfully." : "Reservation is unavailable.";
      response.end(layout("Reserve a workshop seat", `
        <p>One seat is available in the browser testing workshop.</p>
        <button id="reserve" type="button">Reserve seat</button>
        <section role="status" aria-label="Reservation"><p>No reservation yet.</p></section>
        <script>
          document.getElementById("reserve").onclick = () => {
            document.querySelector("section p").textContent = ${JSON.stringify(message)};
          };
        </script>`));
    } else if (path === "/") {
      response.end(listing("fixed"));
    } else if (match?.[1]) {
      response.end(match[2] ? detail(match[1]) : listing(match[1]));
    } else {
      response.statusCode = 404;
      response.end(layout("Page not found", "<p>Return to the <a href='/'>shop</a>.</p>"));
    }
  });
}
