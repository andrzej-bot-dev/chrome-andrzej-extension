// LEARN — skill runner: replay a learned skill WITHOUT the model, the way a
// careful person would redo something they already know how to do.
//
// Every element step goes through the same five beats:
//
//   LOOK     find the control again by scoring what is on the page against
//            the remembered descriptor (role, label, context, identity, place)
//            — polling while the page is still rendering, until it sits still.
//   CHECK    can a person actually act on it right now? rendered, scrolled
//            into view, NOT covered (hit-test at its centre), enabled — and
//            does it still LOOK like the control that was learned (crop
//            signature vs. the remembered one)? An overlay on top of it may
//            be closed — only through a close/decline control, never by
//            answering a dialog that asks for a decision or for credentials.
//   ACT      a real input event through the same code path the model's own
//            actions use (lib/tools.js -> lib/cdp.js), in express mode: no
//            pacing pauses, no blind network-idle waits.
//   WATCH    look at the screen until it has reacted and stopped changing
//            (screenshot grids) instead of sleeping a fixed time.
//   CONFIRM  the learned postcondition holds — judged as a CHANGE: evidence
//            only counts when it was not already true before the action, and
//            a URL condition that already held must be accompanied by the URL
//            actually moving. A field must show the value; if nothing can be
//            verified semantically, the screen must at least have reacted the
//            way it did when recorded.
//
// What it never does: repeat a click (a second click could double-submit —
// only plain typing into a cleared field is retried once), act on a control
// that is already in the wanted state (a checked box is not clicked again),
// click a control whose live label reads pay / buy / delete / send, navigate
// off the skill's site, or keep going after stop was requested.
//
// Any beat that fails stops the skill with a precise, human-readable reason
// and the evidence that was on screen; the caller hands the rest of the task
// back to the model together with that report. A confirmed step refreshes
// the stored descriptor with what was seen this time, so skills follow a
// site's small changes on their own.

import { callPage } from "./pagelib.js";
import { captureGrid, captureTargetSig, diffGrids, classifyChange, maskAround, sigDistance, sigVerdict, CHANGE_NONE_MAX } from "./visual.js";
import { renderTemplate, normText, cleanLine, hasTemplate, templateParams, isUnsafeLabel } from "./text.js";
import { urlPatternMatches } from "../url-match.js";
import { etld1, hostnameOf } from "../domain.js";
import { maybeDismissCookieBanner } from "../skills-client.js";

const POLL_MS = 80;
const LOOK_MS = 6000;
const LOOK_AFTER_NAV_MS = 10000;
const LOOK_OPTIONAL_MS = 900;
const CONFIRM_MS = 4000;
const CONFIRM_NAV_MS = 9000;
const ENABLE_WAIT_MS = 2500;
const MAX_CLEARS = 2;
/** A learned evidence condition is only booked as "did not re-occur" when the
 *  step was watched at least this long — an early exit proves nothing. */
const MISS_AFTER_MS = 500;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const near = (a, b) => !!a && !!b && Math.abs(a.x - b.x) <= 3 && Math.abs(a.y - b.y) <= 3 && Math.abs(a.w - b.w) <= 3 && Math.abs(a.h - b.h) <= 3;
const isHttp = (u) => /^https?:\/\//i.test(String(u || ""));
const pathOf = (u) => { try { return new URL(u).pathname; } catch { return ""; } };
const siteOf = (u) => (isHttp(u) ? etld1(hostnameOf(u)) : "");

/** Render a step's postconditions for this run's arguments. Conditions whose
 *  parameter is missing, or that proved unreliable (kept failing on steps
 *  that otherwise worked), are left out. */
export function renderConds(expect, args) {
  const out = [];
  (expect || []).forEach((c, i) => {
    if ((c.miss || 0) >= 2 && !(c.hit > 0)) return;
    const r = { ...c, _i: i };
    for (const k of ["name", "eq", "has", "path"]) {
      if (typeof r[k] === "string" && hasTemplate(r[k])) {
        const t = renderTemplate(r[k], args);
        if (t.missing.length) return;
        r[k] = t.text;
      }
    }
    out.push(r);
  });
  return out;
}

const PAGE_COND = new Set(["appears", "gone", "text"]);
const pageCondsOf = (conds) => conds.filter((c) => PAGE_COND.has(c.k)).map((c) => (c.k === "text" ? { k: "text", has: c.has } : { k: c.k, role: c.role, name: c.name, mode: c.mode }));

function urlHolds(c, url) {
  const path = pathOf(url);
  return c.root ? (path === "/" || path === "") : urlPatternMatches(c.path, path);
}

/**
 * Judge rendered postconditions against a page reading taken AFTER the action,
 * relative to a reading taken BEFORE it.
 *   ev        result of the page's evalConds() after the action
 *   ctx.pre   the same reading before the action (null: nothing to compare with,
 *             e.g. the step started on a blank page)
 *   ctx.urlBefore  URL before the action
 *
 * "Must" conditions (URL, field value, selected option) each have to hold — and
 * a URL condition that ALREADY held before the action additionally needs the
 * URL to have changed (submitting a search from a results page keeps the path).
 *
 * "Evidence" conditions (controls appeared / vanished, the target flipped
 * state or went away) prove the action took effect only when they are a
 * CHANGE: one that was already true beforehand is ignored, and something that
 * was there before and is gone now although it was expected to show up means
 * the action undid it. At least one evidence hit is required unless a must
 * condition was met.
 *
 * Returns { ok, reason, strong, hasEvidence, hits:[true|false|null per cond] }
 * (null = not determinable or not a change — counted neither way).
 */
