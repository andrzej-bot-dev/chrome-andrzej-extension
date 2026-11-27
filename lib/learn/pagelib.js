// LEARN — the in-page library: how the learning system SEES a page.
//
// Three jobs, all read-only (the only DOM "writes" are scrollIntoView and
// registering an element in the existing ref map so lib/cdp.js's
// clickByRef/fillByRef can act on it):
//   describe(ref)        — capture a robust, multi-feature DESCRIPTOR of the
//                          element the agent is about to act on (recording).
//   locate(descriptor)   — find that element again on a later visit, by
//                          SCORING live candidates against the descriptor
//                          (role + accessible name + context + identity
//                          attributes + geometry), never by a single brittle
//                          selector (replay).
//   probe / inventory / evalConds / findCloser — "what is actually on screen
//                          right now": is the target rendered, in view and
//                          not covered (hit-test, like a human looking at
//                          it); which controls appeared/disappeared; did the
//                          expected postcondition materialise.
//
// Delivery: installPageLib() below is a REAL function (so Node syntax-checks
// it on import) that is serialized with Function#toString together with the
// pure helpers it needs and evaluated once per document through CDP
// Runtime.evaluate — same world as content/accessibility-tree.js's ref maps
// (window.__ocxElementMap), which is what lets a located element be handed
// to the existing click/fill-by-ref code path. callPage() re-installs it on
// demand after a navigation.
//
// scoreCandidate() is deliberately a pure function over plain feature
// objects: it runs in the page AND under plain Node
// (scripts/learn-locator.test.mjs), so the matching rules are unit-tested
// without a DOM.

import { normText, nameTokens, looksGenerated } from "./text.js";

export const PAGELIB_VERSION = 8;

/** Roles a human perceives as "a thing you click" — a button restyled as a
 *  link (or a div-button) between visits is a soft mismatch, not a different
 *  element. */
const CLICK_FAMILY = ["button", "link", "clickable", "menuitem", "tab", "option", "switch", "generic"];

/**
 * Score how well live candidate `c` matches recorded descriptor `d`.
 * Both are plain feature objects (see feat() in installPageLib).
 *   opt.dynamic   — the target's label depends on a task parameter (e.g. the
 *                   suggestion row for whatever city was typed): identity,
 *                   position and exact-text features are meaningless, the
 *                   rendered label (opt.wantName) carries the match.
 *   opt.wantName  — the label to look for (template already rendered).
 *   opt.must      — for dynamic targets: just the parameter VALUES of the
 *                   label ("Krakow" for a remembered "{{dest}} (WAW)"). The
 *                   fixed text around a value in the recording ("(WAW)") is
 *                   usually specific to THAT value, so only the values are
 *                   required; a full-label hit is a bonus.
 * Returns { score, strong, nameOk, identOk, why[] }.
 */
