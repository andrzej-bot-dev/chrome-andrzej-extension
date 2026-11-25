#!/usr/bin/env node
// nav-humanize: deterministic unit tests for lib/tools.js's same-site navigate
// guard (sameSiteNavGuard), the removed `eval` tool's redirect error, and
// lib/cdp/injected.js's extractSource() canned extractors. Plain assertions +
// a tiny runner (no test framework dependency, same convention as
// scripts/checkout-block.test.mjs / scripts/humanize.test.mjs) — run with
// `node scripts/nav-humanize.test.mjs`. Exits non-zero on any failure.
//
// lib/tools.js references the `chrome` global at module scope (via cdp.js's
// chrome.debugger listeners), so a minimal stub is installed before the
// dynamic import — the guard/dispatch logic under test never touches
// chrome.* directly for these specific calls.
import assert from "node:assert/strict";

globalThis.chrome = { debugger: { onDetach: { addListener() {} }, onEvent: { addListener() {} } } };

const { BrowserTools } = await import("../lib/tools.js");
const { CDPController } = await import("../lib/cdp.js");
const { extractSource } = await import("../lib/cdp/injected.js");

let pass = 0, fail = 0;
async function check(name, fn) {
  try { await fn(); pass++; console.log(`  ok — ${name}`); }
  catch (e) { fail++; console.error(`  FAIL — ${name}\n    ${e.message}`); }
}

/** A real BrowserTools instance (via its prototype) with only the bits that
 *  touch chrome platform APIs stubbed out. */
function fakeTools({ taskGoal = "" } = {}) {
  const t = Object.create(BrowserTools.prototype);
  t.policy = { blockCheckout: true };
  t.taskGoal = taskGoal;
  return t;
}

// ---------------------------------------------------------------------------
console.log("sameSiteNavGuard: (a) same-site deep-link is refused");
{
  await check("deep link on the SAME site the model harvested itself is blocked", () => {
    const t = fakeTools();
    const res = t.sameSiteNavGuard("https://www.aliexpress.com/search?q=cable", "https://www.aliexpress.com/item/123456.html");
    assert.ok(res && res.ok === false, "expected a refusal object");
    assert.match(res.error, /CLICKING a link\/element/);
    assert.match(res.error, /"back"/);
  });

  await check("subdomain-to-subdomain on the same registrable domain is also blocked", () => {
    const t = fakeTools();
    const res = t.sameSiteNavGuard("https://www.example.com/search", "https://shop.example.com/deep/path");
    assert.ok(res && res.ok === false);
  });
}

console.log("sameSiteNavGuard: (b) same-site ROOT navigate is allowed");
{
  await check("bare site root (typing the domain) is NOT blocked", () => {
    const t = fakeTools();
    const res = t.sameSiteNavGuard("https://www.aliexpress.com/item/123456.html", "https://www.aliexpress.com/");
    assert.equal(res, null);
  });

  await check("root with no trailing slash normalizes the same way (new URL adds it)", () => {
    const t = fakeTools();
    const res = t.sameSiteNavGuard("https://www.aliexpress.com/item/123456.html", "https://www.aliexpress.com");
    assert.equal(res, null);
  });
}

