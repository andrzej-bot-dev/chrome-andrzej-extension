// SKILLS (domain-skills memory) — extension-side client for the daemon's
// per-(domain,intent,role) coordinate memory (lib/skills.js on the daemon).
// A small leaf module so tools.js/taskintake.js stay thin. Three jobs:
//  1. the WS round-trips (get-domain-skills / skill-attempt / skill-verify-llm)
//  2. the layered cheap-check chain (DOM-presence -> pixel dHash-diff ->
//     scoped LLM), cheapest first, bail on first match
//  3. the 100-150ms early-ready poll used to short-circuit a blanket
//     page-load wait once a trusted skill's element is visible and stable
//
// CDP is the ONLY thing this module touches on the page side — Runtime.evaluate
// reads and Page.captureScreenshot with a `clip`, nothing else. No content-script
// injection, no MutationObserver — this codebase has a documented history of
// attach/detach races from that kind of thing; polling only, per spec.

// How far a selector_hint's live bbox-center may drift from the remembered
// (x,y) and still count as a DOM-presence match (layout jitter tolerance).
const DOM_CHECK_TOLERANCE_PX = 30;
// Hamming distance (out of 64 bits) below which a pixel-diff counts as a
// match — same dHash shape as the daemon's lib/skills.js, so hashes compare 1:1.
const PIXEL_DIFF_HASH_THRESHOLD = 10;
// CSS px half-width of the region captured/hashed — matches the daemon's
// lib/skills.js CROP_HALF (no DPR-scaling math needed here: CDP's
// Page.captureScreenshot `clip` is already specified in CSS px).
const CROP_HALF = 20;
const POLL_INTERVAL_MS = 120; // within the spec's 100-150ms band
const STABLE_POLLS_REQUIRED = 2; // same bounding box across 2 consecutive polls before acting, per spec

// Small denylist of common cookie/consent "accept" controls — just enough to
// unblock a cheap-check mismatch caused by a banner sitting on top of the
// remembered element. Never the "reject"/"manage preferences" option: this
// exists to unblock automation, not to make a privacy choice for the user.
const COOKIE_BANNER_SELECTORS = [
  "#onetrust-accept-btn-handler", "#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll",
  "#didomi-notice-agree-button", ".qc-cmp2-summary-buttons button[mode='primary']",
  "[data-testid='cookie-accept']", ".cookie-consent button.accept", "#sp_message_iframe_1 button",
];
const COOKIE_BANNER_TEXT_RE = /^(accept( all)?( cookies)?|zgadzam się|akceptuj( wszystkie)?|rozumiem|allow all|i agree|got it)$/i;

function genId() { return `sk${Date.now()}${Math.floor(Math.random() * 1e6)}`; }

// ---------------------------------------------------------------- WS round-trips (daemon <-> extension)

/** {type:"get-domain-skills"} -> {type:"domain-skills"}. Resolves to [] (never
 *  rejects) on timeout/disconnect — a missing/slow daemon reply must never
 *  stall the AgentLoop, same contract as TaskIntake.getDomainContext(). The
 *  caller (taskintake.js) owns intake._skillWaiters (a Map, same pattern as
 *  _domainCtxWaiters) and routes "domain-skills" replies to resolveDomainSkills. */
export function fetchDomainSkills(intake, domain, intent, profile) {
  return new Promise((resolve) => {
    const id = genId();
    const timer = setTimeout(() => { intake._skillWaiters.delete(id); resolve([]); }, 5000);
    intake._skillWaiters.set(id, { resolve, timer });
    // viewport-profiles: `profile` is the currently active profile id string, so
    // the daemon can score skills per-viewport and echo the full catalog back.
    intake.send({ type: "get-domain-skills", id, domain, intent: intent || null, profile: profile || null });
  });
}

export function resolveDomainSkills(intake, msg) {
  cacheProfileCatalog(intake, msg.profiles); // viewport-profiles: may ride along on the reply
  const w = intake._skillWaiters.get(msg.id);
  if (!w) return;
  clearTimeout(w.timer);
  intake._skillWaiters.delete(msg.id);
  w.resolve(Array.isArray(msg.skills) ? msg.skills : []);
}

