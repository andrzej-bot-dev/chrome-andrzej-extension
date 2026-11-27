// LEARN — the visual layer: what the screen LOOKS like, measured in pixels.
//
// Two kinds of evidence, both taken from real screenshots (CDP
// Page.captureScreenshot — works on background tabs too, see lib/cdp.js):
//
//   1. SCREEN GRID — the whole viewport box-averaged down to a coarse
//      luminance grid (48x27 cells). Comparing two grids answers the question
//      a person answers by glancing at the screen after clicking: "did
//      anything change, how much, and has it stopped changing?". This drives
//      both the visual postcondition of a replayed step and the adaptive
//      "watch until it settles" wait (no fixed sleeps).
//
//   2. TARGET SIGNATURE — the crop around one element box-averaged to a
//      16x8 luminance thumbnail. Comparing it with the signature remembered
//      from the recording answers "does this still LOOK like the control I
//      learned to click?" — the visual precondition.
//
// Why averaged luminance grids and not dHash (lib/skills-client.js): UI
// controls are mostly FLAT colour, and a difference hash over a flat region
// is decided by JPEG noise — two crops of the very same button can land 20+
// bits apart. Mean absolute difference over box-averaged cells is stable on
// flat areas and still moves a lot when the control really changed.
//
// Everything except capture*() is pure typed-array math (no chrome.*, no
// canvas) and unit-tested under plain Node (scripts/learn-visual.test.mjs).

export const GRID_W = 48;
export const GRID_H = 27;
export const SIG_W = 16;
export const SIG_H = 8;

/** A cell counts as changed when its mean luminance moved more than this
 *  (0-255). 8 ignores JPEG noise and a blinking text caret, catches text
 *  appearing in a field or a panel opening. */
export const CELL_DELTA = 8;
/** Changed-cell fraction below which the screen is "the same". */
export const CHANGE_NONE_MAX = 0.004;
/** Changed-cell fraction from which the change is a whole-page change. */
export const CHANGE_MAJOR_MIN = 0.25;

/** Target looks the same / roughly the same as remembered (mean abs luma diff). */
export const SIG_SAME_MAX = 12;
export const SIG_SIMILAR_MAX = 26;

const CAPTURE_TIMEOUT_MS = 2500;
/** After a capture times out the tab is evidently not producing frames (a
 *  background tab while the display sleeps, a frozen compositor). Asking again
 *  for every step would cost CAPTURE_TIMEOUT_MS each time, so screenshots are
 *  skipped for this long — the caller simply gets "couldn't look" (null) and
 *  relies on its non-visual evidence — then tried again. */
const CAPTURE_COOLDOWN_MS = 20000;
const blindUntil = new Map(); // tabId -> timestamp

/** Are screenshots of this tab currently known not to work? */
export function captureBlind(tabId) {
  const until = blindUntil.get(tabId);
  if (!until) return false;
  if (Date.now() >= until) { blindUntil.delete(tabId); return false; }
  return true;
}

// ---------------------------------------------------------------- pure math

/** Box-average an RGBA buffer (sw x sh) down to a dw x dh luminance grid. */
export function boxDownsample(rgba, sw, sh, dw, dh) {
  const out = new Uint8Array(dw * dh);
  if (!sw || !sh) return out;
  for (let gy = 0; gy < dh; gy++) {
    const y0 = Math.floor((gy * sh) / dh), y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * sh) / dh));
    for (let gx = 0; gx < dw; gx++) {
      const x0 = Math.floor((gx * sw) / dw), x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * sw) / dw));
      let sum = 0, n = 0;
      for (let y = y0; y < y1 && y < sh; y++) {
        let p = (y * sw + x0) * 4;
        for (let x = x0; x < x1 && x < sw; x++, p += 4) {
          sum += rgba[p] * 0.299 + rgba[p + 1] * 0.587 + rgba[p + 2] * 0.114;
          n++;
        }
      }
      out[gy * dw + gx] = n ? Math.round(sum / n) : 0;
    }
  }
  return out;
}

/**
 * Compare two luminance grids of the same shape.
 * `mask` (optional Uint8Array, 1 = ignore) excludes cells — used to hide the
 * agent's own cursor sprite/ripple so it never counts as a page change.
 * Returns { frac, cells, total, mean, bbox } — bbox in 0..1 viewport fractions
 * (null when nothing changed).
 */
export function diffGrids(a, b, { w = GRID_W, h = GRID_H, mask = null, delta = CELL_DELTA } = {}) {
  if (!a || !b || a.length !== b.length || a.length !== w * h) return { frac: 0, cells: 0, total: 0, mean: 0, bbox: null, invalid: true };
  let cells = 0, total = 0, sum = 0;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let i = 0; i < a.length; i++) {
    if (mask && mask[i]) continue;
    total++;
    const d = Math.abs(a[i] - b[i]);
    if (d > delta) {
      cells++; sum += d;
      const x = i % w, y = (i - x) / w;
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
  }
  return {
    frac: total ? cells / total : 0, cells, total, mean: cells ? sum / cells : 0,
    bbox: cells ? { x0: x0 / w, y0: y0 / h, x1: (x1 + 1) / w, y1: (y1 + 1) / h } : null,
  };
}

