// LEARN — one learning session per conversation / task: the glue between the
// agent loop and the learning modules.
//
//   begin(goal)        start recording the task (lib/learn/recorder.js)
//   express(goal)      BEFORE the first model call: does this site have learned
//                      skills that cover (part of) the goal? Plan (zero or one
//                      small model call) and replay them deterministically
//                      (lib/learn/runner.js). Returns a report the model gets
//                      as context, so it continues from where the skills left
//                      off instead of redoing them.
//   contextFor(url)    the "[LEARNED SKILLS]" catalog block for the model,
//                      once per site per task — so it can call skills itself
//                      mid-task ({"tool":"skill",…}) when only PART of a task
//                      is familiar.
//   runAction(action)  execute such a model-issued skill call.
//   end(outcome)       finish the trace; after a verified success, run the
//                      learning pass (lib/learn/learner.js) in the background.
//
// The host (ChatController / TaskSession) supplies three things: `llm`
// (async ({system,user}) => text), `ui` (notes, chips, approval, action log)
// and `available()` (is there a model to learn with at all).

import { TraceRecorder, traceDomains, domainOfUrl } from "./recorder.js";
import { getStore } from "./store.js";
import { learnFromTrace } from "./learner.js";
import { candidateDomains, findExactPlan, knownNoPlan, planWithLlm, contextBlock } from "./planner.js";
import { SkillRunner, sensitiveSteps } from "./runner.js";
import { cleanLine, slug, isReplayableGoal } from "./text.js";

const MAX_PLAN_DOMAINS = 2;
const MAX_LEARN_DOMAINS = 2;
const MAX_LEARN_ATTEMPTS = 3;
const MAX_CHAIN = 16; // skills in one model-issued chain
/** First-step LOOK budget when the MODEL calls a skill mid-task: it may have
 *  picked a skill whose starting point isn't on screen — fail fast. */
const INLOOP_FIRST_LOOK_MS = 3500;

/** MV3 service workers are killed after ~30s without extension-API activity;
 *  a learning call can outlive the task that triggered it. */
function keepAlive() {
  const iv = setInterval(() => { try { chrome.runtime.getPlatformInfo(() => {}); } catch { /* not in an extension context (tests) */ } }, 20000);
  return () => clearInterval(iv);
}

function argsText(args) {
  const parts = Object.entries(args || {}).map(([k, v]) => `${k}=${JSON.stringify(cleanLine(v, 40))}`);
  return parts.join(", ");
}

function callText(entry) { return `${entry.skill}(${argsText(entry.args)})`; }

/** The report the model receives after an express run (also used, shortened, for the UI). */
export function formatReport(domain, run, plan) {
  const lines = [
    `[LEARNED SKILLS REPORT] Before this message I already executed skills learned from earlier tasks on ${domain} — deterministically, with every step checked on screen (no model calls were needed for them):`,
  ];
  for (const r of run.results) {
    if (r.ok && r.done === 0) lines.push(`– ${callText(r)} — nothing to do (what it dismisses is not on the page)`);
    else if (r.ok) lines.push(`✓ ${callText(r)} — ${r.done} step${r.done === 1 ? "" : "s"} done and confirmed${r.done < r.total ? ` (${r.total - r.done} optional step(s) skipped — not present)` : ""}`);
    else if (r === run.failed) lines.push(`✗ ${callText(r)} — FAILED${r.failedAt != null ? ` at step ${r.failedAt + 1}/${r.total}` : ""}: ${r.reason}${r.done ? ` (its first ${r.done} step(s) were done)` : ""}`);
    else lines.push(`– ${callText(r)} — skipped (${r.reason || "not present"})`);
  }
  if (run.notRun.length) lines.push(`· not run: ${run.notRun.map(callText).join(", ")}`);
  if (run.ok) {
    lines.push(`Everything those skills cover is DONE — do NOT repeat it.${plan?.remaining ? ` Still to do: ${plan.remaining}` : ""}`);
    lines.push(`The current page is shown below. Continue with whatever the task still needs (usually: read the result), verify, and finish.`);
  } else {
    lines.push(`The browser is in the state those steps left it — do NOT redo the ✓ ones. Finish the failed / not-run part from the page shown below: by hand, or with {"tool":"skill",…} for a not-run skill once its starting point is on screen. Then complete the rest of the task and verify.`);
  }
  return lines.join("\n");
}

