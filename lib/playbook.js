// SKILL PLAYBOOK (skill-playbook-v1, extended by page-watch-resume-v1): one-
// shot deterministic search-flow execution, gated on TRUSTED domain_skills —
// zero LLM turns from navigate through landing on the results page. Only
// once results are reached does the normal AgentLoop get its first LLM call
// (to read/report on them).
//
// Design: this is a fast-path BEFORE the AgentLoop even starts (see
// taskintake.js's TaskSession.start()) — it reuses BrowserTools.navigate()
// (which already has the early-ready gate, lib/tools.js) for the initial
// page load, then drives CDP directly (clickAtCoords/humanTypeSupervised/
// pressKey, all `fast:true`) for fill+submit, polls the tab's own URL for
// the adaptive wait, and verifies arrival via the learned
// results_verification skill's URL-pattern prefix (cheap, synchronous — no
// network/vision call). Any unrecoverable failure just returns {ran:false}
// — the caller falls back to the exact same AgentLoop run it would have
// done without this module, zero regression by construction.
//
// page-watch-resume-v1: the flow is a small STATE MACHINE of steps
// (SWEEP/FILL/SUBMIT/VERIFY), each with run() (the action) and check() (a
// state-based postcondition — NOT "did the last run() report success",
// literally "is the thing true right now"). The runner always tries
// check() FIRST and skips run() when it's already met — this is what makes
// the flow RESUMABLE: after a remediation (dismissing a banner that popped
// up mid-flight), every earlier step's postcondition is re-validated from
// the top, and only genuinely-unmet steps re-run. A banner dismissal can
// reset the input, so "re-validate everything" is not optional.
import * as skillsClient from "./skills-client.js";
import * as pagewatch from "./pagewatch.js";
import { urlPatternMatches } from "./url-match.js";

const SUBMIT_WAIT_BUDGET_MS = 15000;
const URL_POLL_INTERVAL_MS = 200;
// ENTER_ESCALATE_MS: how long to wait for the FIRST submit path (button or
// Enter) before firing the complementary one. Live finding 2026-11-26: Ali
// Express's hydrated homepage IGNORES Enter in the search box — both the
// playbook's and the agent-loop's Enter merely reloaded the homepage; only
// clicking the search button navigated to results. Enter-first + button
// escalation turns that dead end into the happy path.
const ENTER_ESCALATE_MS = 6000;
// page-watch-resume-v1: a check-fail triggers classification + remediation
// (typically a dismissal) at most this many times per playbook run, across
// ALL steps — a hard backstop so a page that keeps throwing up new overlays
// can't spin the playbook forever; it just falls back to {ran:false}.
const MAX_REMEDIATION_CYCLES = 2;
// Bounded internal cleanup loop for the SWEEP step — separate from (and
// much cheaper than) a "remediation cycle": clearing 2-3 ordinary banners on
// landing is routine, not a failure needing classification.
const MAX_SWEEP_DISMISSALS = 3;

// Matches the common ways a goal phrases a product/text search — deliberately
// narrow (one well-defined intent) rather than a general-purpose classifier.
// Requires BOTH an explicit search verb (never "find" alone — "find my order
// history" or "find out if X ships" are common non-search goal phrasings
// that "find" would false-positive on) AND a QUOTED query — an unquoted
// fallback was tried and dropped because it also matched prose like "find
// out if the item ships to Poland". A goal that doesn't literally quote its
// search term just skips the playbook (falls through to the normal agent
// loop) — a missed optimization, never a wrong one.
const SEARCH_INTENT_RE = /\b(?:search|wyszukaj|szukaj|znajdź)(?!\s*(?:results?|bar|box|field|engine|page|query|term|history|suggestions?|grid|layout)\b)(?:\s+(?:for|on|at|w|na))?\s+["“']?([^"”'.,;!?()\n]{2,120}?)["”']?(?=\s*(?:[,.;!?]|\b(?:and|then)\b|\b(?:i|a)\s+(?:podaj|sprawdź|potem)\b|\bpodaj\b|\bsprawdź\b|$))/i;

