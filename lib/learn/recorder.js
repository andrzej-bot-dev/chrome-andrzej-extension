// LEARN — trace recorder: ground truth of what the agent actually did.
//
// Hooked into BrowserTools.run() (lib/tools.js). For every STATE-CHANGING
// action of an LLM-driven task it captures, with real page reads and real
// screenshots — never anything the model merely claimed:
//
//   BEFORE the action           AFTER the action (async, off the hot path)
//   ─────────────────           ───────────────────────────────────────────
//   URL / title                 URL / title
//   target descriptor           target state (value / expanded / still there?)
//   target's look (crop sig)    which controls appeared / disappeared
//   focused element             how much of the SCREEN changed, and where
//   screen grid, control list
//
// That pair is exactly what a later replay needs: how to find the control
// again (descriptor + look) and how to tell the action worked (postcondition
// + visual change) — see lib/learn/learner.js (compile) and runner.js (use).
//
// Cost model: before() adds ~0.1-0.3s in front of an action whose LLM
// round-trip took seconds; the post-capture runs in the background while the
// agent loop does its own settle wait, so it adds nothing. Every capture is
// best-effort and time-boxed — recording must never break or stall a task.

import { callPage } from "./pagelib.js";
import { captureGrid, captureTargetSig, diffGrids, classifyChange, maskAround, watchScreen } from "./visual.js";
import { cleanLine, hash32, looksLikeCardNumber } from "./text.js";
import { etld1, hostnameOf } from "../domain.js";

/** Tools whose execution changes page/browser state — recorded as steps. */
export const RECORDED_TOOLS = new Set([
  "click", "fill", "press", "select_option", "navigate", "back", "forward",
  "scroll", "hover", "drag", "new_tab", "close", "switch_tab",
]);
/** Tools that only read — noted as markers ("the agent looked here"). */
export const READ_TOOLS = new Set(["snapshot", "read_page", "get_text", "screenshot", "extract", "find", "vision_check"]);

const REF_TOOLS = new Set(["click", "fill", "select_option", "hover"]);
const BEFORE_BUDGET_MS = 1800;
const MAX_STEPS = 160;
const MAX_EVIDENCE = 8;

const ARG_KEYS = ["value", "key", "url", "label", "pressEnter", "to", "dy", "dblclick", "clear", "ms", "text"];

function pickArgs(args) {
  const out = {};
  for (const k of ARG_KEYS) if (args[k] !== undefined && args[k] !== null) out[k] = typeof args[k] === "string" ? args[k].slice(0, 500) : args[k];
  return out;
}

function isHttp(url) { return /^https?:\/\//i.test(String(url || "")); }

export function domainOfUrl(url) {
  return isHttp(url) ? etld1(hostnameOf(url)) : "";
}

function timeBox(promise, ms, fallback = null) {
  let timer;
  const t = new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); });
  return Promise.race([promise.catch(() => fallback), t]).finally(() => clearTimeout(timer));
}

/** Rank an inventory entry [role, name, ctxTop] as postcondition evidence:
 *  popups and form controls with short labels are the most telling; long
 *  link texts are page CONTENT and vary from visit to visit. */
function salience([role, name, ctx]) {
  let s = 0;
  if (/^(dialog|alertdialog|listbox|menu|tabpanel|grid)/.test(ctx || "")) s += 4;
  if (role === "textbox" || role === "combobox" || role === "searchbox") s += 3;
  else if (role === "button" || role === "option" || role === "menuitem" || role === "tab" || role === "checkbox" || role === "radio") s += 2;
  else if (role === "link") s -= 1;
  if (name.length > 40) s -= 2;
  if (!name) s -= 3;
  if (/\d{3,}/.test(name)) s -= 1;
  return s;
}

