// FUNC-1: Task intake — WS client to the browser-agent daemon
// (~/projekty/browser-agent-daemon, ws://127.0.0.1:18880/ws).
//
// The daemon sends tasks; this module runs them through the EXACT same
// agent loop (lib/agent.js) and tools (lib/tools.js) as the side-panel chat
// — just headless (its own tab group, no panel ports) and with a few
// task-only behaviors switched on: full autopilot (no human to click
// "approve"), zero-checkout hard stop, captcha pause, and the vision_check
// bridge.
//
// Protocol (spec browser-agent-spec.md FUNC-1/FUNC-6):
//  daemon -> extension: {type:"task", task:{id,goal,site,policy,convId,model,context,thinking}}
//                        model/context/thinking (task-model-ctx) are daemon-controlled, read
//                        fresh at dispatch time: model overrides the backend for THIS task
//                        only, context is appended to the system prompt as standing
//                        instructions, thinking ("off"|"low"|"medium"|"high") overrides the
//                        reasoning effort for THIS task's backend only (pt.11).
//                        {type:"steer", id, text}
//                        {type:"cancel", id}
//                        {type:"vision_result", id, verdict}
//                        {type:"domain-context", id, domain, text}  — reply to this
//                        extension's own get-domain-context request (below).
//  extension -> daemon: {type:"hello", token, version, instance, acceptTasks}
//                        {type:"progress", id, phase, step:{...}, ts}
//                        {type:"shot", id, png_b64, reason, question?}
//                        {type:"result", id, status, result, artifacts?}
//                        {type:"captcha", id, kind, url, shot_b64}
//                        {type:"log", id, msg}
//                        {type:"usage", id, costUsd, tokensIn, tokensOut, turns}  — task-model-ctx
//                        (pt.10): cumulative cost/tokens for this task, sent after every LLM turn.
//                        {type:"task-tab", id, tabId}  — FUNC-9 session replay: lets the
//                        daemon map taskId -> tabId so it can request task-scoped shots
//                        (always, independent of /stream viewers) and persist them to disk.
//                        {type:"get-domain-context", id, domain}  — task-model-ctx: asks the
//                        daemon for a domain's standing operator context; id here is just a
//                        request-correlation id (not a task id).
//                        {type:"get-domain-skills", id, domain, intent?}  — SKILLS: asks the
//                        daemon for this domain's stored skills (lib/skills-client.js); id is a
//                        request-correlation id, not a task id. Reply: {type:"domain-skills", ...}.
//                        {type:"skill-attempt", skillId, taskId, verified, actedEarly, outcome,
//                        latencySavedMs?, notes?}  — SKILLS: reports a cheap-check revisit's
//                        outcome; fire-and-forget, no reply.
//                        {type:"skill-verify-llm", id, skillId, cropB64, role}  — SKILLS: layer-3
//                        cheap-check fallback, one scoped vision LLM call. Reply:
//                        {type:"skill-verify-llm-result", id, skillId, verdict}.

import { DirectBackend } from "./direct.js";
import { AgentLoop } from "./agent.js";
import { BrowserTools } from "./tools.js";
import { Tracer } from "./trace.js";
import * as stream from "./stream.js";
import * as skillsClient from "./skills-client.js";
import * as playbook from "./playbook.js";
import * as profiles from "./profiles.js";
import { LearningSession } from "./learn/session.js";
import { makeLearnLlm } from "./learn/llm.js";
import { buildHello, connectionSignature, resolveInstanceName, daemonUrl, acceptsTasks } from "./daemon-link.js";

const VERSION = "0.3.3-pairing"; // 0.3.3 = device pairing: short code from the PWA redeemed at {pairBase}/api/pair/redeem → daemonWsUrl + token set automatically (lib/pairing.js, Options "Sparuj urządzenie"). 0.3.2 = multi-instance: configurable daemon WS URL, instance name + acceptTasks in hello (lib/daemon-link.js), reconnect on any of those changing. 0.3.1 = tab-stream frames: per-tab capture lock (overlapping Page.captureScreenshot left tabs rendering scaled/shifted), no visible-tab fallback for task/emulated tabs, every frame carries its viewport size. 0.3.0 = LEARN (lib/learn/): trace recording, post-task skill learning, express replay of learned skills before/inside the agent loop. Older notes:  bump so the daemon log (and the smoke test) can tell a reloaded extension apart from the still-live one (0.2.29 = raster/CSS cursor + semantic wait + expect postcondition; 0.2.30 = flame-trace span instrumentation — new WS message type "trace", daemon-task-only; 0.2.31 = trace-live — immediate "trace-open"/"trace-close" per span, batch "trace" kept as a safety-net, but manifest.json was left at 0.2.30 — collided with this task's planned 0.2.31 bump, so skip ahead to 0.2.32; 0.2.32 = cursor-visibility-hidden — overlays now draw in document.hidden tabs since Page.captureScreenshot renders them anyway; 0.2.33 = readonly-pacing — read-only tools (snapshot/get_text/screenshot/extract/etc.) skip pacedDelay's humanize pause/idle-drift, since it added pure overhead with zero anti-bot value)
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 30000;
// ETAP 9: while captcha-paused, re-scan the page every ~10 s — the human may
// clear the captcha via DO MODE (tabs.andrzej.party) at any moment, and the
// task must RESUME on its own instead of failing.
const CAPTCHA_RESUME_POLL_MS = 10000;
// Safety net only — the daemon's CAPTCHA_WAIT_TIMEOUT_MS (30 min) is the real
// ceiling and fail/cancels the task from its side; this backstop covers the
// daemon being unreachable/silent (it keeps the old fail path alive).
const CAPTCHA_TIMEOUT_MS = 31 * 60 * 1000;
const ASK_WAIT_TIMEOUT_MS = 10 * 60 * 1000; // how long a task waits for a steer after {"tool":"ask"}
const VISION_TIMEOUT_MS = 60 * 1000;
const TASK_VIEWPORT = { width: 1536, height: 864 };

function dataUrlToB64(dataUrl) {
  if (!dataUrl) return null;
  const i = dataUrl.indexOf(",");
  return i >= 0 ? dataUrl.slice(i + 1) : dataUrl;
}

/** Short correlation id for a WS request/response round-trip (get-domain-context). */
function genReqId() {
  return (crypto.randomUUID?.() || Math.random().toString(36).slice(2)).replace(/-/g, "").slice(0, 12);
}