/** Quoted "type X into the search box" / "wpisz X w wyszukiwarkę" phrasing —
 *  the canonical task template our own E2E tasks use. Quoted only, so it
 *  can't misfire on prose. */
const TYPE_INTO_SEARCH_RE = /\b(?:type|wpisz)\s+["“']([^"”']{1,120})["”']\s+(?:into|do|w)\s+(?:the\s+)?(?:search|wyszukiwark)/i;

const BARE_DOMAINS = /^(?:aliexpress|amazon|allegro|blocket|tradera|ebay|dhgate|banggood|temu|willys|ica|coop)$/i;

/** Strips a leading/trailing domain token from an unquoted capture, e.g.
 *  "Search aliexpress for phone case" -> query "phone case" (domain seen in
 *  the goal, not part of it). */
function stripDomainFromQuery(query) {
  let q = String(query || "").trim();
  q = q.replace(/^(?:on\s+|na\s+)?(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|se|pl|net|org|de|party)|[a-z0-9-]+)\s+(?:for\s+)?/i, (m, ...g) => {
    // Only strip a TLD-less leading token when it's a known site name.
    const tok = m.replace(/\s+(?:for\s+)?$/i, "").replace(/^(?:on\s+|na\s+)?/i, "");
    return /\./.test(tok) || BARE_DOMAINS.test(tok) ? "" : m;
  });
  q = q.replace(/\s+(?:on|at|na|w)\s+([a-z0-9-]+(?:\.[a-z0-9-]+)*)(?:\.(?:com|se|pl|net|org|de|party))?\s*$/i, (m, tok) =>
    /\./.test(tok) || BARE_DOMAINS.test(tok) ? "" : m);
  return q.trim();
}

/** Best-effort extraction of a search query from free-text goal, e.g.
 *  `Go to aliexpress.com, search for 'dupont cable' and report the cheapest
 *  price` -> {intent:"search_products", query:"dupont cable"}. Quoted and
 *  unquoted queries both match (unquoted lazily, bounded by punctuation or a
 *  task-y continuation like "and report" / "i podaj"), so both English and
 *  Polish free-text goals trigger the playbook. Returns null if the goal
 *  doesn't look search-shaped (the common case — most tasks aren't a plain
 *  search, and this must never misfire into treating an unrelated goal as
 *  one). */
export function detectSearchIntent(goalText) {
  const m = SEARCH_INTENT_RE.exec(String(goalText || "")) || TYPE_INTO_SEARCH_RE.exec(String(goalText || ""));
  if (!m) return null;
  const query = stripDomainFromQuery((m[1] || "").trim());
  if (!query) return null;
  return { intent: "search_products", query };
}

/** Does this domain currently have what the playbook needs — at minimum a
 *  trusted, non-stale search_input? (submit_button/results_verification are
 *  used opportunistically if present, but aren't hard preconditions — Enter
 *  and the results_grid cheap-check chain cover their absence.) Checked
 *  BEFORE navigating, purely to decide whether it's worth announcing the
 *  attempt — tryRunSearchPlaybook() re-derives this itself regardless. */
export function hasPlaybookSkills(skills) {
  return (skills || []).some((s) => s.role === "search_input" && s.status === "trusted" && !s.stale);
}

// urlPatternMatches now lives in ./url-match.js (shared with cdp.js's
// waitForExpected) — imported above, no longer defined here.

/** action-fast-semantic-wait pt.6: build a waitForExpected `expect` from a
 *  results_verification skill — its learned urlPattern, plus any learned
 *  DOM/text postcondition (expectKind/expectValue, from the daemon). Returns
 *  null when the skill carries neither, so the caller falls back to the
 *  results_grid cheap-check chain exactly as before. */
function buildVerifyExpect(skill) {
  const out = {};
  if (skill?.urlPattern) out.urlPattern = skill.urlPattern;
  const kind = skill?.expectKind, value = skill?.expectValue;
  if (kind && value != null) {
    if (typeof value === "string" && value.startsWith("{")) {
      try { Object.assign(out, JSON.parse(value)); } catch { /* ignore malformed */ }
    } else if (kind === "selector") { out.selector = String(value); out.visible = true; }
    else if (kind === "text") { out.text = String(value); }
    else if (kind === "gone") { out.gone = String(value); }
    else if (kind === "urlPattern" && !out.urlPattern) { out.urlPattern = String(value); }
  }
  return Object.keys(out).length ? out : null;
}

