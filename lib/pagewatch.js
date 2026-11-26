// PAGE-WATCH-RESUME-V1: in-page watcher that lets the SW-side playbook (see
// lib/playbook.js) ask "is anything sitting on top of where I'm about to
// click/type, and did focus just get stolen?" without a full DOM snapshot or
// a MutationObserver (this codebase has a documented history of
// attach/detach races from subtree observers — polling only, per spec).
//
// Same injection shape as lib/cdp/injected.js's focusGuardSource(): one
// idempotent IIFE, injected immediately via Runtime.evaluate for the
// ALREADY-loaded document, and via Page.addScriptToEvaluateOnNewDocument so
// it survives a real (non-SPA) navigation too. An SPA soft-navigation
// (pushState) never reloads the document, so the singleton and whatever
// probes were last registered on it simply keep working — callers only need
// to re-register after a REAL navigation (new document = fresh singleton
// with an empty probe list).
//
// window.__agentPageWatch API:
//   register(probes)  — probes: [{id, x, y, label, selectorHint?}] (x/y in
//                        CSS px, viewport-relative). selectorHint is optional
//                        but sharply improves blocker detection — when given,
//                        a hit-test miss is classified as "blocker" only when
//                        the hit element isn't the target/an ancestor of it;
//                        without it we fall back to a tag/role heuristic.
//   getState()        — returns the latest ~250ms-cadence snapshot (never
//                        recomputes inline — callers can poll getState() as
//                        fast as they like without raising the page's CPU
//                        cost beyond the fixed background tick).

const BLOCKER_Z_MIN = 10;
const BLOCKER_COVER_PCT_MIN = 60;
const OVERLAY_VW_FRAC_MIN = 0.6;
const OVERLAY_VH_FRAC_MIN = 0.3;
const POLL_MS = 250;
const MAX_PROBES = 20;

/** Bare IIFE body — safe to inject both via Runtime.evaluate (now) and
 *  Page.addScriptToEvaluateOnNewDocument (future navigations); the
 *  `window.__agentPageWatch` guard makes repeat injection a no-op, same
 *  pattern as focusGuardSource()/focusGuardSourceForNewDocument(). */
export function pageWatchSource() {
  return `(() => {
    if (window.__agentPageWatchInit) return;
    window.__agentPageWatchInit = true; // same claim-the-slot pattern as focusGuardSource's __ocxFocusGuard

    const INTERACTIVE_RE = /^(INPUT|BUTTON|A|TEXTAREA|SELECT)$/;
    function looksInteractive(el) {
      if (INTERACTIVE_RE.test(el.tagName)) return true;
      const role = el.getAttribute && el.getAttribute('role');
      return role === 'button' || role === 'link' || !!el.isContentEditable;
    }
    function isPositioned(cs) { return cs.position === 'fixed' || cs.position === 'absolute'; }
    function rectOf(el) {
      const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height };
    }
    function coverPct(blockerRect, targetRect) {
      if (!targetRect || !targetRect.w || !targetRect.h) return 100;
      const ix = Math.max(0, Math.min(blockerRect.x + blockerRect.w, targetRect.x + targetRect.w) - Math.max(blockerRect.x, targetRect.x));
      const iy = Math.max(0, Math.min(blockerRect.y + blockerRect.h, targetRect.y + targetRect.h) - Math.max(blockerRect.y, targetRect.y));
      const targetArea = targetRect.w * targetRect.h;
      return targetArea ? Math.round(((ix * iy) / targetArea) * 100) : 100;
    }

    // Evaluates ONE probe: is the registered (x,y) still hitting the thing we
    // expect, or has something else (a banner, a transparent overlay) taken
    // over that point? target (when selectorHint resolves) is the ground
    // truth; without it we fall back to "does the topmost hit look like an
    // interactive control at all".
    function evalProbe(p) {
      let target = null;
      if (p.selectorHint) { try { target = document.querySelector(p.selectorHint); } catch (_) { target = null; } }
      let stack = [];
      try { stack = document.elementsFromPoint(p.x, p.y); } catch (_) { stack = []; }
      const hitEl = stack[0] || null;
      if (!hitEl) return { id: p.id, hitOk: false, hitTag: null, blocker: null };
      const hitTag = hitEl.tagName;
      if (target && (hitEl === target || hitEl.contains(target) || target.contains(hitEl))) {
        return { id: p.id, hitOk: true, hitTag, blocker: null };
      }
      if (!target && looksInteractive(hitEl)) return { id: p.id, hitOk: true, hitTag, blocker: null };

      const cs = getComputedStyle(hitEl);
      if (!isPositioned(cs) || cs.pointerEvents === 'none') {
        // Something unexpected is on top, but it doesn't meet the spec's
        // "blocker" shape (not fixed/absolute, or deliberately click-through)
        // — report the miss without a blocker payload, same as "unknown".
        return { id: p.id, hitOk: false, hitTag, blocker: null };
      }
      const z = parseInt(cs.zIndex, 10) || 0;
      const blockerRect = rectOf(hitEl);
      const targetRect = target ? rectOf(target) : null;
      const pct = coverPct(blockerRect, targetRect);
      if (targetRect && pct < ${BLOCKER_COVER_PCT_MIN}) return { id: p.id, hitOk: false, hitTag, blocker: null };
      return { id: p.id, hitOk: false, hitTag, blocker: { tag: hitEl.tagName, id: hitEl.id || null, position: cs.position, zIndex: z, coverPct: pct } };
    }

    // Heuristic full-page overlay detector (cookie/newsletter modal class):
    // sample every registered probe point PLUS a fixed 5-point grid (so a
    // modal is caught even before any probe exists, e.g. right after
    // landing, before FILL has registered anything) — every sample is a
    // single elementsFromPoint() call, never a subtree walk.
    function detectTopOverlay(probePoints) {
      const vw = innerWidth, vh = innerHeight;
      const grid = [
        [vw / 2, vh / 2], [vw / 4, vh / 4], [vw * 3 / 4, vh / 4],
        [vw / 4, vh * 3 / 4], [vw * 3 / 4, vh * 3 / 4],
      ];
      const points = probePoints.concat(grid);
      let best = null, bestScore = -1;
      for (const [x, y] of points) {
        let el;
        try { el = document.elementsFromPoint(x, y)[0]; } catch (_) { continue; }
        if (!el || el === document.documentElement || el === document.body) continue;
        const cs = getComputedStyle(el);
        if (!isPositioned(cs) || cs.pointerEvents === 'none') continue;
        const z = parseInt(cs.zIndex, 10) || 0;
        const r = el.getBoundingClientRect();
        const bigEnough = r.width >= vw * ${OVERLAY_VW_FRAC_MIN} && r.height >= vh * ${OVERLAY_VH_FRAC_MIN};
        if (!bigEnough && z < ${BLOCKER_Z_MIN}) continue;
        const score = z * 1e6 + r.width * r.height;
        if (score > bestScore) { bestScore = score; best = { tag: el.tagName, id: el.id || null, zIndex: z, rect: { x: r.left, y: r.top, w: r.width, h: r.height } }; }
      }
      return best;
    }

    let probes = [];
    let state = { url: location.href, activeElement: null, probes: [], topOverlay: null, scrollY: 0, ts: 0 };

    function compute() {
      const probeResults = probes.map(evalProbe);
      const active = document.activeElement;
      const activeInfo = active && active !== document.body
        ? { tag: active.tagName, id: active.id || null, editable: active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || !!active.isContentEditable }
        : null;
      state = {
        url: location.href,
        activeElement: activeInfo,
        probes: probeResults,
        topOverlay: detectTopOverlay(probes.map((p) => [p.x, p.y])),
        scrollY: window.scrollY,
        ts: Date.now(),
      };
    }

    compute();
    setInterval(compute, ${POLL_MS});

    window.__agentPageWatch = {
      register(newProbes) {
        probes = Array.isArray(newProbes) ? newProbes.slice(0, ${MAX_PROBES}) : [];
        compute(); // fresh state immediately — a caller that just registered shouldn't wait up to ${POLL_MS}ms
      },
      getState() { return state; },
    };
  })()`;
}

