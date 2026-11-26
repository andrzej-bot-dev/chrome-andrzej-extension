#!/usr/bin/env node
// flame-trace: deterministic unit test for lib/trace.js's Tracer, plus a
// wiring smoke test that exercises the REAL click/fill code paths in
// lib/cdp.js (via its prototype, chrome stubbed — same pattern as
// scripts/nav-humanize.test.mjs) and asserts the expected span names/cats/
// hierarchy actually show up. Run with `node scripts/trace.test.mjs`.
import assert from "node:assert/strict";
import { Tracer } from "../lib/trace.js";

globalThis.chrome = { debugger: { onDetach: { addListener() {} }, onEvent: { addListener() {}, removeListener() {} } } };
const { CDPController } = await import("../lib/cdp.js");

let pass = 0, fail = 0;
async function check(name, fn) {
  try { await fn(); pass++; console.log(`  ok — ${name}`); }
  catch (e) { fail++; console.error(`  FAIL — ${name}\n    ${e.stack || e.message}`); }
}

// ------------------------------------------------------------------ Tracer

console.log("Tracer: start/end basic span");
await check("end() records sid/pid/name/cat/t0/dur, dur >= 0", () => {
  const t = new Tracer();
  const span = t.start("tool.click", "action", { tool: "click" });
  span.end({ ok: true });
  const [s] = t.flush();
  assert.equal(s.name, "tool.click");
  assert.equal(s.cat, "action");
  assert.equal(s.pid, null);
  assert.equal(typeof s.t0, "number");
  assert.ok(s.dur >= 0);
  assert.deepEqual(s.meta, { tool: "click", ok: true });
});

await check("end() is idempotent — calling twice doesn't double-push", () => {
  const t = new Tracer();
  const span = t.start("a", "action");
  span.end();
  span.end();
  assert.equal(t.flush().length, 1);
});

console.log("\nTracer: span() records an already-measured span directly");
await check("span() pushes immediately with the given t0/dur", () => {
  const t = new Tracer();
  const sid = t.span("click.move", "mouse", 1000, 42, { points: 5 });
  const [s] = t.flush();
  assert.equal(s.sid, sid);
  assert.equal(s.t0, 1000);
  assert.equal(s.dur, 42);
  assert.equal(s.meta.points, 5);
});

await check("span() clamps a negative dur to 0", () => {
  const t = new Tracer();
  t.span("x", "action", 1000, -5);
  assert.equal(t.flush()[0].dur, 0);
});

console.log("\nTracer: nesting via pid builds a hierarchy");
await check("child spans carry the parent's sid as pid", () => {
  const t = new Tracer();
  const root = t.start("tool.fill", "action");
  const child1 = t.span("type.focus", "type", Date.now(), 5, {}, root.sid);
  const child2 = t.start("type.chars", "type", {}, root.sid);
  const grandchild = t.span("type.char", "type", Date.now(), 1, { ch: "a" }, child2.sid);
  child2.end();
  root.end();
  const spans = t.flush();
  const byName = Object.fromEntries(spans.map((s) => [s.name, s]));
  assert.equal(byName["type.focus"].pid, byName["tool.fill"].sid);
  assert.equal(byName["type.chars"].pid, byName["tool.fill"].sid);
  assert.equal(byName["type.char"].pid, byName["type.chars"].sid);
  assert.equal(child1, byName["type.focus"].sid);
  assert.equal(grandchild, byName["type.char"].sid);
});

console.log("\nTracer: scope()/attach() bind a default pid");
await check("scope(pid).start/.span default to the bound pid", () => {
  const t = new Tracer();
  const root = t.start("tool.click", "action");
  const scoped = t.attach(root.sid);
  const child = scoped.start("click.move", "mouse");
  child.end();
  scoped.span("click.dwell", "mouse", Date.now(), 10);
  root.end();
  const spans = t.flush();
  const dwell = spans.find((s) => s.name === "click.dwell");
  const move = spans.find((s) => s.name === "click.move");
  assert.equal(dwell.pid, root.sid);
  assert.equal(move.pid, root.sid);
});

console.log("\nTracer: flush() drains and clears the buffer");
await check("flush() returns everything then empties the buffer", () => {
  const t = new Tracer();
  t.span("a", "action", Date.now(), 1);
  t.span("b", "action", Date.now(), 1);
  assert.equal(t.flush().length, 2);
  assert.equal(t.flush().length, 0);
});

console.log("\nTracer: cap at 5000 spans, overflow collapses into one aggregate span");
await check("pushing 5010 spans never exceeds the 5000 cap and surfaces one overflow span with dropped > 0", () => {
  const t = new Tracer({ maxSpans: 5000 });
  for (let i = 0; i < 5010; i++) t.span(`s${i}`, "action", Date.now(), 1);
  const spans = t.flush();
  assert.equal(spans.length, 5000);
  const overflow = spans.find((s) => s.name === "overflow");
  assert.ok(overflow, "expected an overflow span");
  assert.ok(overflow.meta.dropped > 0, "expected at least one dropped span recorded");
  // Every span other than the marker itself is a real, retained span.
  assert.equal(spans.filter((s) => s.name !== "overflow").length, 4999);
});