/** Cheap-check (one Runtime.evaluate, no screenshot) that the SEARCH INPUT
 *  still holds the text we just typed — catches an SPA re-render silently
 *  dropping the keystrokes mid-type. Prefers the skill's `selectorHint`
 *  (same best-effort-selector-first pattern as skills-client.js's
 *  domPresenceCheck) over raw `elementFromPoint` at (x,y) — a point lookup
 *  alone can be fooled by an autocomplete dropdown/overlay that appears
 *  directly over the input's coordinates while typing. `point` is the live
 *  coords domPresenceCheck most recently resolved, used only when the
 *  selector is absent/fails. */
async function inputHoldsValue(cdp, tabId, skill, point, expected) {
  let result;
  try {
    result = await cdp.send(tabId, "Runtime.evaluate", {
      expression: `(() => {
        const hint = ${JSON.stringify(skill?.selectorHint || "")};
        let el = null;
        if (hint) { try { el = document.querySelector(hint); } catch { el = null; } }
        if (!el || !el.isConnected) el = document.elementFromPoint(${Number(point?.x)}, ${Number(point?.y)});
        if (!el || !el.isConnected) return { ok: false };
        const value = el.isContentEditable ? (el.textContent || "") : (el.value || "");
        return { ok: true, value };
      })()`,
      returnByValue: true,
    });
  } catch { return false; }
  const v = result?.result?.value;
  // Exact (trimmed) match per the FILL postcondition contract (review S2) —
  // a superset (prefill/residue) must NOT let a resume skip typing and
  // submit a polluted query.
  return !!v?.ok && v.value.trim() === expected.trim();
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/** Probes registered on the in-page watcher for the whole run: the search
 *  input, the submit button (if known), and every trusted dismiss-class
 *  skill — exactly the set of coordinates a FILL/SUBMIT failure needs to be
 *  able to blame on "something is sitting on top of X". */
function buildProbes(ctx) {
  const probes = [];
  if (ctx.input) probes.push({ id: "search_input", x: ctx.input.x, y: ctx.input.y, label: "search_input", selectorHint: ctx.input.selectorHint || "" });
  const submit = ctx.byRole.submit_button;
  if (submit && !submit.stale) probes.push({ id: "submit_button", x: submit.x, y: submit.y, label: "submit_button", selectorHint: submit.selectorHint || "" });
  for (const s of ctx.skills) {
    if (skillsClient.isDismissRole(s.role) && s.status === "trusted" && !s.stale) {
      probes.push({ id: `dismiss:${s.id}`, x: s.x, y: s.y, label: s.role, selectorHint: s.selectorHint || "" });
    }
  }
  return probes;
}

// ---------------------------------------------------------------- steps

const sweepStep = {
  kind: "SWEEP",
  /** Satisfied once nothing dismissable is currently detectable — either
   *  there never was anything, or a previous run()/remediation already
   *  cleared it. domPresenceCheck across dismiss-class skills is cheap
   *  (selector/coords only); the denylist check is a bounded DOM scan. */
  async check(ctx) {
    for (const s of ctx.skills) {
      if (!skillsClient.isDismissRole(s.role) || s.status !== "trusted" || s.stale) continue;
      const presence = await skillsClient.domPresenceCheck(ctx.cdp, ctx.tabId, s);
      if (presence.ok) return { ok: false, reason: `dismissable-present:${s.role}` };
    }
    return { ok: true };
  },
  /** Bounded internal cleanup loop — NOT the same thing as a remediation
   *  cycle (see MAX_SWEEP_DISMISSALS vs MAX_REMEDIATION_CYCLES): clearing a
   *  couple of ordinary banners on landing is routine. Always returns
   *  ok:true — if something truly can't be dismissed, FILL's own
   *  CLICK_BLOCKED detection downstream is what actually fails/remediates. */
  async run(ctx) {
    for (let i = 0; i < MAX_SWEEP_DISMISSALS; i++) {
      const result = await skillsClient.runDismissalPlaybook(ctx.intake, ctx.cdp, ctx.tabId, {
        taskId: ctx.taskId, skills: ctx.skills, attemptedSkillIds: ctx.attemptedDismissSkillIds, profile: ctx.profileId,
      });
      if (!result.dismissed) break;
      ctx.dismissals.push(result);
    }
    return { ok: true };
  },
};

const fillStep = {
  kind: "FILL",
  /** FILL → input value equals query (probe-based). "Equals" (not merely
   *  "includes") per spec — tolerant only of surrounding whitespace, since
   *  humanTypeSupervised's own final assert already guarantees an exact
   *  value when IT succeeds; this check exists so a RESUME can recognize a
   *  previous success without redoing the typing. */
  async check(ctx) {
    const presence = await skillsClient.domPresenceCheck(ctx.cdp, ctx.tabId, ctx.input);
    if (!presence.ok) return { ok: false, reason: `input-cheap-check-failed: ${presence.reason}` };
    ctx.inputCheck = presence;
    const held = await inputHoldsValue(ctx.cdp, ctx.tabId, ctx.input, presence, ctx.query);
    return held ? { ok: true } : { ok: false, reason: "value-mismatch" };
  },
  async run(ctx) {
    // RETRY-LOOP: right after navigate the SPA may still be hydrating/layout-
    // shifting (banner not yet mounted etc.), so a single "drifted" verdict
    // can be a transient race, not real skill staleness — poll up to 5x over
    // ~1.5s before declaring the skill drifted and failing this run().
    let presence = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      presence = await skillsClient.domPresenceCheck(ctx.cdp, ctx.tabId, ctx.input);
      if (presence.ok) break;
      if (attempt < 4) await sleep(300);
    }
    if (!presence.ok) return { ok: false, reason: `input-cheap-check-failed: ${presence.reason}` };
    ctx.inputCheck = presence;
    try {
      await ctx.cdp.clickAtCoords(ctx.tabId, presence.x, presence.y, { fast: true });
      const typed = await ctx.cdp.humanTypeSupervised(ctx.tabId, ctx.query, {
        fast: true, probeSelector: ctx.input.selectorHint || undefined, probeX: presence.x, probeY: presence.y,
      });
      if (!typed.ok) return { ok: false, reason: typed.reason || "typing-failed" };
    } catch (e) {
      return { ok: false, reason: `fill-failed: ${e.message}` };
    }
    return { ok: true };
  },
};

