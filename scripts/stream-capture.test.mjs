#!/usr/bin/env node
// tab-stream frames: what a frame shows and the viewport size reported with it
// must agree on every capture path, and two screenshots of one tab must never
// overlap (Chrome leaves the tab rendering scaled/shifted — lib/capture-lock.js).
// Pins down lib/capture-lock.js, lib/stream-frame.js, the capture routing of
// CDPController.send and lib/stream.js captureTab against a stubbed chrome.*.
//   node scripts/stream-capture.test.mjs
import assert from "node:assert/strict";

const NEVER = () => new Promise(() => {});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const unhandled = [];
process.on("unhandledRejection", (e) => unhandled.push(e));

// ---- a stubbed browser: tabs, one debugger session per tab, a visible-tab grab
const tabs = new Map();          // tabId -> chrome.tabs.Tab
const sessions = new Map();      // tabId -> (method, params) => result | Promise
const calls = [];                // every chrome.* call the code under test made
const shotsActive = new Map();   // tabId -> screenshots in flight on that tab
let shotsOverlapped = false;
globalThis.chrome = {
  debugger: {
    onDetach: { addListener() {} }, onEvent: { addListener() {} },
    attach: async ({ tabId }) => {
      calls.push({ api: "attach", tabId });
      if (tabs.get(tabId)?.devtoolsOpen) throw new Error("Another debugger is already attached to the tab with id: " + tabId);
    },
    detach: async () => {},
    getTargets: async () => [...sessions.keys()].map((tabId) => ({ tabId, attached: true })),
    sendCommand: async ({ tabId }, method, params) => {
      calls.push({ api: "sendCommand", tabId, method, params });
      const answer = sessions.get(tabId);
      if (!answer) throw new Error(`Debugger is not attached to the tab with id: ${tabId}.`);
      if (method !== "Page.captureScreenshot") return answer(method, params);
      const active = shotsActive.get(tabId) || 0;
      if (active) shotsOverlapped = true;
      shotsActive.set(tabId, active + 1);
      try { return await answer(method, params); } finally { shotsActive.set(tabId, shotsActive.get(tabId) - 1); }
    },
  },
  tabs: {
    get: async (tabId) => { if (!tabs.has(tabId)) throw new Error("No tab with id " + tabId); return tabs.get(tabId); },
    captureVisibleTab: async (windowId) => {
      calls.push({ api: "captureVisibleTab", windowId });
      const shown = [...tabs.values()].find((t) => t.windowId === windowId && t.active);
      return "data:image/png;base64," + png(shown.width * (shown.dpr || 1), shown.height * (shown.dpr || 1));
    },
  },
  runtime: { sendMessage: async () => {} },
};
const visibleGrabs = () => calls.filter((c) => c.api === "captureVisibleTab").length;
const commandsOf = (tabId) => calls.filter((c) => c.api === "sendCommand" && c.tabId === tabId).map((c) => c.method);
const shotsOf = (tabId) => calls.filter((c) => c.api === "sendCommand" && c.tabId === tabId && c.method === "Page.captureScreenshot").map((c) => c.params);

/** Image headers of a given pixel size — all imageSize() ever reads. */
function png(w, h) {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8); b.write("IHDR", 12, "latin1"); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
  return b.toString("base64");
}
function jpeg(w, h, { app1Bytes = 0 } = {}) {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  const app1 = app1Bytes ? Buffer.concat([Buffer.from([0xff, 0xe1, (app1Bytes + 2) >> 8, (app1Bytes + 2) & 0xff]), Buffer.alloc(app1Bytes, 0x41)]) : Buffer.alloc(0);
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 0xff, w >> 8, w & 0xff, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, app1, sof, Buffer.alloc(64, 0x55)]).toString("base64");
}

/** A page behind a debugger session: answers the viewport probe and renders
 *  screenshots the way Chrome does — the emulated device viewport x dsf when a
 *  device-metrics override is on, the clip when one is given, the viewport
 *  otherwise. `page` is mutable so a test can resize/scroll/break it. */
function pageSession(page) {
  return (method, params) => {
    if (method === "Runtime.evaluate") {
      if (page.unresponsive) return NEVER();
      return { result: { value: { w: page.w, h: page.h, dpr: page.dpr || 1 } } };
    }
    if (method === "Page.captureScreenshot") {
      if (page.noFrames) return NEVER();
      const dpr = page.dpr || 1;
      const shown = page.renders || (params.clip ? { w: params.clip.width, h: params.clip.height } : { w: page.w, h: page.h });
      return { data: jpeg(Math.round(shown.w * dpr), Math.round(shown.h * dpr)) };
    }
    return {};
  };
}