function learnedNote(domain, merged, rejected) {
  const bits = [];
  if (merged.added?.length) bits.push(`+${merged.added.length} new (${merged.added.join(", ")})`);
  if (merged.updated?.length) bits.push(`${merged.updated.length} improved (${merged.updated.join(", ")})`);
  if (merged.unchanged?.length && !bits.length) bits.push(`${merged.unchanged.length} confirmed`);
  if (!bits.length) return "";
  let s = `🎓 Learned on ${domain}: ${bits.join(" · ")}`;
  if (merged.playbook) s += ` · playbook "${merged.playbook}"`;
  if (rejected?.length) s += ` · ${rejected.length} rejected by validation`;
  return s + ". A similar task will now run mostly without the model.";
}

/** Store key of a site within a scope. Skills are kept per site AND per scope
 *  (e.g. the daemon's viewport profile: the phone layout of a site is another
 *  site as far as its controls go) — "shop.com" vs "shop.com@phone". */
export function storeKey(site, scope = "") {
  return scope ? `${site}@${scope}` : site;
}

/** Sites that have usable skills in this scope: [{ site, key }]. */
async function knownSites(store, scope = "") {
  const out = [];
  for (const d of await store.listDomains()) {
    if (!(d.skills > 0)) continue;
    const at = d.domain.indexOf("@");
    const site = at < 0 ? d.domain : d.domain.slice(0, at);
    const sc = at < 0 ? "" : d.domain.slice(at + 1);
    if (sc === (scope || "")) out.push({ site, key: d.domain });
  }
  return out;
}

/**
 * Run the learning pass for a finished trace and merge the result.
 * Shared by LearningSession.end() and resumePendingLearning().
 * Returns [{ domain, added, updated, unchanged, playbook, rejected, reason }].
 */
export async function learnTrace(trace, { store, llm, note = () => {} }) {
  const out = [];
  const scope = trace.scope || "";
  const domains = traceDomains(trace).slice(0, MAX_LEARN_DOMAINS);
  for (const { domain: site } of domains) {
    const domain = storeKey(site, scope);
    const doc = await store.getDomain(domain);
    const existing = doc ? Object.values(doc.skills).filter((s) => s.status !== "disabled") : [];
    const res = await learnFromTrace(trace, { domain: site, existing, llm });
    if (!res.ok || !res.skills.length) {
      out.push({ domain, added: [], updated: [], unchanged: [], rejected: res.rejected || [], reason: res.reason || (res.rejected?.[0]?.reason ?? "nothing reusable") });
      continue;
    }
    const merged = await store.mergeLearned(domain, {
      skills: res.skills, playbook: res.playbook,
      log: { goal: cleanLine(trace.goal, 200), mode: "learned", llmCalls: trace.llmCalls || 0, ms: (trace.endedAt || 0) - (trace.startedAt || 0), steps: trace.steps.length },
    });
    out.push({ domain, ...merged, rejected: res.rejected });
    const text = learnedNote(domain, merged, res.rejected);
    if (text) note(text);
  }
  return out;
}

/** Learn from traces a killed service worker left behind. */
export async function resumePendingLearning({ store = getStore(), llm, note = () => {} }) {
  const pending = await store.listPending();
  for (const trace of pending) {
    const attempts = await store.bumpPending(trace.id);
    if (attempts > MAX_LEARN_ATTEMPTS) { await store.removePending(trace.id); continue; }
    const stop = keepAlive();
    try {
      await learnTrace(trace, { store, llm, note });
      await store.removePending(trace.id);
    } catch (e) {
      console.warn("[learn] resume failed:", e?.message || e);
    } finally { stop(); }
  }
}