const submitStep = {
  kind: "SUBMIT",
  /** SUBMIT → URL has actually moved off the pre-submit page. Cheap and
   *  coarse on purpose — VERIFY is what confirms it's the RIGHT page; this
   *  just lets a resume skip re-clicking submit when navigation already
   *  happened (e.g. the failure that triggered remediation was VERIFY's,
   *  not SUBMIT's). */
  async check(ctx) {
    let t;
    try { t = await chrome.tabs.get(ctx.tabId); } catch { return { ok: false, reason: "tab-gone" }; }
    if (!t.url || t.url === ctx.startUrl) return { ok: false, reason: "url-unchanged" };
    ctx.landedUrl = t.url;
    return { ok: true };
  },
  async run(ctx) {
    const submit = ctx.byRole.submit_button;
    const tabId = ctx.tabId, cdp = ctx.cdp;

    const tryButton = async () => {
      if (!submit || submit.stale) return false;
      const submitCheck = await skillsClient.domPresenceCheck(cdp, tabId, submit);
      if (!submitCheck.ok) return false;
      try { await cdp.clickAtCoords(tabId, submitCheck.x, submitCheck.y, { fast: true }); return true; }
      catch { return false; }
    };
    const tryEnter = async () => {
      try { await cdp.pressKey(tabId, "enter"); return true; }
      catch { return false; }
    };
    // Poll the tab's own URL — no fixed sleep, no snapshot. Resolves null on
    // budget exhaustion; tabGone distinguishes a closed tab from a slow one.
    const waitUrlChange = async (budgetMs) => {
      const deadline = Date.now() + budgetMs;
      let tabGone = false;
      while (Date.now() < deadline) {
        await sleep(URL_POLL_INTERVAL_MS);
        let t;
        try { t = await chrome.tabs.get(tabId); } catch { tabGone = true; break; }
        if (t.url && t.url !== ctx.startUrl) return { url: t.url, tabGone };
      }
      return { url: null, tabGone };
    };

    const submitTrusted = !!(submit && submit.status === "trusted" && !submit.stale);
    const primaryOk = submitTrusted ? await tryButton() : await tryEnter();
    if (!primaryOk) return { ok: false, reason: "submit-failed" };

    const first = await waitUrlChange(ENTER_ESCALATE_MS);
    let landedUrl = first.url;
    let tabGone = first.tabGone;
    if (!landedUrl && !tabGone) {
      // ESCALATE: fire the complementary submit path inside the same run().
      // If the site hydrates its search handlers late, this is exactly the
      // retry that lands.
      const secondaryOk = submitTrusted ? await tryEnter() : await tryButton();
      if (secondaryOk) {
        const second = await waitUrlChange(SUBMIT_WAIT_BUDGET_MS - ENTER_ESCALATE_MS);
        landedUrl = second.url;
        tabGone = second.tabGone;
      }
    }
    if (!landedUrl) return { ok: false, reason: "url-did-not-change" };
    ctx.landedUrl = landedUrl;
    ctx.tabGone = tabGone;
    return { ok: true };
  },
};

