// String-building helpers for JS snippets injected into the page via
// CDP Runtime.evaluate. Extracted from cdp.js so CDPController itself stays
// focused on the CDP command flow rather than embedded JS source strings.

/**
 * Fragment that finds the real scroll container on a page.
 * Many SPAs / apps (Google Photos, Gmail, Twitter) use an internal overflow container
 * instead of the main document scroll. This snippet returns an object describing the
 * active scroll container — either the main document or the best-matching internal div.
 *
 * Priority:
 *   1. Explicit ref target (if a ref string is provided)
 *   2. Main document (if it actually scrolls — scrollHeight > clientHeight + 10)
 *   3. Reuse a previously stashed container (window.__ocxScrollEl)
 *   4. Largest visible overflow:auto/scroll element whose scrollHeight > clientHeight
 *
 * Returns a plain object { kind: "document" | "element", info: string }.
 * "element" means the caller should use el.scrollTop/scrollHeight/scrollBy etc.
 * The actual element is stashed on window.__ocxScrollEl for use by SMART_SCROLL_JS.
 */
export function FIND_SCROLL_CONTAINER_SOURCE(refExpr = null) {
  const refPart = refExpr ? `
  // 1. If a ref is provided, resolve it
  ${resolveRefFnSource()}
  const refEl = resolveRef(${JSON.stringify(refExpr)});
  if (refEl && refEl.scrollHeight > refEl.clientHeight + 5) {
    window.__ocxScrollEl = refEl;
    return { kind: 'element', info: refEl.tagName + (refEl.className ? '.' + String(refEl.className).split(' ').slice(0,2).join('.') : '') + ' scrollH=' + refEl.scrollHeight + ' clientH=' + refEl.clientHeight };
  }
  if (refEl) {
    // Ref found but it doesn't scroll — still use it, maybe it's a virtual list parent
    window.__ocxScrollEl = refEl;
    return { kind: 'element', info: refEl.tagName + ' scrollH=' + refEl.scrollHeight + ' clientH=' + refEl.clientHeight };
  }
` : '';
  return `(async () => {
    ${refPart}
    // 2. Does the main document scroll?
    if (document.documentElement.scrollHeight > window.innerHeight + 10) {
      window.__ocxScrollEl = null;
      return { kind: 'document', info: 'document scrolls (docH=' + document.documentElement.scrollHeight + ' winH=' + window.innerHeight + ')' };
    }
    // 3. Reuse previously stashed container (still valid?)
    if (window.__ocxScrollEl && window.__ocxScrollEl.isConnected) {
      return { kind: 'element', info: 'reused container ' + window.__ocxScrollEl.tagName + ' scrollH=' + window.__ocxScrollEl.scrollHeight + ' clientH=' + window.__ocxScrollEl.clientHeight };
    }
    // 4. Find the best internal scrollable container
    let best = null, bestArea = 0;
    for (const el of document.querySelectorAll('*')) {
      const s = getComputedStyle(el);
      const oy = s.overflowY;
      if ((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 5) {
        const area = el.clientWidth * el.clientHeight;
        if (area > bestArea) { bestArea = area; best = el; }
      }
    }
    window.__ocxScrollEl = best;
    return best
      ? { kind: 'element', info: best.tagName + (best.className ? '.' + String(best.className).split(' ').slice(0,2).join('.') : '') + ' scrollH=' + best.scrollHeight + ' clientH=' + best.clientHeight }
      : { kind: 'document', info: 'no scrollable container found' };
  })()`;
}