export function judge(ev, conds, ctx = {}) {
  if (!ev || ev.ok === false) return { ok: false, reason: "page not readable yet", hits: [] };
  if (ev.ready === "loading") return { ok: false, reason: "page still loading", hits: [] };
  const pre = ctx.pre && ctx.pre.ok !== false ? ctx.pre : null;
  let mustFail = "", mustHit = false, evTotal = 0, evHit = 0, undone = "", pi = 0;
  const hits = [];
  const t = ev.target || {};
  const pt = (pre && pre.target) || {};
  const evidence = (before, after, label, positive) => {
    if (after !== true && after !== false) return null;       // can't tell
    if (before === true && after === true) return null;       // was already so — proves nothing
    if (positive && before === true && after === false && !undone) undone = label;
    evTotal++;
    if (after) evHit++;
    return after;
  };
  for (const c of conds) {
    let v = null;
    switch (c.k) {
      case "url": {
        v = urlHolds(c, ev.url);
        if (v && ctx.urlBefore && urlHolds(c, ctx.urlBefore) && ev.url === ctx.urlBefore) {
          v = false;
          if (!mustFail) mustFail = "the page did not change (same URL as before the action)";
        } else if (!v && !mustFail) mustFail = `URL is ${cleanLine(pathOf(ev.url), 60) || "?"}, expected ${c.root ? "/" : c.path}`;
        if (v) mustHit = true;
        break;
      }
      case "urlChanged":
        v = !!ev.url && ev.url !== ctx.urlBefore;
        if (v) mustHit = true; else if (!mustFail) mustFail = "URL did not change";
        break;
      case "value": {
        if (!t.present || t.value == null) break; // field re-rendered / gone — can't tell either way
        const have = normText(t.value);
        v = c.eq !== undefined ? have === normText(c.eq) : have.includes(normText(c.has));
        if (v) mustHit = true; else if (!mustFail) mustFail = `field shows ${JSON.stringify(cleanLine(t.value, 40))}, expected ${JSON.stringify(cleanLine(c.eq ?? c.has, 40))}`;
        break;
      }
      case "selected": {
        if (!t.present || t.selText == null) break;
        v = normText(t.selText) === normText(c.has) || normText(t.selText).includes(normText(c.has));
        if (v) mustHit = true; else if (!mustFail) mustFail = `selected option is ${JSON.stringify(cleanLine(t.selText, 40))}, expected ${JSON.stringify(cleanLine(c.has, 40))}`;
        break;
      }
      case "state": {
        const after = t.present && t[c.attr] !== undefined ? t[c.attr] === c.val : null;
        const before = pt[c.attr] !== undefined ? pt[c.attr] === c.val : null;
        v = evidence(before, after, `${c.attr}=${c.val}`, true);
        break;
      }
      case "targetGone":
        v = evidence(null, !t.present || t.rendered === false, "target gone", false);
        break;
      case "appears": case "gone": case "text": {
        const after = Array.isArray(ev.res) ? ev.res[pi] : null;
        const before = pre && Array.isArray(pre.res) ? pre.res[pi] : null;
        pi++;
        v = evidence(before, after, `${c.role || "text"} ${JSON.stringify(cleanLine(c.name ?? c.has, 40))}`, c.k !== "gone");
        break;
      }
      default: break;
    }
    hits.push(v);
  }
  if (mustFail) return { ok: false, reason: mustFail, hits };
  if (undone && evHit === 0 && !mustHit) return { ok: false, reason: `the action removed what it was expected to bring up (${undone})`, hits };
  if (evTotal > 0 && evHit === 0 && !mustHit) return { ok: false, reason: "none of the expected changes is visible", hits };
  return { ok: true, strong: mustHit, hasEvidence: mustHit || evHit > 0, hits };
}

function describeTarget(step, wantName, must) {
  const t = step.target || {};
  return `${t.role || t.tag || "element"} ${JSON.stringify(cleanLine(must || (wantName ?? t.name), 50))}`;
}

function stepLabel(step, args) {
  const t = step.target;
  const name = t ? (t.dynamic ? templateParams(t.nameTpl).map((n) => String(args[n] ?? "")).join(" ").trim() || renderTemplate(t.nameTpl, args).text : t.name) : "";
  switch (step.tool) {
    case "navigate": return `navigate ${cleanLine(renderTemplate(step.url, args).text, 80)}`;
    case "fill": return `type ${JSON.stringify(cleanLine(renderTemplate(step.value, args).text, 40))} into ${describeTarget(step, name)}`;
    case "select_option": return `select ${JSON.stringify(cleanLine(renderTemplate(step.label, args).text, 40))} in ${describeTarget(step, name)}`;
    case "press": return `press ${step.key}`;
    case "scroll": return `scroll ${step.to || (step.dy ? step.dy + "px" : "down")}`;
    case "back": return "go back";
    case "forward": return "go forward";
    default: return `${step.tool} ${describeTarget(step, name)}`;
  }
}