function pickEvidence(entries) {
  return entries
    .map((e, i) => ({ e, i, s: salience(e) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .slice(0, MAX_EVIDENCE)
    .map(({ e }) => ({ role: e[0], name: e[1], ctx: e[2] || "" }));
}

export class TraceRecorder {
  constructor() {
    this.active = false;
    this.trace = null;
    this._pending = Promise.resolve();
  }

  /** Start recording a task. Replaces any previous unfinished trace. */
  begin(goal, meta = {}) {
    const now = Date.now();
    this.trace = {
      id: `tr_${hash32(String(goal) + now + Math.random())}`,
      goal: String(goal || "").slice(0, 4000),
      startedAt: now, endedAt: 0, endReason: null, summary: "",
      steps: [], reads: [], llmCalls: 0, kind: meta.kind || "chat",
      attempts: 0,
    };
    this.active = true;
    this._pending = Promise.resolve();
    return this.trace.id;
  }

  /** Marker: the agent read the page here (helps the learner see where
   *  "doing" ends and "reading the result" starts). */
  noteRead(tool) {
    if (!this.active || !this.trace) return;
    const after = this.trace.steps.length - 1;
    const last = this.trace.reads[this.trace.reads.length - 1];
    if (last && last.after === after && last.tool === tool) return;
    if (this.trace.reads.length < 200) this.trace.reads.push({ after, tool });
  }

  /**
   * Capture the pre-state of an action about to run. Returns an opaque token
   * for after(), or null when there is nothing to record. Never throws.
   */
  async before(tools, tool, args) {
    if (!this.active || !this.trace || this.trace.steps.length >= MAX_STEPS) return null;
    try {
      await this._pending; // the previous step's post-capture must be complete first
      const tab = await tools.getTargetTab();
      if (!tab) return null;
      const cdp = tools.cdp;
      const step = {
        i: -1, t: Date.now(), tool, args: pickArgs(args),
        why: cleanLine(args.why, 200), verify: cleanLine(args.verify, 200),
        url0: tab.url || "", title0: cleanLine(tab.title, 120), via: "llm",
        ok: false, error: "", ms: 0,
      };
      // `blank`: the action starts from a non-web page (about:blank…) — there is
      // no "before" to capture. `closed`: the capture budget ran out; results
      // that arrive later must not be written into the step any more (they
      // would describe the page AFTER the action started).
      const tok = { step, tabId: tab.id, inv0: null, grid0: null, vp: null, cursor0: cdp.getLastCursor?.(tab.id) || null, ref: null, blank: !isHttp(tab.url), closed: false };
      const redact = () => {
        // never keep what was typed into a password / card / one-time-code field —
        // nor the model's own wording around it, which may repeat the value
        step.sensitive = true;
        for (const k of ["value", "text"]) if (step.args[k] !== undefined) step.args[k] = "[redacted]";
        step.why = ""; step.verify = "";
      };
      if ((tool === "fill" || tool === "press") && (looksLikeCardNumber(args.value) || looksLikeCardNumber(args.text))) redact();
      if (tok.blank) return tok; // only the action itself is recordable

      await timeBox((async () => {
        const ref = REF_TOOLS.has(tool) ? (args.ref || args.selector) : null;
        if (ref) {
          const d = await callPage(cdp, tab.id, "describe", String(ref), { scroll: true });
          if (tok.closed) return;
          if (d?.ok) {
            step.target = d.d;
            step.state0 = d.state;
            tok.ref = String(ref);
            if (d.d.sensitive) redact();
          }
        }
        const inv = await callPage(cdp, tab.id, "inventory", 700);
        if (tok.closed) return;
        if (inv?.ok) {
          tok.inv0 = inv;
          step.focus0 = inv.focus || null;
          step.dialogs0 = inv.dialogs || 0;
        }
        const g = await captureGrid(cdp, tab.id);
        if (tok.closed) return;
        if (g) { tok.grid0 = g.grid; tok.vp = g.vp; }
        if (step.target && !step.sensitive) {
          await callPage(cdp, tab.id, "overlays", false);
          let sig = null;
          try { sig = await captureTargetSig(cdp, tab.id, step.target.rect); }
          finally { await callPage(cdp, tab.id, "overlays", true); }
          if (!tok.closed) step.sig = sig;
        }
      })(), BEFORE_BUDGET_MS);
      tok.closed = true;
      // A field whose descriptor never arrived can't be vouched for: if the
      // target of a typing action is unknown, treat what was typed as secret.
      if (tool === "fill" && !step.target) redact();
      return tok;
    } catch (e) {
      console.warn("[learn] recorder.before failed:", e?.message || e);
      return null;
    }
  }

  /** Register the action's result and kick off the (background) post-capture. */
  after(tools, tok, result) {
    if (!tok || !this.trace) return;
    const step = tok.step;
    step.ok = result?.ok !== false;
    step.error = step.ok ? "" : cleanLine(String(result?.error || "error").split("\n")[0], 200);
    step.ms = Date.now() - step.t;
    if (result?.blocked) step.blocked = true;
    if (Number.isFinite(result?.x) && Number.isFinite(result?.y)) step.at = { x: Math.round(result.x), y: Math.round(result.y) };
    step.i = this.trace.steps.length;
    this.trace.steps.push(step);
    this._pending = this._post(tools, tok).catch((e) => console.warn("[learn] recorder post-capture failed:", e?.message || e));
  }

  async _post(tools, tok) {
    const step = tok.step;
    const cdp = tools.cdp;
    let tab = null;
    try { tab = await tools.getTargetTab(); } catch { tab = null; }
    if (!tab) { step.url1 = step.url0; return; }
    const tabId = tab.id;
    // Let the page react and stop moving before judging what the action did.
    let watch = null;
    if (isHttp(tab.url)) {
      const mask = tok.vp ? maskAround([tok.cursor0, step.at], tok.vp) : null;
      watch = await timeBox(watchScreen(cdp, tabId, { baseline: tok.grid0, mask, minMs: 250, maxMs: 1600, pollMs: 130 }), 3000);
    }
    try { tab = await chrome.tabs.get(tabId); } catch { /* tab closed — keep the last known */ }
    step.url1 = tab?.url || step.url0;
    step.title1 = cleanLine(tab?.title, 120);
    const post = { urlChanged: step.url1 !== step.url0 };
    if (watch && !tok.grid0) { if (tok.blank && isHttp(step.url1)) post.visual = { cls: "major", frac: 0, bbox: null, settled: !!watch.settled }; } // came from a blank page: no "before" to compare with; no baseline for any other reason = no visual evidence
    else if (watch) post.visual = { cls: watch.cls, frac: Math.round(watch.frac * 1000) / 1000, bbox: watch.bbox || null, settled: !!watch.settled };
    else if (tok.grid0 && isHttp(step.url1)) {
      const g = await captureGrid(cdp, tabId);
      if (g) { const d = diffGrids(tok.grid0, g.grid); post.visual = { cls: classifyChange(d.frac), frac: Math.round(d.frac * 1000) / 1000, bbox: d.bbox }; }
    }
    if (isHttp(step.url1)) {
      const ev = await callPage(cdp, tabId, "evalConds", [], tok.ref);
      if (ev?.ok) { post.state1 = ev.target; post.focus1 = ev.focus || null; }
      const inv1 = await callPage(cdp, tabId, "inventory", 700);
      if (inv1?.ok) {
        post.dialogs1 = inv1.dialogs || 0;
        if (tok.inv0 && !tok.inv0.truncated && !inv1.truncated) {
          const k = (e) => e[0] + "|" + e[1];
          const before = new Set(tok.inv0.keys.map(k));
          const afterSet = new Set(inv1.keys.map(k));
          post.appeared = pickEvidence(inv1.keys.filter((e) => !before.has(k(e))));
          post.gone = pickEvidence(tok.inv0.keys.filter((e) => !afterSet.has(k(e))));
        } else if (tok.blank) {
          // came from a blank page — everything is new; keep the key controls as landing evidence
          post.appeared = pickEvidence(inv1.keys.slice(0, 60));
          post.gone = [];
        }
        // (no "before" list for any other reason — capture failed or ran out of
        //  time — means no appeared/gone evidence at all, never "everything is new")
      }
    }
    step.post = post;
  }

  /**
   * A step executed by the skill runner (deterministic replay). The runner
   * already knows everything about it, so no page capture happens here — the
   * step definition travels with the trace so a later learning pass can reuse
   * or repair it.
   */
  addReplayed({ tool, args, intent, ok, error, ms, url0, url1, skill, def, status }) {
    if (!this.active || !this.trace || this.trace.steps.length >= MAX_STEPS) return;
    this.trace.steps.push({
      i: this.trace.steps.length, t: Date.now(), tool, args: pickArgs(args || {}), why: cleanLine(intent, 200), verify: "",
      url0: url0 || "", url1: url1 || url0 || "", ok: !!ok, error: ok ? "" : cleanLine(error, 200), ms: ms || 0,
      via: "skill", skill, def, status: status || (ok ? "ok" : "failed"),
    });
  }

  noteLlmCall() { if (this.active && this.trace) this.trace.llmCalls++; }

  /** Finish the task: waits for the last post-capture and returns the trace. */
  async end({ endReason = null, summary = "" } = {}) {
    const trace = this.trace;
    const pending = this._pending;
    // Detach BEFORE awaiting: the host doesn't wait for end(), so the next
    // task's begin() may run while the last post-capture is still finishing.
    this.active = false;
    this.trace = null;
    this._pending = Promise.resolve();
    if (!trace) return null;
    trace.endedAt = Date.now();
    trace.endReason = endReason;
    trace.summary = cleanLine(summary, 600);
    try { await timeBox(pending, 4000); } catch { /* best-effort */ }
    return trace;
  }
}

/** The site a trace is (mostly) about + per-domain step counts. */
export function traceDomains(trace) {
  const count = new Map();
  for (const s of trace?.steps || []) {
    if (!s.ok) continue;
    const d = domainOfUrl(s.url1) || domainOfUrl(s.url0);
    if (d) count.set(d, (count.get(d) || 0) + 1);
  }
  return [...count.entries()].sort((a, b) => b[1] - a[1]).map(([domain, steps]) => ({ domain, steps }));
}

export function stepDomain(step) {
  return domainOfUrl(step.url1) || domainOfUrl(step.url0);
}