/** Best-effort eTLD+1-ish domain from a URL or free-text goal (for the 1-tab-per-domain lock). */
function extractDomain(text) {
  const s = String(text || "");
  const m = s.match(/https?:\/\/[^\s"'<>]+/i) || s.match(/\b([a-z0-9-]+\.)+[a-z]{2,}\b/i);
  if (!m) return null;
  // Strip trailing prose punctuation a sentence often leaves stuck to a bare
  // URL/domain mention (e.g. "...example.com, kliknij..." — the comma is not
  // part of the host). The URL constructor happily accepts it otherwise.
  const cleaned = m[0].replace(/[.,;:!?)\]]+$/, "");
  try {
    const u = new URL(cleaned.startsWith("http") ? cleaned : "https://" + cleaned);
    return u.hostname.replace(/^www\./, "").toLowerCase();
  } catch { return null; }
}

/**
 * One running (or queued) task — owns a dedicated tab group, its own
 * BrowserTools/AgentLoop/DirectBackend, and the daemon-facing WS reporting.
 */
class TaskSession {
  constructor(intake, task) {
    this.intake = intake;
    this.task = task;
    this.id = task.id;
    // task-model-ctx: `site` is no longer required/sent — derive purely from the
    // goal text, same as the daemon's own lock (lib/domain.js mirror comment).
    this.domain = extractDomain(task.goal);
    // viewport-profiles: the daemon includes the resolved profile on every task
    // dispatch (profileId + full profile object). Default to a plain desktop
    // normalize when a dispatch omits them (older daemon / malformed message).
    this.profileId = String(task.profileId || task.profile?.id || "desktop");
    this.profile = task.profile || null;
    this.visitedDomains = new Set(); // task-model-ctx: per-domain context injected ONCE per domain per task
    this._skillsCache = new Map(); // SKILLS: domain -> Promise<skills[]>, fetched ONCE per domain per task
    this._sweepAttemptedDismissIds = new Set(); // page-watch-resume-v1: "max 1 attempt per skill per task" across the whole task, not just one playbook run
    this.groupId = null;
    this.tabId = null;
    this.tools = null;
    this.agent = null;
    this.backend = null;
    this.cancelled = false;
    this.cancelReason = ""; // tabs-app-overhaul: set to "tab-closed" by TaskIntake's tabs.onRemoved safety net
    this.captchaFailed = false;
    this.lastNote = "";
    this._pendingSteers = [];
    this._captchaResolve = null;
    this._captchaTimer = null;
    this._waitingResolve = null;
    this._waitingTimer = null;
    this._visionResolve = null;
    this._visionReject = null;
    this._visionTimer = null;
    this.learning = null;        // LEARN: LearningSession (lib/learn/session.js), created in start()
    this._learningPass = null;   // LEARN: promise of the post-task learning pass (awaited, bounded, before the domain lock is released)
    // ETAP 6: tab ceiling for this task (daemon-sent task.maxTabs / tab-limit).
    // taskTabIds tracks every tab the task opened (hooked in BrowserTools);
    // keepTabIds are daemon-pinned tabIds that must never be auto-closed.
    this.maxTabs = Math.max(1, Number(task?.maxTabs) || 3);
    this.taskTabIds = [];
    this.keepTabIds = new Set();
    // flame-trace/trace-live: per-task span recorder, see lib/trace.js. The
    // onOpen/onClose hooks push live span start/end over the WS as they
    // happen; flushTrace() below still sends the completed batch too.
    this.tracer = new Tracer({
      onOpen: (sid, pid, name, cat, t0) => this.send({ type: "trace-open", sid, pid, name, cat, t0 }),
      onClose: (sid, t1, meta) => this.send({ type: "trace-close", sid, t1, meta }),
    });
  }

  send(msg) { this.intake.send({ ...msg, id: this.id }); }

  /** flame-trace: drain the tracer and push a {type:"trace"} batch to the
   *  daemon. Called after every tool action, every LLM turn, and finally in
   *  start() — a no-op (empty array) when nothing new was recorded. */
  flushTrace() {
    const spans = this.tracer.flush();
    if (spans.length) this.send({ type: "trace", spans });
  }

  /** Daemon-sent tab ceiling — task.maxTabs applies at dispatch; this message
   *  (re)asserts the limit or pins a keep list any time later. */
  applyTabLimit(msg) {
    if (Number.isFinite(msg.maxTabs)) this.maxTabs = Math.max(1, Number(msg.maxTabs));
    // Merge (never clobber) the pinned keep list: the daemon sends keep:[] at
    // dispatch to (re)assert the ceiling, and blindly replacing would drop any
    // keepTabIds pinned by an earlier tab-limit message on the same task
    // (suggestion from ETAP 6 review).
    if (Array.isArray(msg.keep)) { for (const id of msg.keep) this.keepTabIds.add(id); }
    this.enforceTabLimit("daemon tab-limit");
  }

  onTaskTabCreated(tabId) {
    if (tabId == null) return;
    this.taskTabIds.push(tabId);
    this.enforceTabLimit();
  }

  /** Keeps at most maxTabs tabs in the task's group: the primary tab and any
   *  pinned keepTabIds survive; past that the OLDEST extra tabs are closed
   *  (chrome.tabs.remove) with their CDP session detached first. */
  async enforceTabLimit(reason = "MAX_TABS_PER_TASK") {
    const extras = this.taskTabIds.filter((id) => id != null && id !== this.tabId && !this.keepTabIds.has(id) && !stream.isUserTab(id));
    const overflow = extras.slice(0, Math.max(0, extras.length - (this.maxTabs - 1)));
    for (const tabId of overflow) {
      this.taskTabIds = this.taskTabIds.filter((id) => id !== tabId);
      this.send({ type: "log", msg: `${reason}: zamykam najstarszy tab ${tabId} (limit ${this.maxTabs}).` });
      try { await this.tools?.cdp?.detach(tabId); } catch { /* not attached */ }
      try { await chrome.tabs.remove(tabId); } catch { /* already gone */ }
    }
  }

  /** FUNC-1 steer: live mid-loop injection, or — if the loop is between runs
   *  (just started / paused after {"tool":"ask"}) — queued into the next one. */
  steer(text) {
    const t = String(text || "").trim();
    if (!t) return;
    if (this._captchaResolve) { // any operator message while captcha-paused counts as "resolved"
      const resolve = this._captchaResolve; this._captchaResolve = null;
      clearInterval(this._captchaTimer);
      resolve("solved");
    }
    if (this.agent?.running) { this.agent.injectUserMessage(t); return; }
    if (this._waitingResolve) {
      clearTimeout(this._waitingTimer);
      const resolve = this._waitingResolve; this._waitingResolve = null;
      resolve(t);
      return;
    }
    this._pendingSteers.push(t); // not started its first run() yet
  }

