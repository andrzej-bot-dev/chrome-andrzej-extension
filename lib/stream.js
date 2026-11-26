// tab-stream PWA — extension-side half. Pushes the tab registry to the
// daemon over the existing TaskIntake WS link and answers its {type:"shot-req"}
// by capturing a screenshot — NEVER via a second/external CDP connection, only
// through chrome.debugger (same mechanism tools.js already uses for tasks).
//
// Protocol (see browser-agent-daemon's lib/stream.js for the server half):
//  ext -> daemon: {type:"tabs", tabs:[{id,title,url,favIconUrl,active,windowId,owner:"user"|"ai"|"idle",taskId?}]}  — ETAP 8: owner/taskId tags
//                 {type:"shot", reqId, tabId, ok, jpegB64?|pngB64?, fmt, ts, viewportWidth?, viewportHeight?}
//                 {type:"human-click-result", tabId, ok, error?}   — FUNC-10f
//                 {type:"open-tab-result", id, ok, tabId?|error?}  — ETAP 8 (user tabs)
//                 {type:"close-tab-result", id, ok, error?}        — ETAP 8 (user tabs)
//  daemon -> ext: {type:"shot-req", reqId, tabId, format, quality}
//                 {type:"human-click", tabId, x, y, double,
//                  frameW?, frameH?}                                — FUNC-10f
//                 {type:"open-tab", id, url}                       — ETAP 8: open a USER-owned tab
//                 {type:"close-tab", id, tabId}                    — ETAP 8: close a USER-owned tab (AI tab → refused)
//                 COORDINATE SPACES (BUG 2 fix, 2026-11-25): x/y are normally
//                 viewport CSS px (client maps via the frame's viewportWidth/
//                 Height metadata). When the client had NO viewport dims it
//                 sends frame-space natural pixels + frameW/frameH; we rescale
//                 onto the tab's CURRENT viewport via a fresh
//                 Page.getLayoutMetrics right before dispatching (always fresh,
//                 independent of frame metadata).

import { liveAttachedTabs, CDPController } from "./cdp.js";
import { CHECKOUT_BLOCK_RE } from "./tools.js";

// Own CDPController instance for DO MODE clicks — keeps its _lastCursor map
// separate from any per-task controller in tools.js/taskintake.js, so a DO
// MODE tap never perturbs the agent's own bezier-path continuity on a tab.
const doModeCdp = new CDPController();

const TABS_THROTTLE_MS = 1000;
const HEARTBEAT_MS = 10000;
const MIN_ATTACH_MS = 5000;   // hysteresis — don't detach a stream-owned tab sooner than this (avoids infobar flicker)
const IDLE_DETACH_MS = 8000;  // detach a stream-owned tab once nobody has asked for a shot in this long
const SWEEP_MS = 2000;
const CAPTURE_TIMEOUT_MS = 3000;

const RESTRICTED_URL = /^(chrome|chrome-extension|edge|devtools|about|view-source|https:\/\/chrome\.google\.com\/webstore|https:\/\/chromewebstore\.google\.com):?/i;

const taskOwnedTabs = new Set();  // tabIds belonging to an active TaskSession — stream.js never attaches/detaches these itself
const taskTabTaskIds = new Map(); // ETAP 8: tabId -> taskId, so the tabs registry can tag owner:"ai" + taskId
// viewport-profiles: tabId -> {id, dsf, cssViewport:{width,height}} for tabs
// running a NON-desktop emulation profile. Only non-native entries are stored
// (the setter drops native/desktop) — so a plain desktop tab is never in here
// and its capture path stays byte-for-byte unchanged.
const tabProfiles = new Map();
const streamAttached = new Map(); // tabId -> {attachedAt} — attaches stream.js itself made (safe for it to detach later)
const lastRequestAt = new Map();
const inFlight = new Set();       // tabIds with a capture currently running — max 1 in-flight per tab

// ETAP 6 tabs watchdog: a tab holding an open debugger (stream-owned attach,
// or a leftover attach not owned by a live task) with ZERO capture activity
// for longer than tabIdleHours gets its debugger detached — Chrome must not
// keep chrome.debugger on dead tabs forever (yellow infobar + memory).
// Only a system tab (about:blank) is closed afterwards; real user tabs are
// left untouched, they just lose their debugger session.
let tabIdleHours = 24;            // overridable via chrome.storage.local "tabIdleHours"
const lastCaptureAt = new Map();  // tabId -> ts of the last successful debugger capture (any path)