export class SkillRunner {
  /**
   * @param {object} deps
   *  tools      BrowserTools (the session's tab group)
   *  store      SkillStore
   *  recorder   optional TraceRecorder — replayed steps are logged into the task trace
   *  onEvent    optional (event) => void: skill-start / step / skill-end (UI, daemon log)
   *  isStopped  optional () => bool — user pressed stop
   *  tracer     optional lib/trace.js Tracer
   */
  constructor({ tools, store, recorder = null, onEvent = null, isStopped = null, tracer = null }) {
    this.tools = tools;
    this.store = store;
    this.recorder = recorder;
    this.onEvent = onEvent || (() => {});
    this.isStopped = isStopped || (() => false);
    this.tracer = tracer;
  }

  emit(ev) { try { this.onEvent(ev); } catch { /* UI hook must never break a run */ } }

  // ---------------------------------------------------------------- chain

  /**
   * Run skills in order; stop at the first one that fails (a skill made only
   * of optional steps — banner dismissal — never stops the chain).
   *   domain   the store key the skills live under
   *   opts.site          the web site they act on (default: domain)
   *   opts.firstLookMs   LOOK budget of the very first step
   *   opts.lenientFirst  the chain was chosen by the model mid-task: if its
   *                      very first target isn't on screen, that is the wrong
   *                      moment to call it — not a defect of the skill
   * Returns { ok, results, failed, notRun, ms, steps }.
   */
  async runChain(domain, chain, skillsByName, { firstLookMs, site, lenientFirst = false } = {}) {
    const t0 = Date.now();
    const results = [];
    let failed = null, ran = 0;
    for (let i = 0; i < chain.length; i++) {
      if (this.isStopped()) { failed = { ok: false, skill: chain[i].skill, args: chain[i].args || {}, reason: "stopped", blame: false, steps: [], done: 0, total: 0 }; results.push(failed); ran = i + 1; break; }
      const entry = chain[i];
      const skill = skillsByName.get(entry.skill);
      if (!skill) { failed = { ok: false, skill: entry.skill, args: entry.args || {}, reason: "unknown skill", blame: false, steps: [], done: 0, total: 0 }; results.push(failed); ran = i + 1; break; }
      const r = await this.runSkill(domain, skill, entry.args || {}, { firstLookMs: i === 0 ? firstLookMs : undefined, site, lenientFirst: lenientFirst && i === 0 });
      results.push(r);
      ran = i + 1;
      if (!r.ok && (r.reason === "stopped" || !skill.steps.every((s) => s.optional))) { failed = r; break; }
    }
    return {
      ok: !failed, results, failed, notRun: chain.slice(ran), ms: Date.now() - t0,
      steps: results.reduce((n, r) => n + (r.done || 0), 0),
    };
  }

  // ---------------------------------------------------------------- one skill

  async runSkill(domain, skill, args, { firstLookMs, site, lenientFirst = false } = {}) {
    const t0 = Date.now();
    const where = site || domain;
    const res = { ok: false, skill: skill.name, id: skill.id, args, steps: [], done: 0, total: skill.steps.length, failedAt: null, reason: "", detail: "", blame: true, ms: 0 };
    const span = this.tracer?.start("skill.run", "playbook", { skill: skill.name, steps: skill.steps.length });
    this.emit({ type: "skill-start", skill: skill.name, args, total: skill.steps.length });
    const patches = [];
    try {
      for (const p of skill.params || []) {
        if (args[p.name] == null || String(args[p.name]).trim() === "") { res.reason = `missing argument "${p.name}"`; res.blame = false; throw null; }
      }
      const tab0 = await this.tools.getTargetTab();
      if (!tab0) { res.reason = "no tab"; res.blame = false; throw null; }
      if (skill.steps[0].tool !== "navigate") {
        const here = siteOf(tab0.url);
        if (here !== where) { res.reason = `not on ${where} (tab is on ${here || "a blank page"}) — run the skill that opens the site first`; res.blame = false; throw null; }
      }
      let afterNav = false;
      for (let idx = 0; idx < skill.steps.length; idx++) {
        if (this.isStopped()) { res.reason = "stopped"; res.blame = false; res.failedAt = idx; throw null; }
        const step = skill.steps[idx];
        const sT0 = Date.now();
        let r;
        try {
          r = await this.runStep(step, args, { idx, afterNav, lookMs: idx === 0 ? firstLookMs : undefined, tabId: tab0.id, site: where, lenient: lenientFirst && idx === 0 });
        } catch (e) {
          r = { status: "failed", reason: `runner error: ${cleanLine(e?.message || e, 120)}`, blame: false };
        }
        r.ms = Date.now() - sT0;
        r.idx = idx; r.tool = step.tool; r.label = stepLabel(step, args);
        res.steps.push({ idx, tool: step.tool, label: r.label, status: r.status, ms: r.ms, reason: r.reason || "", look: r.look || "", visual: r.visual || "" });
        this.tracer?.span("skill.step", "playbook", sT0, r.ms, { skill: skill.name, idx, tool: step.tool, status: r.status, reason: r.reason || null, look: r.look || null, visual: r.visual || null, phases: r.phases || null }, span?.sid);
        this.recorder?.addReplayed({
          tool: step.tool, args: r.args || {}, intent: step.intent || r.label, ok: r.status !== "failed", error: r.reason, ms: r.ms,
          url0: r.url0, url1: r.url1, status: r.status,
          skill: { id: skill.id, name: skill.name, idx, n: skill.steps.length, args }, def: step,
        });
        this.emit({ type: "step", skill: skill.name, idx, total: skill.steps.length, tool: step.tool, label: r.label, status: r.status, ms: r.ms, reason: r.reason || "", look: r.look || "", visual: r.visual || "", phases: r.phases || null, x: r.x, y: r.y, vw: r.vw, vh: r.vh });
        if (r.status === "failed") {
          res.failedAt = idx; res.reason = r.reason || "failed"; res.detail = r.detail || ""; res.blame = r.blame !== false;
          throw null;
        }
        if (r.status === "ok") res.done++;
        if (r.patch) patches.push({ idx, ...r.patch });
        afterNav = step.tool === "navigate" || step.tool === "back" || step.tool === "forward" || (!!r.url0 && !!r.url1 && pathOf(r.url0) !== pathOf(r.url1));
      }
      res.ok = true;
    } catch (e) {
      if (e) { res.reason = `runner error: ${cleanLine(e?.message || e, 120)}`; res.blame = false; }
    }
    res.ms = Date.now() - t0;
    span?.end({ ok: res.ok, reason: res.reason || null, done: res.done });
    try {
      // `version` ties the outcome (and the descriptor refreshes) to the
      // definition that actually ran: if a learning pass replaced the skill in
      // the meantime, neither may be applied to the new one.
      res.status = await this.store.recordRun(domain, skill.id, { ok: res.ok, ms: res.ms, reason: res.reason, blame: res.blame, steps: res.done, version: skill.version, patches });
    } catch (e) { console.warn("[learn] could not record skill run:", e?.message || e); }
    this.emit({ type: "skill-end", skill: skill.name, ok: res.ok, ms: res.ms, done: res.done, total: res.total, reason: res.reason, failedAt: res.failedAt });
    return res;
  }

