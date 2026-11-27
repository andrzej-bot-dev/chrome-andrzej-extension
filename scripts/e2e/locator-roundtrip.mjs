#!/usr/bin/env node
// LEARN — real-world check of the element locator (lib/learn/pagelib.js).
//
// For every visible interactive element on a real page: capture its
// descriptor (what the recorder does), then find the element again FROM THE
// DESCRIPTOR ALONE (what a replay does), and compare. Three outcomes matter:
//   same       found exactly the element that was described
//   WRONG      found a different element and did NOT flag the match as
//              ambiguous / needing a visual check — a replay would act on the
//              wrong control without knowing (must be ~0)
//   flagged    found another element among lookalikes, but said so
//              (ambiguous / needVisual): the runner then checks its look
//   missed     not found at all (a replay would stop and hand over)
// Also reports how long describe/locate take on that page.
//
//   node scripts/e2e/locator-roundtrip.mjs https://example.com [more urls…]
//   (env: CHROME_BIN; no extension is loaded — only the page library is injected)
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pageLibSource } from "../../lib/learn/pagelib.js";

const urls = process.argv.slice(2);
if (!urls.length) { console.log("usage: node scripts/e2e/locator-roundtrip.mjs <url> [url…]"); process.exit(1); }

function findChrome() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  const base = path.join(os.homedir(), "Library/Caches/ms-playwright");
  try {
    for (const d of fs.readdirSync(base).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
      const p = path.join(base, d, "chrome-mac-arm64", "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
      if (fs.existsSync(p)) return p;
    }
  } catch { /* none */ }
  return null;
}
const bin = findChrome();
if (!bin) { console.log("SKIP: no Chrome for Testing found (set CHROME_BIN)."); process.exit(0); }

const PORT = 9399;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "andrzej-locator-"));
const chrome = spawn(bin, [`--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`, "--no-first-run", "--headless=new", "--disable-gpu-vsync", "--disable-frame-rate-limit", "--window-size=1536,960", "--lang=en-US", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const done = (code) => { try { chrome.kill(); } catch { /* gone */ } setTimeout(() => { fs.rmSync(profile, { recursive: true, force: true }); process.exit(code); }, 400); };

// Runs in the page: describe every visible interactive element, locate it back.
const ROUNDTRIP = `(() => {
  const L = window.__ocxLearn;
  const STD = "a,button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=option],[role=combobox],[role=menuitem],[role=checkbox],[role=radio],[role=switch],[role=textbox],[role=searchbox]";
  const seen = new Set(); const els = [];
  const roots = [document];
  for (let i = 0; i < roots.length && roots.length < 60; i++) for (const e of roots[i].querySelectorAll("*")) if (e.shadowRoot) roots.push(e.shadowRoot);
  for (const root of roots) for (const el of root.querySelectorAll(STD)) {
    if (seen.has(el)) continue; seen.add(el);
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    els.push(el);
    if (els.length >= 400) break;
  }
  const out = { total: els.length, same: 0, wrong: 0, flagged: 0, missed: 0, shadowRoots: roots.length - 1, describeMs: 0, locateMs: 0, samples: [] };
  for (const el of els) {
    const ref = L.refFor(el);
    let t = performance.now();
    const d = L.describe(ref, {});
    out.describeMs += performance.now() - t;
    if (!d.ok) { out.missed++; continue; }
    t = performance.now();
    const loc = L.locate(d.d, {});
    out.locateMs += performance.now() - t;
    if (!loc.ok) { out.missed++; if (out.samples.length < 6) out.samples.push("missed: " + d.d.role + ' "' + String(d.d.name).slice(0, 40) + '" (' + loc.reason + ")"); continue; }
    if (loc.ref === ref) out.same++;
    else if (loc.ambiguous || loc.needVisual) out.flagged++;
    else { out.wrong++; if (out.samples.length < 6) out.samples.push("WRONG: " + d.d.role + ' "' + String(d.d.name).slice(0, 40) + '" score ' + loc.score + " margin " + loc.margin + " why " + loc.why); }
  }
  out.describeMs = Math.round(out.describeMs / Math.max(1, els.length) * 10) / 10;
  out.locateMs = Math.round(out.locateMs / Math.max(1, els.length) * 10) / 10;
  out.nodes = document.querySelectorAll("*").length;
  out.title = document.title.slice(0, 50);
  return out;
})()`;

let bad = 0;
try {
  for (let i = 0; i < 60; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok) break; } catch { /* not up yet */ } await sleep(250); }
  console.log("site".padEnd(44) + "nodes".padStart(7) + "ctrls".padStart(7) + "same".padStart(6) + "flagged".padStart(9) + "missed".padStart(8) + "WRONG".padStart(7) + "  describe/locate ms");
  for (const url of urls) {
    const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${url}`, { method: "PUT" })).json();
    const ws = new WebSocket(t.webSocketDebuggerUrl);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    let n = 0;
    const call = (method, params = {}) => new Promise((res) => { const id = ++n; const h = (ev) => { const m = JSON.parse(ev.data); if (m.id === id) { ws.removeEventListener("message", h); res(m.result || { error: m.error }); } }; ws.addEventListener("message", h); ws.send(JSON.stringify({ id, method, params })); });
    await call("Page.enable");
    for (let i = 0; i < 40; i++) { const r = await call("Runtime.evaluate", { expression: "document.readyState", returnByValue: true }); if (r.result?.value === "complete") break; await sleep(500); }
    await sleep(2500); // let client-side rendering finish
    // A consent wall in front of the real page: decline (the privacy-preserving choice) and wait for the real UI.
    const consent = await call("Runtime.evaluate", { returnByValue: true, expression: `(() => {
      const re = /^(reject all|decline all|odrzuć wszystko|avvisa alla|alle ablehnen|refuse all|only necessary|necessary only)$/i;
      for (const b of document.querySelectorAll("button, [role=button], input[type=submit]")) {
        const t = (b.innerText || b.value || "").trim();
        if (re.test(t) && b.getBoundingClientRect().width > 0) { b.click(); return t; }
      }
      return "";
    })()` });
    if (consent.result?.value) {
      await sleep(1500);
      for (let i = 0; i < 40; i++) { const r = await call("Runtime.evaluate", { expression: "document.readyState", returnByValue: true }); if (r.result?.value === "complete") break; await sleep(500); }
      await sleep(3000);
    }
    await call("Runtime.evaluate", { expression: pageLibSource(), returnByValue: true });
    const r = await call("Runtime.evaluate", { expression: ROUNDTRIP, returnByValue: true });
    const v = r.result?.value;
    if (!v) { console.log(`${url.slice(0, 43).padEnd(44)} — evaluation failed: ${JSON.stringify(r.exceptionDetails?.exception?.description || r.error || r).slice(0, 200)}`); bad++; }
    else {
      console.log(url.replace(/^https?:\/\//, "").slice(0, 43).padEnd(44) + String(v.nodes).padStart(7) + String(v.total).padStart(7) + String(v.same).padStart(6) + String(v.flagged).padStart(9) + String(v.missed).padStart(8) + String(v.wrong).padStart(7) + `  ${v.describeMs} / ${v.locateMs}` + (v.shadowRoots ? `  (${v.shadowRoots} shadow roots)` : "") + `  “${v.title}”`);
      for (const s of v.samples) console.log("     " + s);
      if (v.wrong > 0) bad++;
    }
    ws.close();
    await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {});
  }
} catch (e) { console.error("error:", e); bad++; }
done(bad ? 1 : 0);