// the canvas a service worker crops frames with: remembers sizes, encodes headers
const canvas = {
  createImageBitmap: async (blob, x, y, w, h) => ({ w, h, close() {} }),
  OffscreenCanvas: class {
    constructor(w, h) { Object.assign(this, { w, h }); }
    getContext() { return { drawImage() {} }; }
    async convertToBlob({ type }) { return new Blob([Buffer.from(type === "image/png" ? png(this.w, this.h) : jpeg(this.w, this.h), "base64")], { type }); }
  },
};
Object.assign(globalThis, canvas);

const { withCaptureLock, CaptureBusyError, captureInFlight } = await import("../lib/capture-lock.js");
const { imageSize, resolveFrameSpace, frameMatches, uniformScale } = await import("../lib/stream-frame.js");
const { CDPController, liveAttachedTabs } = await import("../lib/cdp.js");
const stream = await import("../lib/stream.js");

let pass = 0, fail = 0;
async function check(name, fn) {
  try { await fn(); pass++; console.log(`  ok — ${name}`); }
  catch (e) { fail++; console.error(`  FAIL — ${name}\n    ${e.stack || e.message}`); }
}

const PHONE = { id: "phone-android", native: false, mobile: true, dsf: 2, cssViewport: { width: 412, height: 915 } };
const shot = (tabId) => stream.captureTab(tabId, { format: "jpeg", quality: 50 });
const sizeOf = (frame) => imageSize(frame.jpegB64 || frame.pngB64, frame.fmt);

// ------------------------------------------------------------------ capture lock
console.log("capture lock");
await check("captures of one tab run one at a time, in the order they were asked for", async () => {
  const log = [];
  const job = (name, ms) => () => { log.push(`${name}+`); return sleep(ms).then(() => { log.push(`${name}-`); return name; }); };
  const results = await Promise.all([withCaptureLock(1, job("a", 40)), withCaptureLock(1, job("b", 5)), withCaptureLock(1, job("c", 5))]);
  assert.deepEqual(results, ["a", "b", "c"]);
  assert.deepEqual(log, ["a+", "a-", "b+", "b-", "c+", "c-"]);
  assert.equal(captureInFlight(1), false, "nothing is left behind once the queue drained");
});
await check("other tabs are not held up", async () => {
  let release;
  const held = withCaptureLock(1, () => new Promise((r) => { release = r; }));
  const t0 = Date.now();
  assert.equal(await withCaptureLock(2, async () => "free"), "free");
  assert.ok(Date.now() - t0 < 50);
  release(); await held;
});
await check("a capture that would wait too long gives up without ever being sent — and does not free the tab", async () => {
  let release, sent = 0;
  const hung = withCaptureLock(1, () => new Promise((r) => { release = r; }));
  await assert.rejects(withCaptureLock(1, async () => { sent++; }, { waitMs: 30 }), (e) => e instanceof CaptureBusyError && e.captureBusy === true);
  assert.equal(captureInFlight(1), true, "the first capture is still in flight");
  await assert.rejects(withCaptureLock(1, async () => { sent++; }, { waitMs: 30 }), CaptureBusyError);
  assert.equal(sent, 0);
  release(); await hung;
  assert.equal(await withCaptureLock(1, async () => "next"), "next", "free again once the hung capture settled");
});
await check("a failed capture releases the tab", async () => {
  await assert.rejects(withCaptureLock(1, async () => { throw new Error("boom"); }), /boom/);
  assert.equal(await withCaptureLock(1, async () => "after"), "after");
});
await check("a capture that never answers is given up on: metrics reset first, then the next capture gets its turn", async () => {
  const log = [];
  let answer;
  const lost = withCaptureLock(3, () => new Promise((r) => { answer = r; }), {
    lostMs: 40, onLost: async () => { log.push("reset+"); await sleep(20); log.push("reset-"); },
  });
  const t0 = Date.now();
  assert.equal(await withCaptureLock(3, async () => { log.push("next"); return "next"; }, { waitMs: 500 }), "next");
  assert.deepEqual(log, ["reset+", "reset-", "next"]);
  assert.ok(Date.now() - t0 >= 50, "not before the reset was through");
  answer("late");
  assert.equal(await lost, "late", "an answer that still comes reaches whoever waited for it");
  assert.equal(captureInFlight(3), false);

  let resets = 0;
  await withCaptureLock(3, () => sleep(10), { lostMs: 40, onLost: () => { resets++; } });
  await sleep(60);
  assert.equal(resets, 0, "a capture that answered in time is not reset");

  withCaptureLock(3, NEVER, { lostMs: 20, onLost: () => { throw new Error("session gone"); } });
  assert.equal(await withCaptureLock(3, async () => "after", { waitMs: 500 }), "after", "a reset that fails still frees the tab");
});