/** viewport-profiles: stash the profile catalog (4 entries) the daemon echoes on
 *  a domain-skills reply, so applyProfile callers (task start, re-attach) can
 *  look an entry up by id without a fresh round-trip. */
export function cacheProfileCatalog(intake, profiles) {
  if (!Array.isArray(profiles) || !profiles.length) return;
  intake._profileCatalog = new Map(profiles.filter((p) => p?.id).map((p) => [p.id, p]));
}

/** viewport-profiles: look a cached catalog entry up by id (null if the catalog
 *  hasn't arrived yet / the id is unknown). */
export function getProfile(intake, id) {
  return intake._profileCatalog?.get(id) || null;
}

/** Fire-and-forget — the daemon's lib/skills.js recordAttempt() updates
 *  confidence/mismatch-streak/demotion from this; no reply expected.
 *  viewport-profiles: `profile` (active profile id) + the `viewport_mismatch`
 *  outcome string both just thread through, no client-side handling. */
export function reportSkillAttempt(intake, { skillId, taskId, verified, actedEarly, outcome, latencySavedMs, notes, profile }) {
  intake.send({ type: "skill-attempt", skillId, taskId, verified: !!verified, actedEarly: !!actedEarly, outcome: outcome || "unknown", latencySavedMs, notes, profile: profile || null });
}

/** {type:"skill-verify-llm"} -> {type:"skill-verify-llm-result"}. Resolves to
 *  null (never rejects) on timeout — caller treats that as "couldn't confirm". */
export function verifySkillViaLLM(intake, { skillId, cropB64, role }) {
  return new Promise((resolve) => {
    const id = genId();
    const timer = setTimeout(() => { intake._skillLlmWaiters.delete(id); resolve(null); }, 15000);
    intake._skillLlmWaiters.set(id, { resolve, timer });
    intake.send({ type: "skill-verify-llm", id, skillId, cropB64, role });
  });
}

export function resolveSkillVerifyLlm(intake, msg) {
  const w = intake._skillLlmWaiters.get(msg.id);
  if (!w) return;
  clearTimeout(w.timer);
  intake._skillLlmWaiters.delete(msg.id);
  w.resolve(msg.verdict || null);
}

// ---------------------------------------------------------------- layer 1: CDP DOM-presence check

/** Single-shot check: does `skill.selectorHint` resolve to a connected,
 *  visible element near the remembered (x,y)? One Runtime.evaluate — near-zero
 *  cost. selectorHint is BEST-EFFORT (the extraction LLM only ever saw a text
 *  description of the action, never real DOM — see lib/skills.js's
 *  extraction prompt), so a missing/wrong selector falls back to the
 *  remembered COORDINATE itself via `elementFromPoint` — still one cheap
 *  Runtime.evaluate, no screenshot, and matches the spec's literal "remembered
 *  selector/region present" wording. Confirmed live during E2E: on a real
 *  AliExpress run the LLM's guessed selectors (`input[name=SearchText]`,
 *  `button[aria-label*='search']`) never matched the real DOM — without this
 *  fallback, early-ready polling would NEVER fire for an extracted skill. */
export async function domPresenceCheck(cdp, tabId, skill) {
  let result;
  try {
    result = await cdp.send(tabId, "Runtime.evaluate", {
      expression: `(() => {
        const hint = ${JSON.stringify(skill.selectorHint || "")};
        let el = null;
        if (hint) { try { el = document.querySelector(hint); } catch { el = null; } }
        if (!el || !el.isConnected) el = document.elementFromPoint(${Number(skill.x)}, ${Number(skill.y)});
        if (!el || !el.isConnected) return { ok: false };
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) return { ok: false };
        return { ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
      })()`,
      returnByValue: true,
    });
  } catch { return { ok: false, reason: "eval-failed" }; }
  const v = result?.result?.value;
  if (!v?.ok) return { ok: false, reason: "not-found" };
  const dx = Math.abs(v.x - skill.x), dy = Math.abs(v.y - skill.y);
  if (dx > DOM_CHECK_TOLERANCE_PX || dy > DOM_CHECK_TOLERANCE_PX) return { ok: false, reason: "drifted", x: v.x, y: v.y };
  return { ok: true, x: v.x, y: v.y, w: v.w, h: v.h };
}