  // ---------------------------------------------------------------- one step

  async runStep(step, args, ctx) {
    const tools = this.tools, cdp = tools.cdp;
    const tab = await tools.getTargetTab();
    if (!tab) return { status: "failed", reason: "tab is gone", blame: false };
    // The skill runs in the tab it started in. If the group's active tab changed
    // underneath (closed, switched), stop rather than act on another page.
    if (ctx.tabId != null && tab.id !== ctx.tabId) return { status: "failed", reason: "the tab changed while the skill was running", blame: false };
    const tabId = tab.id;
    const fail = (reason, extra = {}) => ({ status: "failed", reason, url0: tab.url, url1: tab.url, ...extra });
    const stopped = () => fail("stopped", { blame: false });
    const urlNow = async () => (await chrome.tabs.get(tabId).catch(() => null))?.url || tab.url;

    // ---------- steps without a target element
    if (step.tool === "navigate") {
      const u = renderTemplate(step.url, args);
      if (u.missing.length) return fail(`missing argument "${u.missing[0]}"`, { blame: false });
      // A learned navigation stays on the skill's own site, whatever the arguments are.
      if (!isHttp(u.text) || (ctx.site && siteOf(u.text) !== ctx.site)) return fail(`refusing to navigate to ${cleanLine(u.text, 80)} — not on ${ctx.site}`, { blame: false });
      const r = await tools.run({ tool: "navigate", url: u.text }, { express: true, trusted: true });
      if (r?.ok === false) return fail(`navigation failed: ${cleanLine(r.error, 100)}`, { blame: !r.blocked, args: { url: u.text } });
      const conf = await this.confirm(tabId, step, args, { urlBefore: tab.url, base: null, isNav: true, pre: null });
      const after = await urlNow();
      if (!conf.ok) return fail(`page did not load as expected: ${conf.reason}`, { args: { url: u.text }, url1: after, blame: conf.reason !== "stopped" });
      return { status: "ok", args: { url: u.text }, url0: tab.url, url1: after, visual: "major" };
    }
    if (step.tool === "back" || step.tool === "forward") {
      const r = await tools.run({ tool: step.tool }, { express: true });
      if (r?.ok === false) return fail(`${step.tool} failed: ${cleanLine(r.error, 100)}`);
      const conf = await this.confirm(tabId, step, args, { urlBefore: tab.url, base: null, isNav: true, pre: null });
      const after = await urlNow();
      if (!conf.ok) return fail(`after ${step.tool}: ${conf.reason}`, { url1: after, blame: conf.reason !== "stopped" });
      return { status: "ok", url0: tab.url, url1: after };
    }
    if (step.tool === "scroll") {
      const a = { tool: "scroll" };
      if (step.to) a.to = step.to; else if (step.dy) a.dy = step.dy;
      const r = await tools.run(a, { express: true });
      if (r?.ok === false) return fail(`scroll failed: ${cleanLine(r.error, 100)}`);
      return { status: "ok", args: a, url0: tab.url, url1: tab.url };
    }
    if (step.tool === "press") {
      if (!isHttp(tab.url)) return fail("not on a web page", { blame: false });
      if (step.focus && step.focus.name) {
        const ps = await callPage(cdp, tabId, "pageState");
        const f = ps?.focus;
        if (!f || normText(f.name) !== normText(step.focus.name)) {
          // The key must go to the control it went to in the recording. Focus is
          // given WITHOUT clicking — clicking a button and then pressing Enter on
          // it would activate it twice.
          const loc = await callPage(cdp, tabId, "locate", { role: step.focus.role, name: step.focus.name }, {});
          const focused = loc?.ok ? await callPage(cdp, tabId, "focusRef", loc.ref) : null;
          if (!focused?.ok) return fail(`cannot press ${step.key}: ${step.focus.role} ${JSON.stringify(cleanLine(step.focus.name, 40))} does not have the keyboard focus and could not be given it`);
        }
      }
      const conds = renderConds(step.expect, args);
      const pre = await callPage(cdp, tabId, "evalConds", pageCondsOf(conds), null);
      const base = await captureGrid(cdp, tabId);
      if (this.isStopped()) return stopped();
      const r = await tools.run({ tool: "press", key: step.key }, { express: true });
      if (r?.ok === false) return fail(`key press failed: ${cleanLine(r.error, 100)}`);
      const conf = await this.confirm(tabId, step, args, { urlBefore: tab.url, base, vp: base?.vp, cursorPts: [cdp.getLastCursor?.(tabId)], pre });
      const after = await urlNow();
      if (!conf.ok) return fail(`pressed ${step.key} but ${conf.reason}`, { url1: after, visual: conf.visual, blame: conf.reason !== "stopped" });
      return { status: "ok", args: { key: step.key }, url0: tab.url, url1: after, visual: conf.visual, patch: conf.expectPatch ? { expect: conf.expectPatch } : null };
    }

    // ---------- element steps: LOOK
    const desc = step.target;
    if (!desc) return fail(`step has no target (${step.tool})`, { blame: false });
    if (!isHttp(tab.url)) return fail("not on a web page", { blame: false });
    const dyn = !!desc.dynamic;
    let wantName = desc.name, must = "";
    if (dyn) {
      const t = renderTemplate(desc.nameTpl, args);
      if (t.missing.length) return fail(`missing argument "${t.missing[0]}"`, { blame: false });
      wantName = t.text;
      // what MUST be on the label: this run's parameter values (the fixed text
      // around them in the recording usually belonged to the old value)
      must = templateParams(desc.nameTpl).map((n) => String(args[n] ?? "")).join(" ").trim();
      if (!must) return fail("the value this step should pick is empty", { blame: false });
    }
    const lookMs = step.optional ? LOOK_OPTIONAL_MS : (ctx.lookMs || (ctx.afterNav ? LOOK_AFTER_NAV_MS : LOOK_MS));
    const look = async (budgetMs) => {
      const deadline = Date.now() + budgetMs;
      let last = null, prev = null;
      for (;;) {
        if (this.isStopped()) return { ok: false, reason: "stopped", stopped: true };
        last = await callPage(cdp, tabId, "locate", desc, { dynamic: dyn, wantName, must });
        if (last?.ok) {
          if (near(prev, last.rect)) return last; // found AND standing still for two looks
          prev = last.rect;
        } else prev = null;
        if (Date.now() >= deadline) return last?.ok ? last : (last || { ok: false, reason: "page not readable" });
        await sleep(POLL_MS);
      }
    };
    const ph = { look: 0, check: 0, act: 0, confirm: 0 }; // where the step's time went (ms)
    let tPh = Date.now();
    const lap = (k) => { const now = Date.now(); ph[k] += now - tPh; tPh = now; };
    let loc = await look(lookMs);
    lap("look");
    if (loc?.stopped) return stopped();
    if (!loc?.ok && !step.optional) {
      // Asked once, after the search has given up: what is the closest control
      // on screen now — including ones whose label has nothing in common with
      // the remembered one (a renamed field)? It only feeds the failure report,
      // unless the target turned up at this very moment.
      const hint = await callPage(cdp, tabId, "locate", desc, { dynamic: dyn, wantName, must, hint: true });
      if (hint?.ok || hint?.best) loc = hint;
    }
    if (!loc?.ok) {
      if (step.optional) return { status: "skipped", reason: "not present", url0: tab.url, url1: tab.url };
      const closest = loc?.best ? ` — closest on screen: ${loc.best.role} ${JSON.stringify(loc.best.name)}` : "";
      // The model picked this skill mid-task and its starting control isn't here:
      // wrong moment, not a broken skill.
      return fail(`cannot find ${describeTarget(step, wantName, must)}${closest}`, { detail: loc?.reason || "", blame: !ctx.lenient });
    }

    // ---------- CHECK: visible, reachable, enabled
    let probe = await callPage(cdp, tabId, "probe", loc.ref, { scroll: true });
    if (!probe?.ok) {
      loc = await look(1500);
      if (loc?.stopped) return stopped();
      probe = loc?.ok ? await callPage(cdp, tabId, "probe", loc.ref, { scroll: true }) : null;
      if (!probe?.ok) return fail(`${describeTarget(step, wantName, must)} vanished while preparing to act`);
    }
    let clears = 0;
    while (probe.ok && !probe.hit && clears < MAX_CLEARS) {
      if (this.isStopped()) return stopped();
      const cleared = await this.clearBlocker(tabId, probe.blocker);
      if (!cleared) break;
      clears++;
      loc = await look(2000);
      if (!loc?.ok) break;
      probe = await callPage(cdp, tabId, "probe", loc.ref, { scroll: true });
      if (!probe?.ok) break;
    }
    if (loc?.stopped) return stopped();
    if (!loc?.ok || !probe?.ok) {
      if (step.optional) return { status: "skipped", reason: "not present", url0: tab.url, url1: tab.url };
      return fail(`${describeTarget(step, wantName, must)} disappeared after clearing an overlay`);
    }
    if (!probe.rendered || !probe.inView) return fail(`${describeTarget(step, wantName, must)} is not visible on screen`);
    if (!probe.hit) {
      const b = probe.blocker || {};
      const what = b.decision ? " (it asks for a decision — left for the model)" : b.hasCred ? " (it asks to sign in)" : "";
      // a dialog asking the user something is the page's state, not the skill's fault
      return fail(`${describeTarget(step, wantName, must)} is covered by ${b.role || b.tag || "another element"}${b.label ? ` ${JSON.stringify(cleanLine(b.label, 50))}` : ""}${what}`, { detail: "occluded", blame: !(b.decision || b.hasCred) });
    }
    if (probe.state?.disabled) {
      const until = Date.now() + ENABLE_WAIT_MS;
      while (probe?.ok && probe.state?.disabled && Date.now() < until) { await sleep(150); probe = await callPage(cdp, tabId, "probe", loc.ref, {}); }
      if (!probe?.ok || probe.state?.disabled) return fail(`${describeTarget(step, wantName, must)} is disabled`);
    }
    // What the control READS right now decides whether a replay may touch it —
    // not what it read when it was learned (a parameter-dependent target, or a
    // button the site relabelled, can now say "Delete").
    if ((step.tool === "click" || step.tool === "hover") && isUnsafeLabel(loc.name)) {
      return fail(`refusing to ${step.tool} ${loc.role || "control"} ${JSON.stringify(cleanLine(loc.name, 50))} in a replay — that kind of action is left to the model and its approval prompt`, { blame: false });
    }

    // ---------- CHECK: does it LOOK like what was learned?
    let lookVerdict = "", freshSig = null;
    if (step.sig?.sig && !dyn) {
      await callPage(cdp, tabId, "overlays", false);
      try { freshSig = await captureTargetSig(cdp, tabId, probe.rect); }
      finally { await callPage(cdp, tabId, "overlays", true); }
      if (freshSig) lookVerdict = sigVerdict(sigDistance(step.sig.sig, freshSig.sig));
    }
    if (loc.needVisual && lookVerdict !== "same" && lookVerdict !== "similar") {
      return fail(`cannot recognise ${describeTarget(step, wantName, must)}: it has no readable label and ${lookVerdict ? "looks " + lookVerdict : "its look could not be checked"}`, { look: lookVerdict });
    }
    if (loc.ambiguous && lookVerdict === "different") {
      return fail(`several controls match ${describeTarget(step, wantName, must)} and the best one looks different from the learned one`, { look: lookVerdict });
    }

    // ---------- already in the wanted state? Then it is not touched.
    // (typing: the field already holds the value; a toggle / expander: the
    //  control already is in the state the action was learned to produce —
    //  clicking it again would flip it back)
    const conds = renderConds(step.expect, args);
    let action, wantValue = null;
    if (step.tool === "fill") {
      const v = renderTemplate(step.value, args);
      if (v.missing.length) return fail(`missing argument "${v.missing[0]}"`, { blame: false });
      wantValue = v.text;
      action = { tool: "fill", ref: loc.ref, value: wantValue };
      if (step.pressEnter) action.pressEnter = true;
      if (step.clear === false) action.clear = false;
      if (!step.pressEnter && step.clear !== false && probe.state?.value != null && probe.state.value === wantValue) {
        return { status: "ok", args: { value: wantValue }, url0: tab.url, url1: tab.url, look: lookVerdict, visual: "none", note: "already set", phases: ph };
      }
    } else if (step.tool === "select_option") {
      const v = renderTemplate(step.label, args);
      if (v.missing.length) return fail(`missing argument "${v.missing[0]}"`, { blame: false });
      action = { tool: "select_option", ref: loc.ref };
      if (step.byValue) action.value = v.text; else action.label = v.text;
    } else if (step.tool === "hover") {
      action = { tool: "hover", ref: loc.ref };
    } else {
      action = { tool: "click", ref: loc.ref };
      if (step.dblclick) action.dblclick = true;
      const states = conds.filter((c) => c.k === "state");
      if (states.length && states.every((c) => probe.state && probe.state[c.attr] === c.val)) {
        return { status: "ok", args: action, url0: tab.url, url1: tab.url, look: lookVerdict, visual: "none", note: "already in that state", phases: ph };
      }
    }

    // ---------- ACT + WATCH + CONFIRM
    const relocate = async () => { const again = await callPage(cdp, tabId, "locate", desc, { dynamic: dyn, wantName, must }); return again?.ok ? again.ref : null; };
    let attempt = 0, r = null, conf = null, urlAfter = tab.url;
    for (;;) {
      attempt++;
      // the page as it is right BEFORE the action — evidence must be a change against this
      const pre = await callPage(cdp, tabId, "evalConds", pageCondsOf(conds), loc.ref);
      const base = await captureGrid(cdp, tabId);
      const cursor0 = cdp.getLastCursor?.(tabId) || null;
      lap("check");
      if (this.isStopped()) return stopped();
      r = await tools.run(action, { express: true });
      lap("act");
      if (r?.ok === false) {
        if (attempt === 1 && /not found|stale|no longer/i.test(String(r.error || ""))) {
          // the node was re-rendered between LOOK and ACT — nothing was clicked; look once more
          const again = await look(2000);
          if (again?.stopped) return stopped();
          if (again?.ok) { action.ref = again.ref; loc = again; continue; }
        }
        return fail(`${step.tool} failed: ${cleanLine(String(r.error || "error").split("\n")[0], 100)}`, { blame: !r.blocked, look: lookVerdict });
      }
      const at = Number.isFinite(r?.x) ? { x: r.x, y: r.y } : { x: probe.rect.x + probe.rect.w / 2, y: probe.rect.y + probe.rect.h / 2 };
      conf = await this.confirm(tabId, step, args, {
        urlBefore: probe.url, base, vp: base?.vp, cursorPts: [cursor0, at], ref: loc.ref, pre,
        relocate: step.tool === "fill" || step.tool === "select_option" ? relocate : null,
      });
      urlAfter = await urlNow();
      lap("confirm");
      if (conf.ok) break;
      if (conf.reason === "stopped") return stopped();
      // Plain typing into a cleared field is the ONE action that is safe to do
      // again. Never: a click, typing that ends with Enter (it may have
      // submitted), typing that appends.
      if (step.tool === "fill" && attempt === 1 && !step.pressEnter && step.clear !== false && urlAfter === probe.url) {
        const again = await relocate();
        if (again) { action.ref = again; loc.ref = again; continue; }
      }
      return fail(`${stepLabel(step, args)} — not confirmed: ${conf.reason}`, { look: lookVerdict, visual: conf.visual, url1: urlAfter, args: action, x: r?.x, y: r?.y, vw: r?.vw, vh: r?.vh });
    }

    // ---------- confirmed: remember what the control is like NOW
    const patch = {};
    if (!dyn && loc.fresh) {
      const t = {};
      for (const k of ["id", "tid", "na", "href"]) if (loc.fresh[k] && loc.fresh[k] !== desc[k]) t[k] = loc.fresh[k];
      if (loc.fresh.doc) { t.doc = loc.fresh.doc; t.rect = loc.fresh.rect; t.vp = loc.fresh.vp; }
      if (Array.isArray(loc.fresh.ctx) && loc.fresh.ctx.length) t.ctx = loc.fresh.ctx;
      if (Object.keys(t).length) patch.target = t;
      if (freshSig && lookVerdict === "different") patch.sig = { sig: freshSig.sig, w: freshSig.w, h: freshSig.h, ...(freshSig.thumb && freshSig.thumb.length <= 6000 ? { thumb: freshSig.thumb } : {}) };
    }
    if (conf.expectPatch) patch.expect = conf.expectPatch;
    return {
      status: "ok", args: action, url0: probe.url, url1: urlAfter, look: lookVerdict, visual: conf.visual, phases: ph,
      x: r?.x, y: r?.y, vw: r?.vw, vh: r?.vh, patch: Object.keys(patch).length ? patch : null,
    };
  }

