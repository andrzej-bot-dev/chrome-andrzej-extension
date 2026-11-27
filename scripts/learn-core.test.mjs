#!/usr/bin/env node
// LEARN: unit tests for the pure building blocks of the learning system —
// text/template helpers, the element-matching score, and the visual (pixel
// grid) math. No Chrome, no DOM: these are exactly the functions that also run
// inside the page / service worker, exercised here with plain data.
//   node scripts/learn-core.test.mjs
import assert from "node:assert/strict";

const T = await import("../lib/learn/text.js");
const P = await import("../lib/learn/pagelib.js");
const V = await import("../lib/learn/visual.js");
const D = await import("../lib/domain.js");

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log(`  ok — ${name}`); }
  catch (e) { fail++; console.error(`  FAIL — ${name}\n    ${e.stack || e.message}`); }
}

// ------------------------------------------------------------------ text
console.log("text: normalization");
check("normText folds case, diacritics (incl. ł) and whitespace", () => {
  assert.equal(T.normText("  Wrocław \n Główny "), "wroclaw glowny");
  assert.equal(T.normText("Kraków"), T.normText("KRAKOW"));
  assert.equal(T.normText("Göteborg C"), "goteborg c");
});
check("nameTokens keeps words and single digits, drops 1-letter noise", () => {
  assert.deepEqual(T.nameTokens("2 adults, a child"), ["2", "adults", "child"]);
});
check("looksGenerated flags machine ids, keeps human ones", () => {
  for (const id of [":r1a:", "css-1x2y3z", "input_83920142", "a1b2c3d4-e5f6-7890-abcd-ef1234567890", "sc-bdnxRM"]) assert.equal(T.looksGenerated(id), true, id);
  for (const id of ["search-input", "origin", "departure_date", "main-nav", "step2"]) assert.equal(T.looksGenerated(id), false, id);
});
check("normalizeGoal makes re-typed identical tasks equal, different args different", () => {
  const a = T.normalizeGoal('Search flights from "Stockholm" to Warsaw.');
  const b = T.normalizeGoal("search  flights from Stockholm to Warsaw");
  assert.equal(a, b);
  assert.notEqual(a, T.normalizeGoal("search flights from Stockholm to Krakow"));
});

console.log("text: templates");
const params = [{ name: "origin", example: "Stockholm" }, { name: "dest", example: "Kraków" }, { name: "date", example: "2026-12-12" }];
check("renderTemplate substitutes and reports missing params", () => {
  assert.deepEqual(T.renderTemplate("{{origin}} → {{dest}}", { origin: "Oslo", dest: "Rome" }), { text: "Oslo → Rome", missing: [] });
  assert.deepEqual(T.renderTemplate("{{origin}} {{nope}}", { origin: "Oslo" }).missing, ["nope"]);
});
check("renderTemplate url filters encode", () => {
  assert.equal(T.renderTemplate("/s?q={{q|enc}}&p={{q|plus}}", { q: "dupont cable" }).text, "/s?q=dupont%20cable&p=dupont+cable");
});
check("templatize binds examples case- and diacritics-insensitively", () => {
  assert.equal(T.templatize("Stockholm (ARN)", params), "{{origin}} (ARN)");
  assert.equal(T.templatize("Krakow, Poland", params), "{{dest}}, Poland");
  assert.equal(T.templatize("STOCKHOLM to kraków", params), "{{origin}} to {{dest}}");
});
check("templatize respects word boundaries and returns null when nothing binds", () => {
  assert.equal(T.templatize("cart", [{ name: "q", example: "art" }]), null);
  assert.equal(T.templatize("Search", params), null);
});
check("templatize prefers the longest example", () => {
  const ps = [{ name: "a", example: "New York" }, { name: "b", example: "New York City" }];
  assert.equal(T.templatize("New York City (JFK)", ps), "{{b}} (JFK)");
});
check("templatizeUrl finds raw / percent / plus encoded values", () => {
  const ps = [{ name: "q", example: "dupont cable" }];
  assert.equal(T.templatizeUrl("https://x.com/s?q=dupont%20cable", ps), "https://x.com/s?q={{q|enc}}");
  assert.equal(T.templatizeUrl("https://x.com/s?q=dupont+cable&x=1", ps), "https://x.com/s?q={{q|plus}}&x=1");
  assert.equal(T.templatizeUrl("https://x.com/", ps), null);
});
check("templateExplains is the hallucination guard: accepts only what reproduces the recording", () => {
  assert.equal(T.templateExplains("{{origin}}", params, "Stockholm"), true);
  assert.equal(T.templateExplains("{{origin}}", params, "Gothenburg"), false, "a template must explain the recorded value");
  assert.equal(T.templateExplains("{{origin}}", params, "Stockholm (ARN)", "contains"), true);
  assert.equal(T.templateExplains("{{unknown}}", params, "Stockholm"), false, "unknown param can never explain anything");
  assert.equal(T.templateExplains("https://x.com/s?q={{q|enc}}", [{ name: "q", example: "a b" }], "https://x.com/s?q=a%20b"), true);
});
check("extractJson tolerates fences and prose, rejects non-objects", () => {
  assert.deepEqual(T.extractJson('Sure!\n```json\n{"a":{"b":[1,2]}}\n```\nbye'), { a: { b: [1, 2] } });
  assert.deepEqual(T.extractJson('noise {not json} then {"ok":true,"s":"}{"} tail'), { ok: true, s: "}{" });
  assert.equal(T.extractJson("no json here"), null);
});