// ---------------------------------------------------------------- layer 2: pixel-region dHash diff

/** Classic dHash over a pre-downscaled 9x8 grayscale buffer — 64 bits,
 *  hex-encoded. Same algorithm as the daemon's lib/skills.js (independent
 *  implementation, since this runs in a browser canvas, not ffmpeg) so the
 *  two hex hashes are directly comparable. */
function dHashFromGrayBytes(bytes, w, h) {
  let bits = "";
  for (let row = 0; row < h; row++) {
    for (let col = 0; col < w - 1; col++) bits += bytes[row * w + col] < bytes[row * w + col + 1] ? "1" : "0";
  }
  while (bits.length % 4) bits += "0";
  let hex = "";
  for (let i = 0; i < bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex;
}

export function hammingDistanceHex(a, b) {
  if (!a || !b || a.length !== b.length) return Infinity;
  let dist = 0;
  for (let i = 0; i < a.length; i++) {
    let x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    while (x) { dist += x & 1; x >>= 1; }
  }
  return dist;
}

/** Captures a CROP_HALF*2 square around (x,y) via CDP's own `clip` (already
 *  CSS px — no manual crop/scale math needed) and returns both a small base64
 *  JPEG (for the layer-3 LLM fallback) and its dHash (for the Hamming-distance
 *  compare against the skill's stored crop_hash). Null (never throws) on any
 *  capture/decode failure. */
async function captureAndHash(cdp, tabId, x, y) {
  const half = CROP_HALF;
  const clip = { x: Math.max(0, x - half), y: Math.max(0, y - half), width: half * 2, height: half * 2, scale: 1 };
  let shot;
  // (with a deadline where the controller offers one — a tab that renders no frames never answers;
  // either way the capture goes through cdp.send, which serializes screenshots per tab — a clipped
  // capture overlapping another one leaves the tab rendering shifted, see lib/capture-lock.js)
  try { shot = await (cdp.captureScreenshot ? cdp.captureScreenshot(tabId, { format: "jpeg", quality: 70, clip }) : cdp.send(tabId, "Page.captureScreenshot", { format: "jpeg", quality: 70, clip })); }
  catch { return null; }
  const b64 = shot?.data;
  if (!b64) return null;
  let hash = null;
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
    const canvas = new OffscreenCanvas(9, 8);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bitmap, 0, 0, 9, 8);
    const { data } = ctx.getImageData(0, 0, 9, 8);
    const gray = new Uint8ClampedArray(72);
    for (let i = 0; i < 72; i++) gray[i] = data[i * 4] * 0.299 + data[i * 4 + 1] * 0.587 + data[i * 4 + 2] * 0.114;
    hash = dHashFromGrayBytes(gray, 9, 8);
  } catch (e) { console.warn("[skills] in-browser dHash failed:", e.message); }
  return { b64, hash };
}

/** Layer 2: capture+hash the remembered region on the LIVE page and compare
 *  against the skill's stored crop_hash. No stored hash (crop/hash build
 *  failed at learning time, or an older skill from before this existed) ->
 *  not applicable, caller escalates to layer 3. */
export async function pixelDiffCheck(cdp, tabId, skill) {
  if (!skill.cropHash) return { ok: false, reason: "no-stored-hash" };
  const shot = await captureAndHash(cdp, tabId, skill.x, skill.y);
  if (!shot?.hash) return { ok: false, reason: "capture-failed" };
  const dist = hammingDistanceHex(shot.hash, skill.cropHash);
  const ok = dist <= PIXEL_DIFF_HASH_THRESHOLD;
  return { ok, reason: ok ? "matched" : "mismatch", distance: dist, cropB64: shot.b64 };
}

// ---------------------------------------------------------------- layer 3: scoped LLM fallback

/** Layer 3: one scoped vision LLM call on the mismatched crop — gates this
 *  ONE action AND is the retraining signal. Caller must still report the
 *  outcome via reportSkillAttempt (lib/skills.js's recordAttempt is what
 *  actually updates the skill's state — this call alone never touches the DB). */