  /** @param reason - "tab-closed" (tabs-app-overhaul safety net: the task's own
   *  tab vanished — chrome.tabs.onRemoved below) reports a distinct result from
   *  a plain operator cancel; omitted/anything else keeps the old behavior. */
  cancel(reason) {
    this.cancelled = true;
    if (reason) this.cancelReason = reason;
    this.learning?.stop(); // LEARN: halt a learned-skill replay in progress
    this.agent?.stop();
    if (this._captchaResolve) { const r = this._captchaResolve; this._captchaResolve = null; clearInterval(this._captchaTimer); r("cancelled"); }
    if (this._waitingResolve) { const r = this._waitingResolve; this._waitingResolve = null; clearTimeout(this._waitingTimer); r(null); }
  }

  /** task-model-ctx: AgentLoop hook — called with the URL every time it lands on a
   *  (possibly new) page. Round-trips to the daemon for that domain's standing
   *  context ONCE per domain per task; returns an operator-style block to inject,
   *  or "" if there's none / it was already injected for this task. */
  async handleDomainVisit(url) {
    const domain = extractDomain(url);
    if (!domain || this.visitedDomains.has(domain)) return "";
    this.visitedDomains.add(domain);
    this.sweepDismissalsFireAndForget(domain); // page-watch-resume-v1 — never blocks the domain-context round-trip below
    const text = await this.intake.getDomainContext(domain);
    return text ? `[SITE CONTEXT for ${domain}]\n${text}` : "";
  }

  /** page-watch-resume-v1: the deterministic playbook's own SWEEP step only
   *  runs when maybeRunSearchPlaybook() takes over the whole flow — most
   *  pages are driven by the normal LLM agent loop instead, which has no
   *  equivalent. This mirrors just the dismissal half (not the full search
   *  flow) for THAT path: one bounded, fire-and-forget attempt per newly-
   *  visited domain, using the same learned-skills-then-denylist playbook
   *  and the same per-task "attempted" set so a skill is never clicked
   *  twice. Never awaited by the caller — a slow/failed sweep must not
   *  delay the agent loop's own next action. */
  sweepDismissalsFireAndForget(domain) {
    void this._sweepDismissals(domain).catch((e) => console.warn("[taskintake] dismissal sweep failed:", e.message));
  }

  async _sweepDismissals(domain) {
    const skills = await this.getDomainSkills(domain);
    const tab = await this.tools.getTargetTab();
    if (!tab) return;
    const result = await skillsClient.runDismissalPlaybook(this.intake, this.tools.cdp, tab.id, {
      taskId: this.id, skills, attemptedSkillIds: this._sweepAttemptedDismissIds, profile: this.profileId,
    });
    if (!result.dismissed) return;
    this.send({
      type: "progress", phase: "step",
      step: { tool: "dismiss", ok: true, note: `sweep: dismissed ${result.role || "banner"} (${result.via})`, kind: "action", x: result.x, y: result.y, vw: TASK_VIEWPORT.width, vh: TASK_VIEWPORT.height },
      ts: Date.now(),
    });
  }

  /** SKILLS: this domain's stored skills (lib/skills-client.js), fetched ONCE
   *  per domain per task and cached — tools.js's early-ready gate calls this
   *  on every navigate; a cold cache miss costs one WS round-trip (<=5s
   *  timeout, resolves to [] rather than stalling), a warm one costs nothing. */
  getDomainSkills(domain) {
    if (!domain) return Promise.resolve([]);
    if (!this._skillsCache.has(domain)) {
      this._skillsCache.set(domain, skillsClient.fetchDomainSkills(this.intake, domain, null, this.profileId));
    }
    return this._skillsCache.get(domain);
  }

  /** skill-playbook-v1: if the goal looks like a plain search AND this domain
   *  already has a trusted search_input skill, run the whole navigate->fill->
   *  submit->verify flow deterministically (lib/playbook.js) BEFORE the
   *  AgentLoop's first LLM call. Returns a context note to prepend to the
   *  goal text on success ("already there, don't repeat it"), or "" on any
   *  failure/skip — the normal AgentLoop then runs completely unchanged,
   *  starting from whatever state the page is actually in (which is either
   *  "untouched" if we never even navigated, or "navigated+typed+submitted
   *  but unverified", both of which the model can recover from itself via
   *  its own first snapshot — no worse than not having tried at all). */
  async maybeRunSearchPlaybook() {
    if (!this.domain) return "";
    const intentInfo = playbook.detectSearchIntent(this.task.goal);
    if (!intentInfo) return "";
    const skills = await this.getDomainSkills(this.domain);
    if (!playbook.hasPlaybookSkills(skills)) return "";

    this.send({ type: "log", msg: `🚀 playbook: trying a deterministic search for "${intentInfo.query}" on ${this.domain} (zero LLM turns)` });
    let navResult;
    try { navResult = await this.tools.navigate({ url: this.domain }); }
    catch (e) { navResult = { ok: false, error: e.message }; }
    if (!navResult?.ok) {
      this.send({ type: "log", msg: `↩️ playbook: navigate failed (${navResult?.error || "unknown"}) — falling back to the normal agent loop` });
      return "";
    }

    let result;
    try {
      result = await playbook.tryRunSearchPlaybook({
        tools: this.tools, intake: this.intake, taskId: this.id,
        domain: this.domain, intent: intentInfo.intent, query: intentInfo.query, profile: this.profileId,
      });
    } catch (e) {
      this.send({ type: "log", msg: `↩️ playbook: unexpected error (${e.message}) — falling back to the normal agent loop` });
      return "";
    }

    if (result.ran) this.reportPlaybookSteps(result);

    if (!result.ran || !result.verified) {
      this.send({ type: "log", msg: `↩️ playbook: ${result.reason || "did not complete"} — falling back to the normal agent loop` });
      return "";
    }
    this.send({ type: "log", msg: `✅ playbook: reached results in ${result.totalMs}ms with zero LLM turns (verified via ${result.verifyLayer})` });
    return `[PLAYBOOK] I already navigated to ${this.domain} and searched for "${intentInfo.query}" — zero LLM calls were used, this was done deterministically from learned coordinates. You are now on the results page: ${result.landedUrl}. Do NOT repeat the navigation or the search. Continue the task directly from here (read the results, extract what the goal asks for).`;
  }