export class LearningSession {
  /**
   * @param {object} deps
   *  tools        BrowserTools of this session (the recorder is attached to it)
   *  getSettings  () => settings (learnEnabled / learnUseSkills)
   *  llm          async ({system, user}) => string — throws when no model is available
   *  ui           { note(text), chip(label, why) -> {setResult(ok, note, full)},
   *                 approve(info) -> Promise<boolean>, step?(event), working?(label) }
   *  available    optional () => bool — false disables everything (e.g. gateway mode)
   *  tracer       optional flame-trace Tracer
   *  kind         "chat" | "task"
   *  scope        optional string — skills are stored per (site, scope); see storeKey()
   */
  constructor({ tools, getSettings, llm, ui, available = null, tracer = null, store = null, kind = "chat", scope = "" }) {
    this.tools = tools;
    this.getSettings = getSettings;
    this.llm = llm;
    this.ui = ui;
    this.available = available || (() => true);
    this.tracer = tracer;
    this.store = store || getStore();
    this.kind = kind;
    this.scope = scope || "";
    this.recorder = new TraceRecorder();
    this.tools.recorder = this.recorder;
    this.stopped = false;
    this.goal = "";
    this._ctxShown = new Set();
    this._plan = null;
    this._chips = new Map();
  }

  get learnOn() { return this.available() && this.getSettings().learnEnabled !== false; }
  get skillsOn() { return this.available() && this.getSettings().learnUseSkills !== false; }

  /** Stop was requested (stop button, task cancelled, the task's tab closed):
   *  halt a replay in progress and abort a PLANNING call. A learning pass
   *  already running for a finished task is left alone — hosts call this
   *  during their own cleanup too. */
  stop() {
    this.stopped = true;
    try { this.llm.cancel?.("plan"); } catch { /* nothing in flight */ }
  }

  begin(goal) {
    this.goal = String(goal || "");
    this.stopped = false;
    this._ctxShown = new Set();
    this._plan = null;
    if (this.learnOn || this.skillsOn) { this.recorder.begin(this.goal, { kind: this.kind }); this.recorder.trace.scope = this.scope; }
    else this.recorder.active = false;
  }

  noteLlmCall() { this.recorder.noteLlmCall(); }

  _runner() {
    return new SkillRunner({
      tools: this.tools, store: this.store, recorder: this.recorder, tracer: this.tracer,
      isStopped: () => this.stopped,
      onEvent: (ev) => this._onRunnerEvent(ev),
    });
  }

  _onRunnerEvent(ev) {
    if (ev.type === "skill-start") {
      this._chips.set(ev.skill, this.ui.chip?.(`⚡ ${ev.skill}(${argsText(ev.args)})`, `learned skill · ${ev.total} step${ev.total === 1 ? "" : "s"}`));
      this.ui.working?.(`⚡ ${ev.skill}…`);
    } else if (ev.type === "cleared") {
      this.ui.note?.(`⚡ cleared an overlay that covered the target (${ev.how}).`);
    } else if (ev.type === "step") {
      this.ui.step?.(ev);
      this.ui.working?.(`⚡ ${ev.skill} — ${ev.idx + 1}/${ev.total}: ${cleanLine(ev.label, 50)}`);
    } else if (ev.type === "skill-end") {
      const chip = this._chips.get(ev.skill);
      this._chips.delete(ev.skill);
      const secs = (ev.ms / 1000).toFixed(1);
      if (ev.ok) chip?.setResult(true, `${ev.done} step${ev.done === 1 ? "" : "s"} · ${secs}s · 👁 verified`);
      else chip?.setResult(false, `failed at step ${(ev.failedAt ?? 0) + 1}/${ev.total}`, `Learned skill "${ev.skill}" stopped at step ${(ev.failedAt ?? 0) + 1}/${ev.total}:\n${ev.reason}\n\nThe model continues from here.`);
    }
  }