const verifyStep = {
  kind: "VERIFY",
  /** VERIFY → existing verification: learned URL-pattern prefix first (one
   *  string comparison, ~0ms); RECOVERY if that's absent/unmatched: one
   *  cheap-check of the results_grid skill (DOM presence -> pixel-diff ->
   *  cookie-banner retry, allowLlmFallback:false). allowLlmFallback is OFF
   *  here specifically — a scoped vision call is a real network round-trip
   *  (up to 15s), which would silently break this module's "zero LLM turns
   *  before results" guarantee if it ran as part of what's supposed to be
   *  the CHEAP recovery step. */
  async check(ctx) {
    let landedUrl = ctx.landedUrl;
    let verified = false, verifyLayer = "none";
    const resultsUrlSkill = ctx.byRole.results_verification;
    if (resultsUrlSkill && resultsUrlSkill.status === "trusted" && !resultsUrlSkill.stale && resultsUrlSkill.urlPattern) {
      try {
        verified = urlPatternMatches(resultsUrlSkill.urlPattern, new URL(landedUrl).pathname);
        verifyLayer = "url-pattern";
      } catch { /* malformed URL — fall through to the DOM-anchor recovery below */ }
    }
    // action-fast-semantic-wait pt.6: when the url-pattern layer didn't settle
    // it (or isn't present) and the skill carries a LEARNED DOM/text
    // postcondition, verify through the SAME waitForExpected primitive the agent
    // loop uses — this adds selector/text/gone anchoring the url-only check
    // can't do, before paying for the results_grid cheap-check chain. URL stays
    // handled synchronously above (no change to that path).
    if (!verified && resultsUrlSkill && resultsUrlSkill.status === "trusted" && !resultsUrlSkill.stale) {
      const expect = buildVerifyExpect(resultsUrlSkill);
      if (expect) {
        try {
          const r = await ctx.cdp.waitForExpected(ctx.tabId, expect, { baseline: { url: ctx.startUrl }, timeoutMs: 1500, pollMs: 150, stable: 1 });
          verified = r.ok;
          if (r.ok && r.observed?.url) landedUrl = r.observed.url;
          verifyLayer = `waitForExpected:${r.reason}`;
        } catch { /* fall through to the results_grid recovery below */ }
      }
    }
    if (!verified) {
      const grid = ctx.byRole.results_grid;
      if (grid) {
        const chain = await skillsClient.runCheapCheckChain(ctx.intake, ctx.cdp, ctx.tabId, grid, ctx.taskId, { actedEarly: true, allowLlmFallback: false, profile: ctx.profileId });
        verified = chain.matched;
        verifyLayer = `results_grid:${chain.layer}`;
      }
    }
    ctx.landedUrl = landedUrl;
    ctx.verified = verified;
    ctx.verifyLayer = verifyLayer;
    return verified ? { ok: true } : { ok: false, reason: "unverified" };
  },
  /** SETTLE: an initial URL change can be an intermediate client-side
   *  redirect (SPA router bounce) rather than the final results URL — the
   *  only thing run() does is keep polling a short extra fixed window,
   *  taking the LATEST url seen, before check() evaluates it. Skipped
   *  entirely when check() already passed on the first try (nothing to
   *  settle if the pattern/grid already matched). */
  async run(ctx) {
    if (ctx.tabGone) return { ok: true };
    const settleDeadline = Date.now() + URL_POLL_INTERVAL_MS * 4;
    while (Date.now() < settleDeadline) {
      await sleep(URL_POLL_INTERVAL_MS);
      let t;
      try { t = await chrome.tabs.get(ctx.tabId); } catch { break; }
      if (t.url) ctx.landedUrl = t.url;
    }
    return { ok: true };
  },
};