  /** skill-playbook-v1: lib/playbook.js bypasses agent.js's executeAction
   *  entirely (that's the point — zero LLM round-trips), so NOTHING about
   *  its navigate/fill/submit would otherwise reach the daemon's steps
   *  table. lib/skills.js's post-task extraction keys off exactly that log
   *  to learn/confirm a results_verification skill — without reporting a
   *  synthetic action+nav step pair here, a domain fully taken over by the
   *  playbook could never generate another learning signal for it, EVEN
   *  WHEN unverified (verified only gates the context note above, not
   *  whether real navigation evidence exists worth learning from).
   *
   *  page-watch-resume-v1: also reports every dismissal the playbook's own
   *  SWEEP step or a remediation cycle performed — coordinate-bearing, so
   *  the daemon's post-task extraction (lib/skills.js, dismiss-role prompt
   *  guidance) can learn/confirm a cookie_banner/newsletter_close/... skill
   *  from a run that never even reached landedUrl. */
  reportPlaybookSteps(result) {
    for (const d of result.dismissals || []) {
      this.send({
        type: "progress", phase: "step",
        step: { tool: "dismiss", ok: true, note: `playbook: dismissed ${d.role || "banner"} (${d.via})`, kind: "action", x: d.x, y: d.y, vw: result.viewportW, vh: result.viewportH },
        ts: Date.now(),
      });
    }
    if (!result.landedUrl) return;
    this.send({
      type: "progress", phase: "step",
      step: { tool: "fill", ok: true, note: "playbook: filled search input", kind: "action", x: result.fillX, y: result.fillY, vw: result.viewportW, vh: result.viewportH },
      ts: Date.now(),
    });
    this.send({ type: "progress", phase: "step", step: { tool: "page_landed", url: result.landedUrl, kind: "nav" }, ts: Date.now() });
  }

  /** Daemon's answer to a vision_check (WS vision_result). */
  resolveVision(verdict) {
    if (!this._visionResolve) return;
    clearTimeout(this._visionTimer);
    const resolve = this._visionResolve;
    this._visionResolve = null; this._visionReject = null;
    resolve(verdict);
  }