export async function llmFallbackCheck(intake, cdp, tabId, skill) {
  const shot = await captureAndHash(cdp, tabId, skill.x, skill.y);
  if (!shot?.b64) return { ok: false, reason: "capture-failed" };
  const verdict = await verifySkillViaLLM(intake, { skillId: skill.id, cropB64: shot.b64, role: skill.role });
  const yes = /^yes/i.test(verdict?.answer || "");
  return { ok: yes, reason: yes ? "llm-confirmed" : "llm-rejected", verdict };
}

// ---------------------------------------------------------------- orchestration

/** Runs the full layered cheap-check (DOM-presence -> pixel-diff -> scoped
 *  LLM, cheapest first, bail on first match) for ONE skill and reports the
 *  outcome back to the daemon. Returns {matched, layer, x, y} — x/y are the
 *  DOM-presence layer's live coordinates when that layer matched (useful for
 *  aiming the mouse precisely), else the skill's remembered (x,y).
 *  `allowLlmFallback:false` (skill-playbook-v1's deterministic search
 *  playbook) stops after layer 2 — a scoped vision call is a real network
 *  round-trip (up to 15s), which would silently break the playbook's "zero
 *  LLM turns" guarantee if it ran as a "cheap" recovery step. */
export async function runCheapCheckChain(intake, cdp, tabId, skill, taskId, { actedEarly = false, allowLlmFallback = true, profile } = {}) {
  const dom = await domPresenceCheck(cdp, tabId, skill);
  if (dom.ok) {
    reportSkillAttempt(intake, { skillId: skill.id, taskId, verified: true, actedEarly, outcome: "success", notes: "layer1 DOM-presence matched", profile });
    return { matched: true, layer: "dom", x: dom.x, y: dom.y };
  }

  let pixel = await pixelDiffCheck(cdp, tabId, skill);
  if (!pixel.ok) {
    // Per spec: a region mismatch while a banner-shaped element exists nearby
    // gets ONE dismiss-then-recheck before escalating further — a cookie
    // banner sitting on top of the remembered element is the single most
    // common "looks mismatched but isn't" case, and dismissing it is strictly
    // cheaper than a scoped LLM call.
    if (await maybeDismissCookieBanner(cdp, tabId)) {
      const domAfter = await domPresenceCheck(cdp, tabId, skill);
      if (domAfter.ok) {
        reportSkillAttempt(intake, { skillId: skill.id, taskId, verified: true, actedEarly, outcome: "success", notes: "layer1 DOM-presence matched after dismissing a cookie banner", profile });
        return { matched: true, layer: "dom-after-banner", x: domAfter.x, y: domAfter.y };
      }
      pixel = await pixelDiffCheck(cdp, tabId, skill);
    }
  }
  if (pixel.ok) {
    reportSkillAttempt(intake, { skillId: skill.id, taskId, verified: true, actedEarly, outcome: "success", notes: `layer2 pixel-diff matched (dist=${pixel.distance})`, profile });
    return { matched: true, layer: "pixel", x: skill.x, y: skill.y };
  }

  if (!allowLlmFallback) {
    reportSkillAttempt(intake, { skillId: skill.id, taskId, verified: false, actedEarly: false, outcome: "fail", notes: `layer1+2 missed, LLM fallback skipped (dom:${dom.reason}, pixel:${pixel.reason})`, profile });
    return { matched: false, layer: "none", x: skill.x, y: skill.y };
  }

  const llm = await llmFallbackCheck(intake, cdp, tabId, skill);
  reportSkillAttempt(intake, {
    skillId: skill.id, taskId, verified: llm.ok, actedEarly: false, outcome: llm.ok ? "success" : "fail",
    notes: `layer3 LLM ${llm.ok ? "confirmed" : "rejected"} (dom:${dom.reason}, pixel:${pixel.reason})`, profile,
  });
  return { matched: llm.ok, layer: "llm", x: skill.x, y: skill.y };
}

// ---------------------------------------------------------------- cookie-banner denylist