console.log("text: what may be templated, remembered, stored");
check("templatizeUrl never templates the origin, and the path only on request", () => {
  const ps = [{ name: "site", example: "shop" }, { name: "q", example: "cable" }];
  assert.equal(T.templatizeUrl("https://shop.example/s?q=cable", ps), "https://shop.example/s?q={{q|enc}}", "host contains 'shop' but stays literal");
  assert.equal(T.templatizeUrl("https://shop.example/shop/cable", ps), null, "path segments are not parameters by default");
  assert.equal(T.templatizeUrl("https://shop.example/shop/cable", ps, { path: true }), "https://shop.example/{{site|enc}}/{{q|enc}}");
  assert.equal(T.templatizeUrl("https://x.example/p?page=1&n=10", [{ name: "page", example: "1" }]), null, "a 1-character value is too short to bind inside a URL");
  assert.equal(T.urlOrigin("https://Shop.Example/x?q={{q|enc}}"), "https://shop.example", "placeholders after the origin don't disturb it");
  assert.equal(T.hasTemplate(T.urlOrigin("https://{{h}}.example/x")), true, "a placeholder inside the origin is visible to the guards");
  assert.notEqual(T.urlOrigin("https://{{h}}.example/x"), T.urlOrigin("https://shop.example/x"));
});
check("unsafe labels: matched on the folded text, whole words only, in several languages", () => {
  for (const l of ["Pay", "PAY NOW", "Zapłać", "Kup teraz", "Usuń", "Wyślij wiadomość", "Köp", "Ta bort", "Löschen", "Proceed to checkout", "Przejdź do płatności", "Place your order", "Rezerwuj"]) assert.equal(T.isUnsafeLabel(l), true, l);
  for (const l of ["Payment methods", "Display", "Kupony", "Usunięte", "Sender", "Koppla", "Reorder columns", "Search", "Sort by price", "Dalej", "Filtruj", ""]) assert.equal(T.isUnsafeLabel(l), false, l);
});
check("card numbers are recognised by shape + Luhn, ordinary numbers are not", () => {
  for (const v of ["4111 1111 1111 1111", "4111-1111-1111-1111", "5555555555554444", "378282246310005"]) assert.equal(T.looksLikeCardNumber(v), true, v);
  for (const v of ["4111 1111 1111 1112", "1234567890123456", "2026-12-12", "0046701234567", "12345", "", null]) assert.equal(T.looksLikeCardNumber(v), false, String(v));
});
check("only a self-contained task without a relative date may be replayed word for word", () => {
  for (const g of ["Go to flights.test and find flights from Stockholm to Warsaw on 2026-12-12", "Wejdź na flights.test i znajdź lot ze Sztokholmu do Warszawy 12 grudnia 2026"]) assert.equal(T.isReplayableGoal(g), true, g);
  for (const g of ["tak", "yes, continue please", "the second one", "do it again now", "Find flights from Stockholm to Warsaw for tomorrow morning", "Znajdź lot ze Sztokholmu do Warszawy na jutro", "Kup bilet do Warszawy za 3 dni od teraz", "Boka ett flyg till Warszawa imorgon bitti tack", "Book the flight to Warsaw for next friday please"]) assert.equal(T.isReplayableGoal(g), false, g);
  assert.equal(T.hasRelativeTime("flights on Monday 14 December"), false, "a named date is not relative");
  assert.equal(T.hasRelativeTime("Morgenstern concert tickets"), false);
});
check("etld1: generic second-level domains under a country code and shared hosting suffixes are not 'the site'", () => {
  assert.equal(D.etld1("www.euro.com.pl"), "euro.com.pl");
  assert.equal(D.etld1("allegro.pl"), "allegro.pl");
  assert.equal(D.etld1("shop.example.co.uk"), "example.co.uk");
  assert.equal(D.etld1("www.google.com"), "google.com");
  assert.equal(D.etld1("alice.github.io"), "alice.github.io");
  assert.notEqual(D.etld1("alice.github.io"), D.etld1("bob.github.io"));
});