  async start() {
    try {
      // Tab GROUPS only exist in "normal" browser windows — if the user's
      // focused window happens to be a devtools/popup/app window when a task
      // lands, an unqualified chrome.tabs.create() can place the new tab
      // there and chrome.tabs.group() then fails outright. Always target an
      // existing normal window explicitly (creating one as a last resort).
      const normalWindows = await chrome.windows.getAll({ windowTypes: ["normal"] });
      const targetWindowId = normalWindows[0]?.id;
      const tab = targetWindowId
        ? await chrome.tabs.create({ url: "about:blank", active: false, windowId: targetWindowId })
        : await chrome.tabs.create({ url: "about:blank", active: false });
      this.tabId = tab.id;
      stream.markTaskTab(this.tabId, true, this.id); // tab-stream PWA: never let stream.js attach/detach this tab itself + ETAP 8 owner/taskId tag
      this.send({ type: "task-tab", tabId: this.tabId }); // FUNC-9: daemon starts recording this task's tab
      this.groupId = await chrome.tabs.group({ tabIds: [tab.id] });
      await chrome.tabGroups.update(this.groupId, { title: `🤖 ${String(this.task.goal || "task").slice(0, 24)}`, color: "cyan" }).catch(() => {});

      this.tools = new BrowserTools({ groupId: this.groupId, getLastActiveTabId: () => this.tabId, tracer: this.tracer });
      stream.setTaskTabController(this.tabId, this.tools.cdp); // tab-stream: frames may have this controller (re-)attach the task tab
      this.tools.onTabCreated = (tabId) => this.onTaskTabCreated(tabId); // ETAP 6: track every tab this task opens
      // Zero-checkout is NON-NEGOTIABLE for daemon tasks — forced true regardless
      // of whatever the daemon sent in task.policy (defense against a buggy/
      // compromised daemon trying to disable it).
      this.tools.setPolicy({ ...(this.task.policy || {}), blockCheckout: true });
      this.tools.onCaptcha = (info) => this.handleCaptcha(info);
      this.tools.onVisionCheck = (info) => this.handleVisionCheck(info);
      this.tools.setTaskGoal(this.task.goal); // ETAP 10: vision-fallback title-vs-goal heuristic
      // SKILLS: lets tools.js's early-ready gate (navigate/goBack/etc, see
      // waitForTabLoad call sites) fetch this task's domain's stored skills
      // and report cheap-check attempts, without tools.js needing to know
      // about the WS link or TaskSession at all.
      this.tools.skillsCtx = { intake: this.intake, taskId: this.id, getSkills: (domain) => this.getDomainSkills(domain), profileId: this.profileId };
      await this.tools.setViewport(TASK_VIEWPORT.width, TASK_VIEWPORT.height);
      // viewport-profiles: apply the dispatched profile to the task's tab. ALWAYS
      // called (even for desktop — an explicit normalize that never assumes
      // prior state), so a stale emulated UA/metrics can't poison this task. The
      // entry is registered on the CDP controller so the re-attach path can
      // re-assert it after an unexpected detach, and on stream.js so emulated
      // frames are captured at the device viewport.
      const profileEntry = this.profile || skillsClient.getProfile(this.intake, this.profileId) || profiles.DESKTOP_NATIVE;
      this._activeProfile = profileEntry;
      this.tools.cdp.setTabProfile(this.tabId, profileEntry);
      stream.setStreamTabProfile(this.tabId, profileEntry);
      try { await profiles.applyProfile(this.tools.cdp, this.tabId, profileEntry); }
      catch (e) { this.send({ type: "log", msg: `viewport-profile apply failed (${e?.message || e}) — continuing with the browser default` }); }

      const settings = this.intake.getSettings();
      // ETAP 10: debug channel doubles as the action log — 429-backoff waits
      // ("⏳ LLM rate limit — czekam Xs") land in the daemon's task log.
      this.backend = new DirectBackend({ getSettings: this.intake.getSettings, debug: (m) => this.send({ type: "log", msg: String(m) }) });
      // task-model-ctx: the daemon may pin a model for THIS task (task.model, an
      // OpenRouter-style "vendor/model" id or a bare id for the extension's own
      // provider) — fall back to the extension's own configured provider/model
      // when absent, same as before this feature existed.
      const taskModel = String(this.task.model || "").trim();
      const taskProvider = taskModel.includes("/") ? "openrouter" : settings.directProvider;
      if (taskModel) this.backend.setSelection(taskProvider, taskModel);
      else this.backend.setSelection(settings.directProvider, settings.directModel);
      if (!this.backend.ready()) {
        throw new Error("No direct-mode model/API key configured in the extension settings.");
      }
      // task-model-ctx (pt.11): daemon-pinned reasoning effort for this task only.
      const taskThinking = String(this.task.thinking || "").trim();
      if (taskThinking) this.backend.setThinkingOverride(taskThinking);

      const sessionKey = `bagent-task:${this.id}`;
      // task-model-ctx (pt.10): forward the backend's cumulative per-session cost/
      // tokens (already accumulated across every turn — sessionKey is 1:1 with this
      // task) to the daemon on every LLM turn, so it has a live-and-final cost.
      this._onUsage = (ev) => {
        if (ev.detail?.sessionKey !== sessionKey) return;
        const u = ev.detail.usage;
        this.send({ type: "usage", costUsd: u.usd || 0, tokensIn: u.in || 0, tokensOut: u.out || 0, turns: u.reqs || 0 });
      };
      this.backend.addEventListener("usage", this._onUsage);

      // LEARN: record this task, replay learned skills where they fit, and
      // learn new ones after a verified success (lib/learn/). Uses its own
      // model client (same provider/model as the task) — the learning pass
      // outlives this task's backend, which cleanup() tears down.
      const taskUi = this.buildUiAdapter();
      this.learning = new LearningSession({
        tools: this.tools,
        getSettings: this.intake.getSettings,
        kind: "task",
        tracer: this.tracer,
        // a phone-profile task sees a different site than a desktop one — its skills are kept apart
        scope: this.profileId && this.profileId !== "desktop" ? this.profileId : "",
        llm: makeLearnLlm({
          getSettings: this.intake.getSettings,
          selection: () => ({ provider: taskModel ? taskProvider : settings.directProvider, model: taskModel || settings.directModel }),
          log: (m) => this.send({ type: "log", msg: String(m) }),
        }),
        ui: {
          note: (text) => this.send({ type: "log", msg: String(text) }),
          chip: (label, why) => taskUi.addChip(label, why),
          approve: (info) => this.agent.approveMacro(info),
          // every replayed step lands in the daemon's action log (with its real
          // on-screen coordinates) exactly like a model-driven action would
          step: (ev) => {
            // 👁 = how the control LOOKED compared with the learned one · ▣ = how much of the screen reacted
            const seen = [ev.look ? `👁 ${ev.look}` : "", ev.visual ? `▣ ${ev.visual}` : ""].filter(Boolean).join(" ");
            const tail = ev.status === "failed" ? ` — ${ev.reason}` : ev.status === "skipped" ? " — skipped (not present)" : seen ? ` · ${seen}` : "";
            this.send({
              type: "progress", phase: "step",
              step: { tool: ev.tool, ok: ev.status !== "failed", ms: ev.ms, note: `⚡ ${ev.skill} ${ev.idx + 1}/${ev.total}: ${ev.label}${tail}`, kind: "action", x: ev.x, y: ev.y, vw: ev.vw, vh: ev.vh, phases: ev.phases || undefined },
              ts: Date.now(),
            });
            this.flushTrace();
          },
        },
      });

      this.agent = new AgentLoop({
        chat: this.buildChatAdapter(sessionKey),
        tools: this.tools,
        // Full autopilot for the task's OWN loop only (scoped to this AgentLoop
        // instance — does NOT touch the real global settings, so the side-panel
        // chat's actionMode/allowedSites are completely unaffected). Sensitive
        // actions still go through requestApproval below, which auto-denies —
        // nobody is watching a panel for this tab group.
        // task-model-ctx: taskContext (base_context from the daemon) rides along
        // on settings so agent.js can append it to the system prompt — it never
        // touches the real extension settings object itself.
        getSettings: () => ({ ...this.intake.getSettings(), actionMode: "auto", allowedSites: [], taskContext: this.task.context || "" }),
        ui: this.buildUiAdapter(),
        // task-model-ctx: per-domain operator context, injected once per domain per task.
        onPageVisit: (url) => this.handleDomainVisit(url),
        tracer: this.tracer, // flame-trace
        learning: this.learning, // LEARN
      });

      // tabId here is FUNC-9's only hook into recording — it's the earliest point
      // the daemon learns which tab this task owns, so it can start requesting
      // 1 FPS shots for it (see browser-agent-daemon's streamlib.startRecording).
      this.send({ type: "progress", phase: "accepted", step: { note: "task accepted, tab ready" }, ts: Date.now(), tabId: this.tabId });

      // task-model-ctx: dropped the site dependency — `site` is no longer required/sent.
      let goalText = `Goal: ${this.task.goal}`;
      // LEARN: skills learned by THIS extension from earlier tasks come first —
      // they cover arbitrary flows, not just a search box. Only when none ran
      // does the older daemon-skill search playbook get its chance (if skills
      // did run, even partly, the page is mid-flow and must not be re-driven).
      this.learning.begin(this.task.goal);
      const ex = await this.learning.express(this.task.goal);
      this.flushTrace(); // flame-trace: skill.* spans
      const playbookNote = ex.ran ? "" : await this.maybeRunSearchPlaybook();
      this.flushTrace(); // flame-trace: playbook.* spans run before the agent loop's own flush points exist
      if (playbookNote) goalText += `\n\n${playbookNote}`;
      if (this._pendingSteers.length) goalText += `\n\n[OPERATOR STEER]\n${this._pendingSteers.splice(0).join("\n")}`;

      if (!this.cancelled && !this.captchaFailed) {
        await this.runLoop(goalText, { preface: ex.ran ? ex.preface : "", includePage: !!ex.ran });
      }
      // LEARN: close the trace while the tab still exists (the last action's
      // after-state is read from it); the learning pass itself only needs the model.
      try {
        const ended = await this.learning.end({
          endReason: this.cancelled || this.captchaFailed ? "stopped" : this.agent.endReason,
          summary: this.agent.lastSummary || this.lastNote,
          verified: this.agent.doneVerified,
        });
        this._learningPass = ended?.learning || null;
      } catch (e) { console.warn("[taskintake] learning.end failed:", e?.message || e); }

      if (this.cancelled && this.cancelReason === "tab-closed") {
        this.send({ type: "result", status: "failed", result: { reason: "tab closed by user" } });
      } else if (this.cancelled) {
        this.send({ type: "result", status: "cancelled", result: { reason: "cancelled by operator" } });
      } else if (this.captchaFailed) {
        this.send({ type: "result", status: "failed", result: { reason: "captcha unresolved" } });
      } else {
        const reason = this.agent.endReason;
        // ETAP 11: "loop-stuck" (3 consecutive replies without an executed
        // tool-call) is a FAILURE — surface a readable reason instead of the
        // misleading default {endReason} payload.
        const status = (reason === "step-limit" || reason === "no-reply" || reason === "loop-stuck") ? "failed" : "done";
        const result = { endReason: reason, summary: this.lastNote };
        if (reason === "loop-stuck") result.reason = "agent loop stuck — no tool executed";
        this.send({ type: "result", status, result });
      }
    } catch (e) {
      this.send({ type: "result", status: "failed", result: { reason: String(e?.message || e) } });
    } finally {
      this.flushTrace(); // flame-trace: final safety-net flush, covers every path above
      await this.cleanup();
      // LEARN: give the learning pass a bounded head start before this task's
      // domain lock is released (acceptTask's finally) — a follow-up task on
      // the same site then already finds the freshly learned skills.
      if (this._learningPass) {
        await Promise.race([this._learningPass.catch(() => {}), new Promise((r) => setTimeout(r, 45000))]);
      }
    }
  }