/** Guardrail shared by both dismissal layers (page-watch-resume-v1): never
 *  treat an overlay/container that actually holds a password or email input
 *  as a dismissable banner — that's a login modal (real content), not
 *  something safe to click through just because one of its buttons happens
 *  to match consent/accept wording. Walks up to the nearest positioned
 *  ancestor (the overlay's own container) and checks ITS subtree, not just
 *  the clicked element's — a banner's "Accept" button is rarely itself the
 *  positioned element. */
function CONTAINER_HAS_CREDENTIAL_INPUT_JS(elExpr) {
  return `(() => {
    let container = ${elExpr};
    for (let i = 0; i < 6 && container && container !== document.body; i++) {
      const cs = getComputedStyle(container);
      if (cs.position === 'fixed' || cs.position === 'absolute') break;
      container = container.parentElement;
    }
    if (!container) return false;
    return !!container.querySelector('input[type=password], input[type=email]');
  })()`;
}

/** Locates (without clicking) the denylist's best cookie/consent match —
 *  selector list first, then the accept-text regex scan — same guardrail
 *  (hasCred) as the learned-skill path. Returns {ok:false} or
 *  {ok:true, x, y}; never throws. */
async function findDenylistBannerTarget(cdp, tabId) {
  let result;
  try {
    result = await cdp.send(tabId, "Runtime.evaluate", {
      expression: `(() => {
        const hasCred = (el) => ${CONTAINER_HAS_CREDENTIAL_INPUT_JS("el")};
        const selectors = ${JSON.stringify(COOKIE_BANNER_SELECTORS)};
        for (const sel of selectors) {
          let el; try { el = document.querySelector(sel); } catch { continue; }
          if (el && el.isConnected && el.offsetWidth > 0 && el.offsetHeight > 0 && !hasCred(el)) {
            const r = el.getBoundingClientRect();
            return { ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2 };
          }
        }
        const re = ${COOKIE_BANNER_TEXT_RE.toString()};
        const candidates = document.querySelectorAll("button, [role='button'], a");
        for (const el of candidates) {
          if (!el.isConnected || el.offsetWidth <= 0 || el.offsetHeight <= 0) continue;
          const text = (el.textContent || "").trim();
          if (text.length < 40 && re.test(text) && !hasCred(el)) {
            const r = el.getBoundingClientRect();
            return { ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2 };
          }
        }
        return { ok: false };
      })()`,
      returnByValue: true,
    });
  } catch { return { ok: false }; }
  return result?.result?.value || { ok: false };
}

/** Best-effort dismiss of a common cookie/consent banner. Returns true if it
 *  clicked something. Called when a cheap-check mismatch coincides with a
 *  banner-shaped element actually being on the page — see tools.js's
 *  integration — never run speculatively on every navigation. */
export async function maybeDismissCookieBanner(cdp, tabId) {
  const v = await findDenylistBannerTarget(cdp, tabId);
  if (!v.ok) return false;
  // fast:true (action-fast-semantic-wait pt.1) — a consent/cookie dismissal
  // doesn't need the blind post-click network-idle+flush pause; the immediate
  // marker hit-test below is what confirms it, not a timed settle.
  try { await cdp.clickAtCoords(tabId, v.x, v.y, { humanize: false, visualTrace: false, fast: true }); }
  catch { return false; }
  return true;
}

// ---------------------------------------------------------------- page-watch-resume-v1: dismissal playbook

// Anchored (review S6): a bare /banner/ substring would auto-click learned
// roles like promo_banner/top_banner in the SWEEP — those are content, not
// junk. Only the dismiss family qualifies: *_close / *_dismiss suffixes or
// the consent-family prefixes.
const DISMISS_ROLE_RE = /(?:^|_)(?:close|dismiss)$|^(?:cookie|consent|newsletter|modal|popup|gdpr)/i;

/** A skill role counts as "dismiss-class" when its name mentions
 *  dismiss/close/consent/banner (cookie_banner, newsletter_close,
 *  modal_close, popup_close, consent_banner, ...) — see daemon lib/skills.js's
 *  extraction prompt, which now steers the LLM toward exactly this naming. */
export function isDismissRole(role) {
  return DISMISS_ROLE_RE.test(String(role || ""));
}

/** Current page URL via CDP (not chrome.tabs — keeps this module's page-side
 *  reads consistently CDP-only, same header comment as the rest of the file). */
