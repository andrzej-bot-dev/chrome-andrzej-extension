// tab-stream PWA — extension-side half. Pushes the tab registry to the
// daemon over the existing TaskIntake WS link and answers its {type:"shot-req"}
// by capturing a screenshot — NEVER via a second/external CDP connection, only
// through chrome.debugger (same mechanism tools.js already uses for tasks).
//
// Protocol (see browser-agent-daemon's lib/stream.js for the server half):
//  ext -> daemon: {type:"tabs", tabs:[{id,title,url,favIconUrl,active,windowId,owner:"user"|"ai"|"idle",taskId?}]}  — ETAP 8: owner/taskId tags
//                 {type:"shot", reqId, tabId, ok, jpegB64?|pngB64?, fmt, ts, viewportWidth, viewportHeight, profile?, dsf?}
//                   (every ok shot carries the CSS-px viewport its bitmap shows — see CAPTURE below)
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
//
// CAPTURE — what a frame is, on every path:
//   * the tab's viewport at its current scroll position, origin top-left,
//     uniformly scaled; viewportWidth/Height say how many CSS px it shows
//   * emulated profile (phone/tablet/desktop-1366): always the DEVICE viewport
//     (cssViewport x dsf), captured through the debugger session only
//   * a task tab / an emulated tab / a tab some CDPController drives is never
//     captured with chrome.tabs.captureVisibleTab (that is the real window)
//   * Page.captureScreenshot goes through lib/capture-lock.js — a frame that
//     overlapped one of the task's clipped captures used to leave the tab
//     rendering scaled/shifted for the rest of the session
//   * a native tab's frames have the size of its viewport WITH the debugger
//     infobar: a task tab's first frame waits for the bar to land, and when the
//     bar goes away the frame is cropped to that size for a while rather than
//     growing (lib/stream-frame.js resolveFrameSpace / cropTop)
//   * a frame is never captured with a `clip` (see cropTop for why)
//   A capture that cannot meet this is answered ok:false — the daemon asks
//   again next cycle; a wrong frame is worse than a missing one.

import { liveAttachedTabs, CDPController, resetDeviceMetrics } from "./cdp.js";
import { CHECKOUT_BLOCK_RE } from "./tools.js";
import { withCaptureLock } from "./capture-lock.js";
import { imageSize, resolveFrameSpace, frameMatches, uniformScale, cropTop } from "./stream-frame.js";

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
const CAPTURE_LOCK_WAIT_MS = 1200; // a frame waits this long behind the task's own screenshot, then skips the cycle
const CAPTURE_LOST_MS = 1500;      // a frame capture still unanswered after this long was lost to a navigation (capture-lock.js) — let the tab's other captures go on
const PROBE_TIMEOUT_MS = 700;      // viewport probe (Runtime.evaluate) — a page stuck in a dialog / busy script must not eat the capture budget
const INFOBAR_SETTLE_MS = 350;     // first debugger attach in the browser: the infobar slides in and shrinks the viewport — let it land before the first frame
const FIRST_FRAME_SETTLE_MS = 600;  // a task tab's first frame: its controller has only just attached — same infobar, and nothing worth showing yet
const CROP_HOLD_MS = 5000;         // how long frames stay cropped to the with-infobar size after the viewport grew by an infobar's height — after that it was a real resize
const MAX_FRAME_MISSES = 3;        // consecutive frames dropped for a size mismatch before one is let through with its own pixel size

const RESTRICTED_URL = /^(chrome|chrome-extension|edge|devtools|about|view-source|https:\/\/chrome\.google\.com\/webstore|https:\/\/chromewebstore\.google\.com):?/i;