const STEPS = [sweepStep, fillStep, submitStep, verifyStep];

// flame-trace: STEPS[i].kind -> the span name the spec requires.
const STEP_SPAN_NAME = { SWEEP: "playbook.dismiss", FILL: "playbook.fill", SUBMIT: "playbook.submit", VERIFY: "playbook.verify" };

// ---------------------------------------------------------------- failure classification + remediation

/** Maps a check-fail to one of FOCUS_LOST/CLICK_BLOCKED/TYPING_DIVERGED/
 *  NAV_UNEXPECTED/UNKNOWN, using (in priority order) the run()'s own failure
 *  reason — humanTypeSupervised already did its own on-the-spot recovery, so
 *  its reason is the most specific signal available — then the watcher's
 *  latest snapshot. */
function classifyFailure(step, runReason, watchState, ctx) {
  if (runReason === "focus-lost-recovery-exhausted") return "FOCUS_LOST";
  if (runReason === "diverged-recovery-exhausted" || runReason === "reset-recovery-exhausted" || runReason === "too-many-bursts") return "TYPING_DIVERGED";

  if (!watchState) return "UNKNOWN";

  const probeId = step.kind === "FILL" ? "search_input" : step.kind === "SUBMIT" ? "submit_button" : null;
  const probe = probeId ? (watchState.probes || []).find((p) => p.id === probeId) : null;
  if (probe?.blocker) return "CLICK_BLOCKED";
  if (watchState.topOverlay) return "CLICK_BLOCKED";

  if (step.kind === "FILL") {
    const active = watchState.activeElement;
    if (!active || !active.editable) return "FOCUS_LOST";
  }

  if ((step.kind === "FILL" || step.kind === "SWEEP") && watchState.url && ctx.startUrl && watchState.url !== ctx.startUrl) {
    return "NAV_UNEXPECTED";
  }

  return "UNKNOWN";
}

/** The only remediation this architecture knows how to DO is "dismiss
 *  something" — exactly the classes the spec calls out (CLICK_BLOCKED/
 *  FOCUS_LOST implicate a blocker worth trying to clear) plus
 *  TYPING_DIVERGED, which in practice is very often the SAME root cause (a
 *  banner stealing the field mid-word). NAV_UNEXPECTED/UNKNOWN have no known
 *  fix here — they fall straight through to {ran:false}. */
async function tryRemediate(classification, ctx) {
  if (classification !== "CLICK_BLOCKED" && classification !== "FOCUS_LOST" && classification !== "TYPING_DIVERGED") {
    return { ok: false, reason: classification };
  }
  const result = await skillsClient.runDismissalPlaybook(ctx.intake, ctx.cdp, ctx.tabId, {
    taskId: ctx.taskId, skills: ctx.skills, attemptedSkillIds: ctx.attemptedDismissSkillIds, profile: ctx.profileId,
  });
  if (!result.dismissed) return { ok: false, reason: "no-applicable-dismissal" };
  ctx.dismissals.push(result);
  return { ok: true, via: result.via };
}