await check("a maxSpans:10 tracer overflows after 10 pushes, not before", () => {
  const t = new Tracer({ maxSpans: 10 });
  for (let i = 0; i < 9; i++) t.span(`s${i}`, "action", Date.now(), 1);
  assert.equal(t.flush().length, 9, "no overflow yet at 9/10");
});

console.log("\nTracer: meta trimming keeps spans under ~2KB");
await check("a small array is left untouched (trimming only kicks in once meta actually exceeds the cap)", () => {
  const t = new Tracer();
  t.span("click.move", "mouse", Date.now(), 100, { points: 40, perPointMs: Array.from({ length: 40 }, (_, i) => i) });
  const [s] = t.flush();
  assert.equal(s.meta.perPointMs.length, 40);
});

await check("a long array field that pushes meta over ~2KB is trimmed to 20 entries + a '…+N more' marker", () => {
  const t = new Tracer();
  const perPointMs = Array.from({ length: 300 }, (_, i) => `item-${i}-padding-xxxxxxxxxx`);
  t.span("click.move", "mouse", Date.now(), 100, { points: 300, perPointMs });
  const [s] = t.flush();
  assert.ok(JSON.stringify(s.meta).length <= 2048, `meta too big: ${JSON.stringify(s.meta).length} bytes`);
  assert.equal(s.meta.perPointMs.length, 21); // 20 kept + 1 marker string
  assert.equal(s.meta.points, 300, "non-array fields survive trimming");
});

await check("a meta object that's still too big after array-trim falls back to a truncated preview", () => {
  const t = new Tracer();
  const huge = { blob: "x".repeat(5000) };
  t.span("extract", "action", Date.now(), 10, huge);
  const [s] = t.flush();
  assert.ok(s.meta.truncated, "expected {truncated:true}");
  assert.ok(JSON.stringify(s.meta).length <= 2048);
});

await check("null meta stays null, no crash", () => {
  const t = new Tracer();
  t.span("wait", "wait", Date.now(), 5, null);
  assert.equal(t.flush()[0].meta, null);
});

// ------------------------------------------------------------------ trace-live: onOpen/onClose

console.log("\nTracer: trace-live onOpen/onClose fire immediately, alongside the batch");
await check("start()/end(): onOpen fires at start() with t0, onClose fires at end() with t1 >= t0", () => {
  const opens = [], closes = [];
  const t = new Tracer({
    onOpen: (sid, pid, name, cat, t0) => opens.push({ sid, pid, name, cat, t0 }),
    onClose: (sid, t1, meta) => closes.push({ sid, t1, meta }),
  });
  const span = t.start("llm.fetch", "llm", { model: "x" }, "root1");
  // onOpen must have fired already — before any "work" happens — and onClose must not have yet.
  assert.equal(opens.length, 1);
  assert.equal(closes.length, 0);
  assert.deepEqual(opens[0], { sid: span.sid, pid: "root1", name: "llm.fetch", cat: "llm", t0: opens[0].t0 });
  span.end({ ok: true });
  assert.equal(closes.length, 1);
  assert.equal(closes[0].sid, span.sid);
  assert.ok(closes[0].t1 >= opens[0].t0, "t1 must be >= t0");
  assert.deepEqual(closes[0].meta, { model: "x", ok: true });
  // The batch buffer is unaffected by the live hooks.
  const [s] = t.flush();
  assert.equal(s.sid, span.sid);
});

await check("end() idempotency also applies to onClose — second end() call doesn't refire it", () => {
  let closeCount = 0;
  const t = new Tracer({ onClose: () => closeCount++ });
  const span = t.start("a", "action");
  span.end();
  span.end();
  assert.equal(closeCount, 1);
});

await check("span() (after-the-fact) emits onOpen then onClose right away, t1 = t0 + dur", () => {
  const opens = [], closes = [];
  const t = new Tracer({
    onOpen: (sid, pid, name, cat, t0) => opens.push({ sid, pid, name, cat, t0 }),
    onClose: (sid, t1, meta) => closes.push({ sid, t1, meta }),
  });
  const t0 = 1000;
  const sid = t.span("click.move", "mouse", t0, 42, { points: 5 }, "root2");
  assert.equal(opens.length, 1);
  assert.equal(closes.length, 1);
  assert.deepEqual(opens[0], { sid, pid: "root2", name: "click.move", cat: "mouse", t0 });
  assert.equal(closes[0].sid, sid);
  assert.equal(closes[0].t1, 1042);
  assert.deepEqual(closes[0].meta, { points: 5 });
});

await check("no onOpen/onClose callbacks given: start/end and span() work with zero exceptions", () => {
  const t = new Tracer();
  const span = t.start("a", "action");
  span.end();
  t.span("b", "action", Date.now(), 1);
  assert.equal(t.flush().length, 2);
});