  // ---------------------------------------------------------------- WATCH + CONFIRM

  /**
   * Poll the page (semantic postconditions, judged against ctx.pre) and the
   * screen (how much changed since ctx.base, and whether it has stopped
   * changing) together until the step is confirmed or the budget runs out.
   *
   * Confirmed means one of:
   *   - a learned condition is positively met (twice in a row) and the screen
   *     has calmed down;
   *   - nothing can be judged semantically (no conditions, or none that is a
   *     change / determinable) but the screen visibly reacted, as it did when
   *     the step was recorded;
   *   - the step was learned to change nothing at all, anywhere.
   * Returns { ok, reason, visual, ms, expectPatch }. `visual` is the largest
   * change seen at any moment — a toast that came and went still counts.
   */
  async confirm(tabId, step, args, ctx) {
    const cdp = this.tools.cdp;
    const conds = renderConds(step.expect, args);
    const pageConds = pageCondsOf(conds);
    const hasSem = conds.length > 0;
    const needsTarget = conds.some((c) => c.k === "value" || c.k === "selected");
    const expectVisual = !!step.visual && step.visual !== "none";
    const waitsForNav = ctx.isNav || conds.some((c) => c.k === "url" || c.k === "urlChanged");
    const maxMs = waitsForNav ? CONFIRM_NAV_MS : CONFIRM_MS;
    const mask = ctx.base && ctx.vp ? maskAround(ctx.cursorPts || [], ctx.vp) : null;
    const t0 = Date.now();
    let ref = ctx.ref || null;
    let okStreak = 0, prevGrid = null, still = 0, peak = 0, looked = false, last = { ok: !hasSem, reason: "" };
    for (;;) {
      if (this.isStopped()) return { ok: false, reason: "stopped", visual: "", ms: Date.now() - t0 };
      let j = { ok: true, strong: false, hasEvidence: false, hits: [] };
      if (hasSem || ctx.isNav) {
        let ev = await callPage(cdp, tabId, "evalConds", pageConds, ref);
        // The field was re-rendered (a new node took its place): read the new one,
        // otherwise "is the value there?" would stay unanswerable.
        if (ev?.ok && needsTarget && ev.target && ev.target.present === false && ctx.relocate) {
          const again = await ctx.relocate();
          if (again) { ref = again; ev = await callPage(cdp, tabId, "evalConds", pageConds, ref); }
        }
        j = judge(ev, conds, ctx);
      }
      last = j;
      if (ctx.base) {
        const g = await captureGrid(cdp, tabId);
        if (g) {
          looked = true;
          const frac = diffGrids(ctx.base.grid, g.grid, { mask }).frac;
          if (frac > peak) peak = frac;
          if (prevGrid) still = diffGrids(prevGrid, g.grid, { mask }).frac <= CHANGE_NONE_MAX ? still + 1 : 0;
          prevGrid = g.grid;
        }
      }
      const cls = looked ? classifyChange(peak) : "";
      const elapsed = Date.now() - t0;
      const settled = !looked || still >= 1 || elapsed > 1200;
      okStreak = j.ok ? okStreak + 1 : 0;
      const tune = () => this.tuneExpect(step, conds, j.hits, elapsed);
      if (ctx.isNav) {
        if (j.ok && okStreak >= 2) return { ok: true, visual: "", ms: elapsed, expectPatch: tune() };
      } else if (j.ok && j.hasEvidence) {
        // a learned condition is positively met; the screen only has to have calmed down
        if (okStreak >= 2 && settled) return { ok: true, visual: cls, ms: elapsed, expectPatch: tune() };
      } else if (j.ok) {
        // nothing semantic to go by (no conditions, or none that is a change /
        // determinable): the eyes decide
        if (!expectVisual && !hasSem) { if (elapsed >= 150) return { ok: true, visual: cls, ms: elapsed }; }
        else if (looked && cls !== "none" && settled && okStreak >= 2) return { ok: true, visual: cls, ms: elapsed, expectPatch: tune() };
        else if (!looked && !expectVisual && okStreak >= 2 && elapsed >= 300) {
          // can't look (no frames) and nothing visible was learned for this step either
          return { ok: true, visual: "", ms: elapsed };
        }
      }
      if (elapsed >= maxMs) {
        if (last.ok && !last.hasEvidence && !ctx.isNav) {
          // every learned condition was already true beforehand or unreadable, and
          // the screen gave no sign either
          const why = !looked ? "its result could not be verified (no learned change was observable and the screen could not be captured)"
            : "the screen did not react and no learned change was observable";
          return { ok: false, reason: why, visual: cls, ms: elapsed };
        }
        return { ok: false, reason: last.reason || "expected result not visible", visual: cls, ms: elapsed };
      }
      await sleep(POLL_MS);
    }
  }

