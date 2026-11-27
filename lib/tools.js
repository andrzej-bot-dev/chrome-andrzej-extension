// Browser tool executor — CDP-first with content script fallback.
// Uses chrome.debugger API (Chrome DevTools Protocol) for native OS-level events:
// - Input.dispatchMouseEvent for clicks (like Puppeteer)
// - Input.dispatchKeyEvent for keyboard
// - Page.captureScreenshot (works on ANY tab, not just visible)
// - Runtime.evaluate for DOM/snapshot (no active tab needed)
//
// Falls back to content script when CDP is unavailable (e.g. restricted URLs,
// user detached debugger, DevTools open on the tab).

import { CDPController, liveAttachedTabs } from "./cdp.js";
import * as humanize from "./humanize.js";
import { detectCaptchaSignal, scanPageDom, pageLooksBlocking } from "./captcha.js";
import { sameSite, hostnameOf, etld1 } from "./domain.js";
import * as skillsClient from "./skills-client.js";
import { RECORDED_TOOLS, READ_TOOLS } from "./learn/recorder.js";

const CONTENT_CMDS = new Set([
  "snapshot", "get_text", "page_info", "click", "fill", "press",
  "select_option", "scroll", "find_scroll_container", "find", "wait_for", "highlight", "working_indicator",
  "hover",
  "show_indicators", "hide_indicators", "update_cursor", "show_pill", "hide_pill",
  "read_page",
]);

const RESTRICTED_URL = /^(chrome|chrome-extension|edge|devtools|about|view-source|https:\/\/chrome\.google\.com\/webstore|https:\/\/chromewebstore\.google\.com):?/i;

// FUNC-3 hard safety stop: zero-checkout policy. Any navigate/click whose
// target URL or resolved element text clearly reads as checkout/payment/
// placing-an-order is refused OUTRIGHT — unlike the sensitive-action
// approval gate (agent.js), this is NOT askable, because the browser-agent
// daemon flow (FUNC-1/FUNC-6) runs unattended with nobody to click "yes".
// Intentionally blunt per spec ("lista domen-słów checkout/payment/order") —
// false positives are the accepted cost of never finishing a purchase.
// Exported so lib/stream.js's DO MODE human-click dispatch (FUNC-10f) can
// apply the exact same checkout/payment URL block instead of a second regex.
export const CHECKOUT_BLOCK_RE = /checkout|\bpayment\b|\bpay[\s-]?now\b|place[\s-]?order|submit[\s-]?order|\border\s+confirm/i;

// nav-humanize: structured-data kinds the model-facing `extract` tool accepts
// (canned scripts only — see extractSource() in lib/cdp/injected.js).
const EXTRACT_KINDS = new Set(["json_ld", "next_data", "meta", "links", "tables", "text"]);

// nav-humanize: read-only tools that never touch the page — no click/type/scroll,
// no DOM mutation, no navigation. The inter-action humanize pacing (actionDelay
// + idle cursor drift) exists to avoid acting "machine-gun fast" BETWEEN
// interactions; for pure reads it adds ~1.5-2.5s of pure overhead with zero
// anti-bot value, so pacedDelay skips them.
const READONLY_TOOLS = new Set([
  "snapshot", "read_page", "get_text", "page_info", "screenshot",
  "extract", "vision_check", "tab_info", "find", "find_scroll_container",
]);

// action-fast-semantic-wait pt.4: sanitize a model-supplied `expect` postcondition
// down to the known keys the waitForExpected primitive understands. Returns a
// clean object or null (null → fall back to the default settle ladder).
export function normalizeExpect(raw) {
  if (!raw || typeof raw !== "object") return null;
  const out = {};
  if (typeof raw.selector === "string" && raw.selector.trim()) out.selector = raw.selector.trim().slice(0, 300);
  if (typeof raw.gone === "string" && raw.gone.trim()) out.gone = raw.gone.trim().slice(0, 300);
  if (typeof raw.text === "string" && raw.text.trim()) out.text = raw.text.trim().slice(0, 300);
  if (typeof raw.urlPattern === "string" && raw.urlPattern.trim()) out.urlPattern = raw.urlPattern.trim().slice(0, 500);
  if (raw.urlChanged === true || raw.urlChanged === "true") out.urlChanged = true;
  if (out.selector && (raw.visible === true || raw.visible === "true")) out.visible = true;
  return Object.keys(out).length ? out : null;
}

// pt.5: turn a learned skill's (expectKind, expectValue) into a waitForExpected
// expect object. expectValue may be a bare string or a JSON-encoded object.
export function expectFromLearned(kind, value) {
  if (!kind || value == null) return null;
  if (typeof value === "string" && value.startsWith("{")) {
    try { return normalizeExpect(JSON.parse(value)); } catch { /* fall through to bare-string handling */ }
  }
  switch (kind) {
    case "urlPattern": return normalizeExpect({ urlPattern: String(value) });
    case "urlChanged": return { urlChanged: true };
    case "selector": return normalizeExpect({ selector: String(value), visible: true });
    case "text": return normalizeExpect({ text: String(value) });
    case "gone": return normalizeExpect({ gone: String(value) });
    default: return null;
  }
}

export class BrowserTools {
  /**
   * @param {object} opts
   *  groupId            – the tab group this instance operates within
   *  getLastActiveTabId – () => the user's last active tab id in the group
   *  cdp                – optional shared CDPController (parallel workers reuse the
   *                       root controller so one `attached` Set tracks every tab)
   *  pinnedTabId        – optional: hard-pin every operation to this tab id. Used by
   *                       scoped instances so parallel workers each act on their OWN
   *                       tab without touching the group's shared target resolution.
   */
  constructor({ groupId, getLastActiveTabId, cdp = null, pinnedTabId = null, policy = null, tracer = null }) {
    this.groupId = groupId;
    this.getLastActiveTabId = getLastActiveTabId || (() => null);
    this.cdp = cdp || new CDPController();
    this.pinnedTabId = pinnedTabId;
    this._cdpEnabled = true; // can be toggled off if user detaches debugger
    this.policy = humanize.mergePolicy(policy); // humanize/pacing policy — see lib/humanize.js
    // flame-trace: optional span recorder (daemon tasks only — see taskintake.js).
    // null for the side-panel chat, which makes every this.tracer?.* call below
    // a no-op — zero behavior/perf change there.
    this.tracer = tracer || null;
    this.cdp.tracer = this.tracer;
    this._navDepth = new Map(); // tabId -> navigation depth, see navDepth()
    // FUNC-4: set by taskintake.js for daemon-driven tasks only — async (info) => void.
    // Awaited inline from _dispatch, so it naturally PAUSES the tool-call/agent-loop
    // chain until the operator resolves the captcha (or it times out). null in normal
    // side-panel chat (nobody to "push a notification" to there).
    this.onCaptcha = null;
    this.onTabCreated = null; // ETAP 6: taskintake hook — every tab this task opens is reported here (tab ceiling)
    // FUNC-5: set by taskintake.js — async ({question, dataUrl}) => verdict (any JSON).
    // Backs the "vision_check" tool; null outside a daemon task (no OpenRouter/daemon
    // round-trip available from plain side-panel chat).
    this.onVisionCheck = null;
    // SKILLS: set by taskintake.js for daemon-driven tasks only — {intake,
    // taskId, getSkills(domain)}. null outside a daemon task (no WS link to
    // round-trip skills through from plain side-panel chat), in which case
    // every early-ready-gate call below is a no-op and behavior is unchanged.
    this.skillsCtx = null;
    // LEARN: trace recorder (lib/learn/recorder.js), attached by the session's
    // LearningSession. Every model-driven state-changing action that passes
    // through run() is recorded with its real before/after page state — the
    // ground truth the learning pass turns into skills. null = not recording.
    // Scoped (pinned) worker lanes never get one: their tabs are throwaway.
    this.recorder = null;

    // Only the root (unpinned) instance owns the detach listener — scoped instances
    // share its CDPController, so a per-scope listener would just be a duplicate leak.
    // taskintake.js makes a fresh root BrowserTools per task, so the listener MUST be
    // removable (via destroy()) or every finished task leaks one permanent listener.
    this._onDetach = null;
    if (!pinnedTabId) {
      this._onDetach = (msg) => {
        if (msg?.__ocx && msg.cmd === "cdp-detach") {
          this.cdp.attached.delete(msg.tabId);
          liveAttachedTabs.delete(msg.tabId);
        }
      };
      chrome.runtime.onMessage?.addListener(this._onDetach);
    }
  }

