// CDP (Chrome DevTools Protocol) wrapper — uses chrome.debugger API.
// This gives us Puppeteer-level control: native clicks, screenshots on any tab,
// DOM access without active tab requirement, keyboard events via Input domain.
//
// The user will see Chrome's yellow bar: "Andrzej started debugging this browser"
// — same as Claude and Puppeteer show. This is expected behavior.
//
// The embedded JS strings evaluated in-page via Runtime.evaluate live in
// ./cdp/injected.js, so this file stays focused on the CDP command flow.

import {
  SMOOTH_SCROLL_JS,
  FIND_SCROLL_CONTAINER_SOURCE,
  resolveRefFnSource,
  focusGuardSource,
  focusGuardSourceForNewDocument,
  legacySnapshotSource,
  buildLegacyRefsSource,
  extractSource,
} from "./cdp/injected.js";
import * as humanize from "./humanize.js";
import { applyProfile, deviceMetricsParams } from "./profiles.js";
import { urlPatternMatches } from "./url-match.js";
import { withCaptureLock } from "./capture-lock.js";

const RESTRICTED_URL = /^(chrome|chrome-extension|edge|devtools|about|view-source|https:\/\/chrome\.google\.com\/webstore|https:\/\/chromewebstore\.google\.com):?/i;

/** How long one mouseMoved may take to be acknowledged before the caller
 *  moves on. Chrome acks a mouse MOVE only after the renderer produced a frame
 *  (with a 5 s fallback). Focus emulation (see attach()) covers a tab that is
 *  merely in the background — but a tab that renders NO frames at all (the
 *  machine's display is asleep or locked, the window is minimised) stalls
 *  every move for the full 5 s: one humanized click = half a minute, a task =
 *  a timeout. The event is not lost when we stop waiting: the renderer
 *  delivers a queued move, in order, as soon as the NEXT input event arrives
 *  (benchmarked on a frame-starved tab: 4 moves + click in 1.0 s instead of
 *  20 s, identical event order on the page; with frames flowing acks take a
 *  few ms and nothing changes). */
const MOVE_ACK_GRACE_MS = 250;
/** Once a move went unacknowledged the tab is treated as frame-starved for
 *  this long: further moves are sent without waiting for an ack at all (a
 *  30-point trajectory would otherwise still cost 30 grace periods). After
 *  that the next move probes again, so normal behaviour returns within
 *  seconds of the display waking up. */
const MOVE_STARVED_MEMO_MS = 3000;

/** Page.captureScreenshot needs a rendered frame as well: on a frame-starved
 *  tab it never answers at all, and whatever awaited it (the screenshot tool,
 *  the captcha vision fallback after a click) never returned — the task hung
 *  until the daemon gave up on it. Captures therefore have a deadline, and
 *  after one timed out further captures on that tab fail fast for a while
 *  instead of each waiting the deadline out again. */
const SCREENSHOT_TIMEOUT_MS = 8000;
const SCREENSHOT_COOLDOWN_MS = 20000;
/** How long a device-metrics override waits for a capture in flight (see send()). */
const EMULATION_LOCK_WAIT_MS = 1500;
/** Deadline of the device-metrics reset after a lost capture (resetDeviceMetrics). */
const METRICS_RESET_TIMEOUT_MS = 1500;
/** Pointer input on an emulated tab takes turns with the tab's screenshots (see
 *  send()). How long an event waits for a capture in flight — a little longer
 *  than a lost one takes to be given up on and its leftovers reset… */
const POINTER_LOCK_WAIT_MS = 4500;
/** …and how long an event Chrome does not acknowledge (a tab that renders no
 *  frames — see MOVE_ACK_GRACE_MS) keeps the tab's screenshots waiting. */
const POINTER_ACK_HOLD_MS = 300;
const NO_FRAMES_ERROR = "Screenshot unavailable: the tab is not rendering frames (display asleep or locked, or the window is minimised).";

// Every CDPController instance has its OWN `attached` Set (one per task — see
// taskintake.js), but chrome.debugger attachment is tracked by Chrome per
// (extension, tabId) regardless of which internal object called attach() — a
// second attach() on a tabId some OTHER CDPController already holds throws
// "Another debugger is already attached". This module-level set is the one
// thing every instance agrees on, so lib/stream.js (tab-stream PWA capture)
// can tell "a task already owns this tab's debugger session" and just
// sendCommand on it directly instead of calling attach() again.
export const liveAttachedTabs = new Set();
/** Tabs running an emulated (non-native) viewport profile, whichever controller
 *  was told about it (setTabProfile). Module-level for the same reason as
 *  liveAttachedTabs: lib/stream.js's DO MODE controller clicks on task tabs
 *  whose profile only the task's own controller knows — and send() must hold
 *  pointer input back on such a tab no matter who dispatches it. An entry that
 *  outlives its task costs nothing but that wait. */
export const emulatedTabs = new Set();

/**
 * Put a tab's device metrics back to what they should be: the override of its
 * emulation profile (`entry`), or none. Called when a screenshot of the tab
 * never answered (lib/capture-lock.js `onLost`): Chrome then never takes back
 * the temporary emulation params that capture set, and the tab keeps rendering
 * at a clip's scale/offset — sending the intended state again does undo that
 * (verified on Chrome 149). Goes straight to the debugger session: the capture
 * lock is still held while this runs, and a session that is gone has nothing
 * left to reset. Never throws.
 */
export async function resetDeviceMetrics(tabId, entry = null) {
  let timer;
  try {
    const sent = entry
      ? chrome.debugger.sendCommand({ tabId }, "Emulation.setDeviceMetricsOverride", deviceMetricsParams(entry))
      : chrome.debugger.sendCommand({ tabId }, "Emulation.clearDeviceMetricsOverride", {});
    sent.catch(() => {}); // a rejection after the deadline must not go unhandled
    await Promise.race([sent, new Promise((r) => { timer = setTimeout(r, METRICS_RESET_TIMEOUT_MS); })]);
  } catch { /* not attached any more */ }
  finally { clearTimeout(timer); }
}

export class CDPController {
  constructor() {
    this.attached = new Set(); // tabIds we're currently attached to
    this.pendingEvents = new Map(); // tabId -> { method -> callback[] }
    this._attachQueue = Promise.resolve(); // serializes concurrent attach calls
    this._lastCursor = new Map(); // tabId -> {x,y} — last known mouse position (humanize path continuity)
    this._shotBlindUntil = new Map(); // tabId -> time until which screenshots fail fast (frame-starved tab, see captureScreenshot)
    this._moveStarvedUntil = new Map(); // tabId -> time until which mouse moves are sent without awaiting their ack (see _mouseMove)
    // viewport-profiles: the active emulation profile per tab (set by the task
    // loop). On an unexpected mid-task detach, Chrome tears down ALL session
    // state including Emulation overrides — so when send() re-attaches we must
    // RE-ASSERT the override, or the page silently reverts to a desktop
    // fingerprint for the rest of the task.
    this._tabProfiles = new Map(); // tabId -> profile catalog entry
    this._reapplyingProfile = new Set(); // guard against re-entrant re-apply
    // flame-trace: set externally by BrowserTools (null outside a daemon task —
    // see lib/tools.js's constructor) — every `this.tracer?.` call below is then
    // a no-op, so the side-panel chat's CDP calls are completely unaffected.
    this.tracer = null;
  }

  /** viewport-profiles: register (or clear, with null) the emulation profile the
   *  re-attach path should re-assert for this tab. */
  setTabProfile(tabId, entry) {
    if (entry) this._tabProfiles.set(tabId, entry);
    else this._tabProfiles.delete(tabId);
    if (entry && entry.native !== true) emulatedTabs.add(tabId);
    else emulatedTabs.delete(tabId);
  }

  /** The emulation profile registered for a tab (null: none / never set). */
  getTabProfile(tabId) { return this._tabProfiles?.get(tabId) || null; }

  /** Is this tab running an emulated (non-native) viewport profile? Its real
   *  window then shows something else than the page's device viewport, so
   *  nothing may capture it with chrome.tabs.captureVisibleTab. */
  isEmulated(tabId) {
    const entry = this.getTabProfile(tabId);
    return !!entry && entry.native !== true;
  }

  /** A screenshot of this tab never answered: put its device metrics back to
   *  what they should be (see resetDeviceMetrics). */
  resetCaptureState(tabId) {
    return resetDeviceMetrics(tabId, this.isEmulated(tabId) ? this.getTabProfile(tabId) : null);
  }

  /** Re-assert the tab's registered emulation profile (public, best-effort) —
   *  lib/stream.js calls this when a frame shows the emulation is not in effect. */
  reassertProfile(tabId) { return this._reassertProfile(tabId); }

  /** Make sure this controller holds a live debugger session on the tab, with
   *  its emulation profile in place. For callers outside the task loop
   *  (lib/stream.js capturing a task tab): after an unexpected detach the task
   *  itself re-attaches only on its next command, which may be many seconds
   *  away while the model thinks — and no frames are recorded meanwhile. */
  async ensureAttached(tabId) {
    if (this.attached.has(tabId) && liveAttachedTabs.has(tabId)) return true;
    const held = this.attached.delete(tabId); // stale bookkeeping left by a detach we were not told about
    if (await this.attach(tabId)) {
      await this._reassertProfile(tabId);
      return true;
    }
    if (!held) return false;
    // …or not stale at all: Chrome refuses to attach to a tab we are attached
    // to already. Never leave the task believing it lost a session it still
    // has — every command of its would then fail on that same refusal.
    this.attached.add(tabId);
    const live = await chrome.debugger.getTargets().then((all) => all.some((t) => t.tabId === tabId && t.attached), () => false);
    if (live) liveAttachedTabs.add(tabId);
    return live;
  }

  /** Re-assert a tab's registered emulation profile after a re-attach. Guarded
   *  against re-entrancy (applyProfile itself goes through send, which could
   *  re-trigger this on a flapping tab) and best-effort (a truly dead tab just
   *  throws on the real command next). */
  async _reassertProfile(tabId) {
    const entry = this._tabProfiles.get(tabId);
    if (!entry || this._reapplyingProfile.has(tabId)) return;
    this._reapplyingProfile.add(tabId);
    try { await applyProfile(this, tabId, entry); }
    catch (e) { console.warn(`[CDP] profile re-assert failed for tab ${tabId}:`, e.message); }
    finally { this._reapplyingProfile.delete(tabId); }
  }

  /** Last known cursor position on a tab, or null if we've never moved the mouse there. */
  getLastCursor(tabId) { return this._lastCursor.get(tabId) || null; }