let sendFn = null;
let tabsThrottleTimer = null;
let tabsDirty = false;
let lastPushedTabsJson = null;

/** Mark/unmark a tabId as owned by a running TaskSession — called from taskintake.js.
 *  Owned tabs are captured read-only (sendCommand on the task's own debugger session,
 *  once it's attached) and are NEVER attached or detached by this module.
 *  ETAP 8: taskId rides along for the tabs registry's owner/taskId tags. */
export function markTaskTab(tabId, owned, taskId = null) {
  if (owned) {
    taskOwnedTabs.add(tabId);
    if (taskId) taskTabTaskIds.set(tabId, taskId);
  } else {
    taskOwnedTabs.delete(tabId);
    taskTabTaskIds.delete(tabId);
    tabProfiles.delete(tabId); // viewport-profiles: ownership gone -> drop its emulation record
  }
}

/** viewport-profiles: tell the capture path which emulation profile a tab is
 *  running, so frames are clipped to the emulated CSS viewport and tagged with
 *  the profile id + dsf. Pass the full catalog entry; a native/desktop entry
 *  (or null) clears the record and restores the plain capture path. */
export function setStreamTabProfile(tabId, entry) {
  if (entry && entry.native !== true && entry.cssViewport) {
    tabProfiles.set(tabId, { id: entry.id, dsf: entry.dsf, cssViewport: entry.cssViewport });
  } else {
    tabProfiles.delete(tabId);
  }
}

// ---------------------------------------------------------------- ETAP 8: USER-owned tabs
//
// Tabs the human opened for themselves from the /stream PWA ("➕ Nowy tab") —
// no AI involvement. They are NEVER dispatched tasks, NEVER auto-closed by the
// tab-limit/watchdog paths, and never enter captcha/vision handling. The only
// automation they may receive is a DO MODE human click from the PWA viewer.

const userOwnedTabs = new Set(); // tabIds opened via daemon POST /api/tab

/** Persist across service-worker restarts (chrome.storage.session — dies with
 *  the browser, which is exactly the right lifetime for tab ownership). */
function persistUserTabs() {
  try { chrome.storage.session.set({ userOwnedTabs: [...userOwnedTabs] }).catch(() => {}); } catch { /* SW shutting down */ }
}

export function isUserTab(tabId) { return userOwnedTabs.has(tabId); }

/** Handle a daemon {type:"open-tab"} — create the tab (background, never steals
 *  focus), remember it as user-owned, push the registry, reply open-tab-result. */
export async function openUserTab(msg) {
  const { id, url } = msg || {};
  try {
    const tab = await chrome.tabs.create({ url: String(url || "about:blank"), active: false });
    userOwnedTabs.add(tab.id);
    persistUserTabs();
    sendFn?.({ type: "open-tab-result", id, ok: true, tabId: tab.id });
  } catch (e) {
    sendFn?.({ type: "open-tab-result", id, ok: false, error: String(e?.message || e) });
  }
}

/** Handle a daemon {type:"close-tab"} — ONLY user-owned tabs may be closed this
 *  way, UNLESS the caller explicitly sets allowTask:true (tabs-app-overhaul),
 *  in which case the daemon is trusted to close ANY tab (AI or not), even one
 *  already unmarked via markTaskTab(false) when its task ended/cancelled right
 *  before the close request arrived — without allowTask it's still refused,
 *  same as before. Closing a live task's tab here does not end the task
 *  itself — taskintake.js's own tabs.onRemoved listener is what notices and
 *  fails the task. */
export async function closeUserTab(msg) {
  const { id, tabId, allowTask } = msg || {};
  try {
    const closable = allowTask === true || userOwnedTabs.has(tabId);
    if (!closable) {
      sendFn?.({ type: "close-tab-result", id, ok: false, error: "not user-owned" });
      return;
    }
    try {
      await chrome.tabs.get(tabId);
    } catch {
      sendFn?.({ type: "close-tab-result", id, ok: true }); // already gone — idempotent
      return;
    }
    await chrome.tabs.remove(tabId); // onRemoved listener below unmarks + persists
    sendFn?.({ type: "close-tab-result", id, ok: true });
  } catch (e) {
    sendFn?.({ type: "close-tab-result", id, ok: false, error: String(e?.message || e) });
  }
}