export function scoreCandidate(d, c, opt) {
  const CLICKY = ["button", "link", "clickable", "menuitem", "tab", "option", "switch", "generic"];
  let score = 0, weak = 0;
  const why = [];
  const add = (n, tag) => { if (n) { score += n; why.push(tag + (n > 0 ? "+" : "") + n); } };
  // tie-breakers (same place / same ordinal): they pick AMONG lookalikes but
  // are never proof of identity — tracked separately, see pickBest().
  const addWeak = (n, tag) => { if (n) { weak += n; add(n, tag); } };
  const dyn = !!(opt && opt.dynamic);
  const dName = normText(opt && opt.wantName != null ? opt.wantName : d.name);
  const cName = normText(c.name);
  let nameOk = false, identOk = false;
  const pathOf = (h) => String(h || "").split(/[?#]/)[0];

  // ---- identity attributes (strongest; skipped for parameter-dependent targets)
  if (!dyn) {
    if (d.tid && c.tid && d.tid === c.tid) { add(60, "tid"); identOk = true; }
    if (d.id && c.id && d.id === c.id) { add(45, "id"); identOk = true; }
    if (d.css && c.cssHit) { add(20, "css"); identOk = true; }
    if (d.href && c.href) {
      if (d.href === c.href) { add(30, "href"); identOk = true; }
      else if (pathOf(d.href) && pathOf(d.href) === pathOf(c.href)) add(15, "hrefpath");
    }
  }
  // (not for parameter-dependent targets: every radio of a group shares one
  //  `name`, so it says nothing about WHICH value-specific row is wanted)
  if (!dyn && d.na && c.na && d.na === c.na) { add(25, "na"); identOk = true; }

  // ---- role / tag / type
  if (d.role && c.role) {
    if (d.role === c.role) add(15, "role");
    else if (CLICKY.indexOf(d.role) >= 0 && CLICKY.indexOf(c.role) >= 0) add(6, "role~");
    else add(-25, "role!");
  }
  if (d.tag && c.tag && d.tag === c.tag) add(5, "tag");
  if (d.type || c.type) {
    if ((d.type || "") === (c.type || "")) add(5, "type");
    else if (d.tag === "input" && c.tag === "input") add(-10, "type!");
  }

  // ---- accessible name (what a person reads on the control)
  // every word of the value — single letters and digits included ("M", "5")
  const words = (x) => normText(x).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const mustNorm = dyn && opt && opt.must ? normText(opt.must) : "";
  const must = mustNorm ? words(mustNorm) : null;
  if (must && must.length) {
    const cToks = words(cName);
    let all = true;
    for (let i = 0; i < must.length; i++) {
      const t = must[i];
      // short tokens and numbers must be whole words ("5" is not in "15", "M" is
      // not in "Medium"); longer words may be a typed prefix ("Stock" → "Stockholm")
      const hit = (t.length <= 2 || /^\d+$/.test(t)) ? cToks.indexOf(t) >= 0 : cName.indexOf(t) >= 0;
      if (!hit) { all = false; break; }
    }
    if (all) {
      add(40, "name<"); nameOk = true;
      // how TIGHTLY the label is the value: "Economy" must beat "Premium Economy"
      const after = cName.charAt(mustNorm.length);
      if (cName === mustNorm) add(14, "name==");
      else if (cName.indexOf(mustNorm) === 0 && !/[\p{L}\p{N}]/u.test(after)) add(8, "name^");
      else if (dName && cName.indexOf(dName) >= 0) add(5, "name=");
      add(Math.round(4 * Math.min(1, mustNorm.length / Math.max(1, cName.length))), "tight");
    } else add(-30, "name!");
  } else if (dName) {
    if (cName === dName) { add(dyn ? 50 : 40, "name="); nameOk = true; }
    else if (cName && cName.includes(dName)) {
      // candidate label contains the wanted text ("Stockholm" in "Stockholm (ARN)")
      const ratio = dName.length / cName.length;
      if (dyn || ratio >= 0.5) { add(dyn ? 40 : 25, "name<"); nameOk = true; }
      else if (ratio >= 0.2) { add(12, "name<<"); nameOk = true; }
      else add(-10, "name<<<");
    } else if (cName && dName.includes(cName) && cName.length >= 3) {
      // wanted text contains the candidate label (label got shortened)
      const ratio = cName.length / dName.length;
      if (!dyn && ratio >= 0.5) { add(22, "name>"); nameOk = true; }
      else add(dyn ? -15 : 4, "name>>");
    } else {
      const A = nameTokens(dName), B = nameTokens(cName);
      let inter = 0;
      for (let i = 0; i < A.length; i++) if (B.indexOf(A[i]) >= 0) inter++;
      const uni = A.length + B.length - inter;
      const j = uni ? inter / uni : 0;
      if (j >= 0.6) { add(dyn ? 30 : 18, "tok"); nameOk = true; }
      else if (j >= 0.34) add(8, "tok~");
      else add(-30, "name!");
    }
  } else if (!cName) add(6, "noname");
  else add(-8, "name?");

  // ---- secondary labels
  if (!dyn) {
    if (d.aria && c.aria && normText(d.aria) === normText(c.aria)) add(10, "aria");
    if (d.ph && c.ph && normText(d.ph) === normText(c.ph)) add(15, "ph");
    if (d.title && c.title && normText(d.title) === normText(c.title)) add(5, "title");
    if (d.text && c.text && normText(d.text) === normText(c.text) && normText(d.text) !== dName) add(8, "text");
  }

  // ---- context: the landmarks/containers the control sits in
  const dc = d.ctx || [], cc = c.ctx || [];
  const key = (e) => (dyn ? String(e).split(":")[0] : normText(e));
  if (dc.length) {
    const ccKeys = cc.map(key);
    let hits = 0;
    for (let i = 0; i < dc.length && i < 4; i++) if (ccKeys.indexOf(key(dc[i])) >= 0) hits++;
    add(Math.min(24, hits * 8), "ctx");
    if (cc.length && String(dc[0]).split(":")[0] !== String(cc[0]).split(":")[0]) add(-6, "ctx0!");
    else if (!cc.length) add(-6, "ctx0!");
  }

  // ---- structure
  if (d.sib && c.sib && d.sib.i === c.sib.i) addWeak(dyn ? 2 : 6, "sib");
  if (d.ord && c.ord && d.ord.i === c.ord.i) addWeak(dyn ? 1 : 4, "ord");

  // ---- geometry (weak tie-breaker: same spot on the page, same size)
  if (!dyn && d.doc && c.doc && d.vp && d.rect && c.rect && d.vp.w && d.vp.h) {
    const dx = ((d.doc.x + d.rect.w / 2) - (c.doc.x + c.rect.w / 2)) / d.vp.w;
    const dy = ((d.doc.y + d.rect.h / 2) - (c.doc.y + c.rect.h / 2)) / d.vp.h;
    const dist = Math.sqrt(dx * dx + dy * dy);
    addWeak(Math.round(10 * Math.max(0, 1 - dist / 0.3)), "geo");
    const wr = d.rect.w ? c.rect.w / d.rect.w : 0, hr = d.rect.h ? c.rect.h / d.rect.h : 0;
    if (wr > 0.7 && wr < 1.43 && hr > 0.7 && hr < 1.43) addWeak(4, "size");
  }

  return { score, strong: score - weak, nameOk, identOk, why };
}

/** Minimum score for a candidate to count as "the same control". */
export const LOCATE_MIN_SCORE = 45;
/** Lead over the runner-up — counted on identity features only (label, role,
 *  context, stable attributes) — below which the match is flagged ambiguous:
 *  the two can only be told apart by where they sit. */
export const LOCATE_MIN_MARGIN = 6;

/**
 * Decide the outcome of a locate from scored candidates (pure — the page
 * calls the same logic via pickBest's serialized source).
 * `scored`: [{ score, nameOk, identOk, ... }] any order.
 */
export function pickBest(scored, wantsName, minScore, minMargin, requireName) {
  const list = scored.slice().sort((a, b) => b.score - a.score);
  const best = list[0] || null, second = list[1] || null;
  if (!best) return { ok: false, reason: "no-candidates", best: null, second: null, margin: 0 };
  const margin = second ? best.score - second.score : 999;
  const strongOf = (x) => (typeof x.strong === "number" ? x.strong : x.score);
  const strongMargin = second ? strongOf(best) - strongOf(second) : 999;
  // A parameter-dependent target is identified by the VALUE on its label and
  // nothing else — an attribute match must never stand in for a missing value.
  const anchored = requireName ? best.nameOk : (best.nameOk || best.identOk || !wantsName);
  if (best.score < minScore || !anchored) {
    return { ok: false, reason: best.score < minScore ? "low-score" : "name-mismatch", best, second, margin };
  }
  return {
    ok: true, best, second, margin,
    ambiguous: strongMargin < minMargin,
    // Nothing a person could READ identifies it (icon-only control with no
    // stable attribute) — the caller must confirm by LOOK (visual crop).
    needVisual: !best.nameOk && !best.identOk,
  };
}

// ====================================================================== in-page
// Everything below runs INSIDE the page (serialized). Free identifiers it may
// use: normText, nameTokens, looksGenerated, scoreCandidate, pickBest — all
// injected next to it by pageLibSource(). No other outer references.

/* eslint-disable no-undef */
function installPageLib(V, MIN_SCORE, MIN_MARGIN) {
  if (window.__ocxLearn && window.__ocxLearn.v === V) return true;

  const STD = "a,button,input,select,textarea,summary,option,[role],[onclick],[tabindex],[contenteditable=''],[contenteditable='true']";
  const STD_TAGS = { a: 1, button: 1, input: 1, select: 1, textarea: 1, summary: 1, option: 1 };
  const CTX_ROLES = {
    dialog: 1, alertdialog: 1, listbox: 1, menu: 1, menubar: 1, tablist: 1, tabpanel: 1, toolbar: 1, navigation: 1,
    search: 1, form: 1, region: 1, grid: 1, table: 1, row: 1, list: 1, radiogroup: 1, group: 1, banner: 1, main: 1,
    complementary: 1, contentinfo: 1, article: 1, combobox: 1, tree: 1, feed: 1,
  };
  const CTX_TAGS = {
    dialog: "dialog", form: "form", nav: "navigation", header: "banner", main: "main", footer: "contentinfo",
    aside: "complementary", table: "table", tr: "row", ul: "list", ol: "list", article: "article", fieldset: "group",
    details: "group", section: "region", search: "search", menu: "list",
  };
  const TEST_ATTRS = ["data-testid", "data-test-id", "data-test", "data-qa", "data-cy", "data-e2e"];

  if (!window.__ocxElementMap) window.__ocxElementMap = {};
  if (!window.__ocxElementReverseMap) window.__ocxElementReverseMap = new WeakMap();
  if (!window.__ocxRefCounter) window.__ocxRefCounter = 0;

  // ---------------------------------------------------------------- refs
  function resolve(ref) {
    if (!ref) return null;
    const r = String(ref);
    if (r.indexOf("ref_") === 0) {
      const weak = window.__ocxElementMap[r];
      const el = weak ? weak.deref() : null;
      return el && el.isConnected ? el : null;
    }
    const legacy = window.__ocxRefs && window.__ocxRefs.get ? window.__ocxRefs.get(r) : null;
    return legacy && legacy.isConnected ? legacy : null;
  }
  function refFor(el) {
    let id = window.__ocxElementReverseMap.get(el);
    if (id) {
      const w = window.__ocxElementMap[id];
      if (!w || w.deref() !== el) id = null;
    }
    if (!id) {
      id = "ref_" + (++window.__ocxRefCounter);
      window.__ocxElementMap[id] = new WeakRef(el);
      window.__ocxElementReverseMap.set(el, id);
    }
    return id;
  }

  // ---------------------------------------------------------------- basics
  const clip = (s, n) => { s = String(s == null ? "" : s).replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n) : s; };
  // A <form> exposes its controls as properties: an input named "children",
  // "id" or "parentElement" SHADOWS the DOM property of that name on the form.
  // Structural reads therefore go through the prototype getters, and ids
  // through getAttribute.
  const GET_CHILDREN = Object.getOwnPropertyDescriptor(Element.prototype, "children").get;
  const GET_PARENT = Object.getOwnPropertyDescriptor(Node.prototype, "parentElement").get;
  const kids = (el) => { try { return GET_CHILDREN.call(el); } catch (_) { return []; } };
  const parentEl = (el) => { try { return GET_PARENT.call(el); } catch (_) { return null; } };
  const idOf = (el) => { try { return el.getAttribute("id") || ""; } catch (_) { return ""; } };
  const parentOf = (el) => parentEl(el) || (el.getRootNode && el.getRootNode().host) || null;

  function rendered(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    try {
      if (el.checkVisibility) {
        return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, opacityProperty: true, visibilityProperty: true });
      }
    } catch (_) { /* fall through */ }
    const cs = getComputedStyle(el);
    return cs.display !== "none" && cs.visibility !== "hidden" && cs.opacity !== "0";
  }

  // Words that mark a field as holding a secret even when its `type` doesn't
  // say so: a card number typed into a tel field, a password switched to
  // "show", a one-time code. Matched against the field's own hints (name, id,
  // label, placeholder) after normText(), i.e. lower-case ASCII.
  const SECRET_RE = /(passw|haslo|losenord|kennwort|contrasena|\bpwd\b|passcode|\bpin\b|\bcvv|\bcvc|\bcsc\b|card ?(number|no\b|num)|cardnumber|cc ?num|ccnumber|credit ?card|numer karty|nr karty|kortnummer|kartennummer|security code|kod bezpiecz|\biban\b|\bpesel\b|\bssn\b|social security|personnummer|\botp\b|one.?time|\b2fa\b|verification code|kod sms|kod weryfik|kod jednoraz|secret|api.?key|\btoken\b)/;

  function isSensitive(el) {
    const type = (el.getAttribute("type") || "").toLowerCase();
    if (type === "password") return true;
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    if (/password|one-time-code|cc-(number|csc|exp|name|type|given|family)/.test(ac)) return true;
    let label = "";
    try { if (el.labels && el.labels.length) label = el.labels[0].textContent || ""; } catch (_) { label = ""; }
    const hint = normText([el.getAttribute("name"), idOf(el), el.getAttribute("aria-label"), el.getAttribute("placeholder"), el.getAttribute("data-testid"), label].join(" ").replace(/[_-]+/g, " "));
    return SECRET_RE.test(hint);
  }

  function pointerRoot(el) {
    try {
      if (getComputedStyle(el).cursor !== "pointer") return false;
      const p = parentEl(el);
      return !p || getComputedStyle(p).cursor !== "pointer";
    } catch (_) { return false; }
  }

  function roleOf(el) {
    const explicit = el.getAttribute("role");
    if (explicit && explicit.trim()) return explicit.trim().split(/\s+/)[0].toLowerCase();
    const tag = el.localName;
    const type = (el.getAttribute("type") || "").toLowerCase();
    switch (tag) {
      case "a": return el.hasAttribute("href") ? "link" : "clickable";
      case "button": case "summary": return "button";
      case "input":
        if (["submit", "button", "reset", "image", "file"].indexOf(type) >= 0) return "button";
        if (type === "checkbox") return "checkbox";
        if (type === "radio") return "radio";
        if (type === "range") return "slider";
        return "textbox";
      case "select": return "combobox";
      case "textarea": return "textbox";
      case "option": return "option";
      case "h1": case "h2": case "h3": case "h4": case "h5": case "h6": return "heading";
      case "img": return "image";
      case "li": return "listitem";
      case "label": return "label";
      case "td": return "cell";
      case "th": return "columnheader";
      default: break;
    }
    if (CTX_TAGS[tag]) return CTX_TAGS[tag];
    if (el.hasAttribute("onclick") || el.hasAttribute("tabindex") || el.isContentEditable) return "clickable";
    return pointerRoot(el) ? "clickable" : "generic";
  }

  function textOfIds(ids) {
    const out = [];
    String(ids || "").split(/\s+/).forEach((id) => {
      if (!id) return;
      const n = document.getElementById(id);
      if (n) out.push(n.textContent || "");
    });
    return clip(out.join(" "), 100);
  }

  function directText(el) {
    let t = "";
    for (const n of el.childNodes) if (n.nodeType === 3) t += n.nodeValue;
    return t.replace(/\s+/g, " ").trim();
  }

  // nameOf() is asked for the same element several times within one call
  // (prefilter, features, ordinal) — memoized per top-level call.
  let NAMES = new WeakMap();
  function nameOf(el) {
    let v = NAMES.get(el);
    if (v === undefined) { v = computeName(el); NAMES.set(el, v); }
    return v;
  }

  /** The label a person reads on/for the control. Deliberately STABLE: never
   *  the current value of an input/select (that changes with every task). */
  function computeName(el) {
    const tag = el.localName;
    const aria = el.getAttribute("aria-label");
    if (aria && aria.trim()) return clip(aria, 100);
    const lb = el.getAttribute("aria-labelledby");
    if (lb) { const t = textOfIds(lb); if (t) return t; }
    const ph = el.getAttribute("placeholder");
    if (ph && ph.trim()) return clip(ph, 100);
    const title = el.getAttribute("title");
    if (title && title.trim()) return clip(title, 100);
    const alt = el.getAttribute("alt");
    if (alt && alt.trim()) return clip(alt, 100);
    if (tag === "input" || tag === "select" || tag === "textarea") {
      try {
        if (el.labels && el.labels.length) { const t = clip(el.labels[0].textContent, 100); if (t) return t; }
      } catch (_) { /* not labelable */ }
      if (tag === "input") {
        const type = (el.getAttribute("type") || "").toLowerCase();
        if (["submit", "button", "reset"].indexOf(type) >= 0) return clip(el.value || el.getAttribute("value") || "", 100);
      }
      return "";
    }
    if (tag === "img") return "";
    const dt = directText(el);
    if (dt && dt.length >= 2) return clip(dt, 100);
    const t = clip(el.textContent, 100);
    if (t) return t;
    // icon-only control: an inner <img alt> / <svg><title> / [aria-label] names it
    const inner = el.querySelector("[aria-label],img[alt],svg title");
    if (inner) return clip(inner.getAttribute("aria-label") || inner.getAttribute("alt") || inner.textContent, 100);
    return "";
  }

  function containerLabel(el) {
    const aria = el.getAttribute("aria-label");
    if (aria && aria.trim()) return clip(aria, 40);
    const lb = el.getAttribute("aria-labelledby");
    if (lb) { const t = textOfIds(lb); if (t) return clip(t, 40); }
    const tag = el.localName;
    if (tag === "fieldset") { const lg = el.querySelector(":scope > legend"); if (lg) return clip(lg.textContent, 40); }
    if (tag === "details") { const sm = el.querySelector(":scope > summary"); if (sm) return clip(sm.textContent, 40); }
    const role = el.getAttribute("role") || "";
    if (tag === "dialog" || role === "dialog" || role === "alertdialog" || tag === "form" || tag === "section" || role === "region") {
      const h = el.querySelector("h1,h2,h3,h4,[role=heading]");
      if (h) return clip(h.textContent, 40);
    }
    return "";
  }

  /** Nearest meaningful containers, innermost first: ["listbox", "dialog:Where to?", "main"]. */
  function ctxOf(el) {
    const out = [];
    let p = parentOf(el), hops = 0;
    while (p && p !== document.documentElement && hops < 40 && out.length < 4) {
      hops++;
      if (p.nodeType === 1) {
        const r = (p.getAttribute("role") || "").trim().split(/\s+/)[0].toLowerCase();
        let kind = "";
        if (r && CTX_ROLES[r]) kind = r;
        else if (!r && CTX_TAGS[p.localName]) kind = CTX_TAGS[p.localName];
        else if (p.getAttribute("aria-modal") === "true") kind = "dialog";
        if (kind === "region" && !containerLabel(p)) kind = ""; // unlabeled <section> carries no meaning
        if (kind) {
          const label = (kind === "row" || kind === "list") ? "" : containerLabel(p);
          const entry = label ? kind + ":" + normText(label) : kind;
          if (out[out.length - 1] !== entry) out.push(entry);
        }
      }
      p = parentOf(p);
    }
    return out;
  }

  /** Position among same-tag siblings inside a list-like parent (option #2 of the listbox). */
  function sibOf(el) {
    const p = parentEl(el);
    if (!p) return null;
    const same = [];
    for (const ch of kids(p)) if (ch.localName === el.localName) same.push(ch);
    if (same.length < 2) return null;
    return { i: same.indexOf(el), n: same.length };
  }

  function stableClasses(el) {
    const out = [];
    const list = el.classList || [];
    for (let i = 0; i < list.length && out.length < 3; i++) {
      const c = list[i];
      if (c.length >= 3 && c.length <= 40 && !looksGenerated(c) && /^[a-zA-Z][\w-]*$/.test(c)) out.push(c);
    }
    return out;
  }

  function testIdOf(el) {
    for (let i = 0; i < TEST_ATTRS.length; i++) {
      const v = el.getAttribute(TEST_ATTRS[i]);
      if (v && v.length <= 80) return TEST_ATTRS[i] + "=" + v;
    }
    return "";
  }

  function hrefOf(el) {
    if (el.localName !== "a") return "";
    const raw = el.getAttribute("href");
    if (!raw || raw === "#" || /^javascript:/i.test(raw)) return "";
    try {
      const u = new URL(raw, location.href);
      const s = u.origin === location.origin ? u.pathname + u.search : u.href;
      return s.length > 200 ? s.slice(0, 200) : s;
    } catch (_) { return ""; }
  }

  /** Plain feature object — the unit both describe() and locate() work in. */
  function feat(el) {
    const r = el.getBoundingClientRect();
    const tag = el.localName;
    const rawId = idOf(el);
    const id = rawId && !looksGenerated(rawId) ? rawId : "";
    const f = {
      role: roleOf(el), tag, type: (el.getAttribute("type") || "").toLowerCase(),
      name: nameOf(el), text: (tag === "input" || tag === "select" || tag === "textarea") ? "" : clip(el.textContent, 80),
      aria: clip(el.getAttribute("aria-label") || "", 100), ph: clip(el.getAttribute("placeholder") || "", 100),
      title: clip(el.getAttribute("title") || "", 100), na: clip(el.getAttribute("name") || "", 60),
      id, tid: testIdOf(el), href: hrefOf(el), cls: stableClasses(el),
      ctx: ctxOf(el), sib: sibOf(el),
      rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
      doc: { x: Math.round(r.left + window.scrollX), y: Math.round(r.top + window.scrollY) },
      vp: { w: window.innerWidth, h: window.innerHeight },
    };
    if (f.name === f.text) f.text = "";
    return f;
  }

  function lite(el) {
    if (!el || el === document.body || el === document.documentElement) return null;
    return { role: roleOf(el), name: normText(nameOf(el)).slice(0, 80), tag: el.localName };
  }

  function deepActive() {
    let a = document.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    return a;
  }

  function stateOf(el) {
    const tag = el.localName;
    const s = { focused: deepActive() === el };
    const sensitive = isSensitive(el);
    if (tag === "input" || tag === "textarea") {
      const type = (el.getAttribute("type") || "").toLowerCase();
      if (type === "checkbox" || type === "radio") s.checked = !!el.checked;
      else s.value = sensitive ? null : String(el.value == null ? "" : el.value).slice(0, 300);
    } else if (tag === "select") {
      s.value = String(el.value == null ? "" : el.value).slice(0, 200);
      const o = el.options[el.selectedIndex];
      s.selText = o ? clip(o.textContent, 100) : "";
    } else if (el.isContentEditable) {
      s.value = clip(el.textContent, 300);
    }
    const ex = el.getAttribute("aria-expanded"); if (ex != null) s.expanded = ex === "true";
    const ch = el.getAttribute("aria-checked"); if (ch != null && s.checked === undefined) s.checked = ch === "true";
    const se = el.getAttribute("aria-selected"); if (se != null) s.selected = se === "true";
    const pr = el.getAttribute("aria-pressed"); if (pr != null) s.pressed = pr === "true";
    s.disabled = el.disabled === true || el.getAttribute("aria-disabled") === "true";
    s.editable = tag === "input" || tag === "textarea" || !!el.isContentEditable;
    s.sensitive = sensitive;
    return s;
  }

  // ---------------------------------------------------------------- unique selector
  function uniqueSelector(el) {
    const tag = el.localName;
    const tryOne = (sel) => {
      try { const all = document.querySelectorAll(sel); return all.length === 1 && all[0] === el ? sel : ""; }
      catch (_) { return ""; }
    };
    const q = (v) => '"' + String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
    for (let i = 0; i < TEST_ATTRS.length; i++) {
      const v = el.getAttribute(TEST_ATTRS[i]);
      if (v && v.length <= 80) { const s = tryOne("[" + TEST_ATTRS[i] + "=" + q(v) + "]"); if (s) return s; }
    }
    const ownId = idOf(el);
    if (ownId && !looksGenerated(ownId)) { const s = tryOne("#" + CSS.escape(ownId)); if (s) return s; }
    const na = el.getAttribute("name");
    if (na && na.length <= 60 && !looksGenerated(na)) { const s = tryOne(tag + "[name=" + q(na) + "]"); if (s) return s; }
    const aria = el.getAttribute("aria-label");
    if (aria && aria.length <= 80) { const s = tryOne(tag + "[aria-label=" + q(aria) + "]"); if (s) return s; }
    const ph = el.getAttribute("placeholder");
    if (ph && ph.length <= 80) { const s = tryOne(tag + "[placeholder=" + q(ph) + "]"); if (s) return s; }
    return "";
  }

  // ---------------------------------------------------------------- candidates
  function shadowRoots() {
    const roots = [document];
    for (let i = 0; i < roots.length && roots.length < 120; i++) {
      const all = roots[i].querySelectorAll("*");
      for (const el of all) { if (el.shadowRoot) { roots.push(el.shadowRoot); if (roots.length >= 120) break; } }
    }
    return roots;
  }

  function collect(d, wantName) {
    const set = new Set();
    const cssHits = new Set();
    const roots = shadowRoots();
    const want = normText(wantName);
    const toks = nameTokens(want).sort((a, b) => b.length - a.length);
    for (const root of roots) {
      for (const el of root.querySelectorAll(STD)) set.add(el);
      if (d.css) { try { const hit = root.querySelector(d.css); if (hit) { set.add(hit); cssHits.add(hit); } } catch (_) { /* bad selector */ } }
      if (d.id) { try { const hit = root.getElementById ? root.getElementById(d.id) : root.querySelector("#" + CSS.escape(d.id)); if (hit) set.add(hit); } catch (_) { /* ignore */ } }
    }
    // Framework "div buttons" carry no interactive attribute at all — the only
    // cheap way to find them is by the text a person would read on them.
    const generic = !STD_TAGS[d.tag] || d.role === "clickable" || d.role === "generic";
    if (generic && toks.length) {
      const needle = toks[0];
      for (const root of roots) {
        const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let n, seen = 0;
        while ((n = tw.nextNode()) && seen < 6000) {
          seen++;
          const t = n.nodeValue;
          if (!t || t.length < needle.length) continue;
          const tl = t.toLowerCase();
          if (tl.indexOf(needle) < 0 && !(/[^\x00-\x7f]/.test(t) && normText(t).indexOf(needle) >= 0)) continue;
          let p = parentEl(n), up = 0;
          while (p && up < 4 && p !== document.body) { set.add(p); p = parentEl(p); up++; }
        }
      }
    } else if (generic) {
      // Nameless generic control: same tag+class, plus whatever sits at the remembered spot.
      if (d.cls && d.cls.length) {
        for (const root of roots) {
          try {
            let k = 0;
            for (const el of root.querySelectorAll((d.tag || "*") + "." + CSS.escape(d.cls[0]))) { set.add(el); if (++k > 200) break; }
          } catch (_) { /* ignore */ }
        }
      }
      if (d.rect) {
        try {
          for (const el of document.elementsFromPoint(d.rect.x + d.rect.w / 2, d.rect.y + d.rect.h / 2).slice(0, 6)) set.add(el);
        } catch (_) { /* ignore */ }
      }
    }
    // Prefilter before the per-candidate feature extraction. It uses the SAME
    // label function the scoring uses (nameOf), so an element can never be
    // dropped here and yet be the best match there. Three tiers, so a page with
    // thousands of controls can't push the real target out of the cap:
    //   ident   — carries the recorded id / test id / name attr / css / href
    //   exact   — reads exactly the wanted label
    //   partial — shares a word with it (or contains it / is contained in it)
    const ident = [], exact = [], partial = [];
    const tidSplit = d.tid ? d.tid.indexOf("=") : -1;
    for (const el of set) { try {
      const tag = el.localName;
      if (cssHits.has(el) || (d.id && idOf(el) === d.id) || (d.na && el.getAttribute("name") === d.na)
        || (tidSplit > 0 && el.getAttribute(d.tid.slice(0, tidSplit)) === d.tid.slice(tidSplit + 1))
        || (d.href && tag === "a" && hrefOf(el) === d.href)) { ident.push(el); continue; }
      if (!want) {
        // nameless target (icon-only control): only controls of the same kind are plausible
        if (tag === d.tag && !normText(nameOf(el))) partial.push(el);
        continue;
      }
      const nm = normText(nameOf(el));
      if (nm === want) { exact.push(el); continue; }
      if (!nm) continue;
      let keep = false;
      if (toks.length) { for (let i = 0; i < toks.length; i++) if (nm.indexOf(toks[i]) >= 0) { keep = true; break; } }
      else keep = nm.indexOf(want) >= 0;                                  // labels without words: "×", "+", "c:"
      if (!keep && nm.length >= 3 && want.indexOf(nm) >= 0) keep = true;   // the label got shortened
      if (keep) partial.push(el);
    } catch (_) { /* an element that can't be read can't be the target */ } }
    return { list: ident.concat(exact.slice(0, 300), partial.slice(0, Math.max(0, 500 - exact.length))), cssHits, all: set };
  }

  function docOrder(a, b) {
    if (a === b) return 0;
    const pos = a.compareDocumentPosition(b);
    if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
    if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
    return 0;
  }

  // ---------------------------------------------------------------- describe
  function describe(ref, o) {
    NAMES = new WeakMap();
    const el = resolve(ref);
    if (!el) return { ok: false, error: "not-found" };
    if (o && o.scroll) { try { el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); } catch (_) { /* ignore */ } }
    const d = feat(el);
    d.css = uniqueSelector(el);
    // ordinal among controls a person could not tell apart by role+label
    const want = normText(d.name);
    let peers = [];
    try { peers = collect(d, d.name).list.filter((c) => { try { return rendered(c) && roleOf(c) === d.role && normText(nameOf(c)) === want; } catch (_) { return false; } }).sort(docOrder); }
    catch (_) { peers = [el]; }
    const idx = peers.indexOf(el);
    d.ord = { i: idx < 0 ? 0 : idx, n: Math.max(1, peers.length) };
    const st = stateOf(el);
    d.editable = st.editable; d.sensitive = st.sensitive;
    return { ok: true, d, state: st, url: location.href, title: document.title };
  }

  // ---------------------------------------------------------------- locate
  function locate(d, o) {
    NAMES = new WeakMap();
    const dyn = !!(o && o.dynamic);
    const wantName = o && o.wantName != null ? o.wantName : d.name;
    const want = normText(wantName);
    const got = collect(d, wantName);
    const scored = [];
    const peerCount = {};
    const vis = [];
    for (const el of got.list) { try { if (rendered(el)) vis.push(el); } catch (_) { /* skip */ } }
    vis.sort(docOrder);
    for (const el of vis) {
      try {
        const c = feat(el);
        c.cssHit = got.cssHits.has(el);
        const k = c.role + "|" + normText(c.name);
        c.ord = { i: peerCount[k] || 0 };
        peerCount[k] = (peerCount[k] || 0) + 1;
        const r = scoreCandidate(d, c, { dynamic: dyn, wantName, must: o && o.must });
        scored.push({ el, c, score: r.score, strong: r.strong, nameOk: r.nameOk, identOk: r.identOk, why: r.why });
      } catch (_) { /* an element whose features can't be read is not a candidate */ }
    }
    const pick = pickBest(scored, !!want, MIN_SCORE, MIN_MARGIN, dyn);
    const brief = (s) => (s ? { role: s.c.role, name: clip(s.c.name, 60), score: s.score, why: s.why.join(" ") } : null);
    if (!pick.ok) {
      let best = pick.best;
      if (o && o.hint) {
        // "What IS the closest thing on screen?" — asked once, after the search
        // has given up, purely for the failure report. The candidates above
        // were preselected by label, so a field that was RENAMED is not among
        // them; it usually still sits in the same form at the same spot. Look
        // at every rendered control of the same kind and keep the best by the
        // same score (the label penalty is the same for all of them, so
        // context, order and position decide).
        const seen = new Set();
        for (let i = 0; i < scored.length; i++) seen.add(scored[i].el);
        let n = 0;
        for (const el of got.all) {
          if (n >= 400) break;
          try {
            if (seen.has(el) || el.localName !== d.tag || !rendered(el)) continue;
            n++;
            const c = feat(el);
            c.cssHit = false;
            c.ord = { i: -1 };
            const r = scoreCandidate(d, c, { dynamic: dyn, wantName, must: o.must });
            if (!best || r.score > best.score) best = { el, c, score: r.score, why: r.why };
          } catch (_) { /* skip */ }
        }
      }
      return { ok: false, reason: pick.reason, count: scored.length, best: brief(best), second: brief(pick.second), url: location.href };
    }
    const b = pick.best;
    return {
      ok: true, ref: refFor(b.el), score: b.score, margin: pick.margin, ambiguous: !!pick.ambiguous, needVisual: !!pick.needVisual,
      nameOk: b.nameOk, identOk: b.identOk, why: b.why.join(" "), count: scored.length,
      rect: b.c.rect, vp: b.c.vp, name: clip(b.c.name, 80), role: b.c.role,
      fresh: { id: b.c.id, tid: b.c.tid, na: b.c.na, doc: b.c.doc, rect: b.c.rect, vp: b.c.vp, ctx: b.c.ctx, cls: b.c.cls, href: b.c.href },
      second: brief(pick.second), url: location.href,
    };
  }

  // ---------------------------------------------------------------- probe (can a person see & click it?)
  function topAt(x, y) {
    let t = null;
    try { t = document.elementFromPoint(x, y); } catch (_) { t = null; }
    let guard = 0;
    while (t && t.shadowRoot && guard++ < 10) {
      let inner = null;
      try { inner = t.shadowRoot.elementFromPoint(x, y); } catch (_) { inner = null; }
      if (!inner || inner === t) break;
      t = inner;
    }
    return t;
  }

  function composedContains(a, b) {
    let n = b;
    while (n) { if (n === a) return true; n = parentOf(n); }
    return false;
  }

  /** What is the thing covering the target? A dialog-like ancestor if there is
   *  one, else the NEAREST positioned ancestor — never the outermost one: an
   *  app shell that happens to be position:absolute is not "an overlay". */
  function overlayRoot(top) {
    let n = top, nearest = null, hops = 0;
    while (n && n !== document.body && n !== document.documentElement && hops++ < 25) {
      const role = n.getAttribute ? n.getAttribute("role") : null;
      if (n.localName === "dialog" || role === "dialog" || role === "alertdialog" || (n.getAttribute && n.getAttribute("aria-modal") === "true")) return { el: n, dialog: true };
      if (!nearest) {
        let cs = null;
        try { cs = getComputedStyle(n); } catch (_) { cs = null; }
        if (cs && (cs.position === "fixed" || cs.position === "absolute" || cs.position === "sticky")) nearest = n;
      }
      n = parentOf(n);
    }
    return { el: nearest || top, dialog: false };
  }

  // A dialog that asks to CONFIRM something consequential is a decision, not an
  // obstacle: it is never dismissed or answered automatically.
  const DECISION_RE = /(delete|remove|discard|erase|\bpay|charge|purchase|\border\b|subscri|are you sure|confirm|cannot be undone|usun|skasuj|zaplac|platnosc|obciaz|zamow|potwierdz|czy na pewno|nie mozna cofnac|radera|ta bort|betala|bekrafta|ar du saker)/;
  const CONSENT_RE = /(cookie|consent|gdpr|privacy|prywatnos|ciasteczk|zgod[ay]|integritet|kakor|datenschutz)/;

  function blockerInfo(top) {
    if (!top) return { tag: "", label: "nothing at that point" };
    const found = overlayRoot(top);
    const root = found.el;
    const r = root.getBoundingClientRect();
    let cs = null;
    try { cs = getComputedStyle(root); } catch (_) { cs = null; }
    const cover = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0)) / Math.max(1, innerWidth * innerHeight);
    const text = normText(clip(root.textContent, 600));
    return {
      ref: refFor(root), tag: root.localName, id: idOf(root), role: (root.getAttribute("role") || ""),
      label: containerLabel(root) || clip(root.textContent, 60), position: cs ? cs.position : "", z: cs ? (parseInt(cs.zIndex, 10) || 0) : 0,
      cover: Math.round(cover * 100) / 100,
      dialog: found.dialog,
      hasCred: !!root.querySelector("input[type=password],input[type=email]"),
      decision: DECISION_RE.test(text),
      consent: CONSENT_RE.test(text),
    };
  }

  function probe(ref, o) {
    NAMES = new WeakMap();
    const el = resolve(ref);
    if (!el) return { ok: false, error: "gone" };
    let r = el.getBoundingClientRect();
    const fully = (q) => q.top >= 0 && q.left >= 0 && q.bottom <= innerHeight && q.right <= innerWidth;
    let scrolled = false;
    if (o && o.scroll && !fully(r)) {
      try { el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); scrolled = true; } catch (_) { /* ignore */ }
      r = el.getBoundingClientRect();
    }
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const inView = cx >= 0 && cy >= 0 && cx <= innerWidth && cy <= innerHeight;
    const top = inView ? topAt(cx, cy) : null;
    let hit = false;
    if (top) {
      if (top === el || composedContains(el, top)) hit = true;
      else {
        // a <label> (or styled proxy inside it) covering its own control still clicks through to it
        const lab = top.closest ? top.closest("label") : null;
        if (lab && (lab.control === el || lab.contains(el))) hit = true;
        // the control itself is click-through; the click lands on its ancestor
        else if (composedContains(top, el)) { try { hit = getComputedStyle(el).pointerEvents === "none"; } catch (_) { hit = false; } }
      }
    }
    const st = stateOf(el);
    return {
      ok: true, rendered: rendered(el), inView, hit, scrolled,
      blocker: hit || !inView ? null : blockerInfo(top),
      rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
      vp: { w: innerWidth, h: innerHeight }, scroll: { x: Math.round(scrollX), y: Math.round(scrollY) },
      state: st, url: location.href,
    };
  }

  // ---------------------------------------------------------------- inventory (what controls are on screen)
  function inventory(limit) {
    NAMES = new WeakMap();
    const cap = limit || 700;
    const keys = [];
    const seen = {};
    let total = 0, truncated = false;
    const roots = shadowRoots();
    outer:
    for (const root of roots) {
      for (const el of root.querySelectorAll(STD)) {
        let role, name;
        try {
          if (!rendered(el)) continue;
          role = roleOf(el);
          name = normText(nameOf(el)).slice(0, 80);
        } catch (_) { continue; }
        total++;
        if (total > cap * 3) { truncated = true; break outer; }
        if (!name && role !== "textbox" && role !== "combobox") continue; // unlabeled noise can't serve as evidence
        const k = role + "|" + name;
        if (seen[k]) { seen[k]++; continue; }
        seen[k] = 1;
        if (keys.length >= cap) { truncated = true; break outer; }
        const ctx = ctxOf(el);
        keys.push([role, name, ctx.length ? ctx[0] : ""]);
      }
    }
    let dialogs = 0;
    for (const dlg of document.querySelectorAll("dialog[open],[role=dialog],[role=alertdialog],[aria-modal='true']")) if (rendered(dlg)) dialogs++;
    return {
      ok: true, url: location.href, title: document.title, keys, truncated, dialogs,
      focus: lite(deepActive()), scrollY: Math.round(scrollY), docH: document.documentElement.scrollHeight,
      vp: { w: innerWidth, h: innerHeight }, ready: document.readyState,
    };
  }

  // ---------------------------------------------------------------- postconditions
  /** conds: [{k:"appears"|"gone", role, name, mode:"eq"|"has"} | {k:"text", has}] — evaluated in ONE pass. */
  function evalConds(conds, tref) {
    NAMES = new WeakMap();
    const res = new Array(conds.length).fill(null);
    const need = [];
    for (let i = 0; i < conds.length; i++) {
      const c = conds[i];
      if (c.k === "appears" || c.k === "gone") need.push({ i, role: c.role || "", name: normText(c.name), mode: c.mode || "eq", found: false });
      else if (c.k === "text") {
        const body = normText((document.body && document.body.innerText) || "");
        res[i] = body.indexOf(normText(c.has)) >= 0;
      }
    }
    if (need.length) {
      const roots = shadowRoots();
      let open = need.length;
      outer:
      for (const root of roots) {
        for (const el of root.querySelectorAll(STD)) {
          let role = null, name = null;
          for (const n of need) {
            if (n.found) continue;
            if (role === null) {
              try { if (!rendered(el)) break; role = roleOf(el); name = normText(nameOf(el)); }
              catch (_) { break; }
            }
            if (n.role && n.role !== role) continue;
            const ok = n.mode === "has" ? (n.name ? name.indexOf(n.name) >= 0 : true) : name === n.name;
            if (ok) { n.found = true; open--; }
          }
          if (!open) break outer;
        }
      }
      for (const n of need) res[n.i] = conds[n.i].k === "appears" ? n.found : !n.found;
    }
    const el = tref ? resolve(tref) : null;
    return {
      ok: true, res, url: location.href, title: document.title,
      target: el ? Object.assign({ present: true, rendered: rendered(el) }, stateOf(el)) : { present: false },
      focus: lite(deepActive()), ready: document.readyState,
    };
  }

  // ---------------------------------------------------------------- generic "get this out of my way"
  // Only controls that DECLINE or CLOSE. Never an affirmative one ("OK",
  // "Continue", "Accept", "I agree"): on an unknown dialog those can confirm a
  // deletion or a charge. (Cookie/consent banners have their own, narrower
  // handling in lib/skills-client.js.)
  const DISMISS_TEXT_RE = /^(×|✕|✖|x|close|zamknij|dismiss|no,? thanks?|nie,? dziekuje|not now|nie teraz|maybe later|later|pozniej|skip|pomin|nej tack|inte nu|stang|schliessen|nein danke|fermer|cerrar)$/;
  const DISMISS_ARIA_RE = /(^|\b)(close|zamknij|dismiss|stang|schliessen|fermer|cerrar)(\b|$)/;

  /** A close/decline control INSIDE the overlay that covers the target. Returns
   *  {ok:false} when the overlay asks for credentials or for a decision. */
  function findCloser(blockerRef) {
    NAMES = new WeakMap();
    const root = blockerRef ? resolve(blockerRef) : null;
    if (!root) return { ok: false, why: "no-overlay" };
    if (root.querySelector("input[type=password],input[type=email]")) return { ok: false, why: "credentials" };
    if (DECISION_RE.test(normText(clip(root.textContent, 600)))) return { ok: false, why: "decision" };
    let best = null, bestRank = 99;
    for (const el of root.querySelectorAll("button,[role=button],a,[aria-label],[data-dismiss],[data-bs-dismiss],summary")) {
      try {
        if (!rendered(el)) continue;
        const label = normText(clip(el.getAttribute("aria-label") || el.textContent || "", 40));
        const aria = normText(el.getAttribute("aria-label") || "");
        let rank = 99;
        if (aria && DISMISS_ARIA_RE.test(aria)) rank = 1;
        else if (DISMISS_TEXT_RE.test(label)) rank = 2;
        else if (el.hasAttribute("data-dismiss") || el.hasAttribute("data-bs-dismiss")) rank = 3;
        if (rank < bestRank) { best = el; bestRank = rank; }
      } catch (_) { /* skip */ }
    }
    if (!best) return { ok: false, why: "no-close-control" };
    const r = best.getBoundingClientRect();
    return { ok: true, ref: refFor(best), label: clip(nameOf(best), 40), rank: bestRank, rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } };
  }

  /** Give keyboard focus to an element WITHOUT clicking it. */
  function focusRef(ref) {
    const el = resolve(ref);
    if (!el) return { ok: false, error: "gone" };
    try { el.focus({ preventScroll: true }); } catch (_) { /* not focusable */ }
    return { ok: deepActive() === el };
  }

  function pageState() {
    NAMES = new WeakMap();
    return {
      ok: true, url: location.href, title: document.title, ready: document.readyState,
      vp: { w: innerWidth, h: innerHeight }, scroll: { x: Math.round(scrollX), y: Math.round(scrollY) },
      dpr: window.devicePixelRatio || 1, focus: lite(deepActive()),
    };
  }

  /** Hide/show this extension's own page overlays (cursor sprite, glow border)
   *  around a visual capture so they never count as "the page changed". */
  function overlays(show) {
    const id = "ocx-learn-hide";
    const cur = document.getElementById(id);
    if (show) { if (cur) cur.remove(); return true; }
    if (!cur) {
      const st = document.createElement("style");
      st.id = id;
      st.textContent = "[id^='ocx-']:not(#ocx-learn-hide){visibility:hidden !important}";
      (document.head || document.documentElement).appendChild(st);
    }
    return true;
  }

  window.__ocxLearn = { v: V, describe, locate, probe, inventory, evalConds, findCloser, focusRef, pageState, overlays, resolve, refFor, feat, nameOf, roleOf };
  return true;
}
/* eslint-enable no-undef */