  /** Self-tuning: count which evidence conditions held on a step that was
   *  confirmed, so ones that never re-occur stop being consulted. A miss is
   *  only booked when the step was watched long enough to have seen it. */
  tuneExpect(step, conds, hits, elapsedMs = 0) {
    if (!Array.isArray(step.expect) || !step.expect.length) return null;
    let dirty = false;
    const next = step.expect.map((c) => ({ ...c }));
    conds.forEach((c, k) => {
      const orig = next[c._i];
      if (!orig || !("hit" in orig || "miss" in orig)) return;
      const v = hits[k];
      if (v === true) { orig.hit = (orig.hit || 0) + 1; dirty = true; }
      else if (v === false && elapsedMs >= MISS_AFTER_MS) { orig.miss = (orig.miss || 0) + 1; dirty = true; }
    });
    return dirty ? next : null;
  }

  // ---------------------------------------------------------------- overlays in the way

  /**
   * Something covers the target. It may be closed ONLY in ways that decide
   * nothing: a cookie/consent banner through the existing consent handling, a
   * close / "no thanks" control inside the overlay, Escape on a dialog.
   * An overlay that asks for credentials or for a decision (delete? pay?
   * confirm?) is never touched — the step fails and the model takes over.
   * Returns true when an attempt was made (the caller re-checks the target).
   */
  async clearBlocker(tabId, blocker) {
    const cdp = this.tools.cdp;
    if (!blocker || !blocker.ref || blocker.hasCred || blocker.decision) return false;
    if (blocker.consent) {
      try {
        if (await maybeDismissCookieBanner(cdp, tabId)) { await sleep(300); this.emit({ type: "cleared", how: "cookie banner" }); return true; }
      } catch { /* best-effort */ }
    }
    const closer = await callPage(cdp, tabId, "findCloser", blocker.ref);
    if (closer?.ok) {
      const r = await this.tools.run({ tool: "click", ref: closer.ref }, { express: true });
      if (r?.ok !== false) { await sleep(300); this.emit({ type: "cleared", how: `clicked ${JSON.stringify(closer.label || "close")}` }); return true; }
    }
    if (blocker.dialog && closer?.why !== "decision" && closer?.why !== "credentials") {
      const r = await this.tools.run({ tool: "press", key: "Escape" }, { express: true });
      if (r?.ok !== false) { await sleep(300); this.emit({ type: "cleared", how: "Escape" }); return true; }
    }
    return false;
  }
}

/** Does any step of this skill target something the approval gate treats as
 *  sensitive (same wording lib/tools.js isSensitiveAction looks for)? Returns
 *  the labels, for the approval prompt. */
export function sensitiveSteps(skill) {
  const out = [];
  for (const s of skill.steps || []) {
    const name = s.target ? `${s.target.name || ""} ${s.target.type || ""}` : "";
    if (s.tool === "click" && /(pay|buy|purchase|order now|checkout|send|submit|delete|confirm|transfer)/i.test(name)) out.push(cleanLine(s.target.name, 40) || "submit");
    if (s.tool === "fill" && /password|card|cvc|cvv/i.test(name)) out.push(cleanLine(s.target.name, 40) || "password");
  }
  return out;
}