  /**
   * Drives the agent loop, and — per spec's "steer: jeśli czeka: dopisanie do
   * kolejki goalu" — if the model stops to {"tool":"ask"}, keeps the task
   * alive waiting for an operator steer (up to 10 min) instead of just dying;
   * a steer there restarts the loop with that text as the next user message.
   */
  async runLoop(initialText, { preface = "", includePage = false } = {}) {
    let text = initialText;
    let first = true;
    while (true) {
      // LEARN: `preface` = report of skills already replayed for this task; it
      // (and the page it refers to) accompany the FIRST model call only.
      await this.agent.run(text, { includePage: first && includePage, includeShot: false, preface: first ? preface : "" });
      first = false;
      if (this.cancelled || this.captchaFailed) return;
      if (this.agent.endReason === "ask") {
        this.send({ type: "progress", phase: "waiting_input", step: { note: this.lastNote || "" }, ts: Date.now() });
        const steerText = await new Promise((resolve) => {
          this._waitingResolve = resolve;
          this._waitingTimer = setTimeout(() => { this._waitingResolve = null; resolve(null); }, ASK_WAIT_TIMEOUT_MS);
        });
        if (steerText == null) return; // nobody answered in time — finalize as-is
        text = steerText;
        continue;
      }
      return;
    }
  }

  /** FUNC-4 + ETAP 9: on captcha, do NOT fail the task — enter the human-wait
   *  state (daemon flips it to waiting_input + notifies) and poll the page
   *  every ~10 s: a steer from the operator OR the captcha signals vanishing
   *  (human clicked through via DO MODE) both resume the agent loop. Only a
   *  hard local timeout (31 min backstop; the daemon cancels at 30) or an
   *  operator cancel still ends the task here. */
  async handleCaptcha(info) {
    this.send({ type: "captcha", kind: info.kind, url: info.url, shot_b64: dataUrlToB64(info.shotDataUrl) });
    this.send({ type: "log", msg: `captcha ${info.kind} — czekam na człowieka (DO MODE w tabs.andrzej.party); skanuję co ${Math.round(CAPTCHA_RESUME_POLL_MS / 1000)} s czy zniknęła.` });
    const waitSpan = this.tracer.start("captcha.wait", "captcha", { kind: info.kind });
    const verdict = await new Promise((resolve) => {
      this._captchaResolve = resolve;
      const startedAt = Date.now();
      let scanning = false; // no overlapping chrome.scripting scans from back-to-back ticks
      this._captchaTimer = setInterval(async () => {
        if (Date.now() - startedAt > CAPTCHA_TIMEOUT_MS) {
          clearInterval(this._captchaTimer);
          this._captchaResolve = null;
          resolve("timeout");
          return;
        }
        if (scanning || !this._captchaResolve || !this.tools) return;
        scanning = true;
        try {
          const kind = await this.tools.scanPageForCaptcha(); // throws when unscannable — keep waiting
          if (kind == null && this._captchaResolve) {
            clearInterval(this._captchaTimer);
            this._captchaResolve = null;
            resolve("solved");
          }
        } catch { /* can't scan right now — try again next tick */ }
        finally { scanning = false; }
      }, CAPTCHA_RESUME_POLL_MS);
    });
    waitSpan.end({ verdict });
    this.flushTrace();
    if (verdict === "timeout") {
      this.captchaFailed = true;
      this.agent.stop();
      throw new Error("captcha unresolved (timeout, nikt nie kliknął)");
    }
    // "solved" — via operator steer OR the page scan showing the captcha is
    // gone (human cleared it through DO MODE). Log it as a human-intervention
    // action step so the PWA Akcje panel and FUNC-10e analysis see it; then
    // return and let the blocked tool call (and the agent loop) continue.
    if (verdict === "solved") {
      this.send({ type: "progress", phase: "step", step: { tool: "human_captcha_resolve", note: "✋ człowiek rozwiązał captcha — wznawiam", kind: "action" }, ts: Date.now() });
    }
    // "cancelled" — agent.stopped is already true from cancel(); the loop exits on its own.
  }

  /** FUNC-5: round-trip a screenshot+question through the daemon's OpenRouter call. */
  handleVisionCheck({ question, dataUrl }) {
    return new Promise((resolve, reject) => {
      this._visionResolve = resolve;
      this._visionReject = reject;
      this.send({ type: "shot", png_b64: dataUrlToB64(dataUrl), reason: "vision_check", question });
      this._visionTimer = setTimeout(() => {
        if (this._visionReject) { this._visionResolve = null; this._visionReject = null; reject(new Error("vision_check timed out waiting for the daemon (60s)")); }
      }, VISION_TIMEOUT_MS);
    });
  }

  buildChatAdapter(sessionKey) {
    const backend = this.backend;
    const chat = {
      sessionKey: () => sessionKey,
      supportsAttachments: () => backend.supportsAttachments ?? true,
      lastPartialAt: 0, lastPartialLen: 0, firstPartialAt: 0, firstContentAt: 0,
      send: async ({ text, attachments, systemMessage, ephemeral }) => {
        chat.lastPartialAt = Date.now(); chat.lastPartialLen = 0; chat.firstPartialAt = 0; chat.firstContentAt = 0;
        return backend.sendAndWaitFinal({
          sessionKey, text, attachments, systemMessage, ephemeral,
          onPartial: (t, activityOnly) => {
            const now = Date.now();
            chat.lastPartialAt = now;
            if (!activityOnly) { chat.lastPartialLen = (t || "").length; if (!chat.firstContentAt) chat.firstContentAt = now; }
            if (!chat.firstPartialAt) chat.firstPartialAt = now;
          },
        });
      },
      cancel: () => backend.cancelRun(sessionKey),
      resetTurn: () => backend.resetTurn?.(sessionKey),
      storePermanent: () => {}, // no panel transcript for a headless daemon task
      canCompact: () => backend.kind === "direct",
      compactTurn: () => backend.compactTurn?.(sessionKey),
      contextTokens: () => backend.getContextTokens?.(sessionKey) || 0,
      usage: () => backend.getLastUsage?.(sessionKey) || null,
    };
    return chat;
  }