console.log("sameSiteNavGuard: (c) cross-site navigate is allowed");
{
  await check("a different registrable domain is never blocked", () => {
    const t = fakeTools();
    const res = t.sameSiteNavGuard("https://www.aliexpress.com/search?q=cable", "https://www.amazon.com/");
    assert.equal(res, null);
  });

  await check("leaving a blank/new tab is always allowed", () => {
    const t = fakeTools();
    const res = t.sameSiteNavGuard("about:blank", "https://www.aliexpress.com/item/123456.html");
    assert.equal(res, null);
  });

  await check("a deep-link that was given verbatim in the task goal is allowed", () => {
    const t = fakeTools({ taskGoal: "Buy this exact product: https://www.aliexpress.com/item/123456.html please" });
    const res = t.sameSiteNavGuard("https://www.aliexpress.com/search?q=cable", "https://www.aliexpress.com/item/123456.html");
    assert.equal(res, null);
  });

  await check("verbatim-URL match normalizes BOTH sides — a bare domain in the goal matches a scheme+www target", () => {
    const t = fakeTools({ taskGoal: "Buy aliexpress.com/item/123456.html today" });
    const res = t.sameSiteNavGuard("https://www.aliexpress.com/search?q=cable", "https://www.aliexpress.com/item/123456.html");
    assert.equal(res, null);
  });

  await check("a target under a URL explicitly named in the goal IS allowed (bounded prefix, '/'-separated)", () => {
    const t = fakeTools({ taskGoal: "Browse aliexpress.com/item for deals" });
    const res = t.sameSiteNavGuard("https://www.aliexpress.com/search?q=cable", "https://www.aliexpress.com/item/123456.html");
    assert.equal(res, null);
  });

  await check("BLOCKER FIX — a numeric-id PREFIX COLLISION with a goal URL is still refused (no bare substring match)", () => {
    // The goal names a specific item (1005006640618029); a target that merely
    // shares the leading digits ("100500") must NOT be whitelisted just
    // because it happens to be a textual substring of the real goal URL.
    const t = fakeTools({ taskGoal: "Buy aliexpress.com/item/1005006640618029.html please" });
    const res = t.sameSiteNavGuard("https://www.aliexpress.com/search?q=cable", "https://www.aliexpress.com/item/100500");
    assert.ok(res && res.ok === false, "expected a refusal — this is a DIFFERENT item id, not a sub-path");
  });

  await check("BLOCKER FIX — an unrelated target that happens to be a substring of goal prose is still refused", () => {
    const t = fakeTools({ taskGoal: "Please research aliexpress.com/item/9999 and summarize it" });
    const res = t.sameSiteNavGuard("https://www.aliexpress.com/search?q=cable", "https://www.aliexpress.com/item");
    assert.ok(res && res.ok === false, "target is a substring of the goal text but not a named/complete URL token match");
  });
}

console.log("sameSiteNavGuard: (c2) pinned worker lanes are exempt entirely, and scopedTo() carries taskGoal");
{
  await check("a pinned (worker) instance's guard never blocks a same-site deep link, even with no matching goal", () => {
    const t = fakeTools();
    t.pinnedTabId = 42;
    const res = t.sameSiteNavGuard("https://www.aliexpress.com/search?q=cable", "https://www.aliexpress.com/item/123456.html");
    assert.equal(res, null);
  });

  await check("scopedTo() carries the root instance's taskGoal onto the returned worker instance", () => {
    const t = fakeTools({ taskGoal: "Buy aliexpress.com/item/123456.html today" });
    t.groupId = 1;
    t.getLastActiveTabId = () => null;
    t.cdp = Object.create(CDPController.prototype);
    const scoped = t.scopedTo(99);
    assert.equal(scoped.pinnedTabId, 99);
    assert.equal(scoped.taskGoal, t.taskGoal);
  });
}

console.log("_dispatch: (d) eval (and its old aliases) are rejected with a pointer to extract");
{
  for (const name of ["eval", "evaluate", "run_js", "execute", "javascript", "eval_js"]) {
    await check(`"${name}" is rejected, not executed`, async () => {
      const t = fakeTools();
      const res = await t._dispatch(name, { code: "document.title" });
      assert.equal(res.ok, false);
      assert.match(res.error, /extract/);
      assert.match(res.error, /eval/i);
    });
  }
}

console.log("_dispatch: (d2) BLOCKER FIX — eval_js never reaches the content script (no free-form JS execution)");
{
  await check("eval_js is rejected by _dispatch's switch, never routed through sendToContent", async () => {
    const t = fakeTools();
    t.sendToContent = () => { throw new Error("must not route eval_js to the content script"); };
    const res = await t._dispatch("eval_js", { code: "document.title = 'pwned'" });
    assert.equal(res.ok, false);
    assert.match(res.error, /eval/i);
  });
}