async function currentHref(cdp, tabId) {
  try {
    const r = await cdp.send(tabId, "Runtime.evaluate", { expression: "location.href", returnByValue: true });
    return r?.result?.value || null;
  } catch { return null; }
}

/** Marks the element currently at (x,y) with a unique expando marker and
 *  returns {ok, marker} — dismissalSuccessCheck then hit-tests the SAME
 *  point post-click for anything still carrying the marker (review B2:
 *  with a dead/absent selectorHint the old check had nothing to compare and
 *  passed on URL-unchanged alone, strengthening dead skills while the
 *  overlay sat there blocking). Marking the actual pre-click hit works
 *  regardless of selectors, class-toggle hiding, or DOM removal; a no-hit
 *  pre-click fails closed. */
async function fingerprintClickPoint(cdp, tabId, x, y) {
  let result;
  try {
    result = await cdp.send(tabId, "Runtime.evaluate", {
      expression: `(() => {
        let el = null;
        try { el = document.elementFromPoint(${Number(x)}, ${Number(y)}); } catch (_) { el = null; }
        if (!el || !el.isConnected) return { ok: false };
        const marker = "ocxDismissed" + Date.now() + Math.floor(Math.random() * 1e6);
        try { el[marker] = true; } catch (_) { return { ok: false }; }
        return { ok: true, marker };
      })()`,
      returnByValue: true,
    });
  } catch { return { ok: false }; }
  const v = result?.result?.value;
  // Echo back the EXACT point fingerprinted (review round-2 B3): the
  // success check must hit-test the live presence coords, not fall back to
  // stale skill.x/y — domPresenceCheck tolerates up to 30px drift, and a
  // stale-point hit-test would miss the marked element (vacuous pass).
  return v?.ok && v.marker ? { ok: true, marker: v.marker, x, y } : { ok: false };
}

/** Hit-test/predicate success check for a learned dismiss skill's click —
 *  spec requirement: "element-removal-from-DOM alone is NOT success; banners
 *  hide via class toggles". PRIMARY: the pre-click fingerprint — gone means
 *  nothing at the clicked point carries the marker anymore. SECONDARY: when
 *  the selectorHint resolves, the element must also not be RENDERED
 *  (computed display/visibility/opacity — visibility:hidden keeps
 *  offsetWidth>0). AND the URL must not have changed (dismissing a banner
 *  should never navigate). */
async function dismissalSuccessCheck(cdp, tabId, skill, startUrl, fingerprint) {
  let result;
  try {
    result = await cdp.send(tabId, "Runtime.evaluate", {
      expression: `(() => {
        const hint = ${JSON.stringify(skill.selectorHint || "")};
        const marker = ${JSON.stringify(fingerprint?.marker || "")};
        const px = ${Number(fingerprint?.x ?? skill.x)}, py = ${Number(fingerprint?.y ?? skill.y)};
        let markerStillHit = null;
        try {
          if (marker) markerStillHit = document.elementsFromPoint(px, py).some((el) => el && el[marker] === true);
        } catch (_) { markerStillHit = null; }
        let el = null;
        if (hint) { try { el = document.querySelector(hint); } catch (_) { el = null; } }
        let rendered = false;
        if (el && el.isConnected) {
          try {
            const cs = getComputedStyle(el);
            rendered = cs.display !== "none" && cs.visibility !== "hidden" && parseFloat(cs.opacity || "1") > 0.05 && el.offsetWidth > 0 && el.offsetHeight > 0;
          } catch (_) { rendered = !!(el.offsetWidth > 0 && el.offsetHeight > 0); }
        }
        return { markerStillHit, rendered, url: location.href };
      })()`,
      returnByValue: true,
    });
  } catch { return { ok: false, reason: "eval-failed" }; }
  const v = result?.result?.value;
  if (!v) return { ok: false, reason: "no-result" };
  if (startUrl && v.url !== startUrl) return { ok: false, reason: "url-changed" };
  // Strict !== false: an unresolvable hit-test must never count as "gone".
  if (v.markerStillHit !== false) return { ok: false, reason: "still-visible" };
  if (v.rendered) return { ok: false, reason: "still-visible" };
  return { ok: true };
}