  buildUiAdapter() {
    return {
      addAssistant: (text) => { this.lastNote = text; this.send({ type: "log", msg: text }); },
      addChip: (label, why) => {
        this.send({ type: "progress", phase: "step", step: { note: label, why: why || "" }, ts: Date.now() });
        return {
          setResult: (ok, note) => {
            this.send({ type: "progress", phase: ok ? "step-ok" : "step-fail", step: { note: `${label} — ${note || (ok ? "ok" : "error")}` }, ts: Date.now() });
          },
        };
      },
      // We only ever land here for actions tools.js's isSensitiveAction() flagged
      // (non-sensitive ones already auto-run via the forced actionMode:"auto"
      // above) — but that heuristic is tuned for a human approval DIALOG and is
      // deliberately broad (e.g. "submit"/"send"/"confirm" match ANY ordinary
      // type="submit" button, not just checkout flows). Blanket-denying every
      // hit — as an earlier version of this code did — made the task unable to
      // click a plain search button. Zero-checkout (FUNC-3, checkoutBlockFor)
      // already hard-blocks placing orders/payments before this is ever
      // reached, so here we only need to catch what's ACTUALLY unsafe to run
      // unattended: credentials and genuinely destructive/monetary actions.
      requestApproval: async (info) => {
        const label = String(info?.label || "").toLowerCase();
        const unsafe = /password|cvc|cvv|\bcard\b|\bpay\b|\bbuy\b|purchase|\bdelete\b|\btransfer\b/.test(label);
        return unsafe ? "no" : "yes";
      },
      setWorking: () => {}, // too high-frequency (heartbeat ticks) to forward — addChip/setProgressLabel carry the real signal
      systemNote: (text) => this.send({ type: "log", msg: String(text) }),
      addScreenshotThumb: () => {}, // captcha/vision_check already send their own shots
      setProgressLabel: (label) => this.send({ type: "progress", phase: "label", step: { note: label }, ts: Date.now() }),
      debug: (kind, data) => {
        if (kind === "page") {
          // skill-playbook-v1: every URL the loop lands on, kind:"nav" (NOT
          // "action" — server.js only forwards kind="action" to the live
          // Akcje panel/replay markers, so this stays invisible there) —
          // lib/skills.js correlates it against the nearest preceding
          // coordinate action to learn a results_verification skill.
          this.send({ type: "progress", phase: "step", step: { tool: "page_landed", url: data.url, kind: "nav" }, ts: Date.now() });
          return;
        }
        // tabs-app-overhaul: heartbeat so the daemon's action log has no gaps
        // during a slow LLM round-trip or a post-action settle wait — kind
        // stays "thinking"/"waiting" (NOT "action") so server.js's Akcje
        // panel/replay markers (which key off kind:"action") ignore these.
        if (kind === "llm_start") {
          this.send({ type: "progress", phase: "thinking", step: { kind: "thinking", note: "🧠 agent myśli (LLM)" }, ts: Date.now() });
          return;
        }
        if (kind === "llm_done") {
          const sec = Math.round((Number(data?.totalMs) || 0) / 1000);
          this.send({ type: "progress", phase: "thinking", step: { kind: "thinking", note: `✅ LLM odpowiedział po ${sec}s` }, ts: Date.now() });
          this.flushTrace(); // flame-trace: push this turn's llm.* spans
          return;
        }
        if (kind === "wait") {
          const reason = data?.why || data?.reason || "";
          this.send({ type: "progress", phase: "waiting", step: { kind: "waiting", note: `⏳ czekam: ${reason}` }, ts: Date.now() });
          return;
        }
        if (kind !== "act") return;
        // SKILLS: x/y/vw/vh (set only when cdp.js resolved a real on-screen
        // target for this action) ride along to the daemon's steps table —
        // see lib/skills.js's post-task extraction on the daemon side.
        this.send({
          type: "progress", phase: "step",
          step: { tool: data.tool, ok: data.ok, ms: data.ms, movePoints: data.movePoints, note: data.note, kind: data.kind, x: data.x, y: data.y, vw: data.vw, vh: data.vh },
          ts: Date.now(),
        });
        this.flushTrace(); // flame-trace: push this action's tool.*/click.*/type.*/nav.* spans
      },
    };
  }

  /** Detach CDP from every tab this task touched (no stray yellow bar), close them,
   *  and tear down this.tools' onMessage listener (it's a fresh instance per task —
   *  without this every finished task would leak one permanent listener). */
  async cleanup() {
    if (this._onUsage) { this.backend?.removeEventListener("usage", this._onUsage); this._onUsage = null; } // task-model-ctx (pt.10)
    if (this.tabId != null) stream.markTaskTab(this.tabId, false); // ETAP 8: clears the owner/taskId tag too
    try { await this.tools?.destroy(); } catch { /* already gone */ }
    if (this.groupId == null) return;
    let tabs = [];
    try { tabs = await chrome.tabs.query({ groupId: this.groupId }); } catch { /* group gone already */ }
    for (const t of tabs) {
      try { await this.tools?.cdp?.detach(t.id); } catch { /* not attached */ }
      try { await chrome.tabs.remove(t.id); } catch { /* already closed */ }
    }
  }
}