/**
 * Builds an in-page async IIFE that scrolls smoothly and CONTINUOUSLY — like a person
 * dragging the scrollbar — instead of teleporting in big jumps.
 *
 * Container-aware: auto-detects whether the main document or an internal overflow div
 * is the real scroll target (Google Photos, Gmail, Twitter, etc.). Stashes the
 * container on window.__ocxScrollEl so subsequent scrolls reuse it instantly.
 *
 *   mode "bottom": scroll all the way down, pausing so lazy/virtualized content renders.
 *   mode "top":    scroll all the way up.
 *   mode "by":     scroll down by `dy` px (or ~0.6 viewport when dy is null).
 *
 * When the tab is VISIBLE it steps ~2% of the viewport every ~22ms (~45fps) for smooth
 * motion. When HIDDEN it uses big fast jumps with a hard time cap.
 *
 * humanize=true (default) jitters every tick's delta by ±10-30% and, with
 * p=0.2, inserts one 150-400ms "reading" pause mid-scroll — real scrolling
 * is never perfectly uniform. humanize=false keeps the old deterministic steps.
 */
export function SMOOTH_SCROLL_JS(mode, dy = null, humanize = true) {
  const distExpr = mode === "by"
    ? (dy != null ? String(Number(dy)) : "Math.round(innerHeight * 0.6)")
    : "0";
  return `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const t0 = Date.now(), HARD_MS = 45000;
    const mode = ${JSON.stringify(mode)};
    const HUMANIZE = ${humanize ? "true" : "false"};
    const jitterDelta = (v) => HUMANIZE ? v * (0.7 + Math.random() * 0.6) : v; // ±30%
    let _pausedOnce = false;
    const maybeMidPause = async () => {
      if (HUMANIZE && !_pausedOnce && Math.random() < 0.2) {
        _pausedOnce = true;
        await sleep(150 + Math.random() * 250);
      }
    };

    // ── resolve scroll target ──
    let el = null;                          // null = main document
    const docScrolls = document.documentElement.scrollHeight > window.innerHeight + 10;
    if (!docScrolls) {
      // Reuse stashed container from a previous scroll/find call
      if (window.__ocxScrollEl && window.__ocxScrollEl.isConnected) {
        el = window.__ocxScrollEl;
      } else {
        // Find the largest scrollable internal container
        let best = null, bestArea = 0;
        for (const n of document.querySelectorAll('*')) {
          const s = getComputedStyle(n);
          const oy = s.overflowY;
          if ((oy === 'auto' || oy === 'scroll') && n.scrollHeight > n.clientHeight + 5) {
            const area = n.clientWidth * n.clientHeight;
            if (area > bestArea) { bestArea = area; best = n; }
          }
        }
        el = window.__ocxScrollEl = best;
      }
    } else {
      window.__ocxScrollEl = null;
    }

    // ── helpers (work on el or window) ──
    // Virtual-scroll pages (Google Photos, Twitter) manage scroll in JS —
    // scrollTop stays 0 even as content moves. We track scroll progress via
    // the accumulated wheel delta instead.
    let virtualY = 0;                       // tracked wheel-delta position for containers
    const curY   = () => el ? (el.scrollTop || virtualY) : scrollY;
    const maxH   = () => {
      if (!el) return document.documentElement.scrollHeight;
      // On virtual-scroll pages the container height may not reflect total content,
      // so estimate from the number of visible children vs viewport.
      const realH = el.scrollHeight;
      return realH > el.clientHeight + 5 ? realH : (virtualY + el.clientHeight * 3);
    };
    const viewH  = () => el ? el.clientHeight : innerHeight;
    const atEnd  = () => Math.ceil(curY() + viewH()) >= maxH() - 2;
    const smallStep = () => Math.max(10, Math.round(viewH() * 0.02));

    // Wheel event for virtual-list pages (Google Photos, Twitter, etc.) that
    // listen for wheel rather than native scroll. Falls back to scrollBy.
    const stepBy = (x, y) => {
      if (el) {
        // Prefer the container itself; fall back to center-of-viewport element
        const target = (el && el.isConnected) ? el : document.elementFromPoint(innerWidth / 2, innerHeight / 2);
        if (target) {
          target.dispatchEvent(new WheelEvent('wheel', {
            deltaY: y, deltaX: x, deltaMode: 0, bubbles: true, cancelable: true
          }));
        }
        // Also try native scrollBy as fallback for real overflow containers
        try { if (el.scrollBy) el.scrollBy(x, y); } catch (_) {}
        virtualY += y;
      } else {
        scrollBy(x, y);
      }
    };

    if (mode === 'top') {
      let g = 0;
      while (curY() > 0 && g++ < 8000 && (Date.now() - t0) < HARD_MS) {
        const smooth = !document.hidden;
        const before = curY();
        stepBy(0, -(smooth ? jitterDelta(smallStep()) : Math.round(viewH() * 0.5)));
        await sleep(smooth ? 22 : 90);
        await maybeMidPause();
        if (curY() === before) break;
      }
      await sleep(150);
      return true;
    }

    if (mode === 'by') {
      const target = curY() + (${distExpr});
      let g = 0;
      while (curY() < target && g++ < 8000 && (Date.now() - t0) < HARD_MS) {
        const smooth = !document.hidden;
        const stepMax = smooth ? jitterDelta(smallStep()) : Math.round(viewH() * 0.4);
        const before = curY();
        stepBy(0, Math.min(stepMax, target - curY()));
        await sleep(smooth ? 22 : 90);
        await maybeMidPause();
        if (curY() === before) break;
      }
      await sleep(200);
      return true;
    }

    // mode 'bottom'
    // For virtual containers, detect the "real bottom" by counting visible
    // items (images, cards, etc.) and stopping when no new ones appear.
    let lastH = -1, stable = 0, g = 0;
    let lastItemCount = 0, itemStable = 0;
    const countItems = () => {
      // Count img tags + elements with role=img + photos-grid items
      const imgs = document.querySelectorAll('img[src]:not([src=""]), [role="img"], [data-photo-id], [data-item-id], [data-media-item-id]');
      let c = 0;
      for (const img of imgs) {
        if (img.naturalWidth > 0 || img.clientWidth > 20) c++;
      }
      return c || imgs.length; // fallback to raw count if all are still loading
    };
    while (g++ < 16000 && (Date.now() - t0) < HARD_MS) {
      const smooth = !document.hidden;
      const before = curY();
      stepBy(0, smooth ? jitterDelta(smallStep()) : Math.round(viewH() * 0.5));
      await sleep(smooth ? 22 : 90);
      await maybeMidPause();
      if (atEnd()) {
        await sleep(750);                     // let lazy/virtualized content load
        if (maxH() === lastH) { if (++stable >= 2) break; } else { stable = 0; }
        lastH = maxH();
      } else if (curY() === before && !el) {
        break;                                // stuck on real document
      }
      // Virtual-container bottom detection: count items, stop when stable
      if (el && !el.scrollTop && (g % 30 === 0)) {
        const c = countItems();
        if (c === lastItemCount) {
          if (++itemStable >= 3) break;       // 3 checks with no new items = bottom
        } else {
          itemStable = 0;
          lastItemCount = c;
        }
      }
      // Hard cap for virtual containers (no real scroll metrics)
      if (el && !el.scrollTop && g > 600) break;
    }
    await sleep(300);
    return true;
  })()`;
}