  /** Tear down the root instance: unregister its onMessage listener and detach
   *  CDP from every tab it ever attached to. Call once per task, from
   *  TaskSession.cleanup() — no-op on scoped (pinned) instances. */
  async destroy() {
    if (this._onDetach) {
      chrome.runtime.onMessage?.removeListener(this._onDetach);
      this._onDetach = null;
    }
    await this.cdp.detachAll().catch(() => {});
  }

  /** Replace the active humanize/pacing policy (task-scoped — see FUNC-2/taskintake). */
  setPolicy(policy) { this.policy = humanize.mergePolicy(policy); }

  /** Current navigation depth for a tab — incremented by navigate/click-that-
   *  navigates, decremented by back. Nudges the model toward {"tool":"back"}
   *  instead of piling up forward dives (see agent.js's buildPostActionContext). */
  navDepth(tabId) { return this._navDepth.get(tabId) || 0; }

  _bumpDepth(tabId, delta) {
    const d = Math.max(0, this.navDepth(tabId) + delta);
    this._navDepth.set(tabId, d);
    return d;
  }

  /** A tab-pinned view over the same group/CDP — every op targets `tabId`. */
  scopedTo(tabId) {
    const scoped = new BrowserTools({
      groupId: this.groupId,
      getLastActiveTabId: this.getLastActiveTabId,
      cdp: this.cdp,
      pinnedTabId: tabId,
      policy: this.policy,
      tracer: this.tracer,
    });
    scoped.onCaptcha = this.onCaptcha; // worker lanes report captchas through the same task gate
    scoped.onVisionCheck = this.onVisionCheck;
    scoped.taskGoal = this.taskGoal; // so sameSiteNavGuard's goal-URL exception also applies to worker lanes
    return scoped;
  }