// ---------------------------------------------------------------------------
// (g) BLOCKER FIX — new_tab goes through the same sameSiteNavGuard() as
// navigate(), and the resulting tab creation is a fake chrome.tabs stub so we
// can assert whether chrome.tabs.create was actually called.
function installTabsStub() {
  const calls = { created: [], grouped: [] };
  const tabsById = new Map();
  let nextId = 100;
  globalThis.chrome.tabs = {
    create: async (opts) => {
      const id = nextId++;
      const tab = { id, url: opts.url || "about:blank", windowId: opts.windowId };
      tabsById.set(id, tab);
      calls.created.push(opts);
      return tab;
    },
    group: async (opts) => { calls.grouped.push(opts); },
    get: async (id) => tabsById.get(id),
  };
  return calls;
}

function fakeToolsForNewTab(currentUrl) {
  const t = fakeTools();
  t.groupId = 1;
  t.getTargetTab = async () => ({ id: 1, url: currentUrl, windowId: 1 });
  t.onTabCreated = null;
  t.waitForTabLoad = async () => {};
  return t;
}

console.log("new_tab: (g) BLOCKER FIX — same-site deep link via new_tab is refused, cross-site/worker-lane is allowed");
{
  await check("new_tab to a same-site deep link is refused — same guard+message as navigate", async () => {
    const t = fakeToolsForNewTab("https://www.aliexpress.com/search?q=cable");
    const calls = installTabsStub();
    const res = await t.newTab({ url: "https://www.aliexpress.com/item/999.html" });
    assert.equal(res.ok, false);
    assert.match(res.error, /CLICKING a link\/element/);
    assert.match(res.error, /"back"/);
    assert.equal(calls.created.length, 0, "the tab must never actually be created once refused");
  });

  await check("new_tab to a different domain is allowed and does NOT hijack _workerTabId", async () => {
    const t = fakeToolsForNewTab("https://www.aliexpress.com/search?q=cable");
    const calls = installTabsStub();
    const res = await t.newTab({ url: "https://www.amazon.com/" });
    assert.equal(res.ok, true);
    assert.equal(calls.created.length, 1);
    assert.equal(t._workerTabId, undefined, "a model-facing new_tab must never set _workerTabId");
  });

  await check("new_tab with no url (blank tab) is allowed, same as sameSiteNavGuard's blank-target rule", async () => {
    const t = fakeToolsForNewTab("https://www.aliexpress.com/search?q=cable");
    const calls = installTabsStub();
    const res = await t.newTab({});
    assert.equal(res.ok, true);
    assert.equal(calls.created.length, 1);
  });

  await check("_dispatch strips any model-supplied 'worker' field — new_tab{worker:true} from a tool call still can't set _workerTabId", async () => {
    const t = fakeToolsForNewTab("https://www.aliexpress.com/search?q=cable");
    installTabsStub();
    const res = await t._dispatch("new_tab", { url: "https://www.amazon.com/", worker: true });
    assert.equal(res.ok, true);
    assert.equal(t._workerTabId, undefined, "worker:true must only take effect via the internal newTab({worker:true}) call, never via model args");
  });

  await check("an internal worker-spawn lane calling newTab({worker:true}) directly DOES set _workerTabId", async () => {
    const t = fakeToolsForNewTab("https://www.aliexpress.com/search?q=cable");
    installTabsStub();
    const res = await t.newTab({ url: "https://www.amazon.com/", worker: true });
    assert.equal(res.ok, true);
    assert.equal(typeof t._workerTabId, "number", "worker:true must set _workerTabId to the created tab's id");
  });

  await check("a parallel worker-lane tab (spawnWorkerTab) does not go through the model same-site guard at all", async () => {
    const t = fakeToolsForNewTab("https://www.aliexpress.com/search?q=cable");
    const calls = installTabsStub();
    // spawnWorkerTab is used by parallel research lanes — it may deep-link on
    // the SAME site the group is currently on (read-only researcher), unlike
    // the model-facing new_tab tool which must clear sameSiteNavGuard().
    const tabId = await t.spawnWorkerTab("https://www.aliexpress.com/item/999.html");
    assert.equal(calls.created.length, 1, "spawnWorkerTab must create the tab even for a same-site deep link");
    assert.notEqual(tabId, undefined);
    assert.equal(t._workerTabId, undefined, "spawnWorkerTab must never hijack the group's single _workerTabId");
  });
}