export class TaskIntake {
  /** @param {object} deps  getSettings: () => current extension settings */
  constructor({ getSettings }) {
    this.getSettings = getSettings;
    this.ws = null;
    this.token = "";
    this.url = "";
    this.instance = "";
    this.signature = "";
    this.reconnectMs = RECONNECT_MIN_MS;
    this.reconnectTimer = null;
    this.sessions = new Map();          // taskId -> TaskSession
    this.activeDomains = new Set();     // 1-task-per-domain lock (defense-in-depth — the
    this.queuedByDomain = new Map();    // daemon already serializes this; see FUNC-6 queue)
    this._domainCtxWaiters = new Map(); // task-model-ctx: reqId -> {resolve, timer} for get-domain-context round-trips
    this._skillWaiters = new Map();     // SKILLS: reqId -> {resolve, timer} for get-domain-skills round-trips
    this._skillLlmWaiters = new Map();  // SKILLS: reqId -> {resolve, timer} for skill-verify-llm round-trips
    this._stopped = false;
    // tabs-app-overhaul safety net: a task's own tab can disappear out from
    // under it (user closed it by hand, or a daemon close-tab with
    // allowTask:true) — without this the task would just hang until whatever
    // CDP call it's mid-flight on throws. Finds the live session by tabId
    // (there's no tabId -> session index, but sessions.size is always small)
    // and fails it cleanly instead of leaving it to a random exception.
    chrome.tabs.onRemoved.addListener((tabId) => {
      for (const session of this.sessions.values()) {
        if (session.tabId === tabId && !session.cancelled) session.cancel("tab-closed");
      }
    });
  }

  /** task-model-ctx: round-trip {type:"get-domain-context"} -> {type:"domain-context"}.
   *  Resolves to "" (never rejects) on timeout or if the WS drops mid-flight, so a
   *  missing/slow daemon reply never stalls the AgentLoop. */
  getDomainContext(domain) {
    return new Promise((resolve) => {
      const id = genReqId();
      const timer = setTimeout(() => { this._domainCtxWaiters.delete(id); resolve(""); }, 5000);
      this._domainCtxWaiters.set(id, { resolve, timer });
      this.send({ type: "get-domain-context", id, domain });
    });
  }

  resolveDomainContext(msg) {
    const w = this._domainCtxWaiters.get(msg.id);
    if (!w) return;
    clearTimeout(w.timer);
    this._domainCtxWaiters.delete(msg.id);
    w.resolve(msg.text || "");
  }

  /** (Re)start the WS link using the current token — no-op/idle if the token is empty. */
  async refresh() {
    const settings = this.getSettings();
    const token = (settings.browserAgentToken || "").trim();
    if (!token) {
      console.log("[taskintake] no browser-agent token configured — staying idle.");
      this.token = "";
      this.signature = "";
      this.disconnect();
      return;
    }
    const instance = await resolveInstanceName(settings);
    const signature = connectionSignature(settings, instance);
    if (signature === this.signature && this.ws && this.ws.readyState === WebSocket.OPEN) return; // already connected with these settings
    this.token = token;
    this.url = daemonUrl(settings);
    this.instance = instance;
    this.signature = signature;
    this.disconnect(); // drop any old link (url/hello changed) before dialing again
    this._stopped = false;
    this.reconnectMs = RECONNECT_MIN_MS;
    this.connect();
  }

  disconnect() {
    this._stopped = true;
    clearTimeout(this.reconnectTimer);
    try { this.ws?.close(); } catch { /* already closed */ }
    this.ws = null;
  }

  connect() {
    if (this._stopped || !this.token) return;
    let ws;
    try { ws = new WebSocket(this.url); } catch (e) { console.warn("[taskintake] WS construct failed:", e.message); this.scheduleReconnect(); return; }
    this.ws = ws;
    ws.addEventListener("open", () => {
      this.reconnectMs = RECONNECT_MIN_MS;
      console.log("[taskintake] connected to browser-agent daemon.");
      this.send(buildHello({ token: this.token, version: VERSION, instance: this.instance, acceptTasks: acceptsTasks(this.getSettings()) }));
      stream.pushNow(); // don't make the daemon's tab registry wait for the next 10s heartbeat
    });
    ws.addEventListener("message", (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      this.onMessage(msg).catch((e) => console.warn("[taskintake] onMessage error:", e.message));
    });
    ws.addEventListener("close", () => { if (this.ws === ws) this.scheduleReconnect(); });
    ws.addEventListener("error", () => { /* close fires too — reconnect handled there */ });
  }

  scheduleReconnect() {
    if (this._stopped) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), this.reconnectMs);
    this.reconnectMs = Math.min(this.reconnectMs * 2, RECONNECT_MAX_MS);
  }

  send(msg) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try { this.ws.send(JSON.stringify(msg)); } catch { /* dropped — daemon will time the task out on its end */ }
    }
  }

  async onMessage(msg) {
    switch (msg?.type) {
      case "task": return this.acceptTask(msg.task);
      case "steer": return this.sessions.get(msg.id)?.steer(msg.text);
      case "cancel": return this.sessions.get(msg.id)?.cancel();
      case "tab-limit": return this.sessions.get(msg.id)?.applyTabLimit(msg); // ETAP 6
      case "vision_result": return this.sessions.get(msg.id)?.resolveVision(msg.verdict);
      case "domain-context": return this.resolveDomainContext(msg); // task-model-ctx
      case "domain-skills": return skillsClient.resolveDomainSkills(this, msg); // SKILLS
      case "skill-verify-llm-result": return skillsClient.resolveSkillVerifyLlm(this, msg); // SKILLS
      case "shot-req": return stream.handleShotReq(msg);
      case "human-click": return stream.handleHumanClick(msg);
      // ETAP 8: user tabs — opened/closed at the human's request from the /stream
      // PWA; never part of any task lifecycle (see lib/stream.js's guards).
      case "open-tab": return stream.openUserTab(msg);
      case "close-tab": return stream.closeUserTab(msg);
      default: return;
    }
  }

  async acceptTask(task) {
    if (!task?.id || !task?.goal || this.sessions.has(task.id)) return;
    if (!acceptsTasks(this.getSettings())) { // multi-instance: preview-only instance — the daemon shouldn't dispatch, but never run one
      this.send({ type: "log", id: task.id, msg: "this instance has acceptTasks=false — task not run." });
      return;
    }
    const domain = extractDomain(task.goal);
    if (domain && this.activeDomains.has(domain)) {
      // Defense-in-depth: the daemon (FUNC-6) is supposed to serialize tasks
      // per-domain BEFORE dispatching, so this should be rare in practice.
      const q = this.queuedByDomain.get(domain) || [];
      q.push(task);
      this.queuedByDomain.set(domain, q);
      this.send({ type: "log", id: task.id, msg: `domain ${domain} already has an active tab in this extension — queued locally.` });
      return;
    }
    if (domain) this.activeDomains.add(domain);
    const session = new TaskSession(this, task);
    this.sessions.set(task.id, session);
    try {
      await session.start();
    } finally {
      this.sessions.delete(task.id);
      if (domain) {
        this.activeDomains.delete(domain);
        const q = this.queuedByDomain.get(domain);
        const next = q?.shift();
        if (next) void this.acceptTask(next);
      }
    }
  }
}