/**
 * JS snippet (function body as a string, no wrapping) that resolves a ref
 * ("ref_N" from the accessibility tree, or legacy "eN") to its DOM element.
 * Meant to be embedded inside a larger expression via FOCUS_GUARD_SNIPPET-style
 * inlining — see resolveRefExpr() for the ready-to-use expression form.
 */
export function resolveRefFnSource() {
  return `function resolveRef(r) {
          if (window.__ocxElementMap && r.startsWith('ref_')) {
            const weak = window.__ocxElementMap[r];
            return weak ? weak.deref() : null;
          }
          if (window.__ocxRefs) return window.__ocxRefs.get(r);
          return null;
        }`;
}

/** Anti-focus-hijack patch: neutralizes target="_blank" and window.open() focus stealing. */
export function focusGuardSource() {
  return `(() => {
          if (window.__ocxFocusGuard) return;
          window.__ocxFocusGuard = true;
          const _origOpen = window.open;
          window.open = function(url, name, features) {
            if (name === '_blank' || !name) name = '_self';
            return _origOpen.call(window, url, name, features);
          };
          // Strip target="_blank" from all existing links
          document.querySelectorAll('a[target="_blank"]').forEach(a => a.target = '_self');
          // Watch for dynamically added links
          new MutationObserver(muts => {
            for (const m of muts)
              for (const n of m.addedNodes) {
                if (n.nodeType !== 1) continue;
                if (n.tagName === 'A' && n.target === '_blank') n.target = '_self';
                n.querySelectorAll?.('a[target="_blank"]')?.forEach(a => a.target = '_self');
              }
          }).observe(document.documentElement, { childList: true, subtree: true });
        })()`;
}