const taskOwnedTabs = new Set();  // tabIds belonging to an active TaskSession — stream.js never attaches/detaches these itself
const taskTabTaskIds = new Map(); // ETAP 8: tabId -> taskId, so the tabs registry can tag owner:"ai" + taskId
// viewport-profiles: tabId -> {id, dsf, cssViewport:{width,height}} for tabs
// running a NON-desktop emulation profile. Only non-native entries are stored
// (the setter drops native/desktop) — so a plain desktop tab is never in here
// and its capture path stays byte-for-byte unchanged.
const tabProfiles = new Map();
const taskTabCdp = new Map();     // tabId -> the owning task's CDPController — the only thing allowed to (re-)attach a task tab
// tabId -> { space:{w,h}|null, scale, misses, css:{w,h}|null } — per-tab frame bookkeeping:
// the pinned frame size of a native tab, the device scale of its last frame, the
// size-mismatch streak, and the CSS viewport of the last frame sent (DO MODE fallback).
const frameState = new Map();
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
 *  Owned tabs are captured read-only (sendCommand on the task's own debugger session)
 *  and are NEVER attached or detached by this module — when the session is missing,
 *  the task's own CDPController is asked to attach (setTaskTabController).
 *  ETAP 8: taskId rides along for the tabs registry's owner/taskId tags. */
export function markTaskTab(tabId, owned, taskId = null) {
  if (owned) {
    taskOwnedTabs.add(tabId);
    if (taskId) taskTabTaskIds.set(tabId, taskId);
  } else {
    taskOwnedTabs.delete(tabId);
    taskTabTaskIds.delete(tabId);
    tabProfiles.delete(tabId); // viewport-profiles: ownership gone -> drop its emulation record
    taskTabCdp.delete(tabId);
    frameState.delete(tabId);
  }
}

/** Hand over the CDPController that owns a task tab's debugger session, so the
 *  capture path can have IT re-attach (and restore the emulation profile) when
 *  the session is gone — frames keep being recorded while the task is between
 *  commands. Cleared by markTaskTab(tabId, false). */
export function setTaskTabController(tabId, cdp) {
  if (cdp) taskTabCdp.set(tabId, cdp);
  else taskTabCdp.delete(tabId);
}

/** viewport-profiles: tell the capture path which emulation profile a tab is
 *  running, so frames are checked against the emulated CSS viewport and tagged
 *  with the profile id + dsf. Pass the full catalog entry; a native/desktop entry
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
    // entry, ensureSession's attached check stays true, and every
    // future tick throws "Debugger is not attached" with no recovery. Only
    // tabIds in streamAttached are ours to react to — task-owned attaches
    // (liveAttachedTabs, cdp.js) have their own onDetach handling there.
    if (streamAttached.has(source.tabId)) { streamAttached.delete(source.tabId); frameState.delete(source.tabId); }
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
  frameState.delete(tabId);
  taskTabCdp.delete(tabId);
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
  frameState.delete(tabId); // the pinned frame size lives as long as the debugger session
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

/** One frame of a tab: {ok:true, jpegB64|pngB64, fmt, viewportWidth, viewportHeight, profile?, dsf?}
 *  or {ok:false, error}. Never an ok frame without its viewport size. */
export async function captureTab(tabId, { format, quality }) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return { ok: false, error: "tab not found" };

  // A task tab, an emulated tab, a tab some CDPController drives: only its
  // debugger session shows what the page looks like (an emulated tab's real
  // window is a different size; a background task tab is not in any window's
  // visible area at all) — whatever its URL, about:blank included. No frame
  // this cycle beats a frame of something else.
  if (taskOwnedTabs.has(tabId) || tabProfiles.has(tabId) || liveAttachedTabs.has(tabId)) {
    try { return await captureViaDebugger(tabId, { format, quality }); }
    catch (e) { return { ok: false, error: String(e?.message || e) }; }
  }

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

function stateOf(tabId) {
  let st = frameState.get(tabId);
  if (!st) frameState.set(tabId, st = { space: null, cropSince: 0, scale: 0, misses: 0, css: null, resets: 0, settling: false });
  return st;
}

/** Our records say this tab has a debugger session and Chrome says it does not. */
function forgetSession(tabId) {
  streamAttached.delete(tabId);
  doModeCdp.attached.delete(tabId);
  liveAttachedTabs.delete(tabId); // a task tab: its controller re-attaches on the next cycle (ensureSession)
  frameState.delete(tabId);
}

// (Not every "not attached" means that: Chrome answers a screenshot of a tab
// whose page is being swapped "Not attached to an active page" on a session
// that is perfectly alive — dropping a task tab's session from the bookkeeping
// for it left the task's controller unable to "re-attach" a tab it still held.)
const SESSION_GONE = /debugger is not attached|detached while handling|target closed/i;

/** chrome.debugger.sendCommand with a deadline; a session that turns out to be
 *  gone is dropped from the bookkeeping so the next cycle re-attaches. */
async function command(tabId, method, params, timeoutMs = 0) {
  const sent = chrome.debugger.sendCommand({ tabId }, method, params);
  let timer;
  try {
    if (!timeoutMs) return await sent;
    sent.catch(() => {}); // a rejection after the deadline must not go unhandled
    return await Promise.race([
      sent,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${method} timed out`)), timeoutMs); }),
    ]);
  } catch (e) {
    if (SESSION_GONE.test(String(e?.message || e))) forgetSession(tabId);
    throw e;
  } finally { clearTimeout(timer); }
}

/** Make sure a debugger session exists on the tab. A task tab is (re-)attached
 *  by its own CDPController only — that is what enables the domains the task
 *  needs and restores its emulation profile; any other tab by this module. */
async function ensureSession(tabId) {
  if (liveAttachedTabs.has(tabId) || streamAttached.has(tabId)) return;
  if (taskOwnedTabs.has(tabId)) {
    const cdp = taskTabCdp.get(tabId);
    const ok = cdp ? await cdp.ensureAttached(tabId).catch(() => false) : false;
    if (!ok) throw new Error("task tab not attached yet — retry next cycle");
    return;
  }
  const firstSession = liveAttachedTabs.size === 0 && streamAttached.size === 0;
  await chrome.debugger.attach({ tabId }, "1.3");
  streamAttached.set(tabId, { attachedAt: Date.now() });
  // Background/occluded tab: Chrome defers Input.dispatchMouseEvent acks
  // until a frame is produced, stalling every dispatch ~5000ms (benchmarked
  // p50 5003ms -> 16ms with this on). Page-focus only, not window/tab
  // activation — safe for backgrounded agent tabs.
  try { await chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: true }); } catch { /* non-fatal */ }
  if (firstSession) await new Promise((r) => setTimeout(r, INFOBAR_SETTLE_MS));
}

/** The one place this module takes a screenshot — under the tab's capture lock. */
async function shoot(tabId, params) {
  const result = await withCaptureLock(tabId, () => command(tabId, "Page.captureScreenshot", params), {
    waitMs: CAPTURE_LOCK_WAIT_MS, lostMs: CAPTURE_LOST_MS, onLost: () => resetLostCapture(tabId),
  });
  if (!result?.data) throw new Error("no screenshot data");
  return result.data;
}

/** A frame capture never answered — undo whatever it left behind in the tab's
 *  device emulation (capture-lock.js). A task tab's metrics are its
 *  controller's to restore (profile override or none); any other tab has none.
 *  Frames of an emulated tab taken around the reset are not sent (RESET_FRAME). */
function resetLostCapture(tabId) {
  const st = frameState.get(tabId);
  if (st) { st.resets++; st.settling = true; }
  const cdp = taskTabCdp.get(tabId);
  if (cdp) return cdp.resetCaptureState(tabId);
  if (tabProfiles.has(tabId)) return null; // emulated by a controller unknown here — its own captures restore it
  return resetDeviceMetrics(tabId, null);
}

/** The tab's viewport right now: size in CSS px and device pixel ratio. Null
 *  when the page doesn't answer in time (JS dialog open, busy
 *  script, mid-navigation). */
async function probeViewport(tabId) {
  try {
    const result = await command(tabId, "Runtime.evaluate", {
      expression: "({w: innerWidth, h: innerHeight, dpr: devicePixelRatio})",
      returnByValue: true,
    }, PROBE_TIMEOUT_MS);
    const v = result?.result?.value;
    return v && v.w > 0 && v.h > 0 ? v : null;
  } catch { return null; }
}

function okFrame(st, data, format, css, extra) {
  st.misses = 0;
  st.css = css;
  return { ok: true, jpegB64: data, fmt: format, viewportWidth: css.w, viewportHeight: css.h, ...extra };
}

async function captureViaDebugger(tabId, { format, quality }) {
  await ensureSession(tabId);
  const st = stateOf(tabId);
  const prof = tabProfiles.get(tabId);
  const shot = prof
    ? await captureEmulated(tabId, st, prof, { format, quality })
    : await captureNative(tabId, st, { format, quality });
  lastCaptureAt.set(tabId, Date.now()); // ETAP 6: any successful debugger capture counts as activity for the tabs watchdog
  return shot;
}

/** viewport-profiles: a frame of an emulated tab is the DEVICE viewport —
 *  cssViewport x dsf px, tagged with the profile id + dsf. Under a device-
 *  metrics override a plain capture is exactly that, at any scroll position (a
 *  `clip` would be in document coordinates: {x:0,y:0} shows the top of the
 *  page however far it is scrolled). The bitmap size tells whether the
 *  override is really in effect; when it is not, the profile is re-asserted and
 *  the frame dropped — after MAX_FRAME_MISSES in a row the frame goes out as
 *  what it is (the tab's actual viewport, no profile tag) rather than nothing. */
async function captureEmulated(tabId, st, prof, { format, quality }) {
  const css = { w: prof.cssViewport.width, h: prof.cssViewport.height };
  const settling = st.settling;
  const resets = st.resets;
  st.settling = false;
  const data = await shoot(tabId, { format, quality, captureBeyondViewport: false });
  if (settling || st.resets !== resets) throw new Error(RESET_FRAME);
  const size = imageSize(data, format);
  if (!size || frameMatches(size, css, prof.dsf)) return okFrame(st, data, format, css, { profile: prof.id, dsf: prof.dsf });

  const misses = ++st.misses;
  taskTabCdp.get(tabId)?.reassertProfile(tabId)?.catch(() => { /* best-effort */ });
  if (misses <= MAX_FRAME_MISSES) {
    throw new Error(`frame is ${size.width}x${size.height}, not the ${prof.id} viewport — profile re-asserted, retry next cycle`);
  }
  const vp = await probeViewport(tabId);
  const shown = vp && uniformScale(size, vp) ? { w: vp.w, h: vp.h } : cssFromPixels(st, size, vp);
  return frameAsIs(st, data, format, shown); // still not the profile's viewport — keep re-asserting
}

/** A frame of an emulated tab taken while its device metrics were being put
 *  back after a lost capture (resetLostCapture) — one that merely answered late
 *  and so was rendered across the reset, or the first one started after it —
 *  can show the page at the wrong scale, repeated to fill the bitmap, although
 *  its size is right (seen on Chrome 149: exactly that one frame, the next is
 *  fine). Its size cannot tell, so it is not sent. */
const RESET_FRAME = "frame taken across a device-metrics reset — dropped, retry next cycle";

function cssFromPixels(st, size, vp) {
  const scale = st.scale || vp?.dpr || 1;
  return { w: Math.round(size.width / scale), h: Math.round(size.height / scale) };
}

/** The size (CSS px) of this frame of a native tab whose viewport is `vp`:
 *  the pinned one (resolveFrameSpace), cropped for CROP_HOLD_MS at most. */
function frameSpace(st, vp) {
  let space = resolveFrameSpace(st.space, vp);
  if (space.h < vp.h) {
    st.cropSince ||= Date.now();
    if (Date.now() - st.cropSince > CROP_HOLD_MS) space = { w: vp.w, h: vp.h };
  }
  if (space.h === vp.h) st.cropSince = 0;
  return (st.space = space);
}

/** A native (not emulated) tab: the frame is its viewport — minus, for a
 *  while, the strip the debugger infobar gave back when it went away, so that
 *  frames do not change size each time the bar comes and goes (see
 *  resolveFrameSpace). FUNC-10f: viewportWidth/Height are the CSS px the frame
 *  shows (NOT its bitmap size, which differs by devicePixelRatio) — DO MODE
 *  maps a tap on the frame back to Input.dispatchMouseEvent coordinates with
 *  them. */
async function captureNative(tabId, st, { format, quality }) {
  if (!st.space && !st.css && taskOwnedTabs.has(tabId)) await new Promise((r) => setTimeout(r, FIRST_FRAME_SETTLE_MS));
  for (let attempt = 0; ; attempt++) {
    const vp = await probeViewport(tabId);
    const space = vp ? frameSpace(st, vp) : null;
    const data = await shoot(tabId, { format, quality, captureBeyondViewport: false });
    const size = imageSize(data, format);
    if (!size) {
      const css = space || st.css;
      if (!css) throw new Error("frame of unknown size — retry next cycle");
      return okFrame(st, data, format, css);
    }
    if (!space) {
      // No answer from the page: the frame is described by the last one sent
      // when it still has that shape, by its own pixels otherwise.
      const scale = st.css ? uniformScale(size, st.css) : 0;
      if (scale && offScale(scale, st.scale)) {
        if (await rescale(tabId, st, scale, st.scale)) throw new Error(OFF_SCALE);
        return frameAsIs(st, data, format, st.css);
      }
      return okFrame(st, data, format, scale ? st.css : cssFromPixels(st, size, null));
    }
    const scale = uniformScale(size, vp);
    if (scale && !offScale(scale, vp.dpr)) {
      st.scale = scale;
      if (space.h === vp.h) return okFrame(st, data, format, space);
      // The viewport is an infobar taller than this tab's frames: send the
      // pinned size — content stays where it was in the frame, the strip the
      // bar gave back is left out. (Where that can't be done the frame grows.)
      const top = await cropTop(data, format, quality, size.width, Math.round(space.h * scale));
      if (top) return okFrame(st, top, format, space);
      st.cropSince = 0;
      return okFrame(st, data, format, st.space = { w: vp.w, h: vp.h });
    }
    if (scale) {
      // The viewport's shape at the wrong scale: see rescale().
      const drop = await rescale(tabId, st, scale, vp.dpr, attempt === 0);
      if (attempt === 0) continue;
      if (drop) throw new Error(OFF_SCALE);
      return frameAsIs(st, data, format, st.space = { w: vp.w, h: vp.h });
    }
    // The viewport changed between the probe and the capture (window resized,
    // infobar sliding in): measure again once, then leave it to the next cycle.
    if (attempt === 0) continue;
    if (++st.misses <= MAX_FRAME_MISSES) throw new Error("viewport changed during capture — retry next cycle");
    st.space = null;
    return okFrame(st, data, format, cssFromPixels(st, size, vp));
  }
}

const OFF_SCALE = "frame not at the tab's own scale — device metrics reset, retry next cycle";

/** Is a frame's scale (bitmap px per CSS px) something else than the tab's? */
function offScale(scale, expected) {
  return expected > 0 && Math.abs(scale / expected - 1) > 0.03;
}

/** A frame came out at another scale than the tab's device pixel ratio: the tab
 *  is rendering with the parameters of somebody's clipped screenshot — one
 *  given up on as lost that is still in flight, or one that left them behind
 *  (capture-lock.js). Put the device metrics back (between captures, never
 *  during one). True: drop the frame; false: this keeps happening
 *  (MAX_FRAME_MISSES in a row) — let it through, sized as the viewport it shows. */
async function rescale(tabId, st, scale, expected, retrying = false) {
  console.warn(`[stream] tab ${tabId}: frame at scale ${scale.toFixed(3)}, tab is at ${expected} — resetting device metrics`);
  await withCaptureLock(tabId, async () => resetLostCapture(tabId), { waitMs: CAPTURE_LOCK_WAIT_MS }).catch(() => { /* next frame tries again */ });
  if (retrying) return true;
  return ++st.misses <= MAX_FRAME_MISSES;
}

/** A frame let through as it is after MAX_FRAME_MISSES: it does not clear the
 *  miss count the way a good one (okFrame) does. */
function frameAsIs(st, data, format, css) {
  const misses = st.misses;
  const frame = okFrame(st, data, format, css);
  st.misses = misses;
  return frame;
}

/** chrome.tabs.captureVisibleTab — the fallback for a plain tab the debugger
 *  cannot attach to (restricted URL, DevTools open on it). Only works for the
 *  tab currently showing in its window; never used for task/emulated tabs
 *  (captureTab). viewportWidth/Height come from the tab's own content size. */
async function captureVisible(tab) {
  if (!tab.active) return null;
  try {
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
    // It grabs whatever the window shows by the time it runs — make sure that
    // was still this tab.
    const now = await chrome.tabs.get(tab.id).catch(() => null);
    if (!now?.active) return null;
    const pngB64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
    const size = imageSize(pngB64, "png");
    const width = now.width || tab.width;
    if (!size || !(width > 0)) return null;
    return { ok: true, pngB64, fmt: "png", viewportWidth: width, viewportHeight: Math.round(size.height * (width / size.width)) };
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
    // The frame the viewer tapped on shows the CSS viewport we reported with
    // it — which, for a frame kept at its pinned size across an infobar flip,
    // is not the tab's current viewport size. Prefer that record when the
    // tapped frame has its shape; otherwise ask the page.
    const sent = frameState.get(tabId)?.css;
    if (sent && Math.abs(frameW / frameH - sent.w / sent.h) <= 0.02 * (sent.w / sent.h)) {
      cx = x * (sent.w / frameW);
      cy = y * (sent.h / frameH);
    } else {
      const metrics = await chrome.debugger.sendCommand({ tabId }, "Page.getLayoutMetrics");
      const vw = metrics?.cssVisualSize?.width, vh = metrics?.cssVisualSize?.height;
      if (!vw || !vh) throw new Error("no viewport metrics for frame-space click");
      cx = x * (vw / frameW);
      cy = y * (vh / frameH);
    }
  }
  // fast:true — DO MODE click-through needs the tap to land in ~tens of ms,
  // not seconds: lighter humanize (lib/humanize.js) and clickAtCoords returns
  // right after mouseReleased instead of waiting on network-idle + render-flush.
  // visualTrace:false — this is a human-driven tap; the PWA viewer already
  // shows its own DO MODE cursor, so the agent-action overlay stays silent.
  await doModeCdp.clickAtCoords(tabId, cx, cy, { dblclick: !!double, fast: true, visualTrace: false });
  lastRequestAt.set(tabId, Date.now()); // counts as capture activity — keeps a stream-owned attach alive
}