// ------------------------------------------------------------------ frame helpers
console.log("frame helpers");
await check("imageSize reads PNG and JPEG headers", () => {
  assert.deepEqual(imageSize(png(1504, 732), "png"), { width: 1504, height: 732 });
  assert.deepEqual(imageSize(jpeg(824, 1830), "jpeg"), { width: 824, height: 1830 });
  assert.deepEqual(imageSize(jpeg(1366, 768, { app1Bytes: 9000 }), "jpeg"), { width: 1366, height: 768 }, "start-of-frame behind a large metadata segment");
  assert.deepEqual(imageSize(png(10, 20), "jpeg"), { width: 10, height: 20 }, "the bytes decide, not the label");
  assert.equal(imageSize("", "jpeg"), null);
  assert.equal(imageSize(Buffer.from("not an image at all, just text").toString("base64"), "jpeg"), null);
});
await check("a native tab's frames keep the with-infobar size when the bar goes away; anything else re-pins", () => {
  const pinned = resolveFrameSpace(null, { w: 1504, h: 676 });
  assert.deepEqual(pinned, { w: 1504, h: 676 });
  assert.equal(resolveFrameSpace(pinned, { w: 1504, h: 732 }), pinned, "infobar went away");
  assert.equal(resolveFrameSpace(pinned, { w: 1504, h: 676 }), pinned);
  assert.deepEqual(resolveFrameSpace(pinned, { w: 1504, h: 620 }), { w: 1504, h: 620 }, "shorter: a frame never shows more than the viewport holds");
  assert.deepEqual(resolveFrameSpace(pinned, { w: 1280, h: 732 }), { w: 1280, h: 732 }, "width changed");
  assert.deepEqual(resolveFrameSpace(pinned, { w: 1504, h: 900 }), { w: 1504, h: 900 }, "more than an infobar");
  assert.equal(resolveFrameSpace(pinned, null), pinned);
  assert.equal(resolveFrameSpace(null, { w: 0, h: 0 }), null);
});
await check("frameMatches / uniformScale", () => {
  assert.equal(frameMatches({ width: 824, height: 1830 }, { w: 412, h: 915 }, 2), true);
  assert.equal(frameMatches({ width: 1504, height: 676 }, { w: 412, h: 915 }, 2), false);
  assert.equal(frameMatches({ width: 412, height: 915 }, { w: 412, h: 915 }, 2), false, "right shape, wrong scale");
  assert.equal(uniformScale({ width: 3008, height: 1464 }, { w: 1504, h: 732 }), 2);
  assert.equal(uniformScale({ width: 1504, height: 676 }, { w: 1504, h: 732 }), 0);
});