/** Same guard, but as a bare function body (no self-invocation) for addScriptToEvaluateOnNewDocument. */
export function focusGuardSourceForNewDocument() {
  return `(() => {
          if (window.__ocxFocusGuard) return;
          window.__ocxFocusGuard = true;
          const _origOpen = window.open;
          window.open = function(url, name, features) {
            if (name === '_blank' || !name) name = '_self';
            return _origOpen.call(window, url, name, features);
          };
          new MutationObserver(muts => {
            for (const m of muts)
              for (const n of m.addedNodes) {
                if (n.nodeType !== 1) continue;
                if (n.tagName === 'A' && n.target === '_blank') n.target = '_self';
                n.querySelectorAll?.('a[target="_blank"]')?.forEach(a => a.target = '_self');
              }
          }).observe(document.documentElement, { childList: true, subtree: true });
        })()`;
}

/** Legacy (non-accessibility-tree) inline snapshot builder, used as a fallback. */
export function legacySnapshotSource() {
  return `function legacySnapshot(maxChars) {
          const lines = [];
          const INTERACTIVE = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=radio],[role=switch],[role=combobox],[contenteditable=true],[onclick],[tabindex]';
          let count = 0;
          for (const el of document.querySelectorAll('h1,h2,h3,' + INTERACTIVE)) {
            if (el.offsetParent === null && el.tagName !== 'BODY') continue;
            if (el.offsetWidth < 2 && el.offsetHeight < 2) continue;
            const tag = el.tagName.toLowerCase();
            if (/^h[1-3]$/.test(tag)) {
              const t = (el.textContent || '').replace(/\\s+/g, ' ').trim().substring(0, 120);
              if (t) lines.push('── ' + tag.toUpperCase() + ': ' + t);
              continue;
            }
            if (!el.matches(INTERACTIVE)) continue;
            count++;
            const ref = 'e' + count;
            let desc = tag;
            if (tag === 'input') desc += '[' + (el.type || 'text') + ']';
            const aria = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.textContent || '';
            if (aria) desc += ' "' + String(aria).replace(/\\s+/g, ' ').trim().substring(0, 60) + '"';
            const states = [];
            if (el.disabled) states.push('disabled');
            if (el.checked) states.push('checked');
            if (tag === 'input' || tag === 'textarea') {
              if (el.type === 'password') states.push('value=•••');
              else if (el.value) states.push('value="' + String(el.value).substring(0, 60) + '"');
            }
            if (tag === 'a') {
              const href = el.getAttribute('href');
              if (href && !href.startsWith('javascript:')) states.push('href=' + href.substring(0, 80));
            }
            let line = ref + ' | ' + desc;
            if (states.length) line += ' | ' + states.join(', ');
            lines.push(line);
            if (count > 500) { lines.push('… (truncated)'); break; }
            if (lines.join('\\n').length > maxChars) { lines.push('… (truncated — page has too many elements)'); break; }
          }
          return 'ELEMENTS (ref | element | state):\\n' + lines.join('\\n');
        }`;
}

/**
 * Read-only, canned-script data extraction for the model-facing `extract`
 * tool (tools.js) — deliberately NOT free-form eval. `kind` selects one of a
 * fixed set of extraction shapes; tools.js validates `kind` before this ever
 * runs, the `default` branch here is just defense in depth. Output is capped
 * at ~60KB serialized so one call can't blow the model's context window —
 * oversized results are truncated with a note rather than silently dropped.
 */
