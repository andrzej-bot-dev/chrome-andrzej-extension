// tab-stream PWA — extension-side half. Pushes the tab registry to the
// daemon over the existing TaskIntake WS link and answers its {type:"shot-req"}
// by capturing a screenshot — NEVER via a second/external CDP connection, only
// through chrome.debugger (same mechanism tools.js already uses for tasks).
//
// Protocol (see browser-agent-daemon's lib/stream.js for the server half):
//  ext -> daemon: {type:"tabs", tabs:[{id,title,url,favIconUrl,active,windowId}]}
//                 {type:"shot", reqId, tabId, ok, jpegB64?|pngB64?, fmt, ts}
//  daemon -> ext: {type:"shot-req", reqId, tabId, format, quality}

import { liveAttachedTabs } from "./cdp.js";

const TABS_THROTTLE_MS = 1000;
const HEARTBEAT_MS = 10000;
const MIN_ATTACH_MS = 5000;   // hysteresis — don't detach a stream-owned tab sooner than this (avoids infobar flicker)
const IDLE_DETACH_MS = 8000;  // detach a stream-owned tab once nobody has asked for a shot in this long
const SWEEP_MS = 2000;
const CAPTURE_TIMEOUT_MS = 3000;

const RESTRICTED_URL = /^(chrome|chrome-extension|edge|devtools|about|view-source|https:\/\/chrome\.google\.com\/webstore|https:\/\/chromewebstore\.google\.com):?/i;

const taskOwnedTabs = new Set();  // tabIds belonging to an active TaskSession — stream.js never attaches/detaches these itself
const streamAttached = new Map(); // tabId -> {attachedAt} — attaches stream.js itself made (safe for it to detach later)
const lastRequestAt = new Map();
const inFlight = new Set();       // tabIds with a capture currently running — max 1 in-flight per tab

let sendFn = null;
let tabsThrottleTimer = null;
let tabsDirty = false;
let lastPushedTabsJson = null;

/** Mark/unmark a tabId as owned by a running TaskSession — called from taskintake.js.
 *  Owned tabs are captured read-only (sendCommand on the task's own debugger session,
 *  once it's attached) and are NEVER attached or detached by this module. */
export function markTaskTab(tabId, owned) {
  if (owned) taskOwnedTabs.add(tabId);
  else taskOwnedTabs.delete(tabId);
}

/** Wire in the daemon WS send path (TaskIntake#send) and start the tab/heartbeat/sweep loops. */
export function init({ send }) {
  sendFn = send;
  chrome.tabs.onCreated.addListener(() => scheduleTabsPush());
  chrome.tabs.onRemoved.addListener((tabId) => { cleanupTab(tabId); scheduleTabsPush(); });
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
    const list = tabs.filter((t) => t.id != null).map((t) => ({
      id: t.id, title: t.title || "", url: t.url || "", favIconUrl: t.favIconUrl || "",
      active: !!t.active, windowId: t.windowId,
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
  try { await chrome.debugger.detach({ tabId }); } catch { /* already gone */ }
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
  }
  const result = await chrome.debugger.sendCommand({ tabId }, "Page.captureScreenshot", {
    format, quality, captureBeyondViewport: false,
  });
  if (!result?.data) throw new Error("no screenshot data");
  return { ok: true, jpegB64: result.data, fmt: format };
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
