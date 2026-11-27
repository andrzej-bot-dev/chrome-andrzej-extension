// Per-tab mutex for Page.captureScreenshot.
//
// Chrome implements a capture with a `clip` (and ANY capture while device
// emulation is on) by temporarily rewriting the tab's device-emulation params —
// viewport offset = clip origin, scale = clip scale — and putting the
// "original" ones back once the snapshot arrives. Two ways that goes wrong,
// both reproduced on Chrome 149 with raw CDP commands, both leaving the tab
// rendering scaled/shifted (page content confined to a corner of every later
// frame, or scrolled out of it) until the debugger session ends:
//
//   1. OVERLAP. A second capture that starts before the first has answered
//      reads the first one's TEMPORARY params as its "original" and restores
//      them last. In the extension the racers were the tab-stream's 1 FPS frame
//      (lib/stream.js) vs. the clipped crops of lib/learn/visual.js and
//      lib/skills-client.js.
//   2. LOSS. A capture that is in flight when the page navigates (cross-site:
//      always; with device emulation on: any navigation) never answers at all —
//      and so never restores anything. One clipped crop taken as a click lands
//      is enough.
//
// Every Page.captureScreenshot the extension sends therefore goes through
// withCaptureLock(): CDPController.send() routes the method here on its own,
// lib/stream.js (which talks to chrome.debugger directly) calls it explicitly.
// Captures of one tab run one at a time; one that has not answered after
// `lostMs` is given up on: `onLost` puts the tab's device metrics back to what
// they should be (CDPController.resetCaptureState — that does undo a lost
// capture's leftovers), and only then does the next capture get its turn.
// Whoever awaits the lost capture keeps waiting on its own deadline; should the
// answer still come (the tab merely rendered no frames for a while), it gets it.
//
// The same queue orders two more things against a tab's captures, both in
// CDPController.send(): device-metrics overrides (a capture in flight would
// silently undo one when it restores its "original" params) and, on an emulated
// tab, pointer input (the temporary params rescale its coordinates).
//
// Pure module (no chrome.*) — unit-tested in scripts/stream-capture.test.mjs.

/** How long a capture waits for the one(s) before it — a little longer than
 *  one lost capture takes to be given up on. */
export const CAPTURE_LOCK_WAIT_MS = 4000;
/** A capture that has not answered after this long is treated as lost (a
 *  healthy one takes 0.1-0.5 s). */
export const CAPTURE_LOST_MS = 2500;

export class CaptureBusyError extends Error {
  constructor(tabId) {
    super(`another screenshot of tab ${tabId} is still in flight — retry`);
    this.name = "CaptureBusyError";
    this.captureBusy = true;
  }
}

const tails = new Map();   // tabId -> promise that resolves once every capture queued so far has released
const holders = new Map(); // tabId -> captures running or queued

/** Is a capture of this tab running (or queued) right now? */
export function captureInFlight(tabId) { return holders.has(tabId); }

/**
 * Run `fn` (which must return the promise of the CDP command) while no other
 * capture of `tabId` is in flight, and return its promise. Captures queue FIFO;
 * one that would have to wait longer than `waitMs` gives up with
 * CaptureBusyError without ever sending its command. The tab is handed to the
 * next in line when `fn`'s promise settles — or `lostMs` after it started, once
 * `onLost()` (optional, awaited, errors ignored) has run.
 */
export function withCaptureLock(tabId, fn, { waitMs = CAPTURE_LOCK_WAIT_MS, lostMs = CAPTURE_LOST_MS, onLost = null } = {}) {
  const prev = tails.get(tabId) || Promise.resolve();
  let free;
  const held = new Promise((r) => { free = r; });
  const tail = prev.then(() => held);
  tails.set(tabId, tail);
  tail.then(() => { if (tails.get(tabId) === tail) tails.delete(tabId); });
  holders.set(tabId, (holders.get(tabId) || 0) + 1);
  // (a waiter that gives up takes only itself off the count — the tab does not
  // look free while its predecessor still runs)
  const release = () => {
    const left = holders.get(tabId) - 1;
    if (left > 0) holders.set(tabId, left); else holders.delete(tabId);
    free();
  };

  return (async () => {
    let timer;
    const acquired = await Promise.race([
      prev.then(() => true),
      new Promise((r) => { timer = setTimeout(() => r(false), Math.max(0, waitMs)); }),
    ]);
    clearTimeout(timer);
    if (!acquired) { release(); throw new CaptureBusyError(tabId); }

    let run;
    try { run = Promise.resolve(fn()); }
    catch (e) { release(); throw e; }
    let lost = false;
    const lostTimer = setTimeout(() => {
      lost = true;
      Promise.resolve().then(() => (onLost ? onLost() : null)).catch(() => { /* the reset is best-effort */ }).then(release);
    }, Math.max(0, lostMs));
    const settled = () => { if (!lost) { clearTimeout(lostTimer); release(); } };
    run.then(settled, settled);
    return run;
  })();
}