  async getTargetTab() {
    // Pinned instances always resolve to their own tab (parallel worker isolation).
    if (this.pinnedTabId) {
      try { return await chrome.tabs.get(this.pinnedTabId); } catch { return null; }
    }
    const tabs = await chrome.tabs.query({ groupId: this.groupId });
    if (!tabs.length) return null;
    if (this._workerTabId) {
      const wt = tabs.find(t => t.id === this._workerTabId);
      if (wt) return wt;
    }
    const last = tabs.find(t => t.id === this.getLastActiveTabId());
    if (last) return last;
    const [focused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (focused && focused.groupId === this.groupId) return focused;
    return tabs.reduce((newest, t) => (t.id > newest.id ? t : newest), tabs[0]);
  }

  async requireTab() {
    const tab = await this.getTargetTab();
    if (!tab) throw new Error("No tabs left in the group.");
    if (RESTRICTED_URL.test(tab.url || "")) {
      throw new Error(`Can't operate on this page (${tab.url}). Switch to a regular web page.`);
    }
    return tab;
  }

  /** Try CDP first, fall back to content script. */
  async sendToContent(cmd, args = {}, pid = null, opts = {}) {
    const tab = await this.requireTab();

    // Try CDP first (for commands that have CDP equivalents)
    if (this._cdpEnabled) {
      try {
        const result = await this._cdpCommand(tab.id, cmd, args, pid, opts);
        if (result) return result;
      } catch (e) {
        // CDP failed — fall through to content script
        console.warn(`[CDP] ${cmd} failed, falling back to content script:`, e.message);
      }
    }

    // Fallback: content script
    const msg = { __ocx: true, cmd, args };
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await chrome.tabs.sendMessage(tab.id, msg);
        return res ?? { ok: false, error: "No response from the page." };
      } catch {
        if (attempt < 2) {
          try {
            await chrome.scripting.executeScript({
              target: { tabId: tab.id },
              files: [
                "content/ocx/refs.js",
                "content/ocx/dom-utils.js",
                "content/ocx/snapshot.js",
                "content/ocx/actions.js",
                "content/content.js",
              ],
            });
          } catch { /* already injected */ }
          await new Promise(r => setTimeout(r, 300 + attempt * 400));
        } else {
          throw new Error(`Can't connect to the page after ${attempt + 1} attempts.`);
        }
      }
    }
  }

  /** Dispatch a command to CDP. Returns null if command not supported via CDP. */
  async _cdpCommand(tabId, cmd, args, pid = null, opts = {}) {
    switch (cmd) {
      case "snapshot":
      case "read_page":
        return await this.cdp.getSnapshot(tabId, args);
      case "get_text":
        return await this.cdp.getText(tabId, args);
      case "page_info":
        return await this.cdp.getPageInfo(tabId);
      case "click": {
        const beforeUrl = (await chrome.tabs.get(tabId).catch(() => null))?.url;
        // action-fast-semantic-wait: kill-switch via policy.waitMode. Default
        // "idle" keeps today's exact behavior (network-idle + flush inside the
        // click); "semantic" splits action from wait and settles on an
        // expected postcondition. LLM-supplied `expect` wins; a learned skill
        // expect is only injected when semantic AND the LLM gave none (pt.5).
        // LEARN: express replay (lib/learn/runner.js) — waitMode "none": the
        // click returns at mouse-up and the runner does its own WATCH+CONFIRM.
        const waitMode = opts.express ? "none" : (this.policy.waitMode === "semantic" ? "semantic" : "idle");
        let expect = normalizeExpect(args.expect);
        let expectSource = expect ? "llm" : null;
        let learnedSkillId = null;
        if (waitMode === "semantic" && !expect) {
          const learned = await this._learnedExpectFor(tabId, args.ref || args.selector, beforeUrl);
          if (learned) { expect = learned.expect; expectSource = "learned"; learnedSkillId = learned.skillId; }
        }
        const res = await this.cdp.clickByRef(tabId, args.ref || args.selector, {
          dblclick: args.dblclick,
          humanize: this.policy.humanize,
          preferNavigate: !!this.pinnedTabId, // spawn_workers lanes stay fast, not humanized
          waitMode,
          expect,
          pid,
        });
        if (res && typeof res === "object") {
          res.waitMode = waitMode;
          if (expectSource) res.expectSource = expectSource;
          // pt.8 metrics flags derived from the settle outcome.
          const oc = res.waitOutcome;
          res.expect_hit = oc === "expect_hit";
          res.expect_timeout = oc === "expect_timeout";
          res.fallback = oc === "fallback" || oc === "navigate-fallback" || oc === "dom-settle";
        }
        // pt.5: a learned (not LLM) expect that timed out is a mismatch for its
        // skill — feed the existing streak/demote machinery, never a new one.
        if (learnedSkillId && this.skillsCtx && res?.expect_timeout) {
          const { intake, taskId, profileId } = this.skillsCtx;
          skillsClient.reportSkillAttempt(intake, { skillId: learnedSkillId, taskId, verified: false, actedEarly: false, outcome: "fail", notes: "learned expect timed out", profile: profileId });
        }
        if (res?.ok) {
          const afterUrl = (await chrome.tabs.get(tabId).catch(() => null))?.url;
          if (afterUrl && beforeUrl && afterUrl !== beforeUrl) this._bumpDepth(tabId, +1);
        }
        return res;
      }
      case "fill":
        return await this.cdp.fillByRef(tabId, args.ref || args.selector, args.value, { ...args, humanize: this.policy.humanize, pid, express: !!opts.express });
      case "press":
        return await this.cdp.pressKey(tabId, args.key);
      case "select_option":
        return await this.cdp.selectOption(tabId, args.ref || args.selector, args);
      case "scroll":
        return await this.cdp.scroll(tabId, { ...args, humanize: this.policy.humanize });
      case "find_scroll_container":
        return await this.cdp.findScrollContainer(tabId, args);
      case "find":
        return await this.cdp.find(tabId, args.query, args.max);
      case "wait_for":
        return await this.cdp.waitFor(tabId, args);
      case "show_indicators":
        await this.cdp.showIndicators(tabId); return { ok: true };
      case "hide_indicators":
        await this.cdp.hideIndicators(tabId); return { ok: true };
      case "update_cursor":
        await this.cdp.updateCursor(tabId, args.x, args.y); return { ok: true };
      case "show_pill":
        await this.cdp.showPill(tabId); return { ok: true };
      case "hide_pill":
        await this.cdp.hidePill(tabId); return { ok: true };
      default:
        return null; // not supported via CDP
    }
  }

  // ---------- tab-level tools (same as before, use chrome.tabs API) ----------

  /** Same-site navigate guard (nav-humanize): a deep navigate() call the
   *  model constructed itself from a URL it harvested (search results, a
   *  product grid) looks like a scraper hopping between pages instead of a
   *  person clicking through. Only let navigate() go straight to a NEW site,
   *  the bare site root (typing a domain in the address bar), or a URL that
   *  was actually given in the task goal — everything else on the SAME site
   *  must be reached by clicking an element on the current page. Returns a
   *  refusal object, or null to let navigate() proceed. */
  sameSiteNavGuard(currentUrl, targetUrl) {
    // Worker lanes (scopedTo/pinnedTabId) are read-only researchers whose whole
    // job is URL pagination — they can't do anything harmful by navigating, so
    // this guard (meant to curb the MAIN agent's scraper-shaped browsing) is
    // exempt for them entirely. Main-loop guard stays strict.
    if (this.pinnedTabId) return null;
    if (!currentUrl || !/^https?:\/\//i.test(currentUrl)) return null; // blank/new-tab/restricted — always allowed
    let target;
    try { target = new URL(targetUrl); } catch { return null; } // malformed — let navigate() report the real error
    if (!/^https?:$/i.test(target.protocol)) return null;
    if (!sameSite(currentUrl, targetUrl)) return null; // different site — always allowed
    if (target.pathname === "/" && !target.search && !target.hash) return null; // bare site root

    if (this.taskGoal) {
      // Normalize BOTH sides (strip scheme, www, trailing slash) before comparing —
      // the goal text may give the URL bare ("aliexpress.com/item/123") while the
      // navigate target is a fully-qualified "https://www.aliexpress.com/item/123".
      const strip = (s) => String(s || "")
        .replace(/[a-z][a-z0-9+.-]*:\/\//gi, "")
        .replace(/\bwww\./gi, "")
        .toLowerCase();
      const normTarget = strip(targetUrl).replace(/\/+$/, "");
      // Pull out URL-shaped tokens from the goal text instead of testing plain
      // substring containment against the whole prose blob — `.includes()` on
      // raw strings lets an unrelated numeric/path prefix collide (a goal
      // naming "site.com/item/1005006640618029" would also "contain" the
      // substring "site.com/item/100500", silently whitelisting a different
      // item) and lets a bare mention of "site.com/item" whitelist every
      // /item/* page. A token must either equal the target exactly, or be a
      // "/"-bounded prefix of it (the goal names a page, the target drills
      // into a sub-path of that same page).
      const tokens = strip(this.taskGoal).split(/[\s"'<>(),]+/).filter(Boolean).map((t) => t.replace(/\/+$/, ""));
      const allowed = normTarget && tokens.some((tok) => tok === normTarget || normTarget.startsWith(tok + "/"));
      if (allowed) return null; // user gave this exact URL, or a page under it
    }

    return {
      ok: false,
      error: `Same-site navigation must be done by CLICKING a link/element on the page (snapshot → click). Do not deep-link to pages you discovered programmatically. If you are returning to a previous page, use {"tool":"back"}.`,
    };
  }

  /** `opts.trusted` (LEARN: a navigate step replayed from a learned skill —
   *  it was legitimate when the model made it, see lib/learn/runner.js) skips
   *  the same-site guard; `opts.express` skips the humanized "reading" dwell.
   *  Neither is reachable from a model-issued action: run() only forwards
   *  `opts` given by code, never fields of the action object. */
  async navigate({ url }, pid = null, opts = {}) {
    if (!url) throw new Error("Missing URL.");
    if (!/^https?:\/\//i.test(url) && !/^about:blank$/i.test(url)) url = "https://" + url;
    // navigate is the one op that must work FROM a restricted/blank page (you're
    // leaving it), so resolve the tab without the requireTab restriction check.
    const tab = await this.getTargetTab();
    if (!tab) throw new Error("No tabs left in the group.");

    const guard = opts.trusted ? null : this.sameSiteNavGuard(tab.url, url);
    if (guard) return guard;

    const domain = etld1(hostnameOf(url));
    const skillsPromise = (this.skillsCtx && domain) ? this.skillsCtx.getSkills(domain) : Promise.resolve([]);
    const tr = this.tracer;

    // CDP Page.navigate does NOT activate the tab — stays in background
    if (this._cdpEnabled) {
      try {
        const goT0 = Date.now();
        const navPromise = this.cdp.navigate(tab.id, url, { express: !!opts.express });
        if (await this.maybeEarlyReady(tab.id, url, navPromise)) {
          tr?.span("nav.go", "nav", goT0, Date.now() - goT0, { earlyReady: true }, pid);
          const t = await chrome.tabs.get(tab.id);
          this._bumpDepth(tab.id, +1);
          this.sweepSkillVerification(tab.id, domain, skillsPromise, null);
          return { ok: true, url: t.url, title: t.title };
        }
        const result = await navPromise;
        tr?.span("nav.go", "nav", goT0, Date.now() - goT0, {}, pid);
        if (result.ok) {
          const t = await chrome.tabs.get(tab.id);
          if (!opts.express) await this.pageDwell(tab.id, pid);
          this._bumpDepth(tab.id, +1);
          this.sweepSkillVerification(tab.id, domain, skillsPromise, null);
          return { ok: true, url: t.url, title: t.title };
        }
      } catch { /* fall through */ }
    }

    // Fallback: chrome.tabs.update — may activate tab in another window
    // but we have no choice without CDP
    const goT0b = Date.now();
    await chrome.tabs.update(tab.id, { url });
    const waitPromise = this.waitForTabLoad(tab.id, 20000);
    if (!(await this.maybeEarlyReady(tab.id, url, waitPromise))) await waitPromise;
    tr?.span("nav.go", "nav", goT0b, Date.now() - goT0b, { fallback: true }, pid);
    const t = await chrome.tabs.get(tab.id);
    if (!opts.express) await this.pageDwell(tab.id, pid);
    this._bumpDepth(tab.id, +1);
    this.sweepSkillVerification(tab.id, domain, skillsPromise, null);
    return { ok: true, url: t.url, title: t.title };
  }

  /**
   * Post-navigation "reading" pause (policy.pageDwell, default ~2-8s) with
   * 1-2 humanized scrolls in the background — a person lands on a page and
   * looks around before acting, they don't act in the same millisecond the
   * network settles. No-op when policy.humanize is off.
   */
  async pageDwell(tabId, pid = null) {
    if (!this.policy.humanize) return;
    const tr = this.tracer;
    const dwellMs = humanize.pageDwellMs(this.policy);
    const scrolls = this.policy.dwellScroll ? 1 + Math.round(Math.random()) : 0; // 1-2
    const perScroll = scrolls ? dwellMs / (scrolls + 1) : dwellMs;
    const dwellSpan = tr?.start("nav.dwell", "nav", {}, pid);
    await new Promise((r) => setTimeout(r, perScroll));
    let totalPx = 0;
    const scrollT0 = Date.now();
    for (let i = 0; i < scrolls; i++) {
      const dy = 300 + Math.random() * 300;
      totalPx += dy;
      try { await this.cdp.scroll(tabId, { dy, humanize: true }); } catch { /* best-effort */ }
      await new Promise((r) => setTimeout(r, perScroll));
    }
    if (scrolls) tr?.span("nav.scroll", "nav", scrollT0, Date.now() - scrollT0, { ticks: scrolls, totalPx: Math.round(totalPx) }, dwellSpan?.sid ?? pid);
    dwellSpan?.end({ ms: Math.round(dwellMs) });
  }

  // ---------------------------------------------------------------- SKILLS: early-ready gate

  /**
   * Races a 100-150ms DOM-presence poll of `url`'s domain's TRUSTED skills
   * against `waitPromise` (waitForTabLoad(...), or cdp.navigate()'s own
   * internal load/network-idle/render-flush chain) — a match short-circuits
   * the caller's wait immediately and pre-aims the humanized mouse at the
   * matched role ("aim the mouse before full page load", per spec).
   *
   * Zero regression by construction: `waitPromise` is NEVER cancelled — it
   * keeps running in the background exactly as before, so if there's no
   * trusted skill (the common case until a skill earns its second confirming
   * session) this costs one quick skills lookup and otherwise changes
   * nothing. Once `waitPromise` resolves on its own, the ACTUAL latency saved
   * is measurable (how much longer the full wait would have taken) and is
   * what gets reported to the daemon — not a guess.
   *
   * Returns true if it short-circuited (caller must NOT also await
   * waitPromise itself), false if the caller should proceed exactly as before.
   */
  async maybeEarlyReady(tabId, url, waitPromise) {
    waitPromise.catch(() => {}); // never let the backgrounded wait's rejection surface as unhandled
    if (!this.skillsCtx) return false;
    const domain = etld1(hostnameOf(url));
    if (!domain) return false;
    let skills;
    try { skills = await this.skillsCtx.getSkills(domain); } catch { return false; }
    // selectorHint is best-effort — domPresenceCheck falls back to the
    // remembered coordinate itself when it's missing/wrong (see
    // skills-client.js), so it's NOT a precondition here either.
    if (!skills.some((s) => s.status === "trusted" && !s.stale)) return false;

    let waitDone = false;
    waitPromise.then(() => { waitDone = true; }, () => { waitDone = true; });
    const earlyStart = Date.now();
    const EARLY_READY_BUDGET_MS = 8000; // upper bound — shouldStop (waitDone) means this is rarely hit in full
    const hit = await skillsClient.pollForEarlyReady(this.cdp, tabId, skills, EARLY_READY_BUDGET_MS, () => waitDone);
    if (!hit) return false;

    try { await this.cdp.humanMoveTo(tabId, hit.x, hit.y, { fast: true }); } catch { /* best-effort */ }
    const { intake, taskId, profileId } = this.skillsCtx;
    waitPromise.then(() => {
      const latencySavedMs = Math.max(0, Date.now() - earlyStart);
      skillsClient.reportSkillAttempt(intake, {
        skillId: hit.skill.id, taskId, verified: true, actedEarly: true, outcome: "success",
        latencySavedMs, notes: "early-ready gate short-circuited the page-load wait", profile: profileId,
      });
    }, () => {}); // waitPromise rejecting (shouldn't happen — waitForTabLoad/cdp.navigate both resolve) just skips the report
    return true;
  }

  /** action-fast-semantic-wait pt.5 (runtime side): resolve a LEARNED `expect`
   *  for a click, from a TRUSTED, non-stale skill on this domain whose stored
   *  coordinates match where this click will land. Returns {expect, skillId}
   *  or null. Only consulted when semantic mode is on AND the LLM supplied no
   *  expect of its own (LLM expect always wins). Matching by coordinates (the
   *  skill is keyed by role, which we don't know for a bare ref at click time)
   *  within a small tolerance — same profile, same viewport, so x/y compare. */
  async _learnedExpectFor(tabId, ref, url) {
    if (!this.skillsCtx || !ref) return null;
    const domain = etld1(hostnameOf(url));
    if (!domain) return null;
    let skills;
    try { skills = await this.skillsCtx.getSkills(domain); } catch { return null; }
    const withExpect = (skills || []).filter((s) => s.status === "trusted" && !s.stale && s.expectKind && s.expectValue && Number.isFinite(s.x) && Number.isFinite(s.y));
    if (!withExpect.length) return null;
    let coords;
    try { coords = await this.cdp.getElementCoords(tabId, ref); } catch { return null; }
    if (!coords?.ok) return null;
    const TOL = 32;
    const hit = withExpect.find((s) => Math.abs(s.x - coords.x) <= TOL && Math.abs(s.y - coords.y) <= TOL);
    if (!hit) return null;
    const expect = expectFromLearned(hit.expectKind, hit.expectValue);
    if (!expect) return null;
    return { expect, skillId: hit.id };
  }

  /** Opportunistic verification sweep — runs the FULL layered cheap-check
   *  (DOM -> pixel-diff -> cookie-banner retry -> scoped LLM) for every
   *  skill on this domain the early-ready gate above didn't already confirm
   *  this visit (candidates, or a trusted skill whose selector simply didn't
   *  get polled). Fire-and-forget, capped at 3 skills/visit to bound LLM
   *  spend — keeps lib/skills.js's confidence/staleness bookkeeping alive on
   *  every visit without ever blocking the agent loop. */
  sweepSkillVerification(tabId, domain, skillsPromise, alreadyVerifiedId) {
    if (!this.skillsCtx || !domain) return;
    const { intake, taskId, profileId } = this.skillsCtx;
    skillsPromise.then(async (skills) => {
      const todo = (skills || []).filter((s) => s.id !== alreadyVerifiedId).slice(0, 3);
      for (const skill of todo) {
        try { await skillsClient.runCheapCheckChain(intake, this.cdp, tabId, skill, taskId, { actedEarly: false, profile: profileId }); }
        catch { /* best-effort, never fatal */ }
      }
    }).catch(() => {});
  }

  async goBack() {
    const tab = await this.requireTab();
    // CDP: use Runtime.evaluate to call history.back() — no tab activation
    if (this._cdpEnabled) {
      try {
        await this.cdp.send(tab.id, "Runtime.evaluate", {
          expression: "history.back()",
          returnByValue: true,
        });
        const waitPromise = this.waitForTabLoad(tab.id, 15000);
        if (!(await this.maybeEarlyReady(tab.id, tab.url, waitPromise))) await waitPromise;
        const t = await chrome.tabs.get(tab.id);
        this._bumpDepth(tab.id, -1);
        return { ok: true, url: t.url, title: t.title };
      } catch { /* fall through */ }
    }
    await chrome.tabs.goBack(tab.id).catch(() => { throw new Error("Can't go back."); });
    const waitPromise = this.waitForTabLoad(tab.id, 15000);
    if (!(await this.maybeEarlyReady(tab.id, tab.url, waitPromise))) await waitPromise;
    const t = await chrome.tabs.get(tab.id);
    this._bumpDepth(tab.id, -1);
    return { ok: true, url: t.url, title: t.title };
  }

  /** Open a tab in the group. `worker:true` is for the internal worker-spawn
   *  lane ONLY (never forwarded from the model-facing dispatch below) — it's
   *  the one case allowed to claim `_workerTabId` as the group's active
   *  target. A model-facing new_tab is just another tab in the group and
   *  must clear the same sameSiteNavGuard() as navigate(), otherwise the
   *  model could sidestep the guard in one call by opening the deep link in
   *  a "new" tab instead of navigating the current one. */
  async newTab({ url, worker = false } = {}) {
    // Create tab with active:false — stays in background
    const current = await this.getTargetTab();
    if (url && !/^https?:\/\//i.test(url) && !/^about:blank$/i.test(url)) url = "https://" + url;

    const guard = this.sameSiteNavGuard(current?.url, url);
    if (guard) return guard;

    const t = await chrome.tabs.create({
      url: url || "about:blank",
      active: false,
      windowId: current?.windowId,
    });
    await chrome.tabs.group({ tabIds: [t.id], groupId: this.groupId });
    if (this.onTabCreated) { try { this.onTabCreated(t.id); } catch { /* hook must never break the tool */ } }
    if (url) {
      const waitPromise = this.waitForTabLoad(t.id, 20000);
      if (!(await this.maybeEarlyReady(t.id, url, waitPromise))) await waitPromise;
    }
    if (worker) this._workerTabId = t.id;
    const fresh = await chrome.tabs.get(t.id);
    return { ok: true, url: fresh.url, title: fresh.title };
  }

  /**
   * Create a background tab for a parallel worker lane and return its id.
   * Unlike newTab, this does NOT hijack `_workerTabId` (the group's single
   * target) — each lane gets an isolated tab addressed via scopedTo(tabId).
   */
  async spawnWorkerTab(url) {
    const current = await this.getTargetTab();
    const t = await chrome.tabs.create({
      url: url ? (/^https?:\/\//i.test(url) ? url : "https://" + url) : "about:blank",
      active: false,
      windowId: current?.windowId,
    });
    try { await chrome.tabs.group({ tabIds: [t.id], groupId: this.groupId }); } catch { /* group may be closing */ }
    if (this.onTabCreated) { try { this.onTabCreated(t.id); } catch { /* hook must never break the tool */ } }
    if (url) {
      const waitPromise = this.waitForTabLoad(t.id, 20000);
      if (!(await this.maybeEarlyReady(t.id, url, waitPromise))) await waitPromise;
    }
    return t.id;
  }

  /** Detach CDP and close a worker lane tab. Safe to call more than once. */
  async closeWorkerTab(tabId) {
    if (tabId == null) return;
    try { await this.cdp.detach(tabId); } catch { /* not attached */ }
    try { await chrome.tabs.remove(tabId); } catch { /* already gone */ }
  }

  /** FUNC-3: resize the tab's browser window at task start (spec default 1536×864).
   *  Resizes the WINDOW (not a CDP viewport override) — a real window size is
   *  part of what makes the fingerprint look like an ordinary desktop Chrome. */
  async setViewport(width = 1536, height = 864) {
    const tab = await this.getTargetTab();
    if (!tab) return { ok: false, error: "No tab to resize." };
    try {
      await chrome.windows.update(tab.windowId, { width, height });
      return { ok: true, width, height };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  }

  async tabInfo() {
    const tab = await this.getTargetTab();
    if (!tab) return { ok: false, error: "No tabs in the group." };
    const all = await chrome.tabs.query({ groupId: this.groupId });
    return {
      ok: true, url: tab.url, title: tab.title, tabId: tab.id,
      restricted: RESTRICTED_URL.test(tab.url || ""),
      groupTabs: all.map(t => ({ tabId: t.id, url: t.url, title: t.title, current: t.id === tab.id })),
    };
  }

  async switchTab({ url, tabId }) {
    const tabs = await chrome.tabs.query({ groupId: this.groupId });
    let target = null;
    if (tabId) target = tabs.find(t => t.id === tabId);
    if (!target && url) target = tabs.find(t => t.url === url || t.url.startsWith(url));
    if (!target) target = tabs.find(t => t.title === url);
    if (!target) {
      return { ok: false, error: `No tab found matching "${url || tabId}". Available tabs:\n${tabs.map(t => `  ${t.id}: ${t.url} — "${t.title}"`).join("\n")}` };
    }
    this.getLastActiveTabId = () => target.id;
    return { ok: true, tabId: target.id, url: target.url, title: target.title };
  }

  waitForTabLoad(tabId, timeoutMs = 15000) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; chrome.tabs.onUpdated.removeListener(listener); clearTimeout(timer); resolve(); } };
      const listener = (id, info) => {
        if (id === tabId && info.status === "complete") setTimeout(finish, 600);
      };
      chrome.tabs.onUpdated.addListener(listener);
      chrome.tabs.get(tabId).then(t => {
        if (t.status === "complete") setTimeout(finish, 600);
      }).catch(finish);
      const timer = setTimeout(finish, timeoutMs);
    });
  }

  /** Screenshot via CDP (any tab) or captureVisibleTab fallback. */
  async screenshot({ maxWidth = 1024, quality = 68 } = {}) {
    const tab = await this.requireTab();

    // Try CDP first — works on ANY tab, not just visible
    if (this._cdpEnabled) {
      try {
        const result = await this.cdp.screenshot(tab.id, { maxWidth, quality });
        if (result.ok) return result;
      } catch (e) {
        // The tab renders no frames (display asleep / locked, window minimised):
        // captureVisibleTab below needs a frame just as much — report it instead
        // of waiting on that one too.
        if (e?.noFrames) return { ok: false, error: e.message };
        /* anything else: fall through */
      }
    }

    // An emulated tab (viewport profile) has no usable fallback: captureVisibleTab
    // grabs the real window, where the device viewport is only the top-left corner.
    if (this.cdp.isEmulated?.(tab.id)) {
      return { ok: false, error: "Screenshot failed — the tab runs an emulated viewport and can only be captured through CDP." };
    }

    // Fallback: captureVisibleTab (requires visible + focused window)
    const fresh = await chrome.tabs.get(tab.id);
    const win = await chrome.windows.get(fresh.windowId);
    if (!fresh.active || !win.focused) {
      return { ok: false, error: "Tab not visible — CDP unavailable and captureVisibleTab requires active tab." };
    }
    const dataUrl = await chrome.tabs.captureVisibleTab(fresh.windowId, { format: "jpeg", quality: 80 });
    const scaled = await this.downscale(dataUrl, maxWidth, quality);
    return { ok: true, dataUrl: scaled.dataUrl, width: scaled.width, height: scaled.height };
  }

  async downscale(dataUrl, maxWidth, quality) {
    const img = await createImageBitmap(await (await fetch(dataUrl)).blob());
    const scale = Math.min(1, maxWidth / img.width);
    const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
    const canvas = new OffscreenCanvas(w, h);
    canvas.getContext("2d").drawImage(img, 0, 0, w, h);
    const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: quality / 100 });
    const buf = new Uint8Array(await blob.arrayBuffer());
    let bin = "";
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return { dataUrl: `data:image/jpeg;base64,${btoa(bin)}`, width: w, height: h };
  }

  /**
   * FUNC-5: on-demand vision check — screenshot the tab (downscaled to
   * ~1568px on the long edge, matching Claude's own pxPerToken=28 budget so
   * the verdict call stays cheap), hand it + the question to the daemon's
   * onVisionCheck bridge (WS "shot" → POST /api/vision → OpenRouter
   * qwen3-vl), and return its verdict to the agent loop as the tool result.
   */
  async visionCheck({ question } = {}) {
    if (!this.onVisionCheck) return { ok: false, error: "vision_check is only available on browser-agent daemon tasks." };
    if (!question) return { ok: false, error: "Provide a 'question' to ask about the screenshot." };
    const shot = await this.screenshot({ maxWidth: 1568, quality: 80 });
    if (!shot.ok) return shot;
    try {
      const verdict = await this.onVisionCheck({ question, dataUrl: shot.dataUrl });
      return { ok: true, verdict };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  }

  // ---------- dispatcher ----------

  /**
   * Normalize tool name — LLMs frequently invent aliases like setValue, press_key,
   * type, eval, hover, go_back, close_tab. Map them to our canonical names.
   */
  static TOOL_ALIASES = {
    // Common LLM inventions → canonical names
    "set_value": "fill", "setvalue": "fill", "type": "fill", "input": "fill", "write": "fill",
    "press_key": "press", "presskey": "press", "key": "press", "keypress": "press", "keydown": "press",
    "scroll_element_into_view": "scroll", "scroll_into_view": "scroll",
    "go_back": "back", "goback": "back", "history_back": "back",
    "go_forward": "forward", "goforward": "forward", "history_forward": "forward",
    "close_tab": "close", "closetab": "close", "close_page": "close",
    "take_screenshot": "screenshot", "capture": "screenshot", "snap": "snapshot",
    "read_page": "snapshot", "page_snapshot": "snapshot", "dom_snapshot": "snapshot", "get_elements": "snapshot",
    "read_text": "get_text", "extract_text": "get_text",
    "get_info": "tab_info", "page_info": "tab_info",
    "wait_for": "wait_for", "waitfor": "wait_for",
    // Claude-style tool names
    "computer": "computer",  // handled specially in run()
    "navigate_to": "navigate", "goto": "navigate", "open_url": "navigate",
    "open_tab": "new_tab", "opentab": "new_tab",
    "switch_to_tab": "switch_tab", "switchtab": "switch_tab",
    "drag_and_drop": "drag", "draganddrop": "drag", "drag_drop": "drag", "drag_to": "drag", "dragto": "drag",
  };

  /**
   * `opts` is for CODE callers only (never built from a model reply):
   *   express — replay of a learned skill (lib/learn/runner.js): no pacing
   *             pause, no blind post-click wait, quick typing, not recorded
   *             by the trace recorder (the runner logs its own steps).
   *   trusted — a learned navigate step: skip the same-site guard.
   */
  async run(action, opts = {}) {
    let { tool, ...args } = action;
    // Normalize: LLMs often pass `selector` instead of `ref`
    if (!args.ref && args.selector) {
      args.ref = args.selector;
      delete args.selector;
    }
    // Handle Claude-style `computer` tool — expand sub-actions
    if (tool === 'computer') {
      const sub = action.action; // click, type, press, scroll, screenshot, etc.
      if (sub === 'click' || sub === 'double_click') {
        tool = 'click'; args.dblclick = sub === 'double_click';
        // coordinate clicks need a ref or coordinates
        if (action.ref) args.ref = action.ref;
      } else if (sub === 'type') {
        tool = 'fill'; args.value = action.text || action.value || '';
      } else if (sub === 'press' || sub === 'key') {
        tool = 'press'; args.key = action.key || action.text || '';
      } else if (sub === 'scroll') {
        tool = 'scroll';
        if (action.direction === 'up') args.dy = -600;
        else if (action.direction === 'down') args.dy = 600;
      } else if (sub === 'screenshot') {
        tool = 'screenshot';
      } else if (sub === 'hover' || sub === 'mouse_move') {
        tool = 'hover';
      } else {
        return { ok: false, error: `Unknown computer sub-action: ${sub}` };
      }
    }
    // Normalize tool name via aliases
    const norm = String(tool || "").toLowerCase().replace(/\s+/g, "_");
    tool = BrowserTools.TOOL_ALIASES[norm] || tool;

    // Tab-pinned instances (parallel worker lanes) must stay in their lane:
    // new_tab would leak an orphan tab into the user's group, close would kill
    // the lane, switch_tab would silently no-op against the pin.
    if (this.pinnedTabId && ["new_tab", "close", "switch_tab"].includes(tool)) {
      return { ok: false, error: "Parallel workers operate in a single tab — use navigate to change pages instead." };
    }

    // LEARN: capture the action's pre-state (target descriptor, its look, the
    // screen) BEFORE the tool span starts, so recording time never shows up as
    // tool time in the flame chart. Read-only tools just leave a marker.
    const rec = !opts.express && !this.pinnedTabId && this.recorder?.active ? this.recorder : null;
    let recTok = null;
    if (rec) {
      if (RECORDED_TOOLS.has(tool)) recTok = await rec.before(this, tool, args);
      else if (READ_TOOLS.has(tool)) rec.noteRead(tool);
    }

    const tr = this.tracer;
    const rootSpan = tr?.start(`tool.${tool}`, "action", opts.express ? { tool, express: true } : { tool });
    try {
      const result = await this._dispatch(tool, args, rootSpan?.sid ?? null, opts);
      if (recTok) rec.after(this, recTok, result);
      await this.maybeScanCaptcha(tool, result, rootSpan?.sid ?? null);
      if (!opts.express) await this.pacedDelay(tool);
      rootSpan?.end(this._traceMetaFor(tool, result));
      return result;
    } catch (e) {
      const failed = { ok: false, error: String(e?.message || e) };
      if (recTok) rec.after(this, recTok, failed);
      rootSpan?.end(failed);
      return failed;
    }
  }

  /** flame-trace: cheap, read-only enrichment for the root `tool.*` span —
   *  never a new CDP call, just a size/outcome summary of the result that
   *  already came back (item 4: scroll/snapshot/screenshot/extract/vision
   *  each just get this single span, no sub-decomposition). */
  _traceMetaFor(tool, result) {
    const meta = { ok: result?.ok !== false };
    if (tool === "screenshot" && result?.dataUrl) meta.bytes = result.dataUrl.length;
    else if (tool === "snapshot" && result?.snapshot) meta.chars = result.snapshot.length;
    else if (tool === "get_text" && result?.text) meta.chars = result.text.length;
    else if (tool === "extract" && result) meta.chars = JSON.stringify(result).length;
    else if (tool === "vision_check" && result) meta.chars = JSON.stringify(result).length;
    return meta;
  }

  /**
   * FUNC-4: after every navigate/click, scan the page (title + body innerText
   * + iframe srcs, via chrome.scripting — real text, not a DOM diff) for a
   * known captcha/bot-wall signal. Only active when a daemon task installed
   * onCaptcha (taskintake.js) — awaiting it here blocks this tool call (and
   * therefore the whole agent turn) until the operator resolves it or it
   * times out, which IS the task "pause".
   */
  async maybeScanCaptcha(tool, result, pid = null) {
    if (!this.onCaptcha || result?.ok === false) return;
    if (!["navigate", "click"].includes(tool)) return;
    const tr = this.tracer;
    const detectT0 = Date.now();
    let kind, scan;
    try {
      ({ kind, scan } = await this.scanPageForCaptchaFull());
    } catch { tr?.span("captcha.detect", "captcha", detectT0, Date.now() - detectT0, { error: true }, pid); return; } // restricted page / no scripting access — non-fatal
    if (!kind && await this.visionCaptchaFallback(scan)) kind = "captcha (vision)";
    tr?.span("captcha.detect", "captcha", detectT0, Date.now() - detectT0, { kind: kind || null }, pid);
    if (!kind) return;
    const tab = await this.getTargetTab().catch(() => null);
    let shotDataUrl = null;
    try { const shot = await this.screenshot({ maxWidth: 1024, quality: 70 }); if (shot.ok) shotDataUrl = shot.dataUrl; } catch { /* best-effort */ }
    await this.onCaptcha({ kind, url: tab?.url || "", shotDataUrl });
  }

  /** ETAP 9: scan the target tab for a captcha/bot-wall signal (title + body
   *  innerText + iframe srcs, via chrome.scripting — real text, not a DOM diff).
   *  Returns the signal name, or null when the page looks clean. THROWS when
   *  the page can't be scanned at all (restricted page / tab gone) — the
   *  resume-on-captcha poller must treat an unscannable page as "still
   *  waiting", never as "captcha gone". */
  async scanPageForCaptcha() {
    const tab = await this.getTargetTab().catch(() => null);
    if (!tab) throw new Error("captcha scan: no target tab");
    const injected = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => ({
        title: document.title,
        bodyText: (document.body && document.body.innerText || "").slice(0, 5000),
        iframeSrcs: Array.from(document.querySelectorAll("iframe")).map((f) => f.src).filter(Boolean).slice(0, 20),
        dom: scanPageDom(),
      }),
    });
    return detectCaptchaSignal(injected?.[0]?.result);
  }

  /** ETAP 10: full scan result (signal + page shape) for the vision fallback.
   *  Returns { kind, scan } where kind is the captcha signal name or null. */
  async scanPageForCaptchaFull() {
    const tab = await this.getTargetTab().catch(() => null);
    if (!tab) throw new Error("captcha scan: no target tab");
    const injected = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => ({
        title: document.title,
        bodyText: (document.body && document.body.innerText || "").slice(0, 5000),
        iframeSrcs: Array.from(document.querySelectorAll("iframe")).map((f) => f.src).filter(Boolean).slice(0, 20),
        dom: scanPageDom(),
      }),
    });
    const scan = injected?.[0]?.result || {};
    return { kind: detectCaptchaSignal(scan), scan };
  }

  /** ETAP 10: task goal (used by the vision-fallback "title doesn't match goal"
   *  heuristic). Set by taskintake.js; empty outside daemon tasks. */
  setTaskGoal(goal) { this.taskGoal = String(goal || ""); }

  /** ETAP 10 vision fallback: when the DOM/text scan is UNCERTAIN (no signal)
   *  but the page looks like a blocking wall (little content, title unrelated
   *  to the task goal), spend ONE vision check (daemon's qwen3-vl round-trip via
   *  onVisionCheck) asking whether this is a captcha/antibot block. Cost guard:
   *  at most 1 vision check per 3 navigation attempts. Returns true when vision
   *  says YES (captcha/blocking wall). Errors/timeouts/absent hook = false. */
  async visionCaptchaFallback(scan) {
    if (!this.onVisionCheck) return false;
    this._navSinceVision = (this._navSinceVision || 0) + 1;
    if (this._navSinceVision < 3) return false; // cost guard: max 1 per 3 nav attempts
    if (!pageLooksBlocking(scan, this.taskGoal)) return false;
    let shotDataUrl = null;
    try { const shot = await this.screenshot({ maxWidth: 1024, quality: 70 }); if (shot.ok) shotDataUrl = shot.dataUrl; } catch { return false; }
    if (!shotDataUrl) return false;
    this._navSinceVision = 0;
    try {
      const verdict = await this.onVisionCheck({
        question: "Is this page showing a captcha, bot-wall, or antibot block (slider, verify-you-are-human, x5sec, challenge page)? Answer starting with YES or NO.",
        dataUrl: shotDataUrl,
      });
      const answer = String(verdict?.answer ?? verdict?.verdict?.answer ?? "");
      return /^\s*yes/i.test(answer);
    } catch { return false; }
  }

  /** Pacing between agent actions (policy.actionDelay, default log-uniform 400-2500ms)
   *  + occasional idle cursor drift — real people don't act machine-gun fast. */
  async pacedDelay(tool) {
    if (!this.policy.humanize || tool === "wait" || READONLY_TOOLS.has(tool)) return;
    await new Promise((r) => setTimeout(r, humanize.actionDelayMs(this.policy)));
    try {
      const tab = await this.getTargetTab();
      if (tab) await this.cdp.maybeIdleDrift(tab.id);
    } catch { /* best-effort */ }
  }

  /** FUNC-3 hard stop: refuse checkout/payment navigate/new_tab/click/fill/drag
   *  outright (no approval path). new_tab must clear the same URL check as
   *  navigate — otherwise the model could reach a checkout/payment page just
   *  by opening it in a "new" tab instead of navigating the current one. */
  async checkoutBlockFor(tool, args) {
    if (!this.policy.blockCheckout) return null;
    if ((tool === "navigate" || tool === "new_tab") && CHECKOUT_BLOCK_RE.test(args.url || "")) {
      return { ok: false, blocked: true, error: `Blocked by zero-checkout policy: URL looks like checkout/payment ("${args.url}"). If a purchase is genuinely required, stop and ask the user.` };
    }
    if ((tool === "click" || tool === "fill") && (args.ref || args.selector)) {
      try {
        const tab = await this.getTargetTab();
        if (!tab) return null;
        const coords = await this.cdp.getElementCoords(tab.id, args.ref || args.selector);
        if (!coords.ok) return null;
        const text = `${coords.desc || ""} ${coords.href || ""} ${tab.url || ""}`;
        if (CHECKOUT_BLOCK_RE.test(text)) {
          return { ok: false, blocked: true, error: `Blocked by zero-checkout policy: element/page looks like checkout/payment ("${coords.desc}"). If a purchase is genuinely required, stop and ask the user.` };
        }
      } catch { /* resolution failed — fail open, approval gate is the backstop */ }
    }
    // humanDrag can carry out the same "confirm order"/"place payment" interaction a
    // click/fill would (drag-to-confirm sliders, draggable quantity/payment widgets) —
    // same policy, checked against the page URL outright plus either endpoint's
    // resolved element (fromRef/toRef; coordinate-only drags have no element to resolve).
    if (tool === "drag") {
      try {
        const tab = await this.getTargetTab();
        if (!tab) return null;
        if (CHECKOUT_BLOCK_RE.test(tab.url || "")) {
          return { ok: false, blocked: true, error: `Blocked by zero-checkout policy: page looks like checkout/payment ("${tab.url}"). If a purchase is genuinely required, stop and ask the user.` };
        }
        for (const ref of [args.fromRef, args.toRef]) {
          if (!ref) continue;
          const coords = await this.cdp.getElementCoords(tab.id, ref);
          if (!coords.ok) continue;
          const text = `${coords.desc || ""} ${coords.href || ""}`;
          if (CHECKOUT_BLOCK_RE.test(text)) {
            return { ok: false, blocked: true, error: `Blocked by zero-checkout policy: element looks like checkout/payment ("${coords.desc}"). If a purchase is genuinely required, stop and ask the user.` };
          }
        }
      } catch { /* resolution failed — fail open, approval gate is the backstop */ }
    }
    return null;
  }

  async _dispatch(tool, args, pid = null, opts = {}) {
      const blocked = await this.checkoutBlockFor(tool, args);
      if (blocked) return blocked;
      if (CONTENT_CMDS.has(tool)) {
        const res = await this.sendToContent(tool, args, pid, opts);
        return res ?? { ok: false, error: "No response from the page." };
      }
      switch (tool) {
        case "navigate": return await this.navigate(args, pid, opts);
        case "back": return await this.goBack(args);
        case "forward": return await this.goForward(args);
        case "new_tab": return await this.newTab({ url: args.url }); // worker:true is internal-only, never model-forwarded
        case "close": return await this.closeTab(args);
        case "tab_info": return await this.tabInfo();
        case "switch_tab": return await this.switchTab(args);
        case "screenshot": return await this.screenshot(args);
        case "vision_check": return await this.visionCheck(args);
        case "extract": return await this.extract(args);
        case "eval": case "evaluate": case "run_js": case "execute": case "javascript": case "eval_js":
          return { ok: false, error: `The "eval" tool has been removed. Use {"tool":"extract","kind":"..."} to READ structured data instead (kinds: json_ld, next_data, meta, links, tables, text).` };
        case "hover": return await this.hover(args);
        case "drag": return await this.drag(args);
        case "wait": {
          const ms = Math.min(Number(args.ms) || 1500, 10000);
          await new Promise(r => setTimeout(r, ms));
          return { ok: true, waitedMs: ms };
        }
        default: {
          // Helpful error: list available tools
          const available = [
            "snapshot", "get_text", "screenshot", "click", "fill", "press",
            "select_option", "scroll", "find_scroll_container", "find", "wait_for", "wait",
            "navigate", "back", "forward", "new_tab", "close",
            "tab_info", "switch_tab", "extract", "hover", "drag",
          ].join(", ");
          return { ok: false, error: `Unknown tool: "${tool}". Available tools: ${available}` };
        }
      }
  }

  // ---------- new tools ----------

  /** Go forward in history — the mirror image of navigate()/click(): it moves
   *  deeper into the page stack, so it bumps navDepth the same way, while
   *  back() decrements it. */
  async goForward() {
    const tab = await this.requireTab();
    await chrome.tabs.goForward(tab.id).catch(() => { throw new Error("Can't go forward."); });
    const waitPromise = this.waitForTabLoad(tab.id, 15000);
    if (!(await this.maybeEarlyReady(tab.id, tab.url, waitPromise))) await waitPromise;
    const t = await chrome.tabs.get(tab.id);
    this._bumpDepth(tab.id, +1);
    return { ok: true, url: t.url, title: t.title };
  }

  /** Close the current tab and switch to the next one in the group. */
  async closeTab() {
    const tab = await this.requireTab();
    const all = await chrome.tabs.query({ groupId: this.groupId });
    if (all.length <= 1) return { ok: false, error: "Can't close the last tab in the group." };
    await chrome.tabs.remove(tab.id);
    this._workerTabId = null;
    this._navDepth.delete(tab.id);
    const next = await this.getTargetTab();
    return { ok: true, closed: tab.url, switchedTo: next?.url || "none" };
  }

  /** Read-only structured extraction — replaces the old free-form `eval` tool.
   *  Canned scripts only (see cdp.js's extract()/injected.js's extractSource());
   *  no arbitrary JS from the model. */
  async extract({ kind } = {}) {
    if (!EXTRACT_KINDS.has(kind)) {
      return { ok: false, error: `Provide a 'kind': one of ${[...EXTRACT_KINDS].join(", ")}.` };
    }
    const tab = await this.requireTab();
    if (this._cdpEnabled) {
      try {
        return await this.cdp.extract(tab.id, kind);
      } catch (e) {
        return { ok: false, error: String(e?.message || e) };
      }
    }
    return { ok: false, error: "extract requires CDP, which is unavailable on this tab." };
  }

  /** Hover over an element (mouse move to center). */
  async hover({ ref }) {
    const tab = await this.requireTab();
    if (this._cdpEnabled) {
      try {
        const coords = await this.cdp.getElementCoords(tab.id, ref);
        if (!coords.ok) return coords;
        await this.cdp.moveMouse(tab.id, coords.x, coords.y); // bounded ack + delivery on a frame-starved tab, see lib/cdp.js
        return { ok: true, hovered: coords.desc };
      } catch { /* fall through */ }
    }
    return this.sendToContent("hover", { ref });
  }

  /** Human-like drag & drop: each end is either an element ref (resolved to
   *  its center via CDP, like click does) or a raw {x,y} pair. CDP-only — no
   *  content-script fallback exists for a held-button drag. */
  async drag({ fromRef, toRef, fromX, fromY, toX, toY } = {}) {
    const tab = await this.requireTab();
    let fx, fy, fromDesc;
    if (fromRef) {
      const c = await this.cdp.getElementCoords(tab.id, fromRef);
      if (!c.ok) return c;
      fx = c.x; fy = c.y; fromDesc = c.desc;
    } else if (Number.isFinite(fromX) && Number.isFinite(fromY)) {
      fx = fromX; fy = fromY;
    } else {
      return { ok: false, error: "Provide 'fromRef' or both 'fromX'/'fromY'." };
    }

    let tx, ty, toDesc;
    if (toRef) {
      const c = await this.cdp.getElementCoords(tab.id, toRef);
      if (!c.ok) return c;
      tx = c.x; ty = c.y; toDesc = c.desc;
    } else if (Number.isFinite(toX) && Number.isFinite(toY)) {
      tx = toX; ty = toY;
    } else {
      return { ok: false, error: "Provide 'toRef' or both 'toX'/'toY'." };
    }

    const movePoints = await this.cdp.humanDrag(tab.id, fx, fy, tx, ty);
    return { ok: true, movePoints, from: fromDesc || `${fx},${fy}`, to: toDesc || `${tx},${ty}` };
  }
}

