#!/usr/bin/env node
// A tab that renders NO frames (the machine's display is asleep or locked, the
// window is minimised) must slow the agent down, never hang it. Chrome ties two
// things to a rendered frame: the ack of an Input mouseMoved (5 s fallback) and
// Page.captureScreenshot (no fallback at all). lib/cdp.js bounds both; these
// tests pin that down against a stubbed debugger.
//   node scripts/frame-starved.test.mjs
import assert from "node:assert/strict";

globalThis.chrome = { debugger: { onDetach: { addListener() {} }, onEvent: { addListener() {} } } };

const { CDPController } = await import("../lib/cdp.js");
const { BrowserTools } = await import("../lib/tools.js");

let pass = 0, fail = 0;
async function check(name, fn) {
  try { await fn(); pass++; console.log(`  ok — ${name}`); }
  catch (e) { fail++; console.error(`  FAIL — ${name}\n    ${e.stack || e.message}`); }
}

const NEVER = () => new Promise(() => {});
const unhandled = [];
process.on("unhandledRejection", (e) => unhandled.push(e));

/** A CDPController whose debugger answers the way `answer(method, params)` says. */
function controller(answer) {
  const cdp = Object.create(CDPController.prototype);
  cdp._lastCursor = new Map();
  cdp._shotBlindUntil = new Map();
  cdp._moveStarvedUntil = new Map();
  cdp.tracer = null;
  cdp.sent = [];
  cdp.send = (tabId, method, params) => { cdp.sent.push({ tabId, method, params }); return answer(method, params); };
  cdp.updateCursor = () => {};
  return cdp;
}
const moves = (cdp) => cdp.sent.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mouseMoved").map((c) => `${c.params.x},${c.params.y}`);

console.log("mouse moves on a frame-starved tab");
await check("a move whose ack never comes costs a short grace period, not 5 s", async () => {
  const cdp = controller(NEVER);
  const t0 = Date.now();
  const acked = await cdp._mouseMove(1, { x: 10, y: 20 });
  const ms = Date.now() - t0;
  assert.equal(acked, false);
  assert.ok(ms >= 200 && ms < 1000, `waited ${ms} ms`);
  assert.deepEqual(cdp.sent[0].params, { x: 10, y: 20, type: "mouseMoved" });
});
await check("once a move went unacknowledged, the following ones are not waited for at all — until the tab is probed again", async () => {
  const cdp = controller(NEVER);
  assert.equal(await cdp._mouseMove(1, { x: 1, y: 1 }), false); // pays the grace period once
  const t0 = Date.now();
  for (let i = 0; i < 30; i++) assert.equal(await cdp._mouseMove(1, { x: 2 + i, y: 2 }), false);
  assert.ok(Date.now() - t0 < 150, `30 further points took ${Date.now() - t0} ms`);
  assert.equal(moves(cdp).length, 31, "every point is still dispatched, in order");
  // another tab is judged on its own
  const t1 = Date.now();
  await cdp._mouseMove(2, { x: 1, y: 1 });
  assert.ok(Date.now() - t1 >= 200);
  // frames are back: the next probe (after the memo ran out) restores normal, awaited moves
  cdp._moveStarvedUntil.set(1, Date.now() - 1);
  cdp.send = async (tabId, method, params) => { cdp.sent.push({ tabId, method, params }); return {}; };
  assert.equal(await cdp._mouseMove(1, { x: 9, y: 9 }), true);
  assert.equal(cdp._moveStarvedUntil.has(1), false);
});
await check("with frames flowing nothing changes: the ack is awaited and reported", async () => {
  const cdp = controller(async () => ({}));
  const t0 = Date.now();
  assert.equal(await cdp._mouseMove(1, { x: 1, y: 2 }), true);
  assert.ok(Date.now() - t0 < 100);
});
await check("a real failure still surfaces; one that arrives after we stopped waiting is not left unhandled", async () => {
  const dead = controller(async () => { throw new Error("Tab 1 is no longer available"); });
  await assert.rejects(dead._mouseMove(1, { x: 1, y: 2 }), /no longer available/);
  const late = controller(() => new Promise((_, rej) => setTimeout(() => rej(new Error("Detached")), 400)));
  assert.equal(await late._mouseMove(1, { x: 1, y: 2 }), false);
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(unhandled.length, 0, String(unhandled[0]));
});
await check("a hover makes sure the PAGE has seen the pointer: on a starved tab the point is sent once more", async () => {
  const starved = controller(NEVER);
  assert.equal(await starved.moveMouse(1, 300, 200), false);
  assert.deepEqual(moves(starved), ["300,200", "300,200"], "the renderer hands a queued move over only when another input event arrives");
  assert.deepEqual(starved.getLastCursor(1), { x: 300, y: 200 });
  const normal = controller(async () => ({}));
  assert.equal(await normal.moveMouse(1, 300, 200), true);
  assert.deepEqual(moves(normal), ["300,200"]);
});
await check("a humanized trajectory stays fast and ends with the pointer delivered", async () => {
  const starved = controller(NEVER);
  starved._lastCursor.set(1, { x: 396, y: 298 });
  const t0 = Date.now();
  const n = await starved.humanMoveTo(1, 400, 300, { fast: true, visualTrace: false });
  const ms = Date.now() - t0;
  const sent = moves(starved);
  assert.equal(sent.length, n + 1, "every point of the path + the last one repeated");
  assert.equal(sent.at(-1), sent.at(-2));
  assert.ok(ms < 3000, `${n} points took ${ms} ms — a 5 s stall per point would be ${n * 5} s`);
  const normal = controller(async () => ({}));
  normal._lastCursor.set(1, { x: 396, y: 298 });
  const n2 = await normal.humanMoveTo(1, 400, 300, { fast: true, visualTrace: false });
  assert.equal(moves(normal).length, n2, "no repeated point when acks arrive");
});