/** Does the skill's remembered element (or, failing that, whatever's at its
 *  coordinates) sit inside an overlay that also holds a password/email
 *  input? If so this is a login modal wearing banner-shaped clothes — never
 *  dismiss it, per the hard guardrail. */
async function dismissalGuardrailBlocks(cdp, tabId, skill) {
  let result;
  try {
    result = await cdp.send(tabId, "Runtime.evaluate", {
      expression: `(() => {
        const hint = ${JSON.stringify(skill.selectorHint || "")};
        let el = null;
        if (hint) { try { el = document.querySelector(hint); } catch (_) { el = null; } }
        if (!el || !el.isConnected) { try { el = document.elementFromPoint(${Number(skill.x)}, ${Number(skill.y)}); } catch (_) { el = null; } }
        if (!el) return false;
        return ${CONTAINER_HAS_CREDENTIAL_INPUT_JS("el")};
      })()`,
      returnByValue: true,
    });
  } catch { return true; } // fail CLOSED (review S1): if we can't inspect the overlay, we must not click it
  return !!result?.result?.value;
}

/** Does the denylist's selector/text scan still find a match right now? Used
 *  as the layer-2 success predicate (same "still rendered, not just still in
 *  the DOM" shape as dismissalSuccessCheck). */
async function denylistStillPresent(cdp, tabId) {
  let result;
  try {
    result = await cdp.send(tabId, "Runtime.evaluate", {
      expression: `(() => {
        const selectors = ${JSON.stringify(COOKIE_BANNER_SELECTORS)};
        for (const sel of selectors) {
          let el; try { el = document.querySelector(sel); } catch { continue; }
          if (el && el.isConnected && el.offsetWidth > 0 && el.offsetHeight > 0) return true;
        }
        const re = ${COOKIE_BANNER_TEXT_RE.toString()};
        for (const el of document.querySelectorAll("button, [role='button'], a")) {
          if (!el.isConnected || el.offsetWidth <= 0 || el.offsetHeight <= 0) continue;
          const text = (el.textContent || "").trim();
          if (text.length < 40 && re.test(text)) return true;
        }
        return false;
      })()`,
      returnByValue: true,
    });
  } catch { return true; } // can't confirm it's gone -> treat as still present (fail closed on the success predicate)
  return !!result?.result?.value;
}

/**
 * page-watch-resume-v1: runs the dismissal playbook for one domain —
 * learned dismiss-class trusted skills first (cookie_banner, newsletter_close,
 * modal_close, popup_close, consent_banner, ...), then the hardcoded denylist
 * as a layer-2 fallback. Returns:
 *   {dismissed:false}
 *   {dismissed:true, via:"learned", skillId, role, x, y}
 *   {dismissed:true, via:"denylist", x, y}
 * `attemptedSkillIds` is a Set the CALLER owns and passes back in across
 * remediation cycles within the same task — enforces "max 1 attempt per
 * skill per task" even when runDismissalPlaybook is invoked more than once.
 * Never throws — any failure just falls through to the next candidate/layer. */