let _pageLibSource = null;

/** The self-installing expression evaluated in the page (cached string). */
export function pageLibSource() {
  if (!_pageLibSource) {
    _pageLibSource = `(() => {
${normText.toString()}
${nameTokens.toString()}
${looksGenerated.toString()}
${scoreCandidate.toString()}
${pickBest.toString()}
${installPageLib.toString()}
return installPageLib(${PAGELIB_VERSION}, ${LOCATE_MIN_SCORE}, ${LOCATE_MIN_MARGIN});
})()`;
  }
  return _pageLibSource;
}

const NEED_LIB = "\u0000ocx-need-lib";

/**
 * Call window.__ocxLearn[fn](...args) in the tab's main world. Installs the
 * library first when the document doesn't have it yet (fresh navigation) —
 * one extra evaluate, once per document. Never throws: failures come back as
 * { ok:false, error } so callers can treat "can't look" uniformly.
 */
export async function callPage(cdp, tabId, fn, ...args) {
  const call = `(() => {
    const L = window.__ocxLearn;
    if (!L || L.v !== ${PAGELIB_VERSION}) return ${JSON.stringify(NEED_LIB)};
    return L.${fn}(${args.map((a) => JSON.stringify(a === undefined ? null : a)).join(", ")});
  })()`;
  try {
    let res = await cdp.send(tabId, "Runtime.evaluate", { expression: call, returnByValue: true });
    if (res?.result?.value === NEED_LIB) {
      await cdp.send(tabId, "Runtime.evaluate", { expression: pageLibSource(), returnByValue: true });
      res = await cdp.send(tabId, "Runtime.evaluate", { expression: call, returnByValue: true });
    }
    if (res?.exceptionDetails) {
      return { ok: false, error: "page-eval: " + String(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "exception").slice(0, 200) };
    }
    const v = res?.result?.value;
    if (v === NEED_LIB) return { ok: false, error: "page-lib-unavailable" };
    return v ?? { ok: false, error: "no-result" };
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 200) };
  }
}

export { CLICK_FAMILY };