// Action description for display in the transcript (chip)
export function describeAction(a) {
  const t = (s, n = 60) => (s && String(s).length > n ? String(s).slice(0, n) + "…" : s);
  const norm = String(a.tool || "").toLowerCase().replace(/\s+/g, "_");
  const canon = BrowserTools.TOOL_ALIASES[norm] || a.tool;
  switch (canon) {
    case "click": return `🖱️ Click: ${t(a.ref || a.selector || "?")}`;
    case "fill": return `⌨️ Type into ${t(a.ref || a.selector || "?")}: "${t(a.value, 40)}"`;
    case "press": return `⌨️ Key: ${a.key}`;
    case "select_option": return `☑️ Select: ${t(a.label ?? a.value ?? "?")}`;
    case "scroll": return a.to ? `🧭 Scroll: ${a.to}` : a.container ? `🧭 Scroll container ${a.container}` : `🧭 Scroll page`;
    case "find_scroll_container": return `🔎 Find scroll container`;
    case "navigate": return `🌐 Navigate: ${t(a.url, 70)}`;
    case "back": return `↩️ Back`;
    case "forward": return `↪️ Forward`;
    case "new_tab": return `🗂️ New tab in group: ${t(a.url || "", 60)}`;
    case "close": return `❌ Close tab`;
    case "snapshot":
    case "read_page": return `👀 Reading page layout`;
    case "get_text": return `📄 Reading page content`;
    case "screenshot": return `📸 Screenshot`;
    case "vision_check": return `👁️ Vision check: "${t(a.question, 50)}"`;
    case "find": return `🔍 Find: "${t(a.query, 50)}"`;
    case "wait_for": return `⏳ Wait for: ${t(a.selector || a.text || "…", 50)}`;
    case "wait": return `⏳ Wait ${a.ms || 1500}ms`;
    case "hover": return `🎯 Hover: ${t(a.ref || a.selector || "?")}`;
    case "drag": return `✋ Drag: ${t(a.fromRef || "?")} → ${t(a.toRef || "?")}`;
    case "eval": return `💻 Eval JS (removed — use extract): ${t(a.code || a.expression || "", 50)}`;
    case "extract": return `📑 Extract: ${t(a.kind || "?")}`;
    case "tab_info": return `ℹ️ Check group tabs`;
    case "switch_tab": return `🔀 Switch tab: ${t(a.url || String(a.tabId || "?"), 50)}`;
    case "multi_step": return `🤖 Worker task: ${t(a.goal || a.intent || "?", 50)}`;
    case "quick_action": return `⚡ Quick: ${t(a.intent || a.text || "?", 50)}`;
    case "spawn_workers":
    case "parallel":
    case "fan_out": {
      const n = (a.subtasks || a.tasks || a.workers || a.items || []).length;
      return `🧵 Fan out ${n || "?"} parallel task${n === 1 ? "" : "s"}`;
    }
    case "highlight": return `✨ Highlight element`;
    default: return `🔧 ${a.tool}`;
  }
}