/** Re-validates every step from the top after a remediation — a dismissal
 *  can reset the input, so a step that was satisfied BEFORE remediation
 *  might not be anymore. Returns the index of the first unmet step (or
 *  STEPS.length if everything still holds). */
async function firstUnmetStepIndex(ctx) {
  for (let i = 0; i < STEPS.length; i++) {
    const r = await STEPS[i].check(ctx);
    if (!r.ok) return i;
  }
  return STEPS.length;
}

// ---------------------------------------------------------------- orchestration

/** Runs the deterministic search flow on the tab BrowserTools already has
 *  navigated to the domain's home page. Returns:
 *   {ran:false, reason}                           — didn't even start (no trusted search_input)
 *   {ran:true, verified:false, reason, ...}        — ran but couldn't confirm landing on results
 *   {ran:true, verified:true, landedUrl, totalMs, verifyLayer, dismissals} — success
 *  Never throws — every CDP call is wrapped, a failure just downgrades to
 *  the next weaker signal and ultimately to {ran:false/verified:false}. */
export async function tryRunSearchPlaybook({ tools, intake, taskId, domain, intent, query, profile }) {
  const cdp = tools.cdp;
  const tab = await tools.getTargetTab();
  if (!tab) return { ran: false, reason: "no-tab" };
  const tabId = tab.id;

  const skills = await skillsClient.fetchDomainSkills(intake, domain, intent, profile);
  const byRole = Object.fromEntries(skills.map((s) => [s.role, s]));
  const input = byRole.search_input;
  if (!input || input.status !== "trusted" || input.stale) return { ran: false, reason: "no-trusted-search-input" };

  const t0 = Date.now();
  const ctx = {
    tools, cdp, tabId, intake, taskId, domain, intent, query, profileId: profile, skills, byRole, input,
    startUrl: tab.url, landedUrl: null, tabGone: false, verified: false, verifyLayer: "none",
    inputCheck: null, dismissals: [], attemptedDismissSkillIds: new Set(),
  };
  const tr = tools.tracer;
  const runSpan = tr?.start("playbook.run", "playbook", { domain, intent, query });

  await pagewatch.ensureAndRegister(cdp, tabId, buildProbes(ctx));

  let i = 0;
  let remediationCycles = 0;
  while (i < STEPS.length) {
    const step = STEPS[i];
    const stepSpan = tr?.start(STEP_SPAN_NAME[step.kind], "playbook", {}, runSpan?.sid);
    let result = await step.check(ctx);
    if (result.ok) { stepSpan?.end({ verified: true, resumed: true }); i++; continue; } // RESUME: already satisfied, nothing to do

    let runResult;
    try { runResult = await step.run(ctx); }
    catch (e) { runResult = { ok: false, reason: `run-threw: ${e.message}` }; }
    if (!runResult.ok) {
      result = { ok: false, reason: runResult.reason };
    } else {
      result = await step.check(ctx);
    }
    if (result.ok) {
      stepSpan?.end(step.kind === "VERIFY" ? { verified: true, layer: ctx.verifyLayer } : { verified: true });
      i++; continue;
    }

    // check still unmet after run() — classify and attempt remediation.
    if (remediationCycles >= MAX_REMEDIATION_CYCLES) {
      stepSpan?.end({ verified: false, reason: result.reason });
      return finalizeTraced(tr, runSpan, ctx, { failedStep: step.kind, reason: `${step.kind.toLowerCase()}-failed: ${result.reason}`, t0 });
    }
    remediationCycles++;
    const watchState = await pagewatch.getState(cdp, tabId);
    const classification = classifyFailure(step, runResult?.ok === false ? runResult.reason : result.reason, watchState, ctx);
    const remediation = await tryRemediate(classification, ctx);
    stepSpan?.end({ verified: false, reason: result.reason, remediated: remediation.ok });
    if (!remediation.ok) {
      return finalizeTraced(tr, runSpan, ctx, { failedStep: step.kind, reason: `${step.kind.toLowerCase()}-failed: ${classification} (${remediation.reason})`, t0 });
    }

    // Dismissal may have reset ANYTHING earlier — re-validate from the top.
    i = await firstUnmetStepIndex(ctx);
  }

  return finalizeTraced(tr, runSpan, ctx, { failedStep: ctx.verified ? null : "VERIFY", reason: ctx.verified ? null : "unverified-after-recovery", t0 });
}