  /** Dispatch one mouseMoved. Resolves true when Chrome acknowledged it within
   *  MOVE_ACK_GRACE_MS, false when the ack is still outstanding (a tab that
   *  renders no frames). A real failure (tab gone, debugger detached) still
   *  throws when it surfaces within the grace period. */
  async _mouseMove(tabId, params) {
    const sent = this.send(tabId, "Input.dispatchMouseEvent", { ...params, type: "mouseMoved" });
    sent.catch(() => {}); // a rejection after we stopped waiting must not go unhandled
    // (maps are created on demand too: tests build controllers without the constructor)
    const starved = (this._moveStarvedUntil ||= new Map());
    // Known not to render frames right now — the ack is not coming; don't wait for it.
    if (Date.now() < (starved.get(tabId) || 0)) return false;
    let timer;
    try {
      const acked = await Promise.race([
        sent.then(() => true),
        new Promise((r) => { timer = setTimeout(() => r(false), MOVE_ACK_GRACE_MS); }),
      ]);
      if (acked) starved.delete(tabId);
      else starved.set(tabId, Date.now() + MOVE_STARVED_MEMO_MS);
      return acked;
    } finally { clearTimeout(timer); }
  }

  /** Move the pointer to a point and make sure the PAGE has seen it (a plain
   *  hover: nothing follows that would deliver a still-queued move). On a
   *  frame-starved tab the renderer hands over a queued move only when another
   *  input event arrives — so one more move to the same point is sent; that
   *  duplicate arrives with the next event and changes nothing. */
  async moveMouse(tabId, x, y, extra = {}) {
    const acked = await this._mouseMove(tabId, { x, y, ...extra });
    if (!acked) await this._mouseMove(tabId, { x, y, ...extra });
    this._lastCursor.set(tabId, { x, y });
    return acked;
  }

  /**
   * Move the mouse along a human-like bezier path from the last known position
   * (or a plausible nearby spawn point, if unknown) to (toX,toY). Dispatches
   * Input.dispatchMouseEvent mouseMoved for every point, honoring the
   * trajectory's per-step delay, and nudges the visual phantom cursor so the
   * on-page indicator tracks the real path (best-effort, non-fatal).
   *
   * visualTrace=false (DO MODE human click-through only — see lib/stream.js's
   * doModeCdp): the PWA viewer already shows its own cursor for human-driven
   * taps, so the in-page agent-action overlay must stay silent here to avoid
   * a second, conflicting cursor.
   */
  async humanMoveTo(tabId, toX, toY, { button, fast = false, visualTrace = true, trace = false, pid = null } = {}) {
    const last = this.getLastCursor(tabId);
    let fromX, fromY;
    if (last) {
      ({ x: fromX, y: fromY } = last);
    } else {
      // No prior position on this tab — synthesize a plausible nearby origin
      // so the very first move isn't a teleport either. Fast path (DO MODE
      // live click-through) uses a tighter radius — less travel to humanize.
      const angle = Math.random() * Math.PI * 2;
      const dist = fast ? 30 + Math.random() * 50 : 100 + Math.random() * 200;
      fromX = toX + Math.cos(angle) * dist;
      fromY = toY + Math.sin(angle) * dist;
    }
    const { points, overshoot } = humanize.bezierTrajectory({ fromX, fromY, toX, toY, fast });
    const moveT0 = Date.now();
    let acked = true;
    for (const p of points) {
      await new Promise((r) => setTimeout(r, p.delayMs));
      acked = await this._mouseMove(tabId, { x: p.x, y: p.y, ...(button ? { button } : {}) });
      if (visualTrace) this.updateCursor(tabId, p.x, p.y); // visual indicator — best-effort
    }
    const final = points[points.length - 1] || { x: toX, y: toY };
    // Frame-starved tab: the last point is still queued in the renderer. Repeat
    // it once so the page sees the pointer arrive NOW (hover styles, menus that
    // open on hover) — as it does when frames flow — not only when a press follows.
    if (!acked && points.length) await this._mouseMove(tabId, { x: final.x, y: final.y, ...(button ? { button } : {}) });
    this._lastCursor.set(tabId, { x: final.x, y: final.y });
    // flame-trace: only click.move (trace:true, from clickAtCoords) is recorded —
    // idle drift / hover-fallback callers below don't pass `trace`, so they stay
    // silent even when a tracer is attached (not asked for by the spec).
    if (trace && this.tracer) {
      this.tracer.span("click.move", "mouse", moveT0, Date.now() - moveT0, {
        points: points.length, overshoot, totalMs: Date.now() - moveT0,
        perPointMs: points.map((p) => Math.round(p.delayMs)),
      }, pid);
    }
    return points.length; // observability — e.g. FUNC-7 E2E checks ">5 mouse points"
  }

  /**
   * Human-like drag & drop: mousePressed at (fromX,fromY), a humanized
   * mouseMoved sequence (button held) along humanize.dragTrajectory, then
   * mouseReleased at (toX,toY). No non-humanized variant — a drag is either
   * done this way or not at all.
   */
  async humanDrag(tabId, fromX, fromY, toX, toY) {
    const base = { button: "left" };
    await this.send(tabId, "Input.dispatchMouseEvent", { ...base, type: "mousePressed", x: fromX, y: fromY, clickCount: 1 });
    const { points } = humanize.dragTrajectory({ fromX, fromY, toX, toY });
    for (const p of points) {
      await new Promise((r) => setTimeout(r, p.delayMs));
      await this._mouseMove(tabId, { ...base, x: p.x, y: p.y }); // (the release below delivers whatever is still queued)
      this.updateCursor(tabId, p.x, p.y); // visual indicator — best-effort
    }
    // FUNC-9b review fix D: hover-dwell at the drop point before releasing
    // (like a click's dwell), with an occasional 5-15px mini-overshoot and
    // correction before settling — the hand lines the drop up, it doesn't
    // snap-release the instant the trajectory ends.
    const drop = humanize.preDrop({ toX, toY });
    for (const p of drop.pre) {
      await new Promise((r) => setTimeout(r, p.delayMs));
      await this._mouseMove(tabId, { ...base, x: p.x, y: p.y });
      this.updateCursor(tabId, p.x, p.y); // visual indicator — best-effort
    }
    await new Promise((r) => setTimeout(r, drop.dwellMs));
    await this.send(tabId, "Input.dispatchMouseEvent", { ...base, type: "mouseReleased", x: toX, y: toY });
    this._lastCursor.set(tabId, { x: toX, y: toY });
    return points.length;
  }

  /** Small aimless cursor drift — call between actions so the cursor doesn't sit frozen. */
  async maybeIdleDrift(tabId) {
    if (!humanize.shouldIdleDrift()) return;
    const last = this.getLastCursor(tabId);
    if (!last) return; // nothing to drift from yet
    const target = humanize.idleDriftTarget({ x: last.x, y: last.y });
    try { await this.humanMoveTo(tabId, target.x, target.y); } catch { /* best-effort */ }
  }

