// E2E fixture: a small flight-search site that behaves like a real SPA-ish
// form — debounced autocomplete, async rendering, a cookie banner, a results
// page — plus switches the test flips between runs to simulate the site
// changing under the learned skills:
//   variant "a"  the layout the skills are learned on
//   variant "b"  redesign: other ids/classes/order/positions, same labels
//   variant "c"  breaking: the destination field is renamed and re-built
//   modal        a newsletter modal pops up over the form shortly after load
//   cookieOverForm  the region notice covers the form (must be dismissed)
//   tall            the form sits 1500px down the page (must be scrolled to)
// The first-visit notice is deliberately NOT a cookie banner: the extension's
// built-in cookie denylist clicks "Accept all" on its own before the model
// ever sees it, and this fixture wants the notice to be handled by the model
// (first run) and then by a learned, optional skill.
import http from "node:http";

const CITIES = [
  ["Stockholm", "ARN"], ["Stockholm Bromma", "BMA"], ["Gothenburg", "GOT"], ["Warsaw", "WAW"], ["Krakow", "KRK"],
  ["Gdansk", "GDN"], ["Oslo", "OSL"], ["Copenhagen", "CPH"], ["Berlin", "BER"], ["Rome", "FCO"],
];

function price(from, to, date) {
  let h = 7;
  for (const c of `${from}|${to}|${date}`) h = (h * 31 + c.charCodeAt(0)) % 100003;
  return 400 + (h % 900);
}