// Tabs we've already armed with the onNewDocument script — avoids piling up
// duplicate (harmless but wasteful) addScriptToEvaluateOnNewDocument entries
// on every ensureInjected() call within the same tab's lifetime.
const armedTabs = new Set();

/** Idempotent: injects the watcher into the current document (no-op if
 *  already present, via the in-page guard) and arms it for future
 *  navigations on this tab. Never throws — a failed inject just means the
 *  caller's subsequent getState()/registerProbes() calls see a null/no-op
 *  result, which the playbook already treats as "can't tell, don't block
 *  on it" (same fail-open posture as the rest of the cheap-check chain). */
export async function ensureInjected(cdp, tabId) {
  try {
    await cdp.send(tabId, "Runtime.evaluate", { expression: pageWatchSource(), returnByValue: true });
  } catch { return false; }
  if (!armedTabs.has(tabId)) {
    armedTabs.add(tabId);
    try { await cdp.send(tabId, "Page.addScriptToEvaluateOnNewDocument", { source: pageWatchSource() }); }
    catch { /* best-effort — a real-navigation resume just won't have a watcher until the next ensureInjected() call */ }
  }
  return true;
}

/** Replaces the watcher's probe list (SPA soft-navigations keep the same
 *  singleton, so re-registering after a traditional full navigation is the
 *  caller's job — see playbook.js's per-stage sweep). */
export async function registerProbes(cdp, tabId, probes) {
  try {
    await cdp.send(tabId, "Runtime.evaluate", {
      expression: `window.__agentPageWatch && window.__agentPageWatch.register(${JSON.stringify(probes || [])})`,
      returnByValue: true,
    });
    return true;
  } catch { return false; }
}

/** One-shot convenience: ensure the watcher exists on this tab, then arm it
 *  with `probes` — the common call shape at the start of a playbook stage. */
export async function ensureAndRegister(cdp, tabId, probes) {
  const ok = await ensureInjected(cdp, tabId);
  if (!ok) return false;
  return registerProbes(cdp, tabId, probes);
}

/** Reads the watcher's latest ~250ms-cadence snapshot. Returns null (never
 *  throws) if the watcher isn't present/reachable — callers treat that the
 *  same as "no useful signal", never as evidence of a specific failure. */
export async function getState(cdp, tabId) {
  let result;
  try {
    result = await cdp.send(tabId, "Runtime.evaluate", {
      expression: `window.__agentPageWatch ? window.__agentPageWatch.getState() : null`,
      returnByValue: true,
    });
  } catch { return null; }
  return result?.result?.value || null;
}