console.log("new_tab: (h) BLOCKER FIX — zero-checkout policy also applies to new_tab, not just navigate/click/fill/drag");
{
  await check("new_tab to a checkout-looking URL is refused via _dispatch, tab never created", async () => {
    const t = fakeToolsForNewTab("https://shop.example.com/wishlist");
    const calls = installTabsStub();
    const res = await t._dispatch("new_tab", { url: "https://shop.example.com/checkout/payment" });
    assert.equal(res.ok, false);
    assert.ok(res.blocked, "expected blocked:true");
    assert.match(res.error, /checkout\/payment/);
    assert.equal(calls.created.length, 0, "the tab must never actually be created once blocked");
  });

  await check("new_tab to an ordinary URL is still allowed", async () => {
    const t = fakeToolsForNewTab("https://shop.example.com/wishlist");
    const calls = installTabsStub();
    const res = await t._dispatch("new_tab", { url: "https://www.amazon.com/" });
    assert.equal(res.ok, true);
    assert.equal(calls.created.length, 1);
  });
}

// ---------------------------------------------------------------------------
// (e) extract kinds on a static HTML fixture — a minimal hand-rolled DOM
// shim (no jsdom dependency, matching this repo's zero-dependency test
// convention) that implements just the querySelector surface extractSource()
// actually uses, so the REAL extraction script runs against REAL markup.

const FIXTURE_HTML = `<html><head>
<title>Fixture Page</title>
<link rel="canonical" href="https://example.com/canonical">
<meta name="description" content="A fixture description">
<meta property="og:title" content="OG Title">
<meta property="og:image" content="https://example.com/img.png">
<script type="application/ld+json">{"@type":"Product","name":"Widget"}</script>
<script type="application/ld+json">not valid json</script>
<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"foo":"bar"}}}</script>
</head>
<body>
<h1>Main Heading</h1>
<h1>Second Heading</h1>
<p>Some readable paragraph text.</p>
<a href="https://example.com/a">Link A</a>
<a href="https://example.com/b">Link B</a>
<a href="javascript:void(0)">JS Link (skipped)</a>
<table>
<tr><th>Col1</th><th>Col2</th></tr>
<tr><td>1</td><td>2</td></tr>
</table>
</body></html>`;

class FakeEl {
  constructor(tag, attrs = {}) {
    this._tag = tag.toLowerCase();
    this.tagName = this._tag.toUpperCase();
    this.attrs = attrs;
    this.children = [];
    this._text = null;
  }
  appendChild(c) { this.children.push(c); return c; }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; }
  get href() { return this.attrs.href; }
  get textContent() { return this._text != null ? this._text : this.children.map((c) => c.textContent).join(""); }
  set textContent(v) { this._text = v; }
  get innerText() { return this.textContent; }
  _descendants() {
    const out = [];
    for (const c of this.children) { out.push(c); out.push(...c._descendants()); }
    return out;
  }
  querySelectorAll(selStr) {
    const sels = selStr.split(",").map((s) => parseSimpleSelector(s.trim()));
    return this._descendants().filter((n) => n._tag !== "#text" && sels.some((s) => matchEl(n, s)));
  }
  querySelector(selStr) { return this.querySelectorAll(selStr)[0] || null; }
}