function page(state, cookies) {
  const v = state.variant;
  const consent = /(?:^|;\s*)consent=1/.test(cookies || "");
  const destLabel = v === "c" ? "Destination airport" : "Where to?";
  const ids = v === "a" ? { o: "origin", d: "dest", t: "date", go: "go", cls: "field" } : { o: "fld-x1", d: v === "c" ? "arrival-picker" : "fld-x2", t: "fld-x3", go: "cta-main", cls: "f_k2j9x" };
  const origin = `<div class="${ids.cls}"><input id="${ids.o}" role="combobox" aria-label="Where from?" aria-expanded="false" aria-autocomplete="list"><ul class="list" role="listbox" aria-label="Origin suggestions" hidden></ul></div>`;
  const dest = `<div class="${ids.cls}"><input id="${ids.d}" role="combobox" aria-label="${destLabel}" aria-expanded="false" aria-autocomplete="list"><${v === "c" ? "div" : "ul"} class="list" role="listbox" aria-label="Destination suggestions" hidden></${v === "c" ? "div" : "ul"}></div>`;
  const date = `<div class="${ids.cls}"><input id="${ids.t}" name="date" aria-label="Departure" placeholder="YYYY-MM-DD"></div>`;
  const fields = v === "b" ? `${date}${origin}${dest}` : `${origin}${dest}${date}`;
  const hero = (v === "b" ? `<section class="hero" aria-label="Deals"><h2>Winter deals</h2><p>Fly to the sun from 499 SEK.</p><a href="/deals">See all deals</a></section>` : "")
    + (state.tall ? `<div style="height:1500px;background:linear-gradient(#dfe6f5,#f6f7fb)" aria-hidden="true"></div>` : "");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>SkyFixture — find flights</title>
<style>
  body{font:16px/1.4 system-ui,sans-serif;margin:0;color:#1c1c28;background:#f6f7fb}
  header{background:#102a54;color:#fff;padding:14px 28px}
  header a{color:#fff;margin-right:18px;text-decoration:none}
  main{max-width:860px;margin:${v === "b" ? "10px" : "40px"} auto;padding:0 20px}
  .hero{background:#ffe9b8;border-radius:12px;padding:26px 24px;margin:18px 0 26px;height:210px;box-sizing:border-box}
  form{display:${v === "b" ? "grid" : "flex"};gap:14px;${v === "b" ? "grid-template-columns:1fr;" : "flex-wrap:wrap;"}background:#fff;padding:22px;border-radius:14px;box-shadow:0 2px 10px rgba(0,0,0,.08)}
  .${ids.cls}{position:relative;flex:1 1 220px}
  input{width:100%;box-sizing:border-box;font:inherit;padding:11px 12px;border:1px solid #b9bfd0;border-radius:9px}
  input:focus{outline:2px solid #2f6fed;border-color:#2f6fed}
  .list{position:absolute;z-index:5;left:0;right:0;top:46px;margin:0;padding:4px;list-style:none;background:#fff;border:1px solid #b9bfd0;border-radius:9px;box-shadow:0 8px 22px rgba(0,0,0,.14)}
  .list [role=option]{padding:9px 10px;border-radius:6px;cursor:pointer}
  .list [role=option]:hover{background:#e8efff}
  button{font:inherit;cursor:pointer;border-radius:9px;border:0;padding:11px 22px}
  #${ids.go}{background:#2f6fed;color:#fff;font-weight:600}
  #summary{color:#4b5068;min-height:24px}
  #cookie{position:fixed;left:0;right:0;${state.cookieOverForm ? "top:120px;height:420px" : "bottom:0"};background:#1c1c28;color:#fff;padding:22px 28px;z-index:50;display:flex;gap:16px;align-items:center}
  #cookie button{background:#fff}
  #veil{position:fixed;inset:0;background:rgba(10,14,30,.55);z-index:80;display:flex;align-items:center;justify-content:center}
  #veil .box{background:#fff;border-radius:14px;padding:28px 30px;width:420px}
  #spin{display:none;margin-left:10px}
</style></head><body>
<header><nav aria-label="Main"><a href="/">SkyFixture</a><a href="/deals">Deals</a><a href="/help">Help</a></nav></header>
<main>
  ${hero}
  <h1>Find flights</h1>
  <form id="search" aria-label="Search flights" autocomplete="off">
    ${fields}
    <button type="submit" id="${ids.go}">Search</button><span id="spin">Searching…</span>
  </form>
  <p id="summary" aria-live="polite"></p>
</main>
${consent ? "" : `<div id="cookie" role="dialog" aria-label="Region notice"><span>It looks like you are visiting from Sweden.</span><button id="acc">Stay here</button><button id="rej">Switch region</button></div>`}
<script>
const CITIES = ${JSON.stringify(CITIES)};
const OPT = ${JSON.stringify(v === "c" ? "div" : "li")};
const state = { from: "", to: "" };
function wire(input, key) {
  const list = input.parentElement.querySelector(".list");
  let timer = 0;
  const render = (q) => {
    list.innerHTML = "";
    const n = q.trim().toLowerCase();
    const hits = CITIES.filter(([name, code]) => !n || name.toLowerCase().includes(n) || code.toLowerCase() === n).slice(0, 6);
    for (const [name, code] of hits) {
      const li = document.createElement(list.tagName === "UL" ? "li" : OPT);
      li.setAttribute("role", "option");
      li.textContent = name + " (" + code + ")";
      li.addEventListener("mousedown", (e) => e.preventDefault());
      li.addEventListener("click", () => {
        input.value = li.textContent; state[key] = code;
        list.hidden = true; input.setAttribute("aria-expanded", "false");
        summary();
      });
      list.appendChild(li);
    }
    list.hidden = hits.length === 0;
    input.setAttribute("aria-expanded", String(hits.length > 0));
  };
  input.addEventListener("click", () => { if (list.hidden) render(input.value); });
  input.addEventListener("input", () => { state[key] = ""; clearTimeout(timer); timer = setTimeout(() => render(input.value), 180); });
  input.addEventListener("keydown", (e) => { if (e.key === "Escape") { list.hidden = true; input.setAttribute("aria-expanded", "false"); } });
  document.addEventListener("click", (e) => { if (!input.parentElement.contains(e.target)) { list.hidden = true; input.setAttribute("aria-expanded", "false"); } });
}
const $o = document.getElementById(${JSON.stringify(ids.o)}), $d = document.getElementById(${JSON.stringify(ids.d)}), $t = document.getElementById(${JSON.stringify(ids.t)});
wire($o, "from"); wire($d, "to");
function summary() { document.getElementById("summary").textContent = "Trip: " + ($o.value || "—") + " → " + ($d.value || "—") + ($t.value ? " on " + $t.value : ""); }
$t.addEventListener("input", summary);
document.getElementById("search").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!state.from || !state.to || !/^\\d{4}-\\d{2}-\\d{2}$/.test($t.value)) { document.getElementById("summary").textContent = "Please pick both airports from the list and enter a date (YYYY-MM-DD)."; return; }
  document.getElementById("spin").style.display = "inline";
  setTimeout(() => { location.href = "/results?from=" + state.from + "&to=" + state.to + "&date=" + $t.value; }, 260);
});
const acc = document.getElementById("acc");
if (acc) for (const b of [acc, document.getElementById("rej")]) b.addEventListener("click", () => { document.cookie = "consent=1; path=/; max-age=86400"; document.getElementById("cookie").remove(); });
${state.modal ? `setTimeout(() => {
  const veil = document.createElement("div"); veil.id = "veil";
  veil.innerHTML = '<div class="box" role="dialog" aria-modal="true" aria-label="Newsletter"><h2>Get our newsletter?</h2><p>Deals in your inbox, weekly.</p><button id="nl-yes">Sign me up</button> <button id="nl-no">No thanks</button></div>';
  document.body.appendChild(veil);
  veil.querySelector("#nl-no").addEventListener("click", () => veil.remove());
  veil.querySelector("#nl-yes").addEventListener("click", () => veil.remove());
}, ${state.modalDelay ?? 350});` : ""}
</script></body></html>`;
}

function results(url) {
  const from = url.searchParams.get("from") || "", to = url.searchParams.get("to") || "", date = url.searchParams.get("date") || "";
  const name = (code) => { const c = CITIES.find((x) => x[1] === code); return c ? `${c[0]} (${code})` : code; };
  const base = price(from, to, date);
  const rows = [0, 1, 2, 3, 4].map((i) => ({ dep: `${6 + i * 3}:1${i}`, carrier: ["SkyFix", "NordAir", "BalticJet", "Polar", "Vistula"][i], price: base + ((i * 137) % 420) }));
  const cheapest = Math.min(...rows.map((r) => r.price));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Flights ${from} → ${to}</title>
<style>body{font:16px/1.4 system-ui,sans-serif;margin:0;background:#f6f7fb;color:#1c1c28}header{background:#102a54;color:#fff;padding:14px 28px}header a{color:#fff;margin-right:18px;text-decoration:none}
main{max-width:860px;margin:30px auto;padding:0 20px}li{background:#fff;margin:10px 0;padding:14px 16px;border-radius:10px;list-style:none;display:flex;justify-content:space-between}ul{padding:0}button{font:inherit;padding:8px 16px;border-radius:8px;border:1px solid #2f6fed;background:#fff;cursor:pointer}</style></head><body>
<header><nav aria-label="Main"><a href="/">SkyFixture</a><a href="/deals">Deals</a></nav></header>
<main><h1>Flights from ${name(from)} to ${name(to)}</h1><p>Date: ${date} · ${rows.length} flights found</p>
<button id="sort">Sort by price</button>
<ul aria-label="Results">${rows.map((r) => `<li><span>${r.dep} · ${r.carrier}</span><span><b>${r.price} SEK</b> <button>Select</button></span></li>`).join("")}</ul>
<p id="cheapest">Cheapest: ${cheapest} SEK</p></main></body></html>`;
}

export function startFixture(port) {
  const state = { variant: "a", modal: false, modalDelay: 350, cookieOverForm: false, tall: false };
  const hits = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    const send = (code, body, type = "text/html; charset=utf-8") => { res.writeHead(code, { "content-type": type, "cache-control": "no-store" }); res.end(body); };
    if (url.pathname === "/") return send(200, page(state, req.headers.cookie));
    if (url.pathname === "/results") { hits.push(url.search); return send(200, results(url)); }
    if (url.pathname === "/favicon.ico") return send(204, "");
    return send(200, `<!doctype html><title>${url.pathname}</title><h1>${url.pathname}</h1><a href="/">Home</a>`);
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({ state, hits, price, close: () => new Promise((r) => server.close(r)) })));
}

export { CITIES, price };