// ------------------------------------------------------------------ locator scoring
console.log("locator: scoreCandidate / pickBest");
const base = {
  role: "combobox", tag: "input", type: "text", name: "Where from?", text: "", aria: "Where from?", ph: "", title: "", na: "origin",
  id: "origin-input", tid: "", href: "", cls: ["field"], ctx: ["form:search flights", "main"], sib: null, ord: { i: 0, n: 1 },
  rect: { x: 100, y: 200, w: 300, h: 40 }, doc: { x: 100, y: 200 }, vp: { w: 1536, h: 864 }, css: "#origin-input",
};
const cand = (over) => ({ ...base, cssHit: false, ...over });
const decide = (d, cands, opt = {}) => P.pickBest(cands.map((c) => ({ c, ...P.scoreCandidate(d, c, opt) })), !!T.normText(opt.wantName ?? d.name), P.LOCATE_MIN_SCORE, P.LOCATE_MIN_MARGIN);

check("the identical control wins with a wide margin over its sibling field", () => {
  const same = cand({ cssHit: true });
  const other = cand({ name: "Where to?", aria: "Where to?", na: "dest", id: "dest-input", doc: { x: 500, y: 200 }, rect: { x: 500, y: 200, w: 300, h: 40 } });
  const r = decide(base, [other, same]);
  assert.equal(r.ok, true);
  assert.equal(r.best.c.id, "origin-input");
  assert.ok(r.margin > 40, `margin ${r.margin}`);
  assert.equal(r.ambiguous, false);
});
check("survives a redesign: id, name attr, classes, position all changed — role + label + context still identify it", () => {
  const redesigned = cand({ id: "", na: "", cls: [], doc: { x: 700, y: 640 }, rect: { x: 700, y: 640, w: 420, h: 56 }, ord: { i: 0 } });
  const other = cand({ name: "Where to?", aria: "Where to?", id: "", na: "", doc: { x: 100, y: 200 } });
  const r = decide(base, [other, redesigned]);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.best.c.name, "Where from?");
  assert.equal(r.best.nameOk, true);
});
check("a control whose label really changed is NOT matched by position alone", () => {
  const renamed = cand({ name: "Departure airport", aria: "Departure airport", id: "", na: "", cssHit: false });
  const r = decide(base, [renamed]);
  assert.equal(r.ok, false);
  assert.match(r.reason, /low-score|name-mismatch/);
});
check("a stable identity attribute rescues a relabelled control (same data-testid)", () => {
  const d = { ...base, tid: "data-testid=origin" };
  const relabelled = cand({ tid: "data-testid=origin", name: "From", aria: "From", id: "", cssHit: false });
  const r = decide(d, [relabelled]);
  assert.equal(r.ok, true);
  assert.equal(r.best.identOk, true);
});
check("parameter-dependent target: matches the row containing the NEW value, ignores stale identity/geometry", () => {
  const d = { role: "option", tag: "li", name: "Stockholm (ARN)", nameTpl: "{{origin}}", dynamic: true, ctx: ["listbox", "form:search flights"], ord: { i: 0, n: 2 } };
  const rows = [
    { role: "option", tag: "li", name: "Gothenburg (GOT)", ctx: ["listbox", "form:search flights"], ord: { i: 0 }, rect: { x: 0, y: 0, w: 1, h: 1 }, doc: { x: 0, y: 0 } },
    { role: "option", tag: "li", name: "Stockholm (ARN)", ctx: ["listbox", "form:search flights"], ord: { i: 0 }, rect: { x: 0, y: 0, w: 1, h: 1 }, doc: { x: 0, y: 0 } },
  ];
  const r = decide(d, rows, { dynamic: true, wantName: "Gothenburg" });
  assert.equal(r.ok, true);
  assert.equal(r.best.c.name, "Gothenburg (GOT)");
  const none = decide(d, rows, { dynamic: true, wantName: "Krakow" });
  assert.equal(none.ok, false, "no row for a value that isn't on screen");
});
const row = (name, over = {}) => ({ role: "option", tag: "li", name, ctx: ["listbox"], ord: { i: 0 }, rect: { x: 0, y: 0, w: 1, h: 1 }, doc: { x: 0, y: 0 }, ...over });
const pickDyn = (d, rows, must) => P.pickBest(rows.map((c) => ({ c, ...P.scoreCandidate(d, c, { dynamic: true, wantName: must, must }) })), true, P.LOCATE_MIN_SCORE, P.LOCATE_MIN_MARGIN, true);
check("parameter-dependent target: the label that IS the value beats one that merely contains it", () => {
  const d = { role: "option", tag: "li", name: "Business", nameTpl: "{{cabin}}", dynamic: true, ctx: ["listbox"] };
  const r = pickDyn(d, [row("Premium Economy"), row("Economy"), row("Business")], "Economy");
  assert.equal(r.ok, true);
  assert.equal(r.best.c.name, "Economy");
  assert.equal(r.ambiguous, false, `margin ${r.margin}`);
  // a value followed by a detail ("Krakow (KRK)") beats a label that only mentions it
  const r2 = pickDyn(d, [row("Flights via Krakow"), row("Krakow (KRK)")], "Krakow");
  assert.equal(r2.best.c.name, "Krakow (KRK)");
});
check("parameter-dependent target: numbers and 1–2 letter values must be whole words", () => {
  const d = { role: "gridcell", tag: "td", name: "12", nameTpl: "{{day}}", dynamic: true, ctx: ["grid"] };
  const day = (n) => row(String(n), { role: "gridcell", tag: "td", ctx: ["grid"] });
  const r = pickDyn(d, [day(15), day(25), day(5), day(50)], "5");
  assert.equal(r.ok, true);
  assert.equal(r.best.c.name, "5");
  assert.equal(pickDyn(d, [day(15), day(25), day(50)], "5").ok, false, "'5' is not in '15'");
  const size = { role: "radio", tag: "input", name: "L", nameTpl: "{{size}}", dynamic: true, ctx: ["group:size"] };
  const opt = (n) => row(n, { role: "radio", tag: "input", ctx: ["group:size"] });
  assert.equal(pickDyn(size, [opt("Medium"), opt("XL"), opt("S")], "M").ok, false, "'M' is not 'Medium'");
  assert.equal(pickDyn(size, [opt("Medium"), opt("M"), opt("S")], "M").best.c.name, "M");
});
check("parameter-dependent target: a shared `name` attribute or the old position never stands in for the value", () => {
  const d = { role: "radio", tag: "input", name: "Economy", nameTpl: "{{cabin}}", dynamic: true, na: "cabin", id: "cabin-eco", ctx: ["group:cabin"], ord: { i: 0, n: 3 }, rect: { x: 10, y: 10, w: 20, h: 20 }, doc: { x: 10, y: 10 }, vp: { w: 1536, h: 864 } };
  const radio = (name, i) => ({ role: "radio", tag: "input", name, na: "cabin", id: i === 0 ? "cabin-eco" : `cabin-${i}`, ctx: ["group:cabin"], ord: { i }, rect: { x: 10, y: 10 + i * 30, w: 20, h: 20 }, doc: { x: 10, y: 10 + i * 30 } });
  const group = [radio("Economy", 0), radio("Premium", 1), radio("Business", 2)];
  assert.equal(pickDyn(d, group, "Business").best.c.name, "Business");
  const none = pickDyn(d, group, "First");
  assert.equal(none.ok, false, "the recorded radio (same id, same name attr, same spot) must not be picked for another value");
});
check("identical twins (same label, same role) are flagged ambiguous, not silently picked", () => {
  const d = { role: "button", tag: "button", name: "Select", ctx: ["list"], ord: { i: 1, n: 3 }, rect: { x: 900, y: 300, w: 80, h: 32 }, doc: { x: 900, y: 300 }, vp: { w: 1536, h: 864 } };
  const mk = (i, y) => ({ role: "button", tag: "button", name: "Select", ctx: ["list"], ord: { i }, rect: { x: 900, y, w: 80, h: 32 }, doc: { x: 900, y } });
  const r = decide(d, [mk(0, 200), mk(1, 302), mk(2, 400)]);
  assert.equal(r.ok, true);
  assert.equal(r.best.c.ord.i, 1, "ordinal + position pick the recorded one");
  assert.equal(r.ambiguous, true, `margin ${r.margin} should be flagged`);
});
check("an icon-only control with no label or stable attribute demands visual confirmation", () => {
  const d = { role: "button", tag: "button", name: "", ctx: ["banner"], sib: { i: 2, n: 4 }, ord: { i: 0, n: 1 }, rect: { x: 1400, y: 20, w: 32, h: 32 }, doc: { x: 1400, y: 20 }, vp: { w: 1536, h: 864 } };
  const c = { role: "button", tag: "button", name: "", ctx: ["banner"], sib: { i: 2, n: 4 }, ord: { i: 0 }, rect: { x: 1402, y: 20, w: 32, h: 32 }, doc: { x: 1402, y: 20 } };
  const r = decide(d, [c]);
  assert.equal(r.ok, true);
  assert.equal(r.needVisual, true);
});
check("a button restyled as a link keeps matching (same click family), a textbox never matches a button", () => {
  const d = { role: "button", tag: "button", name: "Search", ctx: ["form:search flights"] };
  assert.equal(decide(d, [{ role: "link", tag: "a", name: "Search", ctx: ["form:search flights"] }]).ok, true);
  assert.equal(decide(d, [{ role: "textbox", tag: "input", name: "Search", ctx: ["form:search flights"] }]).ok, false);
});
check("the in-page library source is self-contained and syntactically valid", () => {
  const src = P.pageLibSource();
  assert.doesNotThrow(() => new Function(`return ${src.replace("(() => {", "(() => { return 1;")}`));
  for (const fn of ["normText", "nameTokens", "looksGenerated", "scoreCandidate", "pickBest", "installPageLib"]) assert.ok(src.includes(`function ${fn}(`), fn);
});