/** Wire in the daemon WS send path (TaskIntake#send) and start the tab/heartbeat/sweep loops. */
export function init({ send }) {
  sendFn = send;
  chrome.storage.session.get("userOwnedTabs").then((v) => {
    for (const id of Array.isArray(v?.userOwnedTabs) ? v.userOwnedTabs : []) userOwnedTabs.add(id);
  }).catch(() => { /* fresh SW — nothing to restore */ });
  chrome.tabs.onCreated.addListener(() => scheduleTabsPush());
  chrome.tabs.onRemoved.addListener((tabId) => {
    if (userOwnedTabs.delete(tabId)) persistUserTabs(); // ETAP 8: ownership dies with the tab
    cleanupTab(tabId); scheduleTabsPush();
  });
  chrome.tabs.onUpdated.addListener((_id, changeInfo) => {
    if (changeInfo.title != null || changeInfo.url != null || changeInfo.favIconUrl != null || changeInfo.status != null) scheduleTabsPush();
  });
  chrome.tabs.onActivated.addListener(() => scheduleTabsPush());
  chrome.debugger.onDetach.addListener((source) => {
    // Fires when the user dismisses the "Chrome is being debugged" infobar or
    // opens real DevTools on a tab we attached to for streaming — Chrome tears
    // down the debugger session out from under us without going through
    // detachStreamOwned(). If we don't notice, streamAttached keeps the stale
    // entry, captureViaDebugger's alreadyAttached check stays true, and every
    // future tick throws "Debugger is not attached" with no recovery. Only
    // tabIds in streamAttached are ours to react to — task-owned attaches
    // (liveAttachedTabs, cdp.js) have their own onDetach handling there.
    if (streamAttached.has(source.tabId)) streamAttached.delete(source.tabId);
  });
  setInterval(() => pushTabs(false), HEARTBEAT_MS);
  setInterval(sweepIdleAttaches, SWEEP_MS);
  setInterval(debuggerWatchdog, 5 * 60 * 1000); // ETAP 6
  chrome.storage.local.get("tabIdleHours").then((v) => {
    if (Number(v?.tabIdleHours) > 0) tabIdleHours = Number(v.tabIdleHours);
  }).catch(() => { /* default stands */ });
  pushTabs();
}

/** Push the current tab registry immediately — call after a fresh WS connect so the
 *  daemon isn't stuck showing a stale/empty registry until the next heartbeat. */
export function pushNow() { return pushTabs(); }

function cleanupTab(tabId) {
  streamAttached.delete(tabId);
  lastRequestAt.delete(tabId);
  inFlight.delete(tabId);
}

function scheduleTabsPush() {
  tabsDirty = true;
  if (tabsThrottleTimer) return;
  tabsThrottleTimer = setTimeout(() => {
    tabsThrottleTimer = null;
    if (tabsDirty) pushTabs();
  }, TABS_THROTTLE_MS);
}

/** @param force - when false (heartbeat only), skips the send if the tab list
 *  hasn't changed since the last push. Real tabs events always force=true. */
async function pushTabs(force = true) {
  tabsDirty = false;
  try {
    const tabs = await chrome.tabs.query({});
    // PWA grid hygiene: a blank/system tab (about:blank or no URL yet) adds
    // nothing to the Live view — don't report it at all, UNLESS it's owned by a
    // running task (those are meaningful "the task opened a fresh tab" state).
    const isBlank = (t) => /^about:blank/i.test(t.url || "") || !(t.url || "").trim();
    const list = tabs.filter((t) => t.id != null)
      .filter((t) => taskOwnedTabs.has(t.id) || !isBlank(t))
      .map((t) => ({
        id: t.id, title: t.title || "", url: t.url || "", favIconUrl: t.favIconUrl || "",
        active: !!t.active, windowId: t.windowId,
        // ETAP 8: ownership tags for the PWA's badges — user tabs are the human's,
        // task-owned are "ai" (with taskId when known), everything else "idle".
        owner: userOwnedTabs.has(t.id) ? "user" : taskOwnedTabs.has(t.id) ? "ai" : "idle",
        taskId: taskTabTaskIds.get(t.id) || null,
      }));
    const json = JSON.stringify(list);
    if (!force && json === lastPushedTabsJson) return;
    lastPushedTabsJson = json;
    sendFn?.({ type: "tabs", tabs: list });
  } catch { /* best-effort */ }
}