function textNode(text) {
  const n = new FakeEl("#text");
  n._text = text;
  return n;
}

function parseSimpleSelector(sel) {
  const attrs = [];
  const tagMatch = sel.match(/^[a-zA-Z0-9]+/);
  const tag = tagMatch ? tagMatch[0].toLowerCase() : "";
  const attrRe = /\[([a-zA-Z0-9:_-]+)(?:(\^?=)"([^"]*)")?\]/g;
  let m;
  while ((m = attrRe.exec(sel))) attrs.push({ name: m[1], op: m[2] || null, value: m[3] });
  return { tag, attrs };
}

function matchEl(n, sel) {
  if (sel.tag && n._tag !== sel.tag) return false;
  for (const a of sel.attrs) {
    const v = n.getAttribute(a.name);
    if (v == null) return false;
    if (a.op === "=" && v !== a.value) return false;
    if (a.op === "^=" && !v.startsWith(a.value)) return false;
  }
  return true;
}

function parseHTML(html) {
  const VOID = new Set(["meta", "link", "br", "img", "input", "hr"]);
  const RAWTEXT = new Set(["script", "title"]);
  const root = new FakeEl("#root");
  const stack = [root];
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      const text = html.slice(i);
      if (text.trim()) stack[stack.length - 1].appendChild(textNode(text));
      break;
    }
    if (lt > i) {
      const text = html.slice(i, lt);
      if (text.trim()) stack[stack.length - 1].appendChild(textNode(text));
    }
    if (html[lt + 1] === "/") {
      const end = html.indexOf(">", lt);
      const tag = html.slice(lt + 2, end).trim().toLowerCase();
      for (let j = stack.length - 1; j > 0; j--) {
        if (stack[j]._tag === tag) { stack.length = j; break; }
      }
      i = end + 1;
      continue;
    }
    const end = html.indexOf(">", lt);
    const tagContent = html.slice(lt + 1, end);
    const selfClose = tagContent.trim().endsWith("/");
    const cleaned = selfClose ? tagContent.trim().slice(0, -1) : tagContent;
    const tagNameMatch = cleaned.match(/^([a-zA-Z][a-zA-Z0-9]*)/);
    const tag = tagNameMatch[1].toLowerCase();
    const attrsStr = cleaned.slice(tagNameMatch[0].length);
    const attrs = {};
    const attrRe = /([a-zA-Z0-9:_-]+)(?:\s*=\s*"([^"]*)")?/g;
    let am;
    while ((am = attrRe.exec(attrsStr))) {
      if (!am[1]) continue;
      attrs[am[1]] = am[2] !== undefined ? am[2] : "";
    }
    const el = new FakeEl(tag, attrs);
    stack[stack.length - 1].appendChild(el);
    i = end + 1;
    if (RAWTEXT.has(tag) && !selfClose) {
      const closeTag = `</${tag}>`;
      const closeIdx = html.indexOf(closeTag, i);
      el.textContent = closeIdx === -1 ? html.slice(i) : html.slice(i, closeIdx);
      i = closeIdx === -1 ? html.length : closeIdx + closeTag.length;
      continue;
    }
    if (!VOID.has(tag) && !selfClose) stack.push(el);
  }
  return root;
}

function buildFakeDocument(root) {
  const desc = root._descendants();
  const titleEl = desc.find((n) => n._tag === "title");
  const bodyEl = desc.find((n) => n._tag === "body");
  return {
    title: titleEl ? titleEl.textContent : "",
    body: bodyEl || null,
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    querySelector: (sel) => root.querySelector(sel),
    getElementById: (id) => desc.find((n) => n.getAttribute("id") === id) || null,
  };
}

function runExtract(kind) {
  const root = parseHTML(FIXTURE_HTML);
  const document = buildFakeDocument(root);
  const location = { href: "https://example.com/fixture" };
  const fn = new Function("document", "location", `return ${extractSource(kind)};`);
  return fn(document, location);
}

