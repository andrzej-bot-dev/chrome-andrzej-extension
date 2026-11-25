// Captcha / bot-wall detection — markers ported from
// ~/projekty/chat-app/server/lib/recorder.js:59-69 (Dawid's existing,
// battle-tested signal list for Cloudflare/DataDome/reCAPTCHA/hCaptcha/
// slider-captcha interstitials). Pure text matching — no chrome.* deps, so
// it's unit-testable and reusable from both the service worker and tests.
//
// ETAP 10: beyond text signatures, `detectCaptchaSignal` now also evaluates a
// DOM-structure scan (produced by BrowserTools.scanPageForCaptcha's injected
// script) — the battle E2E 01M89M43F showed x5sec/ali interstitials that carry
// NO matching text but very distinctive DOM: elements with x5sec/nc_/baxia in
// their id/class, punish/captcha iframes, and a full-viewport blocking overlay
// (body overflow:hidden + high z-index). Those are matched here.

const SIGNALS = [
  [/just a moment/i, "Cloudflare \"Just a moment\""],
  [/verify you are human/i, "verify-you-are-human"],
  [/checking your browser/i, "checking-your-browser"],
  [/cf-chl/i, "cf-chl"],
  [/x5sec/i, "x5sec"],
  [/_____tmd_____/i, "tmd slider (Alibaba/Taobao)"],
  [/datadome/i, "datadome"],
  [/press\s*(&|and)?\s*hold/i, "press-and-hold slider"],
  [/unusual traffic/i, "unusual-traffic (Google)"],
  [/g-recaptcha|recaptcha/i, "reCAPTCHA"],
  [/hcaptcha/i, "hCaptcha"],
  [/captcha-delivery/i, "captcha-delivery (DataDome)"],
  [/turnstile/i, "Cloudflare Turnstile"],
];

/** What the injected page scan reports about DOM structure (all booleans). */
export function scanPageDom() {
  const pick = (sel) => !!document.querySelector(sel);
  // Fullscreen bot-wall overlay: body scroll locked AND a near-full-viewport
  // fixed/absolute element sitting at a very high z-index on top of everything.
  let overlay = false;
  try {
    const bodyOverflow = getComputedStyle(document.body).overflow;
    if (/hidden|clip/.test(bodyOverflow)) {
      const vh = innerHeight || 800, vw = innerWidth || 1200;
      for (const el of document.querySelectorAll("body *")) {
        const cs = getComputedStyle(el);
        if (cs.position !== "fixed" && cs.position !== "absolute") continue;
        const z = parseInt(cs.zIndex, 10) || 0;
        if (z < 999) continue;
        const r = el.getBoundingClientRect();
        if (r.height >= vh * 0.8 && r.width >= vw * 0.8) { overlay = true; break; }
      }
    }
  } catch { /* getComputedStyle can throw on exotic pages — overlay stays false */ }
  return {
    x5secEl: pick('[id*="x5sec" i],[class*="x5sec" i],iframe[src*="x5sec" i]'),
    // S1: was [id*="nc_"]/[class*="nc_"] — the substring matched unrelated ids
    // like "sync_user" (sy-nc-_-user) and faked a slider captcha. Match only an
    // id/class TOKEN that starts with nc_ / nc- (Alibaba's real slider), the
    // explicit nocaptcha marker, or the canonical nc_1_* wrapper ids.
    ncEl: pick('#nc_1_wrapper, #nc_1_n1z, [id^="nc_" i], [class^="nc_" i], [class^="nc-" i], [class*=" nc-" i], [class*="nocaptcha" i]'),
    baxiaEl: pick('[id*="baxia" i],[class*="baxia" i],iframe[src*="baxia" i]'),
    punishIframe: pick('iframe[src*="punish" i],iframe[src*="captcha" i],iframe[src*="challenge" i]'),
    overlayEl: overlay,
  };
}

/** ETAP 10: map the structural DOM scan onto captcha signal names.
 * @param {{x5secEl?: boolean, ncEl?: boolean, baxiaEl?: boolean, punishIframe?: boolean, overlayEl?: boolean}} dom */
export function detectCaptchaDom(dom) {
  if (!dom || typeof dom !== "object") return null;
  if (dom.x5secEl) return "x5sec interstitial (DOM)";
  if (dom.baxiaEl) return "baxia bot-wall (DOM)";
  if (dom.ncEl) return "nc_ slider captcha (DOM)";
  if (dom.punishIframe) return "captcha/punish iframe (DOM)";
  // B1: overlayEl is intentionally NOT a hard signal here. A body-scroll-locked
  // fullscreen overlay is the fingerprint of EVERY cookie-consent modal
  // (OneTrust/Osano), paywall, age-gate and login dialog — treating it as a
  // captcha parked ordinary pages in a 30-min captcha-wait. It is only honoured
  // in detectCaptchaSignal() when it correlates with pageLooksBlocking().
  return null;
}

/**
 * Scan a page's title/body text/iframe srcs for a known captcha/bot-wall
 * signal, then fall back to the structural DOM heuristics. Returns the signal
 * name, or null if none matched.
 * @param {{title?: string, bodyText?: string, iframeSrcs?: string[], dom?: object}} scan
 */
export function detectCaptchaSignal(scan) {
  const haystack = [scan?.title || "", scan?.bodyText || "", ...(scan?.iframeSrcs || [])].join(" \n ");
  for (const [re, name] of SIGNALS) {
    if (re.test(haystack)) return name;
  }
  const domKind = detectCaptchaDom(scan?.dom);
  if (domKind) return domKind;
  // B1: a fullscreen overlay ALONE never suffices — require the page-shape
  // correlation (little readable content) that a genuine bot-wall produces,
  // while a consent/paywall modal over a content-rich page does not. When the
  // page is rich, leave it to the vision fallback (tools.js) to judge.
  if (scan?.dom?.overlayEl && pageLooksBlocking(scan)) return "fullscreen bot-wall overlay (DOM, low-content)";
  return null;
}

/** ETAP 10: "uncertain page" heuristic for the vision fallback — the DOM/text
 *  scan found nothing, but the page LOOKS like a blocking wall: very little
 *  readable content and a title that has nothing to do with the task goal.
 * @param {{title?: string, bodyText?: string}} scan
 * @param {string} goal the task goal (optional; when empty only the content check applies)
 */
export function pageLooksBlocking(scan, goal = "") {
  const body = String(scan?.bodyText || "").trim();
  const title = String(scan?.title || "").trim();
  if (body.length > 400) return false; // plenty of content — a normal page
  if (!body.length && !title.length) return true; // literally blank
  if (!goal) return body.length < 200;
  // Title shares no meaningful token with the goal → probably an interstitial
  const words = (s) => new Set(String(s).toLowerCase().match(/[a-ząćęłńóśźż0-9]{3,}/g) || []);
  const t = words(title), g = words(goal);
  for (const w of t) { if (g.has(w)) return false; }
  return true;
}

export { SIGNALS };