// FUNC-10d: human-readable one-liner for the daemon's Akcje log (live panel +
// Historia + replay markers) — richer than describeAction() above because it
// also has the EXECUTION RESULT (resolved element desc, not just a raw ref).
// Polish, per spec examples ("wpisał '…' w […]", "kliknął […]", "nawigował do
// …", "scroll").
function elementLabel(desc, fallback) {
  if (!desc) return fallback || "?";
  const m = String(desc).match(/^[a-z]+\s+"([^"]*)"/i);
  const text = (m ? m[1] : String(desc).replace(/^[a-z]+\s+/i, "")).trim();
  const t = text.length > 40 ? text.slice(0, 40) + "…" : text;
  return t || fallback || "?";
}

export function humanActionNote(action, result = {}) {
  const t = (s, n = 70) => (s == null ? "" : String(s).length > n ? String(s).slice(0, n) + "…" : String(s));
  const norm = String(action.tool || "").toLowerCase().replace(/\s+/g, "_");
  const canon = BrowserTools.TOOL_ALIASES[norm] || action.tool;
  switch (canon) {
    case "click": return `kliknął [${elementLabel(result.clicked, action.ref || action.selector)}]`;
    case "fill": return `wpisał "${t(action.value, 40)}" w [${elementLabel(result.desc, action.ref || action.selector)}]`;
    case "press": return `klawisz [${action.key}]`;
    case "select_option": return `wybrał "${t(action.label ?? action.value ?? "?", 40)}"`;
    case "scroll": return action.to ? `scroll → ${action.to}` : "scroll";
    case "navigate": return `nawigował do ${t(action.url, 90)}`;
    case "back": return "wrócił (back)";
    case "forward": return "dalej (forward)";
    case "new_tab": return `nowa karta: ${t(action.url || "", 70)}`;
    case "close": return "zamknął kartę";
    case "wait": return `czekał ${action.ms || 1500}ms`;
    case "hover": return `najechał na [${elementLabel(result.hovered, action.ref || action.selector)}]`;
    case "drag": return `przeciągnął [${elementLabel(result.from, action.fromRef)}] → [${elementLabel(result.to, action.toRef)}]`;
    default: return describeAction(action);
  }
}