console.log("extract: (e) each kind returns shape-valid data on a static HTML fixture");
{
  await check("json_ld: parses the valid block, skips the malformed one", () => {
    const res = runExtract("json_ld");
    assert.equal(res.ok, true);
    assert.equal(res.kind, "json_ld");
    assert.ok(Array.isArray(res.data), "data should be an array");
    assert.equal(res.data.length, 1, "malformed block must be skipped, not thrown");
    assert.equal(res.data[0].name, "Widget");
  });

  await check("next_data: parses __NEXT_DATA__ JSON", () => {
    const res = runExtract("next_data");
    assert.equal(res.ok, true);
    assert.equal(res.data.props.pageProps.foo, "bar");
  });

  await check("meta: title/canonical/description/og/h1", () => {
    const res = runExtract("meta");
    assert.equal(res.ok, true);
    assert.equal(res.data.title, "Fixture Page");
    assert.equal(res.data.canonical, "https://example.com/canonical");
    assert.equal(res.data.description, "A fixture description");
    assert.equal(res.data.og["og:title"], "OG Title");
    assert.deepEqual(res.data.h1, ["Main Heading", "Second Heading"]);
  });

  await check("links: absolute hrefs, javascript: links filtered out", () => {
    const res = runExtract("links");
    assert.equal(res.ok, true);
    assert.ok(Array.isArray(res.data));
    assert.equal(res.data.length, 2, "the javascript: link must be excluded");
    assert.ok(res.data.every((l) => /^https?:\/\//.test(l.href)));
    assert.ok(res.data.some((l) => l.text === "Link A"));
  });

  await check("tables: rows of cell text, header row included", () => {
    const res = runExtract("tables");
    assert.equal(res.ok, true);
    assert.equal(res.data.length, 1, "one table in the fixture");
    assert.deepEqual(res.data[0], [["Col1", "Col2"], ["1", "2"]]);
  });

  await check("text: readable body text, no markup leaking through", () => {
    const res = runExtract("text");
    assert.equal(res.ok, true);
    assert.equal(typeof res.data, "string");
    assert.ok(res.data.includes("Some readable paragraph text."));
    assert.ok(!res.data.includes("<p>"));
  });
}

console.log("fillByRef: (f) humanized clear-and-type — no synthetic value writes, no synthetic 'change'");
{
  /** A real CDPController (via its prototype) with the browser/debugger
   *  surface stubbed out and every `send()` call recorded, so assertions can
   *  check WHAT was dispatched (clicks, keystrokes, eval) and in what order —
   *  without a real Chrome tab. `hasContent`/`focused` drive the one
   *  Runtime.evaluate state-check fillByRef makes before deciding whether to
   *  clear. */
  function fakeCdp({ hasContent = false, focused = true, editable = true, mac = false } = {}) {
    const c = Object.create(CDPController.prototype);
    c.calls = [];
    c.getElementCoords = async () => ({ ok: true, x: 10, y: 20, desc: 'input "q"' });
    c.clickAtCoords = async (tabId, x, y, opts) => { c.calls.push({ fn: "clickAtCoords", x, y, opts }); };
    c.flashActionType = () => { c.calls.push({ fn: "flashActionType" }); };
    c.humanType = async (tabId, text) => { c.calls.push({ fn: "humanType", text }); };
    c.send = async (tabId, method, params) => {
      c.calls.push({ fn: "send", method, params });
      if (method === "Runtime.evaluate") return { result: { value: { ok: true, focused, editable, hasContent, mac } } };
      return {};
    };
    c.pressKey = async (tabId, key) => { c.calls.push({ fn: "pressKey", key }); return { ok: true, pressed: key }; };
    return c;
  }

  const hasChangeEvent = (calls) => calls.some((c) =>
    c.fn === "send" && c.method === "Runtime.evaluate" && /Event\(['"]change['"]/.test(c.params?.expression || ""));
  // Any assignment to .value (not just the empty-string-clear/setter pattern)
  // is a failure — fillByRef must only ever READ .value for its focus/content
  // state check, never WRITE it. Negative lookahead excludes `==`/`===` reads.
  const hasValueWrite = (calls) => calls.some((c) =>
    c.fn === "send" && c.method === "Runtime.evaluate" && /\.value\s*=(?!=)|nativeInputValueSetter/.test(c.params?.expression || ""));
  const selectAllKeyEvents = (calls) => calls.filter((c) =>
    c.fn === "send" && c.method === "Input.dispatchKeyEvent" && (c.params?.key === "Control" || c.params?.key === "Meta" || c.params?.key === "a"));

  await check("empty input: click → keystrokes, no clear, no synthetic 'change'", async () => {
    const cdp = fakeCdp({ hasContent: false });
    const res = await cdp.fillByRef.call(cdp, 1, "ref_1", "hello");
    assert.equal(res.ok, true);
    const order = cdp.calls.map((c) => c.fn);
    assert.ok(order.indexOf("clickAtCoords") < order.indexOf("humanType"), "click must precede typing");
    assert.equal(selectAllKeyEvents(cdp.calls).length, 0, "nothing to clear — no select-all/delete key events");
    assert.ok(!hasChangeEvent(cdp.calls), "must never dispatch a synthetic 'change' event");
    assert.ok(!hasValueWrite(cdp.calls), "must never write el.value directly");
  });

  await check("non-empty input with clear=true: select-all+Delete via key events, then type", async () => {
    const cdp = fakeCdp({ hasContent: true });
    const res = await cdp.fillByRef.call(cdp, 1, "ref_1", "hello");
    assert.equal(res.ok, true);
    const order = cdp.calls.map((c) => c.fn);
    assert.ok(selectAllKeyEvents(cdp.calls).length > 0, "expected Ctrl/Cmd+A key events");
    const pressKeyCall = cdp.calls.find((c) => c.fn === "pressKey");
    assert.equal(pressKeyCall?.key, "delete", "clear ends with a Delete key press, not a value write");
    const lastSelectAllIdx = order.lastIndexOf("pressKey");
    assert.ok(lastSelectAllIdx < order.indexOf("humanType"), "clearing must happen before typing");
    assert.ok(!hasValueWrite(cdp.calls), "must never write el.value directly, even when clearing");
    assert.ok(!hasChangeEvent(cdp.calls), "must never dispatch a synthetic 'change' event");
  });

  await check("non-empty input with clear=false: no key-based clear, straight to typing", async () => {
    const cdp = fakeCdp({ hasContent: true });
    await cdp.fillByRef.call(cdp, 1, "ref_1", "hello", { clear: false });
    assert.equal(selectAllKeyEvents(cdp.calls).length, 0, "clear:false must skip select-all/delete entirely");
  });

  await check("already-empty input with clear=true: skip clearing, no extra write/input event", () => {
    // hasContent:false mirrors an already-empty field — selectAllAndDelete
    // must not be reached regardless of the clear flag.
    const cdp = fakeCdp({ hasContent: false });
    return cdp.fillByRef.call(cdp, 1, "ref_1", "hello", { clear: true }).then(() => {
      assert.equal(selectAllKeyEvents(cdp.calls).length, 0);
    });
  });

  await check("selectAllAndDelete dispatches Ctrl+A (non-mac) then Delete, no value write", async () => {
    const cdp = fakeCdp();
    await cdp.selectAllAndDelete.call(cdp, 1, { mac: false });
    const keyEvents = cdp.calls.filter((c) => c.fn === "send" && c.method === "Input.dispatchKeyEvent");
    assert.ok(keyEvents.some((c) => c.params.key === "Control"), "expected a Control keydown/keyup");
    assert.ok(keyEvents.some((c) => c.params.key === "a"), "expected the 'a' keydown/keyup");
    assert.ok(!hasValueWrite(cdp.calls));
    const pressKeyCall = cdp.calls.find((c) => c.fn === "pressKey");
    assert.equal(pressKeyCall?.key, "delete");
  });

  await check("selectAllAndDelete dispatches Cmd+A on mac", async () => {
    const cdp = fakeCdp();
    await cdp.selectAllAndDelete.call(cdp, 1, { mac: true });
    const keyEvents = cdp.calls.filter((c) => c.fn === "send" && c.method === "Input.dispatchKeyEvent");
    assert.ok(keyEvents.some((c) => c.params.key === "Meta"), "expected a Meta (Cmd) keydown/keyup on mac");
    assert.ok(!keyEvents.some((c) => c.params.key === "Control"), "must not use Control on mac");
  });
}

console.log("clickByRef: (i) BLOCKER FIX — same-page anchor/JS-router links skip the up-to-1500ms post-click wait");
{
  /** A real CDPController (via its prototype) whose Runtime.evaluate calls are
   *  stubbed by shape (the first, link-info check, returns a fixed isLink
   *  result; everything else — the target="_blank" strip — is a no-op). */
  function fakeCdpForClick({ href } = {}) {
    const c = Object.create(CDPController.prototype);
    c.calls = [];
    c.getElementCoords = async () => ({ ok: true, x: 10, y: 20, desc: 'a "link"' });
    c.clickAtCoords = async () => { c.calls.push({ fn: "clickAtCoords" }); return { ok: true }; };
    c.navigate = async (tabId, url) => { c.calls.push({ fn: "navigate", url }); return { ok: true, url, navigated: true }; };
    c.send = async (tabId, method, params) => {
      if (method === "Runtime.evaluate" && /isLink: true/.test(params?.expression || "")) {
        return { result: { value: { ok: true, isLink: true, href, desc: 'a "link"' } } };
      }
      return { result: { value: null } };
    };
    return c;
  }

  await check("a same-page fragment-only anchor click skips the wait entirely (no navigate fallback, no polling delay)", async () => {
    const beforeUrl = "https://example.com/docs/page";
    globalThis.chrome.tabs = { get: async () => ({ url: beforeUrl }) };
    const cdp = fakeCdpForClick({ href: "https://example.com/docs/page#section-3" });
    const started = Date.now();
    const res = await cdp.clickByRef.call(cdp, 1, "ref_1");
    const elapsed = Date.now() - started;
    assert.equal(res.ok, true);
    assert.ok(cdp.calls.some((c) => c.fn === "clickAtCoords"), "the real click must still happen");
    assert.ok(!cdp.calls.some((c) => c.fn === "navigate"), "must never fall back to Page.navigate for a same-page anchor");
    assert.ok(elapsed < 500, `expected the up-to-1500ms wait to be skipped (took ${elapsed}ms)`);
  });

  await check("an identical href (no fragment at all) is also treated as same-page and skips the wait", async () => {
    const beforeUrl = "https://example.com/docs/page";
    globalThis.chrome.tabs = { get: async () => ({ url: beforeUrl }) };
    const cdp = fakeCdpForClick({ href: "https://example.com/docs/page" });
    const started = Date.now();
    await cdp.clickByRef.call(cdp, 1, "ref_1");
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 500, `expected the up-to-1500ms wait to be skipped (took ${elapsed}ms)`);
  });

  await check("a genuinely different-page link still gets the full poll-then-fallback-navigate treatment", async () => {
    const beforeUrl = "https://example.com/docs/page";
    // URL never actually changes in this fake tab -> must fall back to navigate.
    globalThis.chrome.tabs = { get: async () => ({ url: beforeUrl }) };
    const cdp = fakeCdpForClick({ href: "https://example.com/docs/other-page" });
    const res = await cdp.clickByRef.call(cdp, 1, "ref_1");
    assert.ok(cdp.calls.some((c) => c.fn === "navigate"), "must still fall back to Page.navigate when the real click never moved the tab");
    assert.equal(res.navigated, true);
  });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