/** Common tail: skill-attempt reporting plus the fillX/Y/viewportW/H/
 *  dismissals the caller (taskintake.js) needs to report synthetic steps to
 *  the daemon — without those, a domain fully taken over by the playbook
 *  would never generate another learning signal for it (see lib/skills.js's
 *  post-task extraction, which keys off exactly that step log).
 *
 *  Attribution is BY STEP, not a single blanket "verified" flag — a SUBMIT
 *  or VERIFY failure must never report search_input as verified:false. That
 *  exact false demotion (a nav/button problem bumping the INPUT skill's
 *  mismatch streak) silently disabled the playbook for a whole morning
 *  (2026-11-26, see skill-playbook-v1's SETTLE comment) — `failedStep` is
 *  what fixes it structurally: each skill is only ever marked unverified
 *  when ITS OWN step is the one that failed. */
function finalize(ctx, { failedStep, reason, t0 }) {
  const totalMs = Date.now() - t0;
  // Per-step attribution (review B1): a SWEEP failure means NOTHING was
  // attempted — input/submit/results skills must not be reported at all.
  // Reporting them verified:false/fail on a site whose banner won't clear
  // would demote search_input and silently disable the playbook — the exact
  // 2026-11-26 regression class. Each report is gated on its step actually
  // being reached; a skill whose OWN step succeeded keeps verified:true even
  // when a later stage failed the run (outcome stats then reflect each
  // skill's own attempts, not the run's fate).
  const inputAttempted = failedStep !== "SWEEP";
  const submitAttempted = inputAttempted && failedStep !== "FILL";
  const verifyAttempted = submitAttempted && failedStep !== "SUBMIT";
  const fillOk = failedStep !== "FILL";
  const submitOk = submitAttempted && failedStep !== "SUBMIT";
  const verified = submitOk && !failedStep; // fully succeeded (failedStep null) only when VERIFY also passed
  const notes = `playbook search (verify:${ctx.verifyLayer || "none"}${failedStep ? `, failed at ${failedStep}` : ""})`;

  if (inputAttempted) {
    skillsClient.reportSkillAttempt(ctx.intake, {
      skillId: ctx.input.id, taskId: ctx.taskId, verified: fillOk, actedEarly: true,
      outcome: fillOk ? "success" : "fail", latencySavedMs: verified ? totalMs : undefined, notes, profile: ctx.profileId,
    });
  }
  const submit = ctx.byRole.submit_button;
  if (submit && submitAttempted) {
    skillsClient.reportSkillAttempt(ctx.intake, { skillId: submit.id, taskId: ctx.taskId, verified: submitOk, actedEarly: true, outcome: submitOk ? "success" : "fail", notes, profile: ctx.profileId });
  }
  const resultsUrlSkill = ctx.byRole.results_verification;
  if (resultsUrlSkill && verifyAttempted) {
    skillsClient.reportSkillAttempt(ctx.intake, { skillId: resultsUrlSkill.id, taskId: ctx.taskId, verified, actedEarly: true, outcome: verified ? "success" : "fail", notes, profile: ctx.profileId });
  }

  return {
    ran: true, verified, landedUrl: ctx.landedUrl || null, totalMs, verifyLayer: ctx.verifyLayer || "none",
    reason: reason ?? null,
    fillX: ctx.inputCheck?.x, fillY: ctx.inputCheck?.y, viewportW: ctx.input.viewportW, viewportH: ctx.input.viewportH,
    dismissals: ctx.dismissals,
  };
}

/** flame-trace: every tryRunSearchPlaybook() return site funnels through here
 *  so playbook.run's span always closes with the run's actual outcome. */
function finalizeTraced(tr, runSpan, ctx, opts) {
  const res = finalize(ctx, opts);
  runSpan?.end({ verified: res.verified, reason: res.reason, totalMs: res.totalMs });
  return res;
}