// Sensitive action heuristics — always require confirmation.
// Finds the snapshot line describing `ref` in BOTH formats:
//   accessibility tree:  `button "Pay now" [ref_12] type="submit"`
//   legacy:              `e12 | button "Pay now" | …`
function snapshotLinesFor(lastSnapshot, ref) {
  if (!lastSnapshot || !ref) return [];
  const needle = "[" + ref + "]";
  // Match the ref OUTSIDE quoted spans — labels/attribute values are
  // page-controlled and could contain a literal "[ref_N]" to shadow the
  // real element's line. Return ALL matching lines and treat the action as
  // sensitive if ANY matches: a decoy line can then only ADD sensitivity,
  // never hide the real element's markers.
  const unquote = (l) => l.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  return lastSnapshot.split("\n").filter(l => unquote(l).includes(needle) || l.startsWith(ref + " "));
}

export function isSensitiveAction(a, lastSnapshot = "") {
  if (a.tool === "fill") {
    if (/password|cvc|cvv|card/i.test(String(a.ref) + " " + String(a.selector || ""))) return true;
    if (snapshotLinesFor(lastSnapshot, a.ref).some(l => /password|value=•••|redacted|cc-|card/i.test(l))) return true;
  }
  if (a.tool === "click") {
    if (snapshotLinesFor(lastSnapshot, a.ref).some(l => /(pay|buy|purchase|order now|checkout|send|submit|delete|confirm|transfer)/i.test(l))) return true;
  }
  return false;
}