export function extractSource(kind) {
  return `(() => {
    const CAP_BYTES = 60000;
    const cap = (data) => {
      let str;
      try { str = JSON.stringify(data); } catch (_) { str = String(data); }
      if (str.length <= CAP_BYTES) return { data, truncated: false };
      if (Array.isArray(data)) {
        let arr = data.slice();
        while (arr.length > 1 && JSON.stringify(arr).length > CAP_BYTES) {
          arr = arr.slice(0, Math.ceil(arr.length * 0.7));
        }
        return { data: arr, truncated: true };
      }
      return { data: { note: 'result too large — truncated', preview: str.slice(0, CAP_BYTES) }, truncated: true };
    };
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim();

    let raw;
    switch (${JSON.stringify(kind)}) {
      case 'json_ld': {
        raw = [];
        for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
          try { raw.push(JSON.parse(s.textContent)); } catch (_) { /* malformed block on the page — skip it */ }
          if (raw.length >= 20) break;
        }
        break;
      }
      case 'next_data': {
        const el = document.getElementById('__NEXT_DATA__');
        try { raw = el ? JSON.parse(el.textContent) : null; } catch (_) { raw = null; }
        break;
      }
      case 'meta': {
        const og = {};
        document.querySelectorAll('meta[property^="og:"]').forEach((m) => {
          const p = m.getAttribute('property'), c = m.getAttribute('content');
          if (p && c) og[p] = c;
        });
        raw = {
          title: document.title,
          canonical: document.querySelector('link[rel="canonical"]')?.href || null,
          description: document.querySelector('meta[name="description"]')?.getAttribute('content') || null,
          og,
          h1: Array.from(document.querySelectorAll('h1')).map(text).filter(Boolean).slice(0, 20),
        };
        break;
      }
      case 'links': {
        const seen = new Set();
        raw = [];
        for (const a of document.querySelectorAll('a[href]')) {
          const href = a.href;
          if (!href || href.startsWith('javascript:') || seen.has(href)) continue;
          seen.add(href);
          raw.push({ text: (text(a) || a.getAttribute('aria-label') || '').slice(0, 120), href });
          if (raw.length >= 300) break;
        }
        break;
      }
      case 'tables': {
        raw = [];
        for (const table of document.querySelectorAll('table')) {
          const rows = [];
          for (const tr of table.querySelectorAll('tr')) {
            const cells = Array.from(tr.querySelectorAll('td,th')).map(text);
            if (cells.length) rows.push(cells);
            if (rows.length >= 200) break;
          }
          if (rows.length) raw.push(rows);
          if (raw.length >= 5) break;
        }
        break;
      }
      case 'text': {
        let t = document.body?.innerText || '';
        t = t.replace(/\\n{3,}/g, '\\n\\n').trim();
        raw = t.length > 20000 ? t.slice(0, 20000) + '\\n… (truncated)' : t;
        break;
      }
      default:
        return { ok: false, error: 'Unknown extract kind.' };
    }

    const { data, truncated } = cap(raw);
    return { ok: true, kind: ${JSON.stringify(kind)}, url: location.href, data, truncated };
  })()`;
}

/** Builds the legacy ref registry (window.__ocxRefs) used as a fallback when
 *  the accessibility tree ref map isn't available yet. */
export function buildLegacyRefsSource() {
  return `if (!window.__ocxRefs && !_ref.startsWith('ref_')) {
          window.__ocxRefs = new Map();
          const INTERACTIVE = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=radio],[role=switch],[role=combobox],[contenteditable=true],[onclick],[tabindex]';
          let counter = 0;
          for (const el of document.querySelectorAll('h1,h2,h3,' + INTERACTIVE)) {
            if (el.offsetParent === null && el.tagName !== 'BODY') continue;
            if (el.offsetWidth < 2 && el.offsetHeight < 2) continue;
            const tag = el.tagName.toLowerCase();
            if (/^h[1-3]$/.test(tag)) continue;
            if (!el.matches(INTERACTIVE)) continue;
            counter++;
            window.__ocxRefs.set('e' + counter, el);
          }
        }`;
}