// ------------------------------------------------------------------ visual math
console.log("visual: grids and signatures");
const W = V.GRID_W, H = V.GRID_H;
const flat = (v) => new Uint8Array(W * H).fill(v);
check("boxDownsample averages luminance per cell", () => {
  // 4x2 RGBA image: left half white, right half black -> 2x1 grid [255, 0]
  const rgba = new Uint8Array(4 * 2 * 4);
  for (let y = 0; y < 2; y++) for (let x = 0; x < 4; x++) { const p = (y * 4 + x) * 4; const v = x < 2 ? 255 : 0; rgba[p] = rgba[p + 1] = rgba[p + 2] = v; rgba[p + 3] = 255; }
  assert.deepEqual([...V.boxDownsample(rgba, 4, 2, 2, 1)], [255, 0]);
});
check("identical screens → no change; noise below the cell threshold is ignored", () => {
  const a = flat(200), b = flat(200);
  for (let i = 0; i < b.length; i += 7) b[i] += 5; // JPEG-ish noise
  const d = V.diffGrids(a, b);
  assert.equal(d.cells, 0);
  assert.equal(V.classifyChange(d.frac), "none");
});
check("a panel opening is a LOCAL change with the right bounding box", () => {
  const a = flat(240), b = flat(240);
  for (let y = 10; y < 16; y++) for (let x = 8; x < 20; x++) b[y * W + x] = 90; // dropdown under a field
  const d = V.diffGrids(a, b);
  assert.equal(V.classifyChange(d.frac), "local");
  assert.ok(Math.abs(d.bbox.x0 - 8 / W) < 1e-9 && Math.abs(d.bbox.y1 - 16 / H) < 1e-9, JSON.stringify(d.bbox));
});
check("a new page is a MAJOR change", () => {
  const a = flat(240), b = flat(240);
  for (let i = 0; i < b.length; i++) if (i % 2) b[i] = 40;
  assert.equal(V.classifyChange(V.diffGrids(a, b).frac), "major");
});
check("the agent's own cursor is masked out and never counts as a page change", () => {
  const a = flat(240), b = flat(240);
  const vp = { w: 1536, h: 864 };
  const cx = Math.floor((700 / vp.w) * W), cy = Math.floor((400 / vp.h) * H);
  b[cy * W + cx] = 30; b[cy * W + cx + 1] = 30; // cursor sprite + ripple
  assert.equal(V.diffGrids(a, b).cells, 2);
  const mask = V.maskAround([{ x: 700, y: 400 }], vp);
  assert.equal(V.diffGrids(a, b, { mask }).cells, 0);
});
check("mismatched grids are reported invalid instead of throwing", () => {
  assert.equal(V.diffGrids(flat(1), new Uint8Array(3)).invalid, true);
});
check("target signature: same look ≈ 0, small brightness drift tolerated, different control far", () => {
  const n = V.SIG_W * V.SIG_H;
  const btn = new Uint8Array(n).fill(60); for (let i = 40; i < 90; i++) btn[i] = 230; // dark button, light label
  const drift = btn.map((v) => Math.min(255, v + 6));
  const other = new Uint8Array(n).fill(235); for (let i = 10; i < 30; i++) other[i] = 80;
  assert.equal(V.sigVerdict(V.sigDistance(btn, btn)), "same");
  assert.equal(V.sigVerdict(V.sigDistance(V.toB64(btn), V.toB64(drift))), "same");
  assert.equal(V.sigVerdict(V.sigDistance(btn, other)), "different");
  assert.equal(V.sigVerdict(V.sigDistance(btn, new Uint8Array(3))), "unknown");
});
check("a dark-theme flip is a real visual difference (offset removal is capped)", () => {
  const n = V.SIG_W * V.SIG_H;
  const light = new Uint8Array(n).fill(240), dark = new Uint8Array(n).fill(30);
  assert.equal(V.sigVerdict(V.sigDistance(light, dark)), "different");
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