await check("batch flush() still returns every completed span even with live hooks attached", () => {
  const t = new Tracer({ onOpen: () => {}, onClose: () => {} });
  const a = t.start("a", "action");
  const b = t.start("b", "action");
  a.end();
  b.end();
  t.span("c", "action", Date.now(), 1);
  const spans = t.flush();
  assert.equal(spans.length, 3);
  assert.deepEqual(spans.map((s) => s.name).sort(), ["a", "b", "c"]);
});

// ------------------------------------------------------------------ wiring: click

console.log("\nwiring: clickByRef (idle mode, non-link element) emits the full click.* span tree");
{
  function fakeCdpForClick() {
    const c = Object.create(CDPController.prototype);
    c._lastCursor = new Map();
    c.calls = [];
    c.getElementCoords = async () => ({ ok: true, x: 10, y: 20, vw: 1280, vh: 800, desc: 'button "go"' });
    c.send = async (tabId, method, params) => {
      c.calls.push({ method, params });
      if (method === "Runtime.evaluate" && /isLink: true/.test(params?.expression || "")) {
        return { result: { value: { ok: true, isLink: false } } };
      }
      return { result: { value: { ok: true } } };
    };
    return c;
  }

  await check("tracer attached: click.resolve/move/dwell/down/wait/flush all appear, nested under the given pid", async () => {
    const t = new Tracer();
    const cdp = fakeCdpForClick();
    cdp.tracer = t;
    const parentPid = "root1";
    const res = await cdp.clickByRef.call(cdp, 1, "ref_1", { pid: parentPid, waitMode: "idle" });
    assert.equal(res.ok, true);
    const spans = t.flush();
    const names = spans.map((s) => s.name);
    for (const expected of ["click.resolve", "click.move", "click.dwell", "click.down", "click.wait", "click.flush"]) {
      assert.ok(names.includes(expected), `missing span ${expected} — got [${names.join(", ")}]`);
    }
    assert.ok(spans.every((s) => s.pid === parentPid), "every click.* span must carry the caller's pid");
    const move = spans.find((s) => s.name === "click.move");
    assert.equal(move.cat, "mouse");
    assert.ok(move.meta.points > 0, "click.move meta.points should be the bezier point count");
    assert.ok(Array.isArray(move.meta.perPointMs), "click.move meta.perPointMs should list per-step delays");
    const wait = spans.find((s) => s.name === "click.wait");
    assert.equal(wait.meta.mode, "idle");
  });

  await check("no tracer attached (side-panel chat shape): click still works, zero spans, zero error", async () => {
    const cdp = fakeCdpForClick();
    // cdp.tracer intentionally left unset (null, per CDPController's constructor default)
    const res = await cdp.clickByRef.call(cdp, 1, "ref_1", { waitMode: "idle" });
    assert.equal(res.ok, true);
  });
}

// ------------------------------------------------------------------ wiring: fill/type

console.log("\nwiring: fillByRef emits type.focus -> type.chars -> [type.char ...] -> type.enter");
{
  function fakeCdpForFill({ hasContent = false } = {}) {
    const c = Object.create(CDPController.prototype);
    c._lastCursor = new Map();
    c.getElementCoords = async () => ({ ok: true, x: 10, y: 20, desc: 'input "q"' });
    c.send = async (tabId, method, params) => {
      if (method === "Runtime.evaluate") return { result: { value: { ok: true, focused: true, editable: true, hasContent, mac: false } } };
      return {};
    };
    c.pressKey = async () => ({ ok: true });
    return c;
  }

  await check("type.focus, type.chars (parent) with one type.char per character, type.enter when pressEnter", async () => {
    const t = new Tracer();
    const cdp = fakeCdpForFill();
    cdp.tracer = t;
    const parentPid = "root2";
    const res = await cdp.fillByRef.call(cdp, 1, "ref_1", "hi", { pressEnter: true, pid: parentPid });
    assert.equal(res.ok, true);
    const spans = t.flush();
    const byName = (n) => spans.filter((s) => s.name === n);
    assert.equal(byName("type.focus").length, 1);
    assert.equal(byName("type.chars").length, 1);
    assert.equal(byName("type.char").length, 2, "one type.char per character of \"hi\"");
    assert.equal(byName("type.enter").length, 1);

    const focus = byName("type.focus")[0];
    const chars = byName("type.chars")[0];
    const enter = byName("type.enter")[0];
    assert.equal(focus.pid, parentPid);
    assert.equal(chars.pid, parentPid);
    assert.equal(enter.pid, parentPid);
    for (const ch of byName("type.char")) {
      assert.equal(ch.pid, chars.sid, "type.char must nest under type.chars, not the tool root");
      assert.ok(["key", "insertText"].includes(ch.meta.via));
      assert.ok(typeof ch.meta.ch === "string" && ch.meta.ch.length === 1);
    }
  });

  await check("no tracer attached: fill still works, zero spans, zero error", async () => {
    const cdp = fakeCdpForFill();
    const res = await cdp.fillByRef.call(cdp, 1, "ref_1", "hi");
    assert.equal(res.ok, true);
  });
}

console.log(`\n${pass} passed, ${fail} failed.`);
if (fail > 0) process.exit(1);