function sweepIdleAttaches() {
  const now = Date.now();
  for (const [tabId, info] of streamAttached) {
    if (now - info.attachedAt < MIN_ATTACH_MS) continue;
    const lastReq = lastRequestAt.get(tabId) || 0;
    if (now - lastReq >= IDLE_DETACH_MS) detachStreamOwned(tabId);
  }
}

async function detachStreamOwned(tabId) {
  streamAttached.delete(tabId);
  doModeCdp.attached.delete(tabId); // in case the attach was made via doModeCdp.clickAtCoords below
  liveAttachedTabs.delete(tabId);
  try { await chrome.debugger.detach({ tabId }); } catch { /* already gone */ }
}

/** ETAP 6: detach the debugger from any tab whose debugger session saw zero
 *  capture activity for > tabIdleHours. Live task-owned tabs (taskOwnedTabs)
 *  are skipped — a running task's debugger is its own lifeline, and a hung
 *  task is the daemon-side hard-timeout's job. After detaching, a system tab
 *  (about:blank) is closed; user tabs stay open, just debugged no more. */
function debuggerWatchdog() {
  const now = Date.now();
  const idleMs = tabIdleHours * 60 * 60 * 1000;
  const targets = new Set([...streamAttached.keys(), ...liveAttachedTabs]);
  for (const tabId of targets) {
    if (taskOwnedTabs.has(tabId) || userOwnedTabs.has(tabId)) continue; // ETAP 8: never touch a human's tab
    if (now - (lastCaptureAt.get(tabId) || 0) < idleMs) continue;
    console.log(`[stream] watchdog: tab ${tabId} idle > ${tabIdleHours}h with a debugger open — detaching`);
    streamAttached.delete(tabId);
    doModeCdp.attached.delete(tabId);
    liveAttachedTabs.delete(tabId);
    lastCaptureAt.delete(tabId);
    chrome.debugger.detach({ tabId }).catch(() => { /* already gone */ });
    chrome.tabs.get(tabId).then((tab) => {
      // Never close a tab the user explicitly pinned — even a pinned about:blank
      // is theirs to keep (suggestion from ETAP 6 review). ETAP 8: user-owned
      // tabs are likewise untouchable here (already skipped above — defensive).
      if (tab?.pinned || userOwnedTabs.has(tabId)) return;
      if (/^about:blank/.test(tab?.url || "")) chrome.tabs.remove(tabId).catch(() => { /* already closed */ });
    }).catch(() => { /* tab gone */ });
  }
}

/** Handle a daemon {type:"shot-req"} — fire-and-forget, always replies via sendFn. */
export function handleShotReq(msg) {
  const { reqId, tabId, format = "jpeg", quality = 50 } = msg;
  if (inFlight.has(tabId)) {
    sendFn?.({ type: "shot", reqId, tabId, ok: false, error: "capture already in flight for this tab" });
    return;
  }
  inFlight.add(tabId);
  let settled = false;
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    inFlight.delete(tabId);
    sendFn?.({ type: "shot", reqId, tabId, ok: false, error: "capture timed out" });
  }, CAPTURE_TIMEOUT_MS);

  captureTab(tabId, { format, quality }).then((res) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    inFlight.delete(tabId);
    if (res.ok) lastRequestAt.set(tabId, Date.now());
    sendFn?.({ type: "shot", reqId, tabId, ts: Date.now(), ...res });
  }).catch((e) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    inFlight.delete(tabId);
    sendFn?.({ type: "shot", reqId, tabId, ok: false, error: String(e?.message || e) });
  });
}

async function captureTab(tabId, { format, quality }) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return { ok: false, error: "tab not found" };

  if (!RESTRICTED_URL.test(tab.url || "")) {
    try {
      return await captureViaDebugger(tabId, { format, quality });
    } catch (e) {
      const viaVisible = await captureVisible(tab);
      if (viaVisible) return viaVisible;
      return { ok: false, error: String(e?.message || e) };
    }
  }
  const viaVisible = await captureVisible(tab);
  return viaVisible || { ok: false, error: "restricted URL — no visible-tab fallback available" };
}