export async function runDismissalPlaybook(intake, cdp, tabId, { taskId, skills, attemptedSkillIds, profile } = {}) {
  const attempted = attemptedSkillIds || new Set();
  const candidates = (skills || []).filter((s) => isDismissRole(s.role) && s.status === "trusted" && !s.stale && !attempted.has(s.id));

  for (const skill of candidates) {
    attempted.add(skill.id);
    const presence = await domPresenceCheck(cdp, tabId, skill);
    if (!presence.ok) continue; // nothing to dismiss via this skill right now
    if (await dismissalGuardrailBlocks(cdp, tabId, skill)) continue; // login-modal-shaped — never attempted, never reported

    const startUrl = await currentHref(cdp, tabId);
    const fingerprint = await fingerprintClickPoint(cdp, tabId, presence.x, presence.y);
    if (!fingerprint.ok) {
      // Nothing actually clickable at the remembered point — clicking would
      // make the post-click check vacuous (review B2). Fail closed.
      reportSkillAttempt(intake, { skillId: skill.id, taskId, verified: false, actedEarly: true, outcome: "fail", notes: "dismissal: no clickable hit at remembered coords", profile });
      continue;
    }
    try { await cdp.clickAtCoords(tabId, presence.x, presence.y, { fast: true }); }
    catch {
      reportSkillAttempt(intake, { skillId: skill.id, taskId, verified: false, actedEarly: true, outcome: "fail", notes: "dismissal: click failed", profile });
      continue;
    }
    const check = await dismissalSuccessCheck(cdp, tabId, skill, startUrl, fingerprint);
    reportSkillAttempt(intake, {
      skillId: skill.id, taskId, verified: check.ok, actedEarly: true, outcome: check.ok ? "success" : "fail",
      notes: `dismissal (learned, role=${skill.role}): ${check.ok ? "dismissed" : check.reason}`, profile,
    });
    if (check.ok) return { dismissed: true, via: "learned", skillId: skill.id, role: skill.role, x: presence.x, y: presence.y };
  }

  // Layer 2: hardcoded denylist. No skillId exists for this path — the
  // post-task extraction (daemon lib/skills.js, with its dismiss-role prompt
  // guidance) is what turns a reported dismiss ACTION step into a learned
  // candidate skill later; see taskintake.js's synthetic step report (needs
  // x,y from here to be coordinate-bearing).
  const target = await findDenylistBannerTarget(cdp, tabId); // already guardrail-checked internally
  if (!target.ok) return { dismissed: false, via: "none" };
  const denylistStartUrl = await currentHref(cdp, tabId);
  // fast:true (action-fast-semantic-wait pt.1) — see maybeDismissCookieBanner.
  try { await cdp.clickAtCoords(tabId, target.x, target.y, { humanize: false, visualTrace: false, fast: true }); }
  catch { return { dismissed: false, via: "none" }; }
  const stillThere = await denylistStillPresent(cdp, tabId);
  const urlOk = (await currentHref(cdp, tabId)) === denylistStartUrl;
  if (stillThere || !urlOk) return { dismissed: false, via: "none" };
  return { dismissed: true, via: "denylist", x: target.x, y: target.y };
}

// ---------------------------------------------------------------- early-ready poll gate

/** Polls every trusted, non-stale skill for this domain (role unknown ahead
 *  of time — intent isn't known until the LLM decides what to do) via the
 *  cheapest layer only (domPresenceCheck, selector-or-coordinate — a poll
 *  loop can't afford layer 2/3 per tick) every POLL_INTERVAL_MS, up to
 *  `budgetMs`. Short-circuits the instant one resolves AND stays in the same
 *  bounding box across STABLE_POLLS_REQUIRED consecutive polls (spec: "stable
 *  across 2 consecutive polls, same bounding box"). Never runs longer than
 *  budgetMs, so a miss just falls through to the caller's normal wait — zero
 *  regression risk. Does NOT report a skill-attempt itself (the caller knows
 *  whether the short-circuit actually paid off and reports accordingly —
 *  see tools.js). */
export async function pollForEarlyReady(cdp, tabId, skills, budgetMs, shouldStop) {
  const trusted = (skills || []).filter((s) => s.status === "trusted" && !s.stale);
  if (!trusted.length) return null;
  const lastBox = new Map(); // skillId -> {x,y}
  const stableCount = new Map();
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    // The caller's "normal" wait (waitForTabLoad / cdp.navigate's internal
    // chain) is running concurrently in the background — once IT finishes
    // naturally there's nothing left to save by matching, so stop polling
    // rather than running up to the full budget for no benefit.
    if (shouldStop?.()) return null;
    for (const skill of trusted) {
      const dom = await domPresenceCheck(cdp, tabId, skill);
      if (!dom.ok) { stableCount.set(skill.id, 0); continue; }
      const prev = lastBox.get(skill.id);
      const sameBox = prev && Math.abs(prev.x - dom.x) < 4 && Math.abs(prev.y - dom.y) < 4;
      lastBox.set(skill.id, { x: dom.x, y: dom.y });
      const count = (sameBox ? stableCount.get(skill.id) || 0 : 0) + 1;
      stableCount.set(skill.id, count);
      if (count >= STABLE_POLLS_REQUIRED) return { skill, x: dom.x, y: dom.y };
    }
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
  return null;
}