  /** Ask the host whether this chain may run (autopilot / sensitive rules live there). */
  async _approve(domain, chain, byName) {
    const sens = [];
    for (const c of chain) { const s = byName.get(c.skill); if (s) sens.push(...sensitiveSteps(s)); }
    const first = byName.get(chain[0]?.skill);
    let origin = "";
    try {
      const tab = await this.tools.getTargetTab();
      const here = tab?.url && /^https?:/.test(tab.url) ? new URL(tab.url) : null;
      origin = here && domainOfUrl(tab.url) === domain ? here.origin : (first?.start?.host ? `https://${first.start.host}` : "");
    } catch { origin = ""; }
    const description = `⚡ Run learned skill${chain.length === 1 ? "" : "s"}: ${chain.map(callText).join(" → ")}`;
    try {
      return !!(await this.ui.approve({
        description, origin, domain, sensitive: sens.length > 0,
        label: `skill:${chain.map((c) => c.skill).join("+")}${sens.length ? " [" + [...new Set(sens)].join(", ") + "]" : ""}`.slice(0, 120),
        why: sens.length ? `includes: ${[...new Set(sens)].join(", ")}` : `${chain.reduce((n, c) => n + (byName.get(c.skill)?.steps.length || 0), 0)} recorded steps on ${domain}`,
      }));
    } catch { return false; }
  }

  // ---------------------------------------------------------------- express (before the first model call)

  /**
   * Returns { ran, ok, preface, domain, source, plannerCalls }.
   * `ran:false` means nothing was executed and the page is untouched.
   */
  async express(goal) {
    const none = { ran: false, ok: false, preface: "", plannerCalls: 0 };
    if (!this.skillsOn) return none;
    let plannerCalls = 0;
    try {
      const sites = await knownSites(this.store, this.scope);
      if (!sites.length) return none;
      const known = sites.map((x) => x.site);
      const tab = await this.tools.getTargetTab();
      const url = tab?.url || "";
      const cands = candidateDomains(goal, url, known).filter((d) => known.includes(d)).slice(0, MAX_PLAN_DOMAINS);
      for (const site of cands) {
        const domain = storeKey(site, this.scope);
        const doc = await this.store.getDomain(domain);
        if (!doc) continue;
        const skills = await this.store.usableSkills(domain);
        if (!skills.length) continue;
        let plan = findExactPlan(doc, goal);
        if (!plan) {
          if (knownNoPlan(doc, goal)) continue; // already asked for this exact task: nothing fits
          this.ui.working?.("⚡ Checking learned skills…");
          plannerCalls++;
          plan = await planWithLlm(this.llm, { goal, url, domain: site, skills, playbooks: Object.values(doc.playbooks || {}) });
          if (!plan.chain.length && !plan.error && !this.stopped) this.store.rememberNoPlan(domain, goal).catch(() => {});
        }
        if (this.stopped) return { ...none, plannerCalls };
        if (!plan.chain.length) continue;
        const byName = new Map(skills.map((s) => [s.name, s]));
        if (!(await this._approve(site, plan.chain, byName))) {
          this.ui.note?.(`⚡ Learned skills for ${site} were not run (not approved) — continuing step by step.`);
          return { ...none, plannerCalls };
        }
        if (this.stopped) return { ...none, plannerCalls };
        const steps = plan.chain.reduce((n, c) => n + (byName.get(c.skill)?.steps.length || 0), 0);
        this.ui.note?.(`⚡ Using ${plan.chain.length} learned skill${plan.chain.length === 1 ? "" : "s"} for ${site} (${steps} steps, ${plan.source === "exact" ? "same task as before — no planning call" : "1 planning call"})…`);
        const run = await this._runner().runChain(domain, plan.chain, byName, { site });
        this._plan = { domain, site, chain: plan.chain, source: plan.source, run };
        const secs = (run.ms / 1000).toFixed(1);
        if (run.ok) this.ui.note?.(`⚡ ${run.steps} learned steps done in ${secs}s without the model.`);
        else if (run.failed?.reason !== "stopped") this.ui.note?.(`⚡ Learned skills covered ${run.steps} step${run.steps === 1 ? "" : "s"} (${secs}s), then "${run.failed?.skill}" could not continue — the model takes over from here.`);
        return { ran: true, ok: run.ok, preface: formatReport(site, run, plan), domain: site, source: plan.source, plannerCalls, steps: run.steps, ms: run.ms };
      }
    } catch (e) {
      console.warn("[learn] express failed:", e?.message || e);
    }
    return { ...none, plannerCalls };
  }