async function captureViaDebugger(tabId, { format, quality }) {
  const owned = taskOwnedTabs.has(tabId);
  const alreadyAttached = owned ? liveAttachedTabs.has(tabId) : streamAttached.has(tabId);
  if (!alreadyAttached) {
    if (owned) throw new Error("task tab not yet attached — retry next cycle");
    await chrome.debugger.attach({ tabId }, "1.3");
    streamAttached.set(tabId, { attachedAt: Date.now() });
    // Background/occluded tab: Chrome defers Input.dispatchMouseEvent acks
    // until a frame is produced, stalling every dispatch ~5000ms (benchmarked
    // p50 5003ms -> 16ms with this on). Page-focus only, not window/tab
    // activation — safe for backgrounded agent tabs.
    try { await chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: true }); } catch { /* non-fatal */ }
  }
  // viewport-profiles: an emulated (non-desktop) tab is captured with an
  // explicit clip at the emulated CSS viewport — captureVisibleTab (and a
  // bare captureScreenshot) would otherwise capture the real window, not the
  // emulated device viewport. The frame rides with profile id + dsf and its
  // viewportWidth/Height are the emulated CSS px (no getViewportSize probe).
  const prof = tabProfiles.get(tabId);
  const shotParams = { format, quality, captureBeyondViewport: false };
  if (prof) shotParams.clip = { x: 0, y: 0, width: prof.cssViewport.width, height: prof.cssViewport.height, scale: 1 };
  const result = await chrome.debugger.sendCommand({ tabId }, "Page.captureScreenshot", shotParams);
  if (!result?.data) throw new Error("no screenshot data");
  lastCaptureAt.set(tabId, Date.now()); // ETAP 6: any successful debugger capture counts as activity for the tabs watchdog
  if (prof) {
    return { ok: true, jpegB64: result.data, fmt: format, viewportWidth: prof.cssViewport.width, viewportHeight: prof.cssViewport.height, profile: prof.id, dsf: prof.dsf };
  }
  // FUNC-10f: DO MODE needs the page's CSS-pixel viewport size (NOT the
  // screenshot's own bitmap dimensions, which can differ by devicePixelRatio)
  // to map a tap on the displayed frame back to real Input.dispatchMouseEvent
  // coordinates. Cheap enough to fetch on every capture (~1/s) — no caching,
  // so a mid-session resize is reflected on the very next frame.
  const viewport = await getViewportSize(tabId);
  return { ok: true, jpegB64: result.data, fmt: format, ...viewport };
}

/** {viewportWidth,viewportHeight} in CSS px, or {} if the eval fails (e.g. the
 *  page navigated away mid-capture) — callers treat missing dims as "DO MODE
 *  unavailable for this frame" rather than an error. */
async function getViewportSize(tabId) {
  try {
    const result = await chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", {
      expression: "({w: window.innerWidth, h: window.innerHeight})",
      returnByValue: true,
    });
    const v = result?.result?.value;
    if (!v) return {};
    return { viewportWidth: v.w, viewportHeight: v.h };
  } catch { return {}; }
}

/** Only works for the tab currently visible (active) in its window — the
 *  fallback for restricted URLs / debugger-attach failures. */
async function captureVisible(tab) {
  if (!tab.active) return null;
  try {
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
    return { ok: true, pngB64: dataUrl.slice(dataUrl.indexOf(",") + 1), fmt: "png" };
  } catch { return null; }
}

// ---------------------------------------------------------------- FUNC-10f: DO MODE human click-through
//
// A daemon-relayed tap from the /stream PWA's fullscreen viewer, dispatched
// as a REAL (isTrusted) chrome.debugger Input event on the already-streamed
// tab — a separate, interactive path from the agent's own tools.js click
// pipeline (no AgentLoop/BrowserTools involved; the daemon already mapped
// image coordinates to this tab's CSS viewport before sending).

/** Same zero-checkout URL guard tools.js uses for agent actions — DO MODE
 *  must never land a real tap on a checkout/payment page either. */