// ------------------------------------------------------------------ CDPController
console.log("CDPController.send");
function controller() {
  const cdp = new CDPController();
  cdp.attaches = 0;
  cdp.reasserts = 0;
  cdp.attach = async (tabId) => { cdp.attaches++; cdp.attached.add(tabId); liveAttachedTabs.add(tabId); return true; };
  cdp._reassertProfile = async () => { cdp.reasserts++; };
  return cdp;
}
await check("screenshots sent through any controller never overlap on a tab", async () => {
  const page = { w: 1504, h: 732 };
  sessions.set(10, async (m, p) => { if (m === "Page.captureScreenshot") await sleep(20); return pageSession(page)(m, p); });
  const a = controller(), b = controller();
  shotsOverlapped = false;
  await Promise.all([
    a.send(10, "Page.captureScreenshot", { clip: { x: 300, y: 200, width: 40, height: 40, scale: 1 } }),
    b.send(10, "Page.captureScreenshot", {}),
    a.captureScreenshot(10, { clip: { x: 0, y: 0, width: 1504, height: 732, scale: 0.255 } }),
    a.send(10, "Runtime.evaluate", { expression: "1" }), // everything else is not queued
  ]);
  assert.equal(shotsOverlapped, false);
  assert.equal(shotsOf(10).length, 3);
});
await check("a device-metrics override waits for a capture in flight", async () => {
  const order = [];
  sessions.set(11, async (m) => { if (m === "Page.captureScreenshot") { await sleep(60); order.push("shot done"); return { data: jpeg(10, 10) }; } order.push(m); return {}; });
  const cdp = controller();
  const capture = cdp.send(11, "Page.captureScreenshot", {});
  await sleep(5);
  await cdp.send(11, "Emulation.setDeviceMetricsOverride", { width: 412, height: 915, deviceScaleFactor: 2, mobile: true });
  await capture;
  assert.deepEqual(order, ["shot done", "Emulation.setDeviceMetricsOverride"]);
});
await check("…but a capture that never answers does not keep the profile from being applied", async () => {
  let applied = false;
  sessions.set(12, (m) => { if (m === "Page.captureScreenshot") return NEVER(); applied = true; return {}; });
  const cdp = controller();
  cdp.send(12, "Page.captureScreenshot", {}).catch(() => {});
  const t0 = Date.now();
  await cdp.send(12, "Emulation.clearDeviceMetricsOverride", {});
  assert.equal(applied, true);
  assert.ok(Date.now() - t0 < 2500, `waited ${Date.now() - t0} ms`);
});
await check("emulated tab: pointer events and screenshots take turns (a capture in flight rescales pointer coordinates)", async () => {
  const order = [];
  sessions.set(17, async (m, p) => {
    if (m === "Page.captureScreenshot") { order.push("shot+"); await sleep(50); order.push("shot-"); return { data: jpeg(824, 1830) }; }
    if (m === "Input.dispatchMouseEvent") { order.push(`${p.type}+`); await sleep(20); order.push(`${p.type}-`); }
    return {};
  });
  const task = controller(), doMode = controller();
  task.setTabProfile(17, PHONE);
  const first = task.send(17, "Page.captureScreenshot", {});
  await sleep(5);
  // (whichever controller dispatches it — DO MODE's was never told about the profile)
  const press = doMode.send(17, "Input.dispatchMouseEvent", { type: "mousePressed", x: 231, y: 859, button: "left", clickCount: 1 });
  const second = task.send(17, "Page.captureScreenshot", {});
  const release = task.send(17, "Input.dispatchMouseEvent", { type: "mouseReleased", x: 231, y: 859, button: "left", clickCount: 1 });
  await Promise.all([first, press, second, release]);
  assert.deepEqual(order, ["shot+", "shot-", "mousePressed+", "mousePressed-", "shot+", "shot-", "mouseReleased+", "mouseReleased-"]);
});
await check("…best-effort: a stuck capture does not swallow the event, an unacknowledged event does not stop the frames", async () => {
  const sent = [];
  let stuck = true;
  sessions.set(18, (m, p) => {
    if (m === "Page.captureScreenshot") return stuck ? NEVER() : { data: jpeg(824, 1830) };
    if (m === "Input.dispatchMouseEvent") { sent.push(p.type); return p.type === "mouseMoved" ? NEVER() : {}; }
    return {};
  });
  const cdp = controller();
  cdp.setTabProfile(18, PHONE);
  cdp.send(18, "Page.captureScreenshot", {}).catch(() => {});
  await cdp.send(18, "Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 }); // (through once the lost capture was given up on)
  assert.deepEqual(sent, ["mousePressed"]);
  stuck = false;
  cdp.send(18, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2 }).catch(() => {}); // never acknowledged (frame-starved tab)
  const t0 = Date.now();
  assert.ok((await cdp.send(18, "Page.captureScreenshot", {})).data);
  assert.ok(Date.now() - t0 < 1500, `the frame waited ${Date.now() - t0} ms`);
});
await check("native tab: pointer events never wait for a screenshot", async () => {
  sessions.set(19, (m) => (m === "Page.captureScreenshot" ? NEVER() : {}));
  const cdp = controller();
  cdp.setTabProfile(19, PHONE);
  cdp.setTabProfile(19, { id: "desktop", native: true }); // the tab went back to the native profile
  cdp.send(19, "Page.captureScreenshot", {}).catch(() => {});
  const t0 = Date.now();
  await cdp.send(19, "Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 });
  assert.ok(Date.now() - t0 < 50, `waited ${Date.now() - t0} ms`);
});
await check("a screenshot lost to a navigation: device metrics are put back before the next one (native: cleared, emulated: the profile's)", async () => {
  const cdp = controller();
  cdp.setTabProfile(16, PHONE);
  for (const tabId of [15, 16]) {
    let lost = false;
    sessions.set(tabId, (m, p) => { if (m === "Page.captureScreenshot" && !lost) { lost = true; return NEVER(); } return pageSession({ w: 1504, h: 732 })(m, p); });
    cdp.send(tabId, "Page.captureScreenshot", { clip: { x: 0, y: 600, width: 1504, height: 732, scale: 0.5 } }).catch(() => {});
  }
  const [native, emulated] = await Promise.all([cdp.send(15, "Page.captureScreenshot", {}), cdp.send(16, "Page.captureScreenshot", {})]);
  assert.ok(native.data && emulated.data);
  assert.deepEqual(commandsOf(15), ["Page.captureScreenshot", "Emulation.clearDeviceMetricsOverride", "Page.captureScreenshot"]);
  assert.deepEqual(commandsOf(16), ["Page.captureScreenshot", "Emulation.setDeviceMetricsOverride", "Page.captureScreenshot"]);
  const reset = calls.find((c) => c.tabId === 16 && c.method === "Emulation.setDeviceMetricsOverride").params;
  assert.deepEqual([reset.width, reset.height, reset.deviceScaleFactor, reset.mobile], [412, 915, 2, true]);
});
await check("a session Chrome dropped behind our back is re-attached on the next command", async () => {
  const cdp = controller();
  cdp.attached.add(13); // bookkeeping says attached…
  let live = false;     // …Chrome says otherwise until we attach again
  const attach = cdp.attach;
  cdp.attach = async (tabId) => { live = true; sessions.set(13, pageSession({ w: 800, h: 600 })); return attach(tabId); };
  sessions.delete(13);
  const res = await cdp.send(13, "Runtime.evaluate", { expression: "1" });
  assert.equal(live, true);
  assert.equal(cdp.attaches, 1);
  assert.equal(cdp.reasserts, 1, "the emulation profile is restored with the session");
  assert.equal(res.result.value.w, 800);
});
await check("ensureAttached: no-op on a live session, re-attach + profile on a stale one", async () => {
  const cdp = controller();
  cdp.attached.add(14); liveAttachedTabs.add(14);
  assert.equal(await cdp.ensureAttached(14), true);
  assert.equal(cdp.attaches, 0);
  liveAttachedTabs.delete(14); // what the onDetach listener does
  assert.equal(await cdp.ensureAttached(14), true);
  assert.equal(cdp.attaches, 1);
  assert.equal(cdp.reasserts, 1);
  assert.equal(liveAttachedTabs.has(14), true);
});
await check("ensureAttached: a session Chrome still holds is kept when the attach is refused", async () => {
  const cdp = controller();
  sessions.set(46, pageSession({ w: 800, h: 600 }));
  cdp.attached.add(46); // …and only the shared record of it was dropped
  cdp.attach = async () => { cdp.attaches++; return false; }; // "Another debugger is already attached"
  assert.equal(await cdp.ensureAttached(46), true);
  assert.deepEqual([cdp.attached.has(46), liveAttachedTabs.has(46), cdp.reasserts], [true, true, 0]);
  sessions.delete(46); // the tab is really gone
  liveAttachedTabs.delete(46);
  assert.equal(await cdp.ensureAttached(46), false);
  assert.equal(liveAttachedTabs.has(46), false);
});

// ------------------------------------------------------------------ stream frames
console.log("stream frames");
/** A task tab: owned, attached by the task's controller, optionally emulated. */
function taskTab(tabId, page, { profile = null, active = false, url = "https://shop.example/" } = {}) {
  tabs.set(tabId, { id: tabId, windowId: 1, active, url, width: 1504, height: 676 });
  sessions.set(tabId, pageSession(page));
  const cdp = controller();
  cdp.attached.add(tabId); liveAttachedTabs.add(tabId);
  stream.markTaskTab(tabId, true, "task-" + tabId);
  stream.setTaskTabController(tabId, cdp);
  if (profile) stream.setStreamTabProfile(tabId, profile);
  return cdp;
}

await check("emulated task tab: the frame is the device viewport, unclipped, wherever the page is scrolled", async () => {
  const page = { w: 412, h: 915, dpr: 2, scrollY: 1400 };
  taskTab(20, page, { profile: PHONE });
  const frame = await shot(20);
  assert.equal(frame.ok, true);
  assert.deepEqual(sizeOf(frame), { width: 824, height: 1830 });
  assert.deepEqual([frame.viewportWidth, frame.viewportHeight, frame.profile, frame.dsf], [412, 915, "phone-android", 2]);
  assert.equal(shotsOf(20).at(-1).clip, undefined, "a clip is in document coordinates — {0,0} would show the top of a scrolled page");
});
await check("emulated task tab whose emulation is not in effect: no frame, profile re-asserted — never the real window", async () => {
  const page = { w: 1504, h: 676 }; // renders like a plain desktop tab
  const cdp = taskTab(21, page, { profile: PHONE, active: true });
  const before = visibleGrabs();
  cdp.reassertProfile = async () => { cdp.reasserts++; Object.assign(page, { w: 412, h: 915, dpr: 2 }); };
  const miss = await shot(21);
  assert.equal(miss.ok, false);
  assert.match(miss.error, /1504x676, not the phone-android viewport/);
  assert.equal(cdp.reasserts, 1);
  const frame = await shot(21); // the re-assert took
  assert.equal(frame.ok, true);
  assert.deepEqual([sizeOf(frame).width, frame.viewportWidth, frame.profile], [824, 412, "phone-android"]);
  assert.equal(visibleGrabs(), before, "captureVisibleTab was never used");
});
await check("emulation that cannot be restored: after a few misses the frame goes out as what it is", async () => {
  const page = { w: 1504, h: 676 };
  const cdp = taskTab(22, page, { profile: PHONE });
  for (let i = 0; i < 3; i++) assert.equal((await shot(22)).ok, false);
  const frame = await shot(22);
  assert.equal(frame.ok, true);
  assert.deepEqual([frame.viewportWidth, frame.viewportHeight, frame.profile], [1504, 676, undefined], "its real viewport, not the profile's");
  assert.deepEqual(sizeOf(frame), { width: 1504, height: 676 });
  assert.equal(cdp.reasserts, 4, "and the profile keeps being re-asserted");
});
await check("emulated task tab: frames taken across a lost capture's device-metrics reset are not sent", async () => {
  const page = { w: 412, h: 915, dpr: 2 };
  const cdp = taskTab(45, page, { profile: PHONE });
  cdp.setTabProfile(45, PHONE);
  assert.equal((await shot(45)).ok, true);
  let slow = true; // the next capture answers, but only after it has been given up on as lost
  sessions.set(45, async (m, p) => { if (m === "Page.captureScreenshot" && slow) { slow = false; await sleep(1700); } return pageSession(page)(m, p); });
  const late = await shot(45);
  assert.equal(late.ok, false);
  assert.match(late.error, /across a device-metrics reset/);
  assert.equal(commandsOf(45).filter((m) => m === "Emulation.setDeviceMetricsOverride").length, 1, "the profile's metrics were put back");
  const first = await shot(45); // the first one started after the reset
  assert.equal(first.ok, false);
  assert.match(first.error, /across a device-metrics reset/);
  const frame = await shot(45);
  assert.equal(frame.ok, true);
  assert.deepEqual([sizeOf(frame).width, frame.viewportWidth, frame.profile], [824, 412, "phone-android"]);
  assert.equal(cdp.reasserts, 0);
});
await check("task tab still on about:blank is streamed through its debugger session", async () => {
  taskTab(23, { w: 1504, h: 676 }, { url: "about:blank" });
  const frame = await shot(23);
  assert.equal(frame.ok, true);
  assert.deepEqual([frame.viewportWidth, frame.viewportHeight], [1504, 676]);
});
await check("task tab without a session: its own controller is asked to attach; the stream never attaches it itself", async () => {
  const cdp = taskTab(24, { w: 1504, h: 676 }, { active: true });
  cdp.attached.delete(24); liveAttachedTabs.delete(24);
  const before = { grabs: visibleGrabs(), attaches: calls.filter((c) => c.api === "attach").length };
  const frame = await shot(24);
  assert.equal(frame.ok, true);
  assert.equal(cdp.attaches, 1);
  // …and with no controller registered yet (task still starting): no frame, no fallback
  stream.setTaskTabController(24, null);
  cdp.attached.delete(24); liveAttachedTabs.delete(24);
  const none = await shot(24);
  assert.equal(none.ok, false);
  assert.match(none.error, /not attached yet/);
  assert.equal(visibleGrabs(), before.grabs);
  assert.equal(calls.filter((c) => c.api === "attach").length, before.attaches);
});
await check("task tab whose session vanished: bookkeeping is dropped, the next cycle re-attaches through the controller", async () => {
  const cdp = taskTab(25, { w: 1504, h: 676 });
  const session = sessions.get(25);
  sessions.delete(25); // infobar dismissed — Chrome detached, nobody told the controller
  const miss = await shot(25);
  assert.equal(miss.ok, false);
  assert.equal(liveAttachedTabs.has(25), false);
  const attach = cdp.attach;
  cdp.attach = async (tabId) => { sessions.set(25, session); return attach(tabId); };
  assert.equal((await shot(25)).ok, true);
  assert.equal(cdp.reasserts, 1);
});
await check("task tab whose page is being swapped (\"Not attached to an active page\"): no frame, the session stays", async () => {
  const page = { w: 1504, h: 676 };
  const cdp = taskTab(47, page);
  let swapping = true;
  sessions.set(47, (m, p) => { if (m === "Page.captureScreenshot" && swapping) throw new Error('{"code":-32000,"message":"Not attached to an active page"}'); return pageSession(page)(m, p); });
  const miss = await shot(47);
  assert.equal(miss.ok, false);
  assert.match(miss.error, /Not attached to an active page/);
  assert.equal(liveAttachedTabs.has(47), true, "the task's session was not written off");
  swapping = false;
  assert.equal((await shot(47)).ok, true);
  assert.deepEqual([cdp.attaches, cdp.reasserts], [0, 0]);
});
await check("a frame never overlaps the task's own screenshot of the tab", async () => {
  const page = { w: 1504, h: 676 };
  const cdp = taskTab(26, page);
  sessions.set(26, async (m, p) => { if (m === "Page.captureScreenshot") await sleep(40); return pageSession(page)(m, p); });
  shotsOverlapped = false;
  const [grid, frame, crop] = await Promise.all([
    cdp.send(26, "Page.captureScreenshot", { clip: { x: 0, y: 0, width: 1504, height: 676, scale: 0.255 } }),
    shot(26),
    cdp.send(26, "Page.captureScreenshot", { clip: { x: 952, y: 300, width: 40, height: 40, scale: 1 } }),
  ]);
  assert.equal(shotsOverlapped, false);
  assert.ok(grid.data && crop.data);
  assert.equal(frame.ok, true, frame.error);
  assert.deepEqual(sizeOf(frame), { width: 1504, height: 676 });
});
await check("a task screenshot that never answers: frames are skipped, not piled on top of it", async () => {
  const page = { w: 1504, h: 676, noFrames: true };
  const cdp = taskTab(27, page);
  cdp.send(27, "Page.captureScreenshot", {}).catch(() => {});
  await sleep(5);
  const before = shotsOf(27).length;
  assert.equal(before, 1);
  const t0 = Date.now();
  const miss = await shot(27);
  assert.equal(miss.ok, false);
  assert.match(miss.error, /still in flight/);
  assert.ok(Date.now() - t0 < 2500, "well inside the daemon's 3 s frame deadline");
  assert.equal(shotsOf(27).length, before, "no second Page.captureScreenshot was sent");
});
await check("a frame lost to a navigation: the tab's metrics are reset and the frames after it come through", async () => {
  const pages = { 32: { w: 1504, h: 732, noFrames: true }, 33: { w: 412, h: 915, dpr: 2, noFrames: true }, 44: { w: 1504, h: 732, noFrames: true } };
  taskTab(32, pages[32]);
  taskTab(33, pages[33], { profile: PHONE }).setTabProfile(33, PHONE);
  tabs.set(44, { id: 44, windowId: 5, active: true, url: "https://news.example/", width: 1504, height: 732 }); // not a task's tab
  sessions.set(44, pageSession(pages[44]));
  const ids = [32, 33, 44];
  const before = visibleGrabs();
  for (const id of ids) shot(id); // never answers; the daemon's request times out on its own (3 s)
  while (!ids.every((id) => shotsOf(id).length)) await sleep(10);
  for (const id of ids) pages[id].noFrames = false; // the page has navigated and renders again
  await sleep(1600); // …and the lost frame has been given up on
  const frames = await Promise.all(ids.map((id) => shot(id)));
  assert.deepEqual(frames.map((f) => f.ok), [true, false, true], frames.map((f) => f.error).join("; "));
  assert.match(frames[1].error, /across a device-metrics reset/, "an emulated tab's first frame after the reset is not sent");
  frames[1] = await shot(33);
  assert.equal(frames[1].ok, true, frames[1].error);
  const afterLoss = (id) => { const all = commandsOf(id); return all.slice(all.indexOf("Page.captureScreenshot") + 1).filter((m) => /^Emulation\.(set|clear)DeviceMetrics|^Page\.capture/.test(m)); };
  assert.deepEqual(afterLoss(32), ["Emulation.clearDeviceMetricsOverride", "Page.captureScreenshot"]);
  assert.deepEqual(afterLoss(33), ["Emulation.setDeviceMetricsOverride", "Page.captureScreenshot", "Page.captureScreenshot"], "an emulated tab gets its profile's metrics back, not a clear");
  assert.deepEqual(afterLoss(44), ["Emulation.clearDeviceMetricsOverride", "Page.captureScreenshot"]);
  assert.deepEqual([frames[1].viewportWidth, frames[1].profile, sizeOf(frames[1]).width], [412, "phone-android", 824]);
  assert.equal(visibleGrabs(), before, "the plain tab waited for its turn instead of falling back to the visible tab");
});
await check("native tab: frames keep the with-infobar size while the bar is away — cropped here, never captured with a clip", async () => {
  const page = { w: 1504, h: 676, dpr: 2 };
  taskTab(28, page);
  const first = await shot(28);
  assert.deepEqual([first.viewportWidth, first.viewportHeight, sizeOf(first).height], [1504, 676, 1352]);
  page.h = 732; // infobar slid out
  const second = await shot(28);
  assert.deepEqual([second.viewportWidth, second.viewportHeight], [1504, 676]);
  assert.deepEqual(sizeOf(second), { width: 3008, height: 1352 }, "the top of the taller viewport");
  page.h = 676; // and came back
  assert.deepEqual(sizeOf(await shot(28)), { width: 3008, height: 1352 });
  page.h = 620; // shorter than the frames so far: the frame shrinks with it
  const fourth = await shot(28);
  assert.deepEqual([fourth.viewportHeight, sizeOf(fourth).height], [620, 1240]);
  Object.assign(page, { w: 1280, h: 640 }); // a real resize re-pins
  const fifth = await shot(28);
  assert.deepEqual([fifth.viewportWidth, fifth.viewportHeight, sizeOf(fifth).width], [1280, 640, 2560]);
  assert.ok(shotsOf(28).every((p) => p.clip === undefined), "a clipped capture that meets a resize never answers");
});
await check("a viewport that stays taller was a real resize: the crop is given up after a while", async () => {
  const page = { w: 1504, h: 676 };
  taskTab(35, page);
  await shot(35);
  page.h = 732;
  assert.equal((await shot(35)).viewportHeight, 676);
  const realNow = Date.now;
  Date.now = () => realNow() + 6000;
  try {
    const later = await shot(35);
    assert.deepEqual([later.viewportHeight, sizeOf(later).height], [732, 732]);
  } finally { Date.now = realNow; }
});
await check("where frames cannot be cropped (no canvas) the frame grows with the viewport instead", async () => {
  const page = { w: 1504, h: 676 };
  taskTab(37, page);
  await shot(37);
  page.h = 732;
  delete globalThis.OffscreenCanvas;
  try {
    const grown = await shot(37);
    assert.deepEqual([grown.ok, grown.viewportHeight, sizeOf(grown).height], [true, 732, 732]);
  } finally { Object.assign(globalThis, canvas); }
});
await check("a task tab's first frame waits for the debugger infobar to land", async () => {
  const page = { w: 1504, h: 732 };
  taskTab(36, page);
  setTimeout(() => { page.h = 676; }, 250); // the bar slides in a moment after the attach
  const first = await shot(36);
  assert.deepEqual([first.viewportHeight, sizeOf(first).height], [676, 676]);
});
await check("native tab on a HiDPI screen: viewport in CSS px, bitmap in device px", async () => {
  taskTab(29, { w: 1504, h: 732, dpr: 2 });
  const frame = await shot(29);
  assert.deepEqual([frame.viewportWidth, frame.viewportHeight], [1504, 732]);
  assert.deepEqual(sizeOf(frame), { width: 3008, height: 1464 });
});
await check("a frame whose size disagrees with the viewport just measured is not sent", async () => {
  const page = { w: 1504, h: 732, renders: { w: 1504, h: 400 } }; // capture and probe disagree
  taskTab(30, page);
  const miss = await shot(30);
  assert.equal(miss.ok, false);
  assert.match(miss.error, /viewport changed during capture/);
  assert.equal(shotsOf(30).length, 2, "measured and captured twice before giving up on the cycle");
  delete page.renders;
  assert.equal((await shot(30)).ok, true);
});
await check("a frame at another scale than the tab's (a clipped screenshot's leftovers): not sent, device metrics reset", async () => {
  const page = { w: 1504, h: 732 };
  taskTab(34, page);
  const warn = console.warn;
  console.warn = () => {}; // (each such frame is logged)
  assert.equal((await shot(34)).ok, true);
  page.renders = { w: 376, h: 183 }; // the whole viewport at the 0.25 of a grid screenshot
  const miss = await shot(34);
  assert.equal(miss.ok, false);
  assert.match(miss.error, /not at the tab's own scale/);
  assert.ok(commandsOf(34).includes("Emulation.clearDeviceMetricsOverride"));
  page.unresponsive = true; // …also recognised while the page does not answer the probe
  assert.match((await shot(34)).error, /not at the tab's own scale/);
  page.unresponsive = false;
  delete page.renders; // the reset took
  const frame = await shot(34);
  assert.deepEqual([frame.ok, frame.viewportWidth, sizeOf(frame).width], [true, 1504, 1504]);

  page.renders = { w: 376, h: 183 }; // a scale that will not go away is not a reason to send nothing forever
  let frames = 0;
  for (let i = 0; i < 6; i++) if ((await shot(34)).ok) frames++;
  console.warn = warn;
  assert.ok(frames >= 2 && frames <= 4, `${frames} of 6 let through`);
});
await check("page not answering the viewport probe (dialog open): the frame still carries a viewport size", async () => {
  const page = { w: 1504, h: 732 };
  taskTab(31, page);
  assert.equal((await shot(31)).ok, true);
  page.unresponsive = true;
  const t0 = Date.now();
  const frame = await shot(31);
  assert.equal(frame.ok, true);
  assert.deepEqual([frame.viewportWidth, frame.viewportHeight], [1504, 732]);
  assert.ok(Date.now() - t0 < 1500, "the probe has its own short deadline");
});
await check("plain tab: stream attaches on its own; a tab the debugger can't attach to falls back to the visible tab — with its size", async () => {
  tabs.set(40, { id: 40, windowId: 2, active: true, url: "https://news.example/", width: 1504, height: 732 });
  sessions.set(40, pageSession({ w: 1504, h: 732 }));
  const viaDebugger = await shot(40);
  assert.equal(viaDebugger.ok, true);
  assert.equal(viaDebugger.fmt, "jpeg");
  assert.ok(calls.some((c) => c.api === "attach" && c.tabId === 40));

  tabs.set(41, { id: 41, windowId: 3, active: true, url: "https://news.example/", width: 1504, height: 732, dpr: 2, devtoolsOpen: true });
  const viaVisible = await shot(41);
  assert.equal(viaVisible.ok, true);
  assert.equal(viaVisible.fmt, "png");
  assert.deepEqual(sizeOf(viaVisible), { width: 3008, height: 1464 });
  assert.deepEqual([viaVisible.viewportWidth, viaVisible.viewportHeight], [1504, 732]);

  tabs.set(42, { id: 42, windowId: 4, active: true, url: "chrome://settings/", width: 1280, height: 700 });
  const restricted = await shot(42);
  assert.deepEqual([restricted.ok, restricted.fmt, restricted.viewportWidth, restricted.viewportHeight], [true, "png", 1280, 700]);

  tabs.set(43, { id: 43, windowId: 4, active: false, url: "chrome://history/", width: 1280, height: 700 });
  assert.equal((await shot(43)).ok, false, "a background tab has no visible-tab fallback");
});
await check("nothing rejected unhandled along the way", () => {
  assert.equal(unhandled.length, 0, `unhandled rejections: ${unhandled.map((e) => e?.message || e).join("; ")}`);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