  // ---------------------------------------------------------------- model-facing

  /** "[LEARNED SKILLS — site]" block for the page the agent is on — or, when
   *  `goal` is given (first message of a task) and the tab isn't on a known
   *  site yet, for the site the goal names. Once per site per task. */
  async contextFor(url, goal = "") {
    if (!this.skillsOn) return "";
    try {
      const here = domainOfUrl(url);
      const cands = here ? [here] : [];
      if (goal) {
        const known = (await knownSites(this.store, this.scope)).map((x) => x.site);
        for (const d of candidateDomains(goal, url, known)) if (known.includes(d) && !cands.includes(d)) cands.push(d);
      }
      for (const site of cands) {
        if (this._ctxShown.has(site)) continue;
        const skills = await this.store.usableSkills(storeKey(site, this.scope));
        if (!skills.length) continue;
        this._ctxShown.add(site);
        return contextBlock(site, skills);
      }
    } catch { /* store unavailable */ }
    return "";
  }

  /**
   * Execute a model-issued {"tool":"skill"} / {"tool":"skill_chain"} action.
   * Returns { result (JSON-able object for [BROWSER_RESULT]), hint, ledger }.
   */
  async runAction(action) {
    const tool = "skill";
    const err = (error, extra = {}) => ({ result: { tool, ok: false, error, ...extra }, hint: "", ledger: `skill → FAIL: ${error.slice(0, 80)}` });
    if (!this.skillsOn) return err("Learned skills are turned off — do the steps yourself.");
    // normalize: {name,args} | {skill,args} | {chain:[{name|skill,args}]}
    const rawChain = Array.isArray(action.chain) ? action.chain : Array.isArray(action.skills) ? action.skills : [{ name: action.name || action.skill, args: action.args }];
    const chain = rawChain
      .filter((c) => c && typeof c === "object")
      .slice(0, MAX_CHAIN)
      .map((c) => ({ skill: slug(c.name || c.skill || ""), args: c.args && typeof c.args === "object" && !Array.isArray(c.args) ? Object.fromEntries(Object.entries(c.args).slice(0, 12).map(([k, v]) => [slug(k, 32), v == null || typeof v === "object" ? "" : cleanLine(String(v), 300)])) : {} }))
      .filter((c) => c.skill && c.skill !== "skill");
    if (!chain.length) return err('Provide the skill name: {"tool":"skill","name":"<name>","args":{…}}.');

    // which site do these skills belong to? the current page first, then the task's sites
    const tab = await this.tools.getTargetTab();
    const known = (await knownSites(this.store, this.scope)).map((x) => x.site);
    const order = [...new Set([domainOfUrl(tab?.url || ""), ...candidateDomains(this.goal, tab?.url || "", known), ...known].filter((d) => d && known.includes(d)))];
    let domain = "", site = "", byName = null;
    for (const d of order) {
      const skills = await this.store.usableSkills(storeKey(d, this.scope));
      const m = new Map(skills.map((s) => [s.name, s]));
      if (m.has(chain[0].skill)) { site = d; domain = storeKey(d, this.scope); byName = m; break; }
    }
    if (!byName) return err(`No learned skill named "${chain[0].skill}" for this site.`, { hint: "Use only skills listed in a [LEARNED SKILLS] block, or do the steps yourself." });
    for (const c of chain) {
      const s = byName.get(c.skill);
      if (!s) return err(`No learned skill named "${c.skill}" on ${site}.`, { available: [...byName.keys()].slice(0, 30) });
      const missing = (s.params || []).filter((p) => !String(c.args[p.name] ?? "").trim()).map((p) => p.name);
      if (missing.length) return err(`Skill "${c.skill}" needs argument(s): ${missing.join(", ")}.`, { params: (s.params || []).map((p) => ({ name: p.name, example: p.example })) });
    }
    if (!(await this._approve(site, chain, byName))) return err("The user did not approve running this skill. Ask how to proceed, or continue step by step.");
    if (this.stopped) return err("Stopped.");

    const run = await this._runner().runChain(domain, chain, byName, { firstLookMs: INLOOP_FIRST_LOOK_MS, site, lenientFirst: true });
    const result = {
      tool, ok: run.ok, ms: run.ms,
      ran: run.results.map((r) => ({ skill: r.skill, ok: r.ok, steps_done: r.done, steps_total: r.total, ...(r.ok ? {} : { failed_step: r.failedAt != null ? r.failedAt + 1 : null, reason: r.reason }) })),
      ...(run.notRun.length ? { not_run: run.notRun.map((c) => c.skill) } : {}),
    };
    const hint = run.ok
      ? "The skill's steps are done and were confirmed on screen — do not repeat them. Continue with the next part of the task."
      : `Skill "${run.failed?.skill}" stopped: ${run.failed?.reason}. Its earlier steps (if any) were done. Continue MANUALLY from the page below — do not call the same skill again with the same arguments.`;
    return { result, hint, ledger: `skill ${chain.map((c) => c.skill).join("+")} → ${run.ok ? `ok (${run.steps} steps)` : "FAIL: " + String(run.failed?.reason || "").slice(0, 80)}` };
  }