async function isCheckoutBlocked(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  return CHECKOUT_BLOCK_RE.test(tab?.url || "");
}

/** Handle a daemon {type:"human-click"} — always replies with human-click-result. */
export async function handleHumanClick(msg) {
  const { tabId, x, y, double, frameW, frameH } = msg;
  try {
    if (await isCheckoutBlocked(tabId)) {
      sendFn?.({ type: "human-click-result", tabId, ok: false, error: "blocked by zero-checkout policy (checkout/payment URL)" });
      return;
    }
    await dispatchHumanClick(tabId, x, y, !!double, { frameW, frameH });
    sendFn?.({ type: "human-click-result", tabId, ok: true });
  } catch (e) {
    sendFn?.({ type: "human-click-result", tabId, ok: false, error: String(e?.message || e) });
  }
}

/** Dispatches a real click at (x,y) through the SAME human-input layer the
 *  agent's own clicks use (CDPController.clickAtCoords — bezier move, hover
 *  dwell, humanized press/release gaps). Reuses whichever debugger session
 *  already owns this tab (task-owned or stream-owned; doModeCdp attaches
 *  fresh, with the usual DOM/Page/Network enable + focus guard, only if
 *  neither does).
 *  BUG 2 (2026-11-25): frame-space clicks (client had no viewport dims) are
 *  rescaled here onto the tab's CURRENT viewport via Page.getLayoutMetrics —
 *  queried fresh at click time, after ensuring an attach, so a mid-session
 *  resize/dpr change can't desync the tap. */
async function dispatchHumanClick(tabId, x, y, double, { frameW, frameH } = {}) {
  const owned = taskOwnedTabs.has(tabId);
  const alreadyAttached = owned ? liveAttachedTabs.has(tabId) : streamAttached.has(tabId);
  if (owned && !alreadyAttached) throw new Error("tab not attached yet — retry");
  if (alreadyAttached) {
    // Chrome rejects a second chrome.debugger.attach() on a tabId some other
    // CDPController (or stream.js's own raw capture attach) already holds —
    // prime doModeCdp's bookkeeping so clickAtCoords reuses that session
    // instead of re-attaching.
    doModeCdp.attached.add(tabId);
  } else {
    streamAttached.set(tabId, { attachedAt: Date.now() }); // clickAtCoords below performs the actual attach
  }
  // Frame-space fallback: the daemon relays natural-frame pixels (the frame is
  // a capture of the viewport, so the viewport/frame scale is uniform) — scale
  // onto the live CSS viewport with Page.getLayoutMetrics. chrome.debugger
  // targets the tab, so this works on whichever session owns it; ensure an
  // attach first (re-attach by the same extension is a no-op).
  let cx = x, cy = y;
  if (frameW && frameH) {
    try { await chrome.debugger.attach({ tabId }, "1.3"); } catch { /* already attached by us */ }
    // Background/occluded tab: Chrome defers Input.dispatchMouseEvent acks
    // until a frame is produced, stalling every dispatch ~5000ms (benchmarked
    // p50 5003ms -> 16ms with this on). Page-focus only, not window/tab
    // activation — safe for backgrounded agent tabs.
    try { await chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: true }); } catch { /* non-fatal */ }
    const metrics = await chrome.debugger.sendCommand({ tabId }, "Page.getLayoutMetrics");
    const vw = metrics?.cssVisualSize?.width, vh = metrics?.cssVisualSize?.height;
    if (!vw || !vh) throw new Error("no viewport metrics for frame-space click");
    cx = x * (vw / frameW);
    cy = y * (vh / frameH);
  }
  // fast:true — DO MODE click-through needs the tap to land in ~tens of ms,
  // not seconds: lighter humanize (lib/humanize.js) and clickAtCoords returns
  // right after mouseReleased instead of waiting on network-idle + render-flush.
  // visualTrace:false — this is a human-driven tap; the PWA viewer already
  // shows its own DO MODE cursor, so the agent-action overlay stays silent.
  await doModeCdp.clickAtCoords(tabId, cx, cy, { dblclick: !!double, fast: true, visualTrace: false });
  lastRequestAt.set(tabId, Date.now()); // counts as capture activity — keeps a stream-owned attach alive
}