/** "none" | "local" | "major" — how a person would describe the change. */
export function classifyChange(frac) {
  if (!(frac > CHANGE_NONE_MAX)) return "none";
  return frac >= CHANGE_MAJOR_MIN ? "major" : "local";
}

/** Mask (1 = ignore) covering `radius` cells around each viewport point.
 *  radius 1 = a 3x3-cell patch (~96px on a 1536px-wide viewport): enough for
 *  the cursor sprite + click ripple, small enough that a dropdown opening or
 *  closing right under the pointer still shows up around it. */
export function maskAround(points, vp, { w = GRID_W, h = GRID_H, radius = 1 } = {}) {
  const mask = new Uint8Array(w * h);
  if (!vp || !vp.w || !vp.h) return mask;
  for (const p of points || []) {
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    const cx = Math.floor((p.x / vp.w) * w), cy = Math.floor((p.y / vp.h) * h);
    for (let y = cy - radius; y <= cy + radius; y++) {
      if (y < 0 || y >= h) continue;
      for (let x = cx - radius; x <= cx + radius; x++) {
        if (x < 0 || x >= w) continue;
        mask[y * w + x] = 1;
      }
    }
  }
  return mask;
}

export function toB64(u8) {
  let bin = "";
  for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function fromB64(str) {
  const bin = atob(String(str || ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Distance between two target signatures (base64 or Uint8Array): mean
 * absolute luminance difference per cell after removing each crop's overall
 * brightness offset (a slightly different JPEG/gamma must not read as "a
 * different control"). Infinity when they can't be compared.
 */
export function sigDistance(a, b) {
  const A = typeof a === "string" ? fromB64(a) : a;
  const B = typeof b === "string" ? fromB64(b) : b;
  if (!A || !B || !A.length || A.length !== B.length) return Infinity;
  let ma = 0, mb = 0;
  for (let i = 0; i < A.length; i++) { ma += A[i]; mb += B[i]; }
  ma /= A.length; mb /= B.length;
  // Remove at most a small global offset — a dark-vs-light theme flip is a
  // real visual difference and must stay one.
  const off = Math.max(-10, Math.min(10, ma - mb));
  let sum = 0;
  for (let i = 0; i < A.length; i++) sum += Math.abs(A[i] - (B[i] + off));
  return sum / A.length;
}

/** "same" | "similar" | "different" | "unknown" for a signature distance. */
export function sigVerdict(dist) {
  if (!Number.isFinite(dist)) return "unknown";
  if (dist <= SIG_SAME_MAX) return "same";
  if (dist <= SIG_SIMILAR_MAX) return "similar";
  return "different";
}

// ---------------------------------------------------------------- capture (service worker only)

function withTimeout(promise, ms) {
  let timer;
  const t = new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  return Promise.race([promise, t]).finally(() => clearTimeout(timer));
}

async function decodeRgba(b64, mime) {
  const bytes = fromB64(b64);
  const bitmap = await createImageBitmap(new Blob([bytes], { type: mime }));
  const w = bitmap.width, h = bitmap.height;
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close?.();
  return { rgba: ctx.getImageData(0, 0, w, h).data, w, h };
}

/** Visual viewport of the tab in CSS px: size + where it sits in the document.
 *  Page.captureScreenshot's `clip` is in DOCUMENT coordinates, so every
 *  viewport-relative rect must be shifted by (pageX, pageY). */
export async function viewportMetrics(cdp, tabId) {
  const m = await cdp.send(tabId, "Page.getLayoutMetrics");
  const v = m?.cssVisualViewport || m?.visualViewport || {};
  return {
    w: Math.round(v.clientWidth || 0), h: Math.round(v.clientHeight || 0),
    pageX: Math.round(v.pageX || 0), pageY: Math.round(v.pageY || 0),
  };
}

async function shoot(cdp, tabId, clip, quality) {
  if (captureBlind(tabId)) return null;
  const pending = cdp.send(tabId, "Page.captureScreenshot", {
    format: "jpeg", quality, clip, captureBeyondViewport: false, optimizeForSpeed: true,
  });
  pending.catch(() => {}); // a capture that loses the race must not surface as an unhandled rejection
  // (cdp.send serializes captures per tab — lib/capture-lock.js. "Busy" means the
  // captures ahead of this one are not answering: same as timing out ourselves.)
  const shot = await withTimeout(pending.catch((e) => { if (e?.captureBusy) return null; throw e; }), CAPTURE_TIMEOUT_MS);
  if (shot === null) {
    blindUntil.set(tabId, Date.now() + CAPTURE_COOLDOWN_MS);
    if (blindUntil.size > 200) blindUntil.delete(blindUntil.keys().next().value);
    return null;
  }
  return shot?.data || null;
}

/**
 * Capture the viewport as a GRID_W x GRID_H luminance grid.
 * Returns { grid: Uint8Array, vp: {w,h} } or null (capture failed/timed out —
 * callers treat that as "couldn't look", never as evidence).
 */
export async function captureGrid(cdp, tabId) {
  try {
    if (captureBlind(tabId)) return null;
    const vp = await viewportMetrics(cdp, tabId);
    if (!vp.w || !vp.h) return null;
    // ~384px wide is plenty for a 48-cell grid and keeps encode+decode cheap.
    const scale = Math.min(1, 384 / vp.w);
    const data = await shoot(cdp, tabId, { x: vp.pageX, y: vp.pageY, width: vp.w, height: vp.h, scale }, 40);
    if (!data) return null;
    const img = await decodeRgba(data, "image/jpeg");
    return { grid: boxDownsample(img.rgba, img.w, img.h, GRID_W, GRID_H), vp: { w: vp.w, h: vp.h } };
  } catch (e) {
    console.warn("[learn] captureGrid failed:", e?.message || e);
    return null;
  }
}

/**
 * Capture the look of one element: `rect` is its viewport-relative box.
 * Returns { sig: base64(16x8 luminance), thumb: base64 JPEG, w, h } or null.
 * The crop is clamped to the viewport and padded by a few px so a focus ring
 * / border is part of the look.
 */
export async function captureTargetSig(cdp, tabId, rect, { pad = 3, maxSide = 420 } = {}) {
  try {
    if (!rect || !(rect.w > 0) || !(rect.h > 0)) return null;
    if (captureBlind(tabId)) return null;
    const vp = await viewportMetrics(cdp, tabId);
    if (!vp.w || !vp.h) return null;
    const x0 = Math.max(0, rect.x - pad), y0 = Math.max(0, rect.y - pad);
    const x1 = Math.min(vp.w, rect.x + rect.w + pad), y1 = Math.min(vp.h, rect.y + rect.h + pad);
    let w = x1 - x0, h = y1 - y0;
    if (w < 2 || h < 2) return null;
    // Huge targets (a hero link, a card): keep the central part only.
    let cx0 = x0, cy0 = y0;
    if (w > maxSide) { cx0 = x0 + (w - maxSide) / 2; w = maxSide; }
    if (h > maxSide) { cy0 = y0 + (h - maxSide) / 2; h = maxSide; }
    const scale = Math.min(1, 160 / Math.max(w, h));
    const data = await shoot(cdp, tabId, { x: vp.pageX + cx0, y: vp.pageY + cy0, width: w, height: h, scale }, 55);
    if (!data) return null;
    const img = await decodeRgba(data, "image/jpeg");
    const sig = boxDownsample(img.rgba, img.w, img.h, SIG_W, SIG_H);
    return { sig: toB64(sig), thumb: data.length <= 12000 ? data : null, w: Math.round(w), h: Math.round(h) };
  } catch (e) {
    console.warn("[learn] captureTargetSig failed:", e?.message || e);
    return null;
  }
}

/**
 * Watch the screen until it has reacted and stopped changing — what a person
 * does after clicking. Polls screen grids; "settled" = `stableFrames`
 * consecutive frames that are (near-)identical to each other.
 *
 *   baseline     grid captured BEFORE the action (to judge "did it react?")
 *   mask         cells to ignore (agent cursor)
 *   expectChange keep waiting (up to maxMs) for a visible reaction before
 *                accepting a still screen as settled
 *   until        optional async () => bool — an external "good enough"
 *                signal (e.g. semantic postcondition already holds); checked
 *                every poll, short-circuits once the screen is also stable
 *
 * Returns { settled, changed, cls, frac, bbox, ms, frames, last }.
 */
export async function watchScreen(cdp, tabId, {
  baseline = null, mask = null, expectChange = false, minMs = 0, maxMs = 1500, pollMs = 110, stableFrames = 2, until = null,
} = {}) {
  const t0 = Date.now();
  let prev = null, stable = 0, frames = 0, last = null;
  let vsBase = { frac: 0, bbox: null };
  let untilOk = until ? false : true;
  for (;;) {
    const cur = await captureGrid(cdp, tabId);
    frames++;
    if (cur) {
      last = cur.grid;
      if (baseline) vsBase = diffGrids(baseline, cur.grid, { mask });
      if (prev) {
        const step = diffGrids(prev, cur.grid, { mask });
        stable = step.frac <= CHANGE_NONE_MAX ? stable + 1 : 0;
      }
      prev = cur.grid;
    } else {
      stable = 0; // couldn't look this tick — don't count it as "still"
    }
    if (until && !untilOk) { try { untilOk = !!(await until()); } catch { untilOk = false; } }
    const elapsed = Date.now() - t0;
    const reacted = !expectChange || classifyChange(vsBase.frac) !== "none";
    if (elapsed >= minMs && stable >= stableFrames - 1 && reacted && untilOk) {
      return { settled: true, changed: classifyChange(vsBase.frac) !== "none", cls: classifyChange(vsBase.frac), frac: vsBase.frac, bbox: vsBase.bbox, ms: elapsed, frames, last };
    }
    if (elapsed >= maxMs) {
      return { settled: stable >= stableFrames - 1, changed: classifyChange(vsBase.frac) !== "none", cls: classifyChange(vsBase.frac), frac: vsBase.frac, bbox: vsBase.bbox, ms: elapsed, frames, last, timedOut: true };
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