  // ---------------------------------------------------------------- end of task -> learning

  /**
   * Finish the task. After a verified success with at least one model-driven
   * action, starts the learning pass. Resolves when the trace is finalized;
   * the returned object carries `learning` — a promise for the pass itself,
   * which hosts normally do NOT await (it only needs the model, not the page).
   */
  async end({ endReason = null, summary = "", verified = true } = {}) {
    const plan = this._plan; // read BEFORE awaiting: the next task's begin() may run meanwhile
    this._plan = null;
    const learnOn = this.learnOn;
    const trace = await this.recorder.end({ endReason, summary });
    if (!trace || !learnOn) return { learning: null };
    // Only a VERIFIED success is learned from — a "done" the loop merely
    // accepted after repeated unverified attempts proves nothing.
    if (endReason !== "done" || verified === false) return { learning: null, reason: "not a verified success" };
    const okSteps = trace.steps.filter((s) => s.ok && s.status !== "skipped");
    if (!okSteps.length) return { learning: null, reason: "no actions" };
    const manual = okSteps.filter((s) => s.via !== "skill");

    if (!manual.length) {
      // Pure replay — nothing new to learn. Make the identical task free next
      // time (only a self-contained task description is remembered word for word).
      try {
        if (plan?.run?.ok && plan.source !== "exact" && isReplayableGoal(trace.goal)) await this.store.rememberChain(plan.domain, trace.goal, plan.chain);
        if (plan?.domain) await this.store.addLog(plan.domain, { goal: cleanLine(trace.goal, 200), mode: "express", llmCalls: trace.llmCalls || 0, ms: trace.endedAt - trace.startedAt, steps: okSteps.length });
      } catch (e) { console.warn("[learn] could not remember the plan:", e?.message || e); }
      return { learning: null, reason: "replay only" };
    }

    await this.store.pushPending(trace);
    const stop = keepAlive();
    const learning = (async () => {
      try {
        const res = await learnTrace(trace, { store: this.store, llm: this.llm, note: (t) => this.ui.note?.(t) });
        await this.store.removePending(trace.id);
        return res;
      } catch (e) {
        const attempts = await this.store.bumpPending(trace.id).catch(() => MAX_LEARN_ATTEMPTS + 1);
        if (attempts > MAX_LEARN_ATTEMPTS) await this.store.removePending(trace.id).catch(() => {});
        this.ui.note?.(`🎓 Could not learn from this task (${cleanLine(e?.message || e, 120)}) — will retry later.`);
        return null;
      } finally { stop(); }
    })();
    return { learning };
  }
}