console.log("screenshots on a frame-starved tab");
await check("a capture that never answers ends with a clear error after the deadline", async () => {
  const cdp = controller(NEVER);
  const t0 = Date.now();
  await assert.rejects(cdp.captureScreenshot(1, { format: "jpeg" }, 300), (e) => e.noFrames === true && /not rendering frames/.test(e.message));
  assert.ok(Date.now() - t0 < 1500);
});
await check("after a timeout further captures on that tab fail fast instead of waiting again; other tabs are unaffected", async () => {
  const cdp = controller((method) => (method === "Page.captureScreenshot" ? NEVER() : Promise.resolve({})));
  await assert.rejects(cdp.captureScreenshot(1, {}, 200));
  const before = cdp.sent.length;
  const t0 = Date.now();
  await assert.rejects(cdp.captureScreenshot(1, {}, 5000), (e) => e.noFrames === true);
  assert.ok(Date.now() - t0 < 100, "no second wait");
  assert.equal(cdp.sent.length, before, "…and no second request while the tab is known not to render");
  let answered = false;
  cdp.send = async () => { answered = true; return { data: "abc" }; };
  assert.deepEqual(await cdp.captureScreenshot(2, {}, 200), { data: "abc" });
  assert.equal(answered, true);
});
await check("a capture that works clears the fail-fast state", async () => {
  const cdp = controller(async () => ({ data: "x" }));
  cdp._shotBlindUntil.set(1, Date.now() - 1); // cooldown just ran out
  assert.deepEqual(await cdp.captureScreenshot(1, {}, 200), { data: "x" });
  assert.equal(cdp._shotBlindUntil.has(1), false);
});
await check("the screenshot tool reports the cause instead of hanging or trying captureVisibleTab", async () => {
  const tools = Object.create(BrowserTools.prototype);
  tools._cdpEnabled = true;
  tools.requireTab = async () => ({ id: 1, windowId: 1 });
  tools.cdp = { screenshot: async () => { throw Object.assign(new Error("Screenshot unavailable: the tab is not rendering frames (display asleep or locked, or the window is minimised)."), { noFrames: true }); } };
  let fellThrough = false;
  globalThis.chrome.tabs = { get: async () => { fellThrough = true; return { id: 1, active: true, windowId: 1 }; }, captureVisibleTab: NEVER };
  globalThis.chrome.windows = { get: async () => ({ focused: true }) };
  const res = await tools.screenshot({});
  assert.equal(res.ok, false);
  assert.match(res.error, /not rendering frames/);
  assert.equal(fellThrough, false, "captureVisibleTab needs a frame just as much");
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