  /** Attach debugger to a tab. Idempotent — safe to call multiple times.
   *  Serialized via a promise queue to prevent concurrent chrome.debugger.attach
   *  calls from failing (Chrome's debugger API doesn't handle parallel attach
   *  requests well — multiple workers starting simultaneously can cause "another
   *  debugger is already attached" or silent failures). */
  async attach(tabId) {
    if (this.attached.has(tabId)) return true;
    // Serialize: chain onto the queue so only one attach runs at a time
    const prev = this._attachQueue;
    let resolve;
    this._attachQueue = new Promise((r) => { resolve = r; });
    await prev;
    try {
      if (this.attached.has(tabId)) return true; // re-check after waiting
      await chrome.debugger.attach({ tabId }, "1.3");
      this.attached.add(tabId);
      liveAttachedTabs.add(tabId);
      // Enable domains we need
      await this.send(tabId, "DOM.enable");
      await this.send(tabId, "Page.enable");
      await this.send(tabId, "Runtime.enable");
      await this.send(tabId, "Network.enable");
      // Agent tabs are deliberately kept BACKGROUNDED (see focusGuard — no
      // OS/window focus steal). But Chrome defers Input.dispatchMouseEvent
      // acks on an unfocused/occluded tab until a frame is produced, which
      // stalls every dispatch ~5000ms (benchmarked: p50 5003ms background vs
      // 16ms with this enabled). setFocusEmulationEnabled only makes the
      // renderer believe the PAGE is focused/active — it does not touch
      // window/tab activation, so it's safe here.
      try { await this.send(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true }); } catch { /* non-fatal */ }
      // Inject anti-focus-hijack into the CURRENT page (already loaded).
      // addScriptToEvaluateOnNewDocument only runs on FUTURE navigations,
      // so we also need to patch the current document immediately.
      await this.send(tabId, "Runtime.evaluate", {
        expression: focusGuardSource(),
        returnByValue: true,
      });
      // Also inject for future navigations on this tab
      await this.send(tabId, "Page.addScriptToEvaluateOnNewDocument", {
        source: focusGuardSourceForNewDocument(),
      });
      return true;
    } catch (e) {
      console.warn(`[CDP] attach failed for tab ${tabId}:`, e.message);
      return false;
    } finally {
      resolve();
    }
  }

  /** Detach from a tab. Safe to call even if not attached. */
  async detach(tabId) {
    if (!this.attached.has(tabId)) return;
    try {
      await chrome.debugger.detach({ tabId });
    } catch { /* already detached */ }
    this.attached.delete(tabId);
    liveAttachedTabs.delete(tabId);
    this.pendingEvents.delete(tabId);
  }

  /** Detach from all tabs. */
  async detachAll() {
    for (const tabId of this.attached) {
      await this.detach(tabId);
    }
  }

  /** Send a CDP command to a tab. Auto-attaches if needed.
   *  Page.captureScreenshot is serialized per tab (lib/capture-lock.js): two
   *  overlapping captures of one tab leave it rendering scaled/shifted, and so
   *  does one that never answers — after which the tab's device metrics are
   *  reset. Throws CaptureBusyError (`.captureBusy`) when the capture(s) ahead
   *  take too long. Device-metrics overrides and, on an emulated tab, pointer
   *  events wait their turn behind a capture in flight as well. */
  async send(tabId, method, params = {}) {
    if (method === "Page.captureScreenshot") {
      return withCaptureLock(tabId, () => this._sendNow(tabId, method, params), { onLost: () => this.resetCaptureState(tabId) });
    }
    if (method === "Emulation.setDeviceMetricsOverride" || method === "Emulation.clearDeviceMetricsOverride") {
      // Same shared state: a capture in flight puts back the emulation params
      // it started with when it finishes, silently undoing an override set
      // meanwhile. Wait for it — but not for long: a viewport profile must get
      // applied even while a capture is stuck.
      try { return await withCaptureLock(tabId, () => this._sendNow(tabId, method, params), { waitMs: EMULATION_LOCK_WAIT_MS }); }
      catch (e) { if (!e?.captureBusy) throw e; }
    }
    if (method === "Input.dispatchMouseEvent" && emulatedTabs.has(tabId)) {
      // For as long as a screenshot of an emulated tab is in flight, Chrome
      // renders the page at the profile's device scale — and maps pointer
      // coordinates through that scale: a click dispatched meanwhile lands at
      // (x / dsf, y / dsf), on whatever is there (reproduced on Chrome 149 with
      // raw CDP commands; a clipped capture does not do this, a native tab's
      // plain one rewrites nothing at all). With the tab-stream taking frames
      // all along a task, clicks kept missing. So on these tabs pointer events
      // and screenshots take turns: an event waits for the capture in flight,
      // a capture for the event's acknowledgement. Best-effort beyond that: an
      // event is not dropped because a capture is stuck.
      try { return await withCaptureLock(tabId, () => this._sendNow(tabId, method, params), { waitMs: POINTER_LOCK_WAIT_MS, lostMs: POINTER_ACK_HOLD_MS }); }
      catch (e) { if (!e?.captureBusy) throw e; }
    }
    return this._sendNow(tabId, method, params);
  }

  async _sendNow(tabId, method, params) {
    if (!this.attached.has(tabId)) {
      const ok = await this.attach(tabId);
      if (!ok) throw new Error(`Cannot attach debugger to tab ${tabId}`);
    }
    try {
      return await chrome.debugger.sendCommand({ tabId }, method, params);
    } catch (e) {
      // If detached (e.g. user closed tab), try re-attaching once. "is not
      // attached" is the same situation seen later: the session went away
      // (infobar dismissed, DevTools opened) while our bookkeeping still had it.
      if (e.message?.includes("Detached") || e.message?.includes("Target closed") || /Debugger is not attached/i.test(e.message || "")) {
        this.attached.delete(tabId);
        liveAttachedTabs.delete(tabId);
        const ok = await this.attach(tabId);
        if (!ok) throw new Error(`Tab ${tabId} is no longer available`);
        // viewport-profiles: the re-attach cleared any Emulation override —
        // re-assert the tab's active profile before replaying the command (not
        // when this very command IS the re-assert, hence the guard inside).
        await this._reassertProfile(tabId);
        return await chrome.debugger.sendCommand({ tabId }, method, params);
      }
      throw e;
    }
  }

  /** Wait for a specific CDP event on a tab. */
  waitForEvent(tabId, method, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        chrome.debugger.onEvent.removeListener(listener);
        reject(new Error(`Timeout waiting for ${method}`));
      }, timeoutMs);

      const listener = (source, evtMethod, params) => {
        if (source.tabId === tabId && evtMethod === method) {
          clearTimeout(timer);
          chrome.debugger.onEvent.removeListener(listener);
          resolve(params);
        }
      };

      chrome.debugger.onEvent.addListener(listener);
    });
  }

  // ---------- High-level operations ----------

  /** Get page snapshot via CDP — uses accessibility tree if available. */
  async getSnapshot(tabId, { maxChars = 50000, filter = 'interactive', refId = null } = {}) {
    maxChars = Math.max(1000, Math.min(200000, Number(maxChars) || 50000)); // clamp — spliced into evaluated JS
    filter = ['all', 'interactive'].includes(filter) ? filter : 'interactive';
    // Try to call window.__generateAccessibilityTree (injected by accessibility-tree.js in MAIN world)
    const treeExpr = refId
      ? `window.__generateAccessibilityTree && window.__generateAccessibilityTree(${JSON.stringify(filter)}, 15, ${maxChars}, ${JSON.stringify(refId)})`
      : `window.__generateAccessibilityTree && window.__generateAccessibilityTree(${JSON.stringify(filter)}, 15, ${maxChars})`;

    const result = await this.send(tabId, "Runtime.evaluate", {
      expression: `(() => {
        const header = [
          'URL: ' + location.href,
          'TITLE: ' + document.title,
        ];
        const scrollPct = document.documentElement.scrollHeight <= innerHeight ? 100 :
          Math.round((scrollY + innerHeight) / document.documentElement.scrollHeight * 100);
        header.push('VIEWPORT: scrolled to ' + scrollPct + '% (scrollY=' + Math.round(scrollY) + ', pageHeight=' + document.documentElement.scrollHeight + ')');
        header.push('');

        const treeResult = ${treeExpr};
        if (!treeResult) {
          // Accessibility tree not available — use legacy inline snapshot
          return { ok: true, snapshot: header.join('\\n') + legacySnapshot(${maxChars}) };
        }
        if (treeResult.error) return { ok: false, error: treeResult.error };
        return { ok: true, snapshot: header.join('\\n') + treeResult.pageContent };

        ${legacySnapshotSource()}
      })()`,
      returnByValue: true,
    });

    if (result?.exceptionDetails) {
      return { ok: false, error: "JS eval failed: " + (result.exceptionDetails.text || "unknown") };
    }

    const snapshot = result?.result?.value;
    if (!snapshot) return { ok: false, error: "No snapshot result" };
    return snapshot;
  }

  /** Click at coordinates via CDP Input domain — native OS-level click.
   *  humanize=true (default): move the mouse there along a bezier path first,
   *  hover-dwell, then press/release with a small gap — a real click, not a
   *  coordinate teleport. humanize=false keeps the old instant path.
   *  fast=true (DO MODE live click-through only — agent tool calls never set
   *  this): lighter humanization (tighter bezier/hover) and skips the
   *  post-click network-idle + render-flush wait, since a human watching the
   *  live stream needs the tap to land in ~tens of ms, not seconds.
   *  visualTrace=false (DO MODE only, see humanMoveTo): suppress the in-page
   *  agent-action cursor/ripple — the PWA viewer already shows its own
   *  cursor for human-driven taps. */
  async clickAtCoords(tabId, x, y, { dblclick = false, humanize: hum = true, fast = false, visualTrace = true, pid = null } = {}) {
    const base = { x, y, button: "left" };
    const tr = this.tracer;
    let movePoints = 0;
    if (hum) {
      movePoints = await this.humanMoveTo(tabId, x, y, { fast, visualTrace, trace: true, pid });
      const dwellMs = humanize.hoverDwellMs({ fast });
      const dwellT0 = Date.now();
      await new Promise((r) => setTimeout(r, dwellMs));
      tr?.span("click.dwell", "mouse", dwellT0, Date.now() - dwellT0, { ms: Math.round(dwellMs) }, pid);
      const downT0 = Date.now();
      await this.send(tabId, "Input.dispatchMouseEvent", { ...base, type: "mousePressed", clickCount: 1 });
      if (visualTrace) this.flashActionClick(tabId, x, y); // visual indicator — best-effort
      const gapMs = humanize.mouseDownUpGapMs();
      await new Promise((r) => setTimeout(r, gapMs));
      await this.send(tabId, "Input.dispatchMouseEvent", { ...base, type: "mouseReleased", clickCount: 1 });
      tr?.span("click.down", "action", downT0, Date.now() - downT0, { gapMs: Math.round(gapMs) }, pid);
      if (dblclick) {
        await new Promise((r) => setTimeout(r, humanize.dblClickGapMs()));
        await this.send(tabId, "Input.dispatchMouseEvent", { ...base, type: "mousePressed", clickCount: 2 });
        if (visualTrace) this.flashActionClick(tabId, x, y);
        await new Promise((r) => setTimeout(r, humanize.mouseDownUpGapMs()));
        await this.send(tabId, "Input.dispatchMouseEvent", { ...base, type: "mouseReleased", clickCount: 2 });
      }
    } else {
      // pointerdown
      await this.send(tabId, "Input.dispatchMouseEvent", { ...base, type: "mousePressed", clickCount: 1 });
      if (visualTrace) this.flashActionClick(tabId, x, y); // visual indicator — best-effort
      // pointerup
      await this.send(tabId, "Input.dispatchMouseEvent", { ...base, type: "mouseReleased", clickCount: 1 });
      if (dblclick) {
        await this.send(tabId, "Input.dispatchMouseEvent", { ...base, type: "mousePressed", clickCount: 2 });
        if (visualTrace) this.flashActionClick(tabId, x, y);
        await this.send(tabId, "Input.dispatchMouseEvent", { ...base, type: "mouseReleased", clickCount: 2 });
      }
      this._lastCursor.set(tabId, { x, y });
    }
    if (fast) return { ok: true, movePoints };
    // Wait for network idle + rendering flush — critical for SPAs (AliExpress, Amazon, etc.)
    // that fetch on click and render elements asynchronously after network settles.
    const waitT0 = Date.now();
    await this.waitForNetworkIdle(tabId, 500, 3000).catch(() => {});
    tr?.span("click.wait", "wait", waitT0, Date.now() - waitT0, { mode: "idle" }, pid);
    const flushT0 = Date.now();
    await this.waitForRenderFlush(tabId);
    tr?.span("click.flush", "action", flushT0, Date.now() - flushT0, {}, pid);
    return { ok: true, movePoints };
  }

  /** Wait for the page's rendering pipeline to flush after network idle.
   *  SPAs often update DOM in requestAnimationFrame or setTimeout after XHR completes.
   *  Without this flush, snapshot may miss dynamically rendered buttons/elements.
   *
   *  IMPORTANT: requestAnimationFrame does NOT fire when the tab is hidden (background).
   *  Chrome suspends rAF entirely in inactive tabs, so a Promise waiting on rAF would
   *  hang forever until the user reactivates the tab — making the agent appear "stuck".
   *  When the document is hidden we fall back to setTimeout (which is throttled but still
   *  fires), so background navigation/clicks complete without needing the tab to be open. */
  async waitForRenderFlush(tabId, delayMs = 400) {
    try {
      await this.send(tabId, "Runtime.evaluate", {
        // The rAF path needs a timer backstop: with focus emulation on (see
        // attach()) document.hidden reads false even for a tab that produces NO
        // frames — a background tab while the machine's display is asleep or
        // locked. rAF then never fires and this promise (and with it the tool
        // call, and the whole task) would hang forever.
        expression: `new Promise(resolve => {
          let done = false;
          const fin = () => { if (!done) { done = true; resolve(); } };
          if (document.hidden) {
            setTimeout(() => setTimeout(fin, ${delayMs}), 50);
          } else {
            requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(fin, ${delayMs})));
            setTimeout(fin, ${delayMs} + 700);
          }
        })`,
        awaitPromise: true,
        returnByValue: true,
      });
    } catch { /* non-critical — page may have navigated away */ }
  }

  /** Click an element by ref. For <a href> elements in the MAIN agent loop we
   *  perform a REAL mouse click (humanized, with the agent cursor overlay) so
   *  the page sees genuine click/mousedown/mouseup events instead of a bare
   *  CDP navigate — that's what makes clicking a search result look like a
   *  person instead of a scraper. If the real click doesn't actually move the
   *  tab within ~1500ms (an oddly-handled target, a JS router that only reacts
   *  to a "trusted" event we can't fully fake, etc.) we fall back to
   *  Page.navigate so the task doesn't stall. Parallel spawn_workers lanes
   *  (read-only researchers, `preferNavigate:true`) skip the real click
   *  entirely and go straight to Page.navigate — they don't need to look
   *  human, just be fast. For non-<a> elements, use CDP Input.dispatchMouseEvent. */
  /** Semantic post-click settle (action-fast-semantic-wait pt.3). Runs the
   *  fallback ladder when there's no explicit `expect` OR when `expect`
   *  timed out:  expect → urlChanged → short network-idle → explicit
   *  {ok:false, reason, observed}. NEVER a silent catch — every path records
   *  WHY it returned so the metrics/receipt (pt.8) and the LLM get the truth.
   *  ZERO auto-retry of the click itself (double-submit risk). Returns
   *  { waitedMs, waitOutcome, observed, reason }. */
  async _semanticSettle(tabId, { expect, baseline, isLink }) {
    const t0 = Date.now();
    // 1) Explicit expect takes priority.
    if (expect && Object.keys(expect).length) {
      const r = await this.waitForExpected(tabId, expect, { baseline, timeoutMs: 6000 });
      if (r.ok) return { waitedMs: Date.now() - t0, waitOutcome: "expect_hit", observed: r.observed, reason: "ok" };
      // 2) expect timed out — fall to urlChanged, then a brief network-idle.
      const changed = await this.waitForExpected(tabId, { urlChanged: true }, { baseline, timeoutMs: 1200, stable: 1 });
      if (changed.ok) return { waitedMs: Date.now() - t0, waitOutcome: "fallback", observed: changed.observed, reason: "expect-timeout-url-changed" };
      let idleErr = null;
      try { await this.waitForNetworkIdle(tabId, 300, 1500); } catch (e) { idleErr = e?.message || String(e); }
      return { waitedMs: Date.now() - t0, waitOutcome: "expect_timeout", observed: r.observed, reason: idleErr ? `expect-timeout;network-idle-error:${idleErr}` : "expect-timeout" };
    }
    // No explicit expect. For <a> the default postcondition is urlChanged
    // (replaces the old hardcoded 1500ms URL poll); for everything else a
    // short DOM-settle (~800ms) instead of the old blind 3.4s.
    if (isLink) {
      const changed = await this.waitForExpected(tabId, { urlChanged: true }, { baseline, timeoutMs: 1500, stable: 1 });
      if (changed.ok) return { waitedMs: Date.now() - t0, waitOutcome: "url-changed", observed: changed.observed, reason: "ok" };
      return { waitedMs: Date.now() - t0, waitOutcome: "fallback", observed: changed.observed, reason: "url-unchanged" };
    }
    let idleErr = null;
    try { await this.waitForNetworkIdle(tabId, 300, 800); } catch (e) { idleErr = e?.message || String(e); }
    return { waitedMs: Date.now() - t0, waitOutcome: "dom-settle", observed: {}, reason: idleErr ? `network-idle-error:${idleErr}` : "dom-settle" };
  }

  async clickByRef(tabId, ref, { dblclick = false, humanize: hum = true, preferNavigate = false, waitMode = "idle", expect = null, pid = null } = {}) {
    const tr = this.tracer;
    const semantic = waitMode === "semantic";
    // LEARN: waitMode "none" (express replay of a learned skill, see
    // lib/learn/runner.js) — the click returns as soon as the mouse is up; the
    // caller does its own WATCH+CONFIRM (screen grids + learned postcondition)
    // instead of this method's blind network-idle/flush wait. The <a> path
    // below still keeps its URL poll + Page.navigate fallback, so a link whose
    // click didn't move the tab behaves exactly like it did when recorded.
    const express = waitMode === "none";
    // Check if it's an <a> with href — special-cased below
    const linkInfo = await this.send(tabId, "Runtime.evaluate", {
      expression: `(() => {
        const _ref = ${JSON.stringify(String(ref))};
        ${resolveRefFnSource()}
        const el = resolveRef(_ref);
        if (!el || !el.isConnected) return { ok: false, error: 'Element ' + _ref + ' not found.' };
        const tag = el.tagName.toLowerCase();
        if (tag === 'a' && el.href && !el.href.startsWith('javascript:')) {
          const aria = el.getAttribute('aria-label') || el.textContent || '';
          return { ok: true, isLink: true, href: el.href, desc: 'a "' + String(aria).slice(0, 60) + '"' };
        }
        if (el.getAttribute('onclick')?.includes('window.open')) {
          return { ok: true, hasWindowOpen: true };
        }
        return { ok: true, isLink: false };
      })()`,
      returnByValue: true,
    });

    const info = linkInfo?.result?.value;

    if (info?.isLink && !dblclick) {
      if (preferNavigate) {
        // Worker lane — fast path, no need to humanize a read-only researcher's click.
        // Goes straight to Page.navigate, never clicks, so there's no focus-hijack
        // risk here and nothing to strip.
        const referrer = (await chrome.tabs.get(tabId).catch(() => null))?.url || undefined;
        const navResult = await this.navigate(tabId, info.href, { referrer });
        return { ...navResult, clicked: info.desc, navigated: true };
      }

      const resolveT0 = Date.now();
      const coords = await this.getElementCoords(tabId, ref);
      tr?.span("click.resolve", "action", resolveT0, Date.now() - resolveT0, { ref: String(ref) }, pid);
      if (!coords.ok) return coords;

      // Strip target="_blank" → "_self" AFTER coords resolve — only mutate the
      // DOM once we know we're actually about to click this element; a failed
      // lookup above must leave the page untouched.
      await this.send(tabId, "Runtime.evaluate", {
        expression: `(() => {
          const _ref = ${JSON.stringify(String(ref))};
          ${resolveRefFnSource()}
          const el = resolveRef(_ref);
          if (el?.tagName === 'A' && el.target === '_blank') el.target = '_self';
        })()`,
        returnByValue: true,
      });

      const beforeUrl = (await chrome.tabs.get(tabId).catch(() => null))?.url;

      // Same-page anchor / in-page JS router link (href differs from the
      // current URL only by fragment, or not at all): the tab URL (minus
      // hash) is never going to change, so there's nothing to poll for and no
      // navigate fallback to consider — skip the up-to-1500ms wait entirely.
      let samePage = false;
      try {
        const a = new URL(info.href); a.hash = "";
        const b = new URL(beforeUrl); b.hash = "";
        samePage = a.href === b.href;
      } catch { /* malformed — fall through to the normal poll path */ }

      const result = await this.clickAtCoords(tabId, coords.x, coords.y, { dblclick, humanize: hum, fast: semantic || express, pid });
      if (samePage && !(semantic && expect)) {
        return { ...result, clicked: coords.desc, x: coords.x, y: coords.y, vw: coords.vw, vh: coords.vh, ...(semantic ? { waitedMs: 0, waitOutcome: "same-page" } : {}) };
      }

      if (semantic) {
        // SEMANTIC: action already returned fast (fast:true above); settle on a
        // named postcondition (expect) or the <a> default (urlChanged). The
        // navigate() fallback for a click that didn't move the tab is preserved
        // — only for the no-expect default path, since an explicit expect means
        // the LLM is waiting on a DOM/text change, not necessarily a nav.
        const waitT0 = Date.now();
        const settle = await this._semanticSettle(tabId, { expect, baseline: { url: beforeUrl }, isLink: true });
        tr?.span("click.wait", "wait", waitT0, Date.now() - waitT0, { mode: "semantic", expected: expect || null, matched: settle.waitOutcome, waitedMs: settle.waitedMs }, pid);
        if (!expect) {
          const afterUrl = (await chrome.tabs.get(tabId).catch(() => null))?.url;
          if (afterUrl && beforeUrl && afterUrl === beforeUrl && /^https?:\/\//i.test(info.href)) {
            const navResult = await this.navigate(tabId, info.href, { referrer: beforeUrl });
            return { ...navResult, clicked: coords.desc, navigated: true, x: coords.x, y: coords.y, vw: coords.vw, vh: coords.vh, waitedMs: settle.waitedMs, waitOutcome: "navigate-fallback" };
          }
        }
        return { ...result, clicked: coords.desc, x: coords.x, y: coords.y, vw: coords.vw, vh: coords.vh, waitedMs: settle.waitedMs, waitOutcome: settle.waitOutcome, waitReason: settle.reason, observed: settle.observed };
      }

      // ----- idle mode (unchanged legacy behavior) -----
      if (samePage) return { ...result, clicked: coords.desc, x: coords.x, y: coords.y, vw: coords.vw, vh: coords.vh };
      // Poll instead of a flat 1500ms sleep — instant navigations (the common
      // case) return as soon as the URL changes; slow ones still get the full budget.
      let afterUrl = beforeUrl;
      const deadline = Date.now() + 1500;
      while (Date.now() < deadline) {
        afterUrl = (await chrome.tabs.get(tabId).catch(() => null))?.url;
        if (afterUrl !== beforeUrl) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      if (afterUrl && beforeUrl && afterUrl === beforeUrl && /^https?:\/\//i.test(info.href)) {
        // The real click didn't actually navigate — fall back so the task doesn't stall.
        const navResult = await this.navigate(tabId, info.href, { referrer: beforeUrl });
        return { ...navResult, clicked: coords.desc, navigated: true, x: coords.x, y: coords.y, vw: coords.vw, vh: coords.vh };
      }
      return { ...result, clicked: coords.desc, x: coords.x, y: coords.y, vw: coords.vw, vh: coords.vh };
    }

    // For other elements: use CDP Input.dispatchMouseEvent (native click)
    const resolveT0b = Date.now();
    const coords = await this.getElementCoords(tabId, ref);
    tr?.span("click.resolve", "action", resolveT0b, Date.now() - resolveT0b, { ref: String(ref) }, pid);
    if (!coords.ok) return coords;

    // Strip target="_blank" just in case — AFTER coords resolve succeeds, same
    // "don't mutate the DOM on a failed lookup" reasoning as the link path above.
    await this.send(tabId, "Runtime.evaluate", {
      expression: `(() => {
        function resolveEl(r) {
          if (window.__ocxElementMap && r.startsWith('ref_')) {
            const weak = window.__ocxElementMap[r];
            return weak ? weak.deref() : null;
          }
          return window.__ocxRefs?.get(r) || null;
        }
        const el = resolveEl(${JSON.stringify(String(ref))});
        if (el?.tagName === 'A' && el.target === '_blank') el.target = '_self';
      })()`,
      returnByValue: true,
    });

    const beforeUrlNL = semantic ? (await chrome.tabs.get(tabId).catch(() => null))?.url : null;
    const result = await this.clickAtCoords(tabId, coords.x, coords.y, { dblclick, humanize: hum, fast: semantic || express, pid });
    if (semantic) {
      const waitT0b = Date.now();
      const settle = await this._semanticSettle(tabId, { expect, baseline: { url: beforeUrlNL }, isLink: false });
      tr?.span("click.wait", "wait", waitT0b, Date.now() - waitT0b, { mode: "semantic", expected: expect || null, matched: settle.waitOutcome, waitedMs: settle.waitedMs }, pid);
      return { ...result, clicked: coords.desc, x: coords.x, y: coords.y, vw: coords.vw, vh: coords.vh, waitedMs: settle.waitedMs, waitOutcome: settle.waitOutcome, waitReason: settle.reason, observed: settle.observed };
    }
    return { ...result, clicked: coords.desc, x: coords.x, y: coords.y, vw: coords.vw, vh: coords.vh };
  }

  /** Read-only structured extraction via a canned script — see extractSource()
   *  in ./cdp/injected.js. No free-form JS from the model; `kind` selects a
   *  pre-defined extraction shape (tools.js validates `kind` before calling). */
  async extract(tabId, kind) {
    const result = await this.send(tabId, "Runtime.evaluate", {
      expression: extractSource(kind),
      returnByValue: true,
    });
    if (result?.exceptionDetails) {
      return { ok: false, error: "Extract failed: " + (result.exceptionDetails.text || "unknown") };
    }
    return result?.result?.value || { ok: false, error: "No extract result" };
  }

  /** Get element center coordinates by ref (ref_N or eN). */
  async getElementCoords(tabId, ref) {
    const result = await this.send(tabId, "Runtime.evaluate", {
      expression: `(() => {
        ${resolveRefFnSource()}
        const _ref = ${JSON.stringify(String(ref))};
        // If legacy refs not built yet, build them
        ${buildLegacyRefsSource()}
        const el = resolveRef(_ref);
        if (!el || !el.isConnected) return { ok: false, error: 'Element ' + _ref + ' not found. Take a new snapshot.' };
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const rect = el.getBoundingClientRect();
        const aria = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.textContent || '';
        // SKILLS: vw/vh ride along on every coordinate lookup — lib/tools.js
        // forwards them (with x/y) up to the daemon as ground-truth action
        // coordinates for lib/skills.js's post-task extraction.
        return { ok: true, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, vw: innerWidth, vh: innerHeight, desc: el.tagName.toLowerCase() + ' "' + String(aria).slice(0, 60) + '"', href: el.getAttribute('href') || '' };
      })()`,
      returnByValue: true,
    });

    if (result?.exceptionDetails) {
      return { ok: false, error: "Eval failed" };
    }
    return result?.result?.value || { ok: false, error: "No result" };
  }

  /** Fill a text input by ref via CDP. Humanized: a real physical click to
   *  focus (JS focus() only kicks in as a silent fallback if the click
   *  somehow didn't land), clearing via a real select-all+Delete keyboard
   *  sequence (never a direct `el.value` write), and real per-char keystrokes
   *  for the typed text. No synthetic `change` dispatch — a human never fires
   *  one; it happens naturally on blur. */
  async fillByRef(tabId, ref, value, { clear = true, pressEnter = false, humanize: hum = true, pid = null, express = false } = {}) {
    const tr = this.tracer;
    const focusT0 = Date.now();
    clear = clear !== false && clear !== "false"; // boolean literal — spliced into evaluated JS
    // First: physically click the element to focus it (some SPAs block programmatic focus)
    const coords = await this.getElementCoords(tabId, ref);
    // LEARN (express replay): a field that already has focus (the previous
    // learned step clicked it) doesn't need a second click before typing.
    let hasFocus = false;
    if (express && coords.ok) {
      try {
        const f = await this.send(tabId, "Runtime.evaluate", {
          expression: `(() => { const _ref = ${JSON.stringify(String(ref))}; ${resolveRefFnSource()} const el = resolveRef(_ref); return !!el && document.activeElement === el; })()`,
          returnByValue: true,
        });
        hasFocus = f?.result?.value === true;
      } catch { hasFocus = false; }
    }
    if (coords.ok && !hasFocus) {
      await this.clickAtCoords(tabId, coords.x, coords.y, { humanize: hum, fast: true, pid });
      await new Promise(r => setTimeout(r, 100));
    }

    // Inspect post-click state: did the click actually focus the element?
    // Does it already hold content that needs clearing? What platform (for
    // the Ctrl+A vs Cmd+A select-all shortcut)?
    const stateResult = await this.send(tabId, "Runtime.evaluate", {
      expression: `(() => {
        const _ref = ${JSON.stringify(String(ref))};
        ${resolveRefFnSource()}
        const el = resolveRef(_ref);
        if (!el || !el.isConnected) return { ok: false, error: 'Element ' + _ref + ' not found.' };
        const editable = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el.isContentEditable;
        const hasContent = el.isContentEditable ? !!el.textContent : !!el.value;
        return { ok: true, focused: document.activeElement === el, editable, hasContent, mac: /mac/i.test(navigator.platform) };
      })()`,
      returnByValue: true,
    });

    if (stateResult?.exceptionDetails) {
      return { ok: false, error: "JS eval failed: " + (stateResult.exceptionDetails.text || "unknown") };
    }
    const state = stateResult?.result?.value;
    if (!state?.ok) { tr?.span("type.focus", "type", focusT0, Date.now() - focusT0, { ok: false }, pid); return state || { ok: false, error: "Element lookup failed" }; }

    if (!state.focused) {
      // Click may not have landed (e.g. an overlay ate it) — silent JS fallback.
      await this.send(tabId, "Runtime.evaluate", {
        expression: `(() => {
          const _ref = ${JSON.stringify(String(ref))};
          ${resolveRefFnSource()}
          const el = resolveRef(_ref);
          if (el) el.focus({ preventScroll: true });
        })()`,
        returnByValue: true,
      });
    }

    const cleared = clear && state.editable && state.hasContent;
    if (cleared) {
      await this.selectAllAndDelete(tabId, { mac: state.mac });
    }
    tr?.span("type.focus", "type", focusT0, Date.now() - focusT0, { focused: state.focused, cleared }, pid);

    // Type text — humanized per-char keystrokes (default) or one-shot insertText.
    if (value) {
      this.flashActionType(tabId); // visual indicator — best-effort, once per fill (not per char)
      if (hum) await this.humanType(tabId, value, { pid, express });
      else await this.send(tabId, "Input.insertText", { text: value });
    }

    if (pressEnter) {
      const enterT0 = Date.now();
      await new Promise(r => setTimeout(r, 60));
      await this.pressKey(tabId, "Enter");
      tr?.span("type.enter", "type", enterT0, Date.now() - enterT0, {}, pid);
    }

    return {
      ok: true, filled: ref, valueLength: value.length, desc: coords.ok ? coords.desc : undefined,
      x: coords.ok ? coords.x : undefined, y: coords.ok ? coords.y : undefined, vw: coords.ok ? coords.vw : undefined, vh: coords.ok ? coords.vh : undefined,
    };
  }

  /** Clear the currently-focused field the way a human does: select-all
   *  (Ctrl+A, or Cmd+A on mac) then Delete, dispatched as real CDP key
   *  events — never a direct value write. Works for inputs/textareas and
   *  focused contentEditable alike, since both honor the native select-all
   *  editing command. Caveat: on a contentEditable, native select-all can in
   *  principle select beyond the editable region (e.g. a toolbar outside it);
   *  the call site guards this by only invoking us when `state.editable &&
   *  state.hasContent`, i.e. there's a known-bounded field with text to clear. */
  async selectAllAndDelete(tabId, { mac = false } = {}) {
    const mod = mac
      ? { key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91, modifiers: 4 }
      : { key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17, modifiers: 2 };
    const a = humanize.keyEventForChar("a");
    await this.send(tabId, "Input.dispatchKeyEvent", { type: "keyDown", key: mod.key, code: mod.code, windowsVirtualKeyCode: mod.windowsVirtualKeyCode });
    await this.send(tabId, "Input.dispatchKeyEvent", { type: "keyDown", key: a.key, code: a.code, windowsVirtualKeyCode: a.windowsVirtualKeyCode, modifiers: mod.modifiers });
    await this.send(tabId, "Input.dispatchKeyEvent", { type: "keyUp", key: a.key, code: a.code, windowsVirtualKeyCode: a.windowsVirtualKeyCode, modifiers: mod.modifiers });
    await this.send(tabId, "Input.dispatchKeyEvent", { type: "keyUp", key: mod.key, code: mod.code, windowsVirtualKeyCode: mod.windowsVirtualKeyCode });
    await new Promise((r) => setTimeout(r, 30));
    await this.pressKey(tabId, "delete");
  }

  /**
   * Type `text` into the currently focused element with human-like per-char
   * timing (~120 WPM power user, log-normal delays + digram bursts + word
   * pauses — see lib/humanize.js). Printable ASCII goes through a real
   * keyDown→keyUp pair (so key/code/keyCode-sniffing pages see plausible
   * events); anything else (diacritics, CJK, emoji) falls back to
   * Input.insertText for that one character — a single IME-style insert, not
   * a full-string paste.
   *  `fast` (skill-playbook-v1): uses charDelaysFast's flat 100-150ms/char
   *  band instead — same analogy as clickAtCoords's `fast` option, see
   *  lib/playbook.js's deterministic search flow. */
  async humanType(tabId, text, { fast = false, express = false, pid = null } = {}) {
    // `express` (LEARN: replay of a learned skill) — quick confident typing, see humanize.charDelaysExpress.
    const delays = express ? humanize.charDelaysExpress(text) : fast ? humanize.charDelaysFast(text) : humanize.charDelays(text);
    const tr = this.tracer;
    const parent = tr?.start("type.chars", "type", { chars: text.length }, pid);
    for (const { char, delayMs } of delays) {
      const charT0 = Date.now();
      await new Promise((r) => setTimeout(r, delayMs));
      await this._dispatchChar(tabId, char);
      tr?.span("type.char", "type", charT0, Date.now() - charT0, {
        ch: char, delayMs: Math.round(delayMs), via: humanize.keyEventForChar(char) ? "key" : "insertText",
      }, parent?.sid ?? pid);
    }
    parent?.end({ chars: text.length });
    return { ok: true };
  }

  /** One keystroke's worth of CDP dispatch — extracted out of humanType so
   *  humanTypeSupervised (page-watch-resume-v1) can send chars in small
   *  bursts and inspect the field between them without duplicating the
   *  keyDown/keyUp-vs-insertText branch. */
  async _dispatchChar(tabId, char) {
    const keyInfo = humanize.keyEventForChar(char);
    if (keyInfo) {
      const { shift, ...evt } = keyInfo;
      const mods = shift ? 8 : 0;
      await this.send(tabId, "Input.dispatchKeyEvent", { type: "keyDown", text: char, unmodifiedText: char, modifiers: mods, ...evt });
      await this.send(tabId, "Input.dispatchKeyEvent", { type: "keyUp", modifiers: mods, ...evt });
    } else {
      await this.send(tabId, "Input.insertText", { text: char });
    }
  }

  /** Reads {value, focused} off the probe element — selectorHint preferred,
   *  elementFromPoint(probeX,probeY) as fallback (same two-tier lookup as
   *  skills-client.js's domPresenceCheck/inputHoldsValue). Never throws —
   *  callers treat a lookup failure (`ok:false`) as "can't tell". */
  async _readProbeField(tabId, { probeSelector, probeX, probeY } = {}) {
    let result;
    try {
      result = await this.send(tabId, "Runtime.evaluate", {
        expression: `(() => {
          const sel = ${JSON.stringify(probeSelector || "")};
          let el = null;
          if (sel) { try { el = document.querySelector(sel); } catch (_) { el = null; } }
          if ((!el || !el.isConnected) && ${Number.isFinite(probeX) ? "true" : "false"}) el = document.elementFromPoint(${Number(probeX) || 0}, ${Number(probeY) || 0});
          if (!el || !el.isConnected) return { ok: false };
          const value = el.isContentEditable ? (el.textContent || "") : (el.value || "");
          return { ok: true, value, focused: document.activeElement === el, mac: /mac/i.test(navigator.platform) };
        })()`,
        returnByValue: true,
      });
    } catch { return { ok: false }; }
    return result?.result?.value || { ok: false };
  }

  /**
   * Supervised version of humanType (page-watch-resume-v1): types in small
   * 3-5 char bursts (same charDelaysFast timing band as the fast path) and,
   * after EVERY burst, re-reads the probe field to catch an SPA re-render
   * stealing focus or silently dropping/resetting keystrokes mid-word — the
   * exact "banner steals focus mid-word" failure mode the architecture is
   * built around. Recovery is driven off the field's ACTUAL value, not an
   * internally-tracked cursor, so a partial drop just resumes from wherever
   * the DOM really is:
   *   - not focused        -> re-click/focus the probe, keep going
   *   - value is a prefix of `text` (incl. "" or the full string already) ->
   *     no corruption, just resume typing from value.length
   *   - value is NOT a prefix of `text` (something else got typed/injected,
   *     or a genuine reset left stray content) -> select-all+delete, restart
   *     from 0
   * At most 2 such recovery actions total; a 3rd divergence gives up and
   * returns {ok:false}. Only used by the playbook's FILL step — the default
   * humanType() used by the LLM-driven agent loop is untouched. */
  async humanTypeSupervised(tabId, text, { fast = true, probeSelector, probeX, probeY } = {}) {
    const BURST_MIN = 3, BURST_MAX = 5, MAX_RECOVERIES = 2;
    // Safety backstop beyond the spec's "max 2 recoveries": a page that keeps
    // oscillating the field's value (never a clean 2-strike divergence, just
    // perpetually dropping a few chars) could otherwise retry forever since
    // each individual burst looks like forward progress. Bounds total bursts
    // to a generous multiple of the burst count a clean typing run would take.
    const MAX_BURSTS = Math.ceil(text.length / BURST_MIN) * 4 + 10;
    const probe = { probeSelector, probeX, probeY };
    let pos = 0;
    let recoveries = 0;
    let bursts = 0;

    while (pos < text.length) {
      if (++bursts > MAX_BURSTS) return { ok: false, reason: "too-many-bursts", recoveries };
      const prevPos = pos;
      const burstLen = Math.min(text.length - pos, BURST_MIN + Math.floor(Math.random() * (BURST_MAX - BURST_MIN + 1)));
      const burst = text.slice(pos, pos + burstLen);
      const delays = fast ? humanize.charDelaysFast(burst) : humanize.charDelays(burst);
      for (const { char, delayMs } of delays) {
        await new Promise((r) => setTimeout(r, delayMs));
        await this._dispatchChar(tabId, char);
      }
      pos += burstLen;

      const read = await this._readProbeField(tabId, probe);
      if (!read.ok) continue; // can't inspect — optimistically keep going, final assert below is the real gate

      if (!read.focused) {
        if (++recoveries > MAX_RECOVERIES) return { ok: false, reason: "focus-lost-recovery-exhausted" };
        if (Number.isFinite(probeX) && Number.isFinite(probeY)) {
          try { await this.clickAtCoords(tabId, probeX, probeY, { fast: true }); } catch { /* best-effort */ }
        } else if (probeSelector) {
          await this.send(tabId, "Runtime.evaluate", {
            expression: `(() => { try { const el = document.querySelector(${JSON.stringify(probeSelector)}); if (el) el.focus({ preventScroll: true }); } catch (_) {} })()`,
            returnByValue: true,
          }).catch(() => {});
        }
        continue; // re-check next burst; value itself may still be fine
      }

      if (read.value === "" && prevPos > 0) {
        // Reset, not just "a bit behind" — the field held something and now
        // holds nothing. "" is trivially a prefix of `text` too, so this
        // check must come before the general prefix branch below.
        if (++recoveries > MAX_RECOVERIES) return { ok: false, reason: "reset-recovery-exhausted" };
        try { await this.selectAllAndDelete(tabId, { mac: read.mac }); } catch { /* best-effort — field's already empty */ }
        pos = 0;
        continue;
      }

      if (text.startsWith(read.value)) {
        pos = read.value.length; // resume from the field's real progress (handles a partial drop with zero data loss)
        continue;
      }

      // Diverged: the field holds content that isn't a prefix of `text` at
      // all (something else got typed/injected into it).
      if (++recoveries > MAX_RECOVERIES) return { ok: false, reason: "diverged-recovery-exhausted" };
      try { await this.selectAllAndDelete(tabId, { mac: read.mac }); } catch { /* best-effort */ }
      pos = 0;
    }

    const final = await this._readProbeField(tabId, probe);
    if (final.ok && final.value === text) return { ok: true, recoveries };
    return { ok: false, reason: `final-mismatch (got ${JSON.stringify(final.value)})`, recoveries };
  }

  /** Press a key via CDP Input.dispatchKeyEvent. */
  async pressKey(tabId, key) {
    const KEYMAP = {
      "enter": { key: "Enter", code: "Enter", keyCode: 13 },
      "tab": { key: "Tab", code: "Tab", keyCode: 9 },
      "escape": { key: "Escape", code: "Escape", keyCode: 27 },
      "esc": { key: "Escape", code: "Escape", keyCode: 27 },
      "backspace": { key: "Backspace", code: "Backspace", keyCode: 8 },
      "delete": { key: "Delete", code: "Delete", keyCode: 46 },
      "space": { key: " ", code: "Space", keyCode: 32 },
      "arrowup": { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
      "arrowdown": { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
      "arrowleft": { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
      "arrowright": { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
      "pageup": { key: "PageUp", code: "PageUp", keyCode: 33 },
      "pagedown": { key: "PageDown", code: "PageDown", keyCode: 34 },
      "home": { key: "Home", code: "Home", keyCode: 36 },
      "end": { key: "End", code: "End", keyCode: 35 },
    };

    const norm = String(key || "").toLowerCase().replace(/\s/g, "");
    const info = KEYMAP[norm] || { key, code: key, keyCode: 0 };

    await this.send(tabId, "Input.dispatchKeyEvent", { type: "keyDown", ...info });
    await this.send(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...info });
    this.flashActionType(tabId); // visual indicator — best-effort

    return { ok: true, pressed: key };
  }

  /** Page.captureScreenshot with a deadline (see SCREENSHOT_TIMEOUT_MS). Throws
   *  an error flagged `noFrames` when the tab does not produce a frame in time. */
  async captureScreenshot(tabId, params = {}, timeoutMs = SCREENSHOT_TIMEOUT_MS) {
    const noFrames = () => Object.assign(new Error(NO_FRAMES_ERROR), { noFrames: true });
    const blind = (this._shotBlindUntil ||= new Map());
    if (Date.now() < (blind.get(tabId) || 0)) throw noFrames();
    const pending = this.send(tabId, "Page.captureScreenshot", params);
    pending.catch(() => {}); // a late rejection after the deadline must not go unhandled
    const TIMED_OUT = {};
    let timer;
    try {
      const res = await Promise.race([pending, new Promise((r) => { timer = setTimeout(() => r(TIMED_OUT), timeoutMs); })]);
      if (res === TIMED_OUT) {
        blind.set(tabId, Date.now() + SCREENSHOT_COOLDOWN_MS);
        throw noFrames();
      }
      blind.delete(tabId);
      return res;
    } catch (e) {
      // Earlier captures of this tab are not answering either — same outcome.
      if (e?.captureBusy) throw noFrames();
      throw e;
    } finally { clearTimeout(timer); }
  }

  /** Screenshot via CDP Page.captureScreenshot — works on ANY tab, not just visible. */
  async screenshot(tabId, { format = "jpeg", quality = 80, maxWidth = 1024 } = {}) {
    const result = await this.captureScreenshot(tabId, {
      format,
      quality,
      captureBeyondViewport: false,
    });
    if (!result?.data) return { ok: false, error: "No screenshot data" };

    // Decode and resize
    const binary = atob(result.data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const blob = new Blob([bytes], { type: `image/${format}` });

    const bitmap = await createImageBitmap(blob);
    const scale = Math.min(1, maxWidth / bitmap.width);
    const w = Math.round(bitmap.width * scale);
    const h = Math.round(bitmap.height * scale);
    const canvas = new OffscreenCanvas(w, h);
    canvas.getContext("2d").drawImage(bitmap, 0, 0, w, h);
    const outBlob = await canvas.convertToBlob({ type: "image/jpeg", quality: quality / 100 });
    const buf = new Uint8Array(await outBlob.arrayBuffer());
    let bin = "";
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));

    return { ok: true, dataUrl: `data:image/jpeg;base64,${btoa(bin)}`, width: w, height: h };
  }

  /** Navigate via CDP Page.navigate. `referrer` sets document.referrer on the
   *  destination page — needed when navigating "by hand" via CDP instead of
   *  a real click, since CDP navigation otherwise leaves it empty. */
  async navigate(tabId, url, { referrer, express = false } = {}) {
    if (!/^https?:\/\//i.test(url) && !/^about:blank$/i.test(url)) url = "https://" + url;
    const result = await this.send(tabId, "Page.navigate", referrer ? { url, referrer } : { url });
    if (result?.errorText) return { ok: false, error: result.errorText };

    // Wait for load
    try {
      await this.waitForEvent(tabId, "Page.loadEventFired", 20000);
    } catch { /* timeout — page may still work */ }
    if (express) {
      // LEARN (express replay, lib/learn/runner.js): the runner confirms the
      // landing itself (URL + learned controls) and its next step polls for its
      // target, so only a short quiet-network pause remains here — enough for
      // the page's own scripts to attach their handlers before the first click.
      await this.waitForNetworkIdle(tabId, 250, 2000);
      return { ok: true, url };
    }
    // Wait for network idle (no requests for 500ms) — critical for SPA sites
    // like AliExpress that load content dynamically via XHR/fetch
    await this.waitForNetworkIdle(tabId, 500, 5000);
    // Wait for rendering flush — SPAs update DOM in rAF/setTimeout after network settles
    await this.waitForRenderFlush(tabId);

    return { ok: true, url };
  }

  /** Wait for network idle — no MAIN network requests for `quietMs` milliseconds.
   *  Ignores common trackers/ads/beacons that fire constantly on SPAs like AliExpress.
   *  Always resolves within timeoutMs (default 3s) to prevent infinite hangs. */
  async waitForNetworkIdle(tabId, quietMs = 300, timeoutMs = 3000) {
    return new Promise((resolve) => {
      let lastActivity = Date.now();
      let resolved = false;
      const TRACKER_PATTERNS = /analytics|beacon|pixel|track|log|report|metric|telemetry|ads|adserver|collect|batch|hot-update|keepalive|ping|heartbeat/i;
      const done = () => { if (!resolved) { resolved = true; clearInterval(checker); chrome.debugger.onEvent.removeListener(listener); resolve(); } };
      const listener = (source, method, params) => {
        if (source.tabId !== tabId) return;
        if (method === "Network.requestWillBeSent") {
          // Ignore tracker/analytics/beacon requests — only count "real" requests
          const url = params?.request?.url || "";
          if (TRACKER_PATTERNS.test(url)) return;
          lastActivity = Date.now();
        }
      };
      chrome.debugger.onEvent.addListener(listener);
      const checker = setInterval(() => {
        if (Date.now() - lastActivity >= quietMs) done();
      }, 100);
      setTimeout(done, timeoutMs);
    });
  }

  /**
   * Find the real scroll container on the page (main document or internal overflow div).
   * Stashes the result on window.__ocxScrollEl so subsequent scrolls reuse it.
   */
  async findScrollContainer(tabId, { ref } = {}) {
    const result = await this.send(tabId, "Runtime.evaluate", {
      awaitPromise: true, returnByValue: true,
      expression: FIND_SCROLL_CONTAINER_SOURCE(ref || null),
    });
    return result?.result?.value || { kind: "document", info: "eval failed" };
  }

  /** Smooth, human-like scrolling driven in-page (continuous small steps, not big jumps).
   *  Container-aware: auto-detects internal scroll containers (Google Photos, Gmail, etc). */
  async scroll(tabId, { ref, container, to, dy, humanize: hum = true } = {}) {
    // If a container ref is given, find & stash it first so the scroll IIFE reuses it.
    if (container) {
      const found = await this.findScrollContainer(tabId, { ref: container });
      if (found.kind !== "element") {
        return { ok: false, error: `Container ref "${container}" not found or not scrollable: ${found.info}` };
      }
    }

    if (ref) {
      // Smoothly bring an element into view and stash it as the scroll container
      // so subsequent scrolls on virtual-list pages keep working.
      await this.send(tabId, "Runtime.evaluate", {
        expression: `(() => {
          const _ref = ${JSON.stringify(String(ref))};
          function resolveRef(r) {
            if (window.__ocxElementMap && r.startsWith('ref_')) {
              const weak = window.__ocxElementMap[r];
              return weak ? weak.deref() : null;
            }
            return window.__ocxRefs?.get(r) || null;
          }
          const el = resolveRef(_ref);
          if (!el) return { ok: false, error: 'Element not found: ' + _ref };
          // If the element is inside a scrollable container, find & stash it
          let p = el.parentElement;
          while (p) {
            const s = getComputedStyle(p);
            if ((s.overflowY === 'auto' || s.overflowY === 'scroll') && p.scrollHeight > p.clientHeight + 5) {
              window.__ocxScrollEl = p;
              break;
            }
            p = p.parentElement;
          }
          el.scrollIntoView({ block: 'center', behavior: 'smooth' });
          return { ok: true, containerStashed: !!window.__ocxScrollEl };
        })()`,
        returnByValue: true,
      });
      await new Promise(r => setTimeout(r, 500));
      return this.getPageInfo(tabId);
    }

    if (to === "top") {
      await this.send(tabId, "Runtime.evaluate", {
        awaitPromise: true, returnByValue: true,
        expression: SMOOTH_SCROLL_JS("top", null, hum),
      });
      return this.getPageInfo(tabId);
    }

    if (to === "bottom") {
      await this.send(tabId, "Runtime.evaluate", {
        awaitPromise: true, returnByValue: true,
        expression: SMOOTH_SCROLL_JS("bottom", null, hum),
      });
      return this.getPageInfo(tabId);
    }

    // Default: smooth scroll down by a chunk (dy px, or ~0.6 viewport).
    await this.send(tabId, "Runtime.evaluate", {
      awaitPromise: true, returnByValue: true,
      expression: SMOOTH_SCROLL_JS("by", dy, hum),
    });
    return this.getPageInfo(tabId);
  }

  /** Get page info via CDP — reports both document and container scroll position. */
  async getPageInfo(tabId) {
    const result = await this.send(tabId, "Runtime.evaluate", {
      expression: `(() => {
        const el = window.__ocxScrollEl;
        const useContainer = el && el.isConnected && document.documentElement.scrollHeight <= window.innerHeight + 10;
        const curY = useContainer ? Math.round(el.scrollTop) : Math.round(scrollY);
        const maxH = useContainer ? el.scrollHeight : document.documentElement.scrollHeight;
        const viewH = useContainer ? el.clientHeight : innerHeight;
        const pct = maxH <= viewH ? 100 : Math.round((curY + viewH) / maxH * 100);
        return {
          ok: true,
          url: location.href,
          title: document.title,
          scrollY: curY,
          pageHeight: maxH,
          scrollPct: pct,
          scrollTarget: useContainer ? 'container (' + el.tagName + ')' : 'document',
          viewport: { w: innerWidth, h: innerHeight }
        };
      })()`,
      returnByValue: true,
    });
    return result?.result?.value || { ok: false, error: "No page info" };
  }

  /** Get page text via CDP. */
  async getText(tabId, { maxChars = 20000 } = {}) {
    maxChars = Math.max(100, Math.min(100000, Number(maxChars) || 20000)); // clamp — spliced into evaluated JS
    const result = await this.send(tabId, "Runtime.evaluate", {
      expression: `(() => {
        let text = document.body?.innerText || '';
        text = text.replace(/\\n{3,}/g, '\\n\\n').trim();
        const truncated = text.length > ${maxChars};
        if (truncated) text = text.slice(0, ${maxChars}) + '\\n… (truncated)';
        return { ok: true, url: location.href, title: document.title, text, truncated };
      })()`,
      returnByValue: true,
    });
    return result?.result?.value || { ok: false, error: "getText failed" };
  }

  /** Select an option in a <select> via CDP. */
  async selectOption(tabId, ref, { value, label } = {}) {
    const result = await this.send(tabId, "Runtime.evaluate", {
      expression: `(() => {
        const _ref = ${JSON.stringify(String(ref))};
        ${resolveRefFnSource()}
        const el = resolveRef(_ref);
        if (!(el instanceof HTMLSelectElement)) return { ok: false, error: 'Not a <select>' };
        let opt = null;
        if (${JSON.stringify(value)} !== undefined) opt = [...el.options].find(o => o.value === String(${JSON.stringify(value)}));
        // exact label first — a substring match alone would pick "10" for "0"
        if (!opt && ${JSON.stringify(label)}) opt = [...el.options].find(o => o.textContent.trim().toLowerCase() === String(${JSON.stringify(label)}).trim().toLowerCase());
        if (!opt && ${JSON.stringify(label)}) opt = [...el.options].find(o => o.textContent.trim().toLowerCase().includes(String(${JSON.stringify(label)}).toLowerCase()));
        if (!opt) return { ok: false, error: 'Option not found. Available: ' + [...el.options].map(o => o.textContent.trim()).slice(0, 20).join(' | ') };
        el.value = opt.value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, selected: opt.textContent.trim().slice(0, 60) };
      })()`,
      returnByValue: true,
    });
    return result?.result?.value || { ok: false, error: "selectOption failed" };
  }

  /** Find elements by text via CDP. */
  async find(tabId, query, max = 15) {
    max = Math.max(1, Math.min(100, Number(max) || 15)); // clamp — spliced into evaluated JS
    const result = await this.send(tabId, "Runtime.evaluate", {
      expression: `(() => {
        const q = String(${JSON.stringify(query)}).toLowerCase();
        if (!q) return { ok: false, error: 'Provide text to search for.' };
        const results = [];
        // Check accessibility tree refs first
        if (window.__ocxElementMap) {
          for (const [ref, weak] of Object.entries(window.__ocxElementMap)) {
            const el = weak.deref();
            if (!el || !el.isConnected) continue;
            const name = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.textContent || '').toLowerCase();
            if (name.includes(q)) {
              results.push(ref + ' | ' + el.tagName.toLowerCase() + ' "' + String(name).trim().slice(0, 60) + '"');
              if (results.length >= ${max}) break;
            }
          }
        }
        // Also check legacy refs
        if (window.__ocxRefs) {
          for (const [ref, el] of window.__ocxRefs) {
            if (!el.isConnected) continue;
            const name = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.textContent || '').toLowerCase();
            if (name.includes(q) && !results.some(r => r.startsWith(ref + ' '))) {
              results.push(ref + ' | ' + el.tagName.toLowerCase() + ' "' + String(name).trim().slice(0, 60) + '"');
              if (results.length >= ${max}) break;
            }
          }
        }
        return { ok: true, matches: results, count: results.length };
      })()`,
      returnByValue: true,
    });
    return result?.result?.value || { ok: false, error: "find failed" };
  }

  /** Wait for element or text via CDP. */
  async waitFor(tabId, { selector, text, timeoutMs = 8000 } = {}) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const result = await this.send(tabId, "Runtime.evaluate", {
        expression: `(() => {
          ${selector ? `if (document.querySelector(${JSON.stringify(selector)})) return { ok: true, found: ${JSON.stringify(selector)} };` : ""}
          ${text ? `if (document.body?.innerText?.toLowerCase().includes(${JSON.stringify(text.toLowerCase())})) return { ok: true, found: ${JSON.stringify("text: " + text)} };` : ""}
          return { ok: false };
        })()`,
        returnByValue: true,
      });
      if (result?.result?.value?.ok) {
        return { ...result.result.value, waitedMs: Date.now() - t0 };
      }
      await new Promise(r => setTimeout(r, 200));
    }
    return { ok: false, error: `Timed out waiting for (${selector || text}) in ${timeoutMs}ms.` };
  }

  /** action-fast-semantic-wait: SEMANTIC postcondition wait. Instead of the
   *  blind network-idle + render-flush pause clickAtCoords does, this polls
   *  the page for an EXPECTED condition the caller (LLM `expect`, a learned
   *  skill, or the playbook) names explicitly, and returns the instant it's
   *  observed stably. "Wait at the READ boundary, not after every click."
   *
   *  `expect` is an object; any subset of these keys is active and ALL active
   *  ones must hold for a poll to count as a match:
   *    { selector, visible?, text? } element exists (+ visible / contains text)
   *    { urlPattern }  pathname matches a stored url_pattern (shared matcher)
   *    { urlChanged }  location.href differs from opts.baseline (truthy flag)
   *    { text }        substring anywhere in document.body.innerText
   *    { gone }        selector is absent or not visible (spinner dismissed)
   *
   *  ONE Runtime.evaluate per poll checks every active condition at once
   *  (critical on Pi5 with concurrent sessions). Polling is scheduled in Node
   *  (setTimeout here), and the in-page probe is synchronous — it NEVER waits
   *  on requestAnimationFrame, which Chrome suspends in a hidden/background
   *  tab, so a backgrounded tab resolves exactly like a foreground one.
   *
   *  Requires `stable` (default 2) consecutive matching polls before returning
   *  success — same anti-race idea as skills-client.js's STABLE_POLLS_REQUIRED.
   *
   *  Returns { ok, matched, waitedMs, reason, observed } — `observed` is the
   *  evidence actually seen (url/selector/text), handed to the LLM on timeout
   *  so it can decide what to do instead of re-clicking blindly. */
  async waitForExpected(tabId, expect = {}, { timeoutMs = 6000, pollMs = 150, stable = 2, baseline } = {}) {
    const t0 = Date.now();
    const baseUrl = baseline?.url ?? baseline ?? null;
    const hasSelector = typeof expect.selector === "string" && expect.selector.length > 0;
    const hasGone = typeof expect.gone === "string" && expect.gone.length > 0;
    const hasText = typeof expect.text === "string" && expect.text.length > 0;
    const wantUrlPattern = typeof expect.urlPattern === "string" && expect.urlPattern.length > 0;
    const wantUrlChanged = !!expect.urlChanged;
    // Nothing to wait for — caller should fall back rather than spin.
    if (!hasSelector && !hasGone && !hasText && !wantUrlPattern && !wantUrlChanged) {
      return { ok: false, matched: false, waitedMs: 0, reason: "empty-expect", observed: {} };
    }

    // Single in-page probe: gathers raw observations for every active key in
    // one evaluate. Node decides match/no-match (incl. the shared url matcher).
    const probeExpr = `(() => {
      const out = { url: location.href };
      const sel = ${hasSelector ? JSON.stringify(expect.selector) : "null"};
      if (sel) {
        let el = null; try { el = document.querySelector(sel); } catch (_) { el = null; }
        out.selectorFound = !!el;
        if (el) {
          const r = el.getBoundingClientRect();
          out.selectorVisible = !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length) && r.width > 0 && r.height > 0;
          out.selectorText = (el.innerText || el.textContent || "");
        } else { out.selectorVisible = false; out.selectorText = ""; }
      }
      const gone = ${hasGone ? JSON.stringify(expect.gone) : "null"};
      if (gone) {
        let g = null; try { g = document.querySelector(gone); } catch (_) { g = null; }
        const vis = g && (g.offsetWidth || g.offsetHeight || g.getClientRects().length);
        out.goneAbsent = !vis;
      }
      const txt = ${hasText ? JSON.stringify(expect.text) : "null"};
      if (txt) {
        const body = (document.body && document.body.innerText) || "";
        out.textFound = body.includes(txt);
        out.bodySample = body.slice(0, 200);
      }
      return out;
    })()`;

    let consecutive = 0;
    let lastObserved = {};
    let lastReason = "timeout";
    while (Date.now() - t0 < timeoutMs) {
      let observed = {};
      try {
        const res = await this.send(tabId, "Runtime.evaluate", { expression: probeExpr, returnByValue: true });
        observed = res?.result?.value || {};
      } catch { observed = {}; }
      lastObserved = observed;

      let ok = true;
      if (hasSelector) {
        if (!observed.selectorFound) { ok = false; lastReason = "selector-missing"; }
        else if (expect.visible && !observed.selectorVisible) { ok = false; lastReason = "selector-hidden"; }
        else if (hasText && !(String(observed.selectorText || "").includes(expect.text))) { ok = false; lastReason = "selector-text-mismatch"; }
      }
      if (ok && hasText && !hasSelector) {
        if (!observed.textFound) { ok = false; lastReason = "text-missing"; }
      }
      if (ok && hasGone) {
        if (!observed.goneAbsent) { ok = false; lastReason = "still-present"; }
      }
      if (ok && wantUrlPattern) {
        let pathname = "";
        try { pathname = new URL(observed.url || "").pathname; } catch { pathname = ""; }
        if (!urlPatternMatches(expect.urlPattern, pathname)) { ok = false; lastReason = "url-pattern-mismatch"; }
      }
      if (ok && wantUrlChanged) {
        if (!observed.url || (baseUrl && observed.url === baseUrl)) { ok = false; lastReason = "url-unchanged"; }
      }

      if (ok) {
        consecutive += 1;
        if (consecutive >= stable) {
          return { ok: true, matched: true, waitedMs: Date.now() - t0, reason: "ok", observed };
        }
      } else {
        consecutive = 0;
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
    return { ok: false, matched: false, waitedMs: Date.now() - t0, reason: lastReason, observed: lastObserved };
  }
  // ---------- visual indicator control ----------

  /** Show agent indicators (glow border, phantom cursor, stop button). */
  async showIndicators(tabId) {
    try {
      await chrome.tabs.sendMessage(tabId, { __ocx: true, cmd: 'SHOW_INDICATORS' });
    } catch { /* visual-indicator.js may not be loaded yet */ }
  }

  /** Hide agent indicators. */
  async hideIndicators(tabId) {
    try {
      await chrome.tabs.sendMessage(tabId, { __ocx: true, cmd: 'HIDE_INDICATORS' });
    } catch { /* ignore */ }
  }

  /** Update phantom cursor position. */
  async updateCursor(tabId, x, y) {
    try {
      await chrome.tabs.sendMessage(tabId, { __ocx: true, cmd: 'UPDATE_CURSOR', x, y });
    } catch { /* ignore */ }
  }

  /** Flash the agent-action cursor's "press" ripple at a click point — the
   *  visual trace of what the agent clicked, for stream/PWA viewers. Shows
   *  the cursor on its own (independent of showIndicators/agentActive) and
   *  auto-fades a short while after the last action — see
   *  content/visual-indicator.js's FLASH_CLICK handler. Best-effort. */
  async flashActionClick(tabId, x, y) {
    try {
      await chrome.tabs.sendMessage(tabId, { __ocx: true, cmd: 'FLASH_CLICK', x, y });
    } catch { /* ignore */ }
  }

  /** Flash the agent-action cursor's "typing" pulse at the last known cursor
   *  position — see content/visual-indicator.js's FLASH_TYPE handler. Best-effort. */
  async flashActionType(tabId) {
    try {
      await chrome.tabs.sendMessage(tabId, { __ocx: true, cmd: 'FLASH_TYPE' });
    } catch { /* ignore */ }
  }

  /** Show static pill ("active in tab group"). */
  async showPill(tabId) {
    try {
      await chrome.tabs.sendMessage(tabId, { __ocx: true, cmd: 'SHOW_PILL' });
    } catch { /* ignore */ }
  }

  /** Hide static pill. */
  async hidePill(tabId) {
    try {
      await chrome.tabs.sendMessage(tabId, { __ocx: true, cmd: 'HIDE_PILL' });
    } catch { /* ignore */ }
  }
}

// Handle debugger detach events (user closes tab, opens DevTools, etc.)
chrome.debugger.onDetach.addListener((source, reason) => {
  // The session is gone for every controller in this context — lib/stream.js
  // reads this set to decide whether a task tab can be captured right now (the
  // runtime message below never reaches listeners in the context that sent it).
  if (source?.tabId != null) liveAttachedTabs.delete(source.tabId);
  // The CDPController instance in background.js will clean up
  // We emit a custom event so tools.js can react
  chrome.runtime.sendMessage?.({ __ocx: true, cmd: "cdp-detach", tabId: source.tabId, reason }).catch(() => {});
});
