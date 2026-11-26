// SKILL PLAYBOOK (skill-playbook-v1): one-shot deterministic search-flow
// execution, gated on TRUSTED domain_skills — zero LLM turns from navigate
// through landing on the results page. Only once results are reached does
// the normal AgentLoop get its first LLM call (to read/report on them).
//
// Design: this is a fast-path BEFORE the AgentLoop even starts (see
// taskintake.js's TaskSession.start()) — it reuses BrowserTools.navigate()
// (which already has the early-ready gate, lib/tools.js) for the initial
// page load, then drives CDP directly (clickAtCoords/humanType/pressKey,
// all `fast:true`) for fill+submit, polls the tab's own URL for the
// adaptive wait, and verifies arrival via the learned results_verification
// skill's URL-pattern prefix (cheap, synchronous — no network/vision call).
// Any failure at any step just returns {ran:false} — the caller falls back
// to the exact same AgentLoop run it would have done without this module,
// zero regression by construction.
import * as skillsClient from "./skills-client.js";

const SUBMIT_WAIT_BUDGET_MS = 15000;
const URL_POLL_INTERVAL_MS = 200;
// ENTER_ESCALATE_MS: how long to wait for the FIRST submit path (button or
// Enter) before firing the complementary one. Live finding 2026-11-26: Ali
// Express's hydrated homepage IGNORES Enter in the search box — both the
// playbook's and the agent-loop's Enter merely reloaded the homepage; only
// clicking the search button navigated to results. Enter-first + button
// escalation turns that dead end into the happy path.
const ENTER_ESCALATE_MS = 6000;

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

/** Runs the deterministic search flow on the tab BrowserTools already has
 *  navigated to the domain's home page. Returns:
 *   {ran:false, reason}                           — didn't even start (no trusted search_input)
 *   {ran:true, verified:false, reason, ...}        — ran but couldn't confirm landing on results
 *   {ran:true, verified:true, landedUrl, totalMs, verifyLayer} — success
 *  Never throws — every CDP call is wrapped, a failure just downgrades to
 *  the next weaker signal (submit_button -> Enter, url-pattern -> results_grid
 *  cheap-check) and ultimately to {ran:false/verified:false}. */
export async function tryRunSearchPlaybook({ tools, intake, taskId, domain, intent, query }) {
  const cdp = tools.cdp;
  const tab = await tools.getTargetTab();
  if (!tab) return { ran: false, reason: "no-tab" };
  const tabId = tab.id;

  const skills = await skillsClient.fetchDomainSkills(intake, domain, intent);
  const byRole = Object.fromEntries(skills.map((s) => [s.role, s]));
  const input = byRole.search_input;
  if (!input || input.status !== "trusted" || input.stale) return { ran: false, reason: "no-trusted-search-input" };

  const t0 = Date.now();

  // 1. fast-path fill: cheap-check the remembered input is really there, then
  // click + type at CDP speed (no agent.js round-trip, no snapshot).
  // RETRY-LOOP: right after navigate the SPA may still be hydrating/layout-
  // shifting (banner not yet mounted etc.), so a single "drifted" verdict can
  // be a transient race, not real skill staleness — poll up to 5× over ~1.5 s
  // before declaring the skill drifted and falling back.
  let inputCheck = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    inputCheck = await skillsClient.domPresenceCheck(cdp, tabId, input);
    if (inputCheck.ok) break;
    if (attempt < 4) await new Promise((r) => setTimeout(r, 300));
  }
  if (!inputCheck.ok) {
    skillsClient.reportSkillAttempt(intake, { skillId: input.id, taskId, verified: false, actedEarly: true, outcome: "fail", notes: `playbook: input cheap-check failed (${inputCheck.reason})` });
    return { ran: true, verified: false, reason: `input-cheap-check-failed: ${inputCheck.reason}` };
  }
  try {
    await cdp.clickAtCoords(tabId, inputCheck.x, inputCheck.y, { fast: true });
    await cdp.humanType(tabId, query, { fast: true });
  } catch (e) {
    return { ran: true, verified: false, reason: `fill-failed: ${e.message}` };
  }

  // RECOVERY: a cheap-check that the typed value actually landed (e.g. an SPA
  // re-rendered the input mid-keystroke and dropped it) — one Runtime.evaluate,
  // no snapshot. One retry (re-click + retype) before giving up to the
  // caller's normal-agent-loop fallback; per spec this is "cheap-check one
  // element first", never a full page re-analysis.
  let valueOk = await inputHoldsValue(cdp, tabId, input, inputCheck, query);
  if (!valueOk) {
    try {
      await cdp.clickAtCoords(tabId, inputCheck.x, inputCheck.y, { fast: true });
      await cdp.humanType(tabId, query, { fast: true });
      valueOk = await inputHoldsValue(cdp, tabId, input, inputCheck, query);
    } catch { /* retry failed — valueOk stays false, handled below */ }
  }
  if (!valueOk) {
    skillsClient.reportSkillAttempt(intake, { skillId: input.id, taskId, verified: false, actedEarly: true, outcome: "fail", notes: "playbook: input lost its typed value after retry" });
    return { ran: true, verified: false, reason: "input-lost-value" };
  }

  // 2. submit: trusted submit_button coords if we have them, else Enter —
  // then ESCALATION to the complementary path if the URL didn't move. Some
  // SPA search forms submit only via the button (Ali), others only via Enter
  // (plain <form> pages); the cheap presence-check accepts ANY non-stale
  // submit_button status for the escalation click — coords + elementFromPoint
  // already make domPresenceCheck robust to selector drift, and the trusted
  // -only gate above stays for the primary path.
  const submit = byRole.submit_button;
  const startUrl = tab.url;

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
      await new Promise((r) => setTimeout(r, URL_POLL_INTERVAL_MS));
      let t;
      try { t = await chrome.tabs.get(tabId); } catch { tabGone = true; break; }
      if (t.url && t.url !== startUrl) return { url: t.url, tabGone };
    }
    return { url: null, tabGone };
  };

  const submitTrusted = !!(submit && submit.status === "trusted" && !submit.stale);
  const primaryOk = submitTrusted ? await tryButton() : await tryEnter();
  if (!primaryOk) return { ran: true, verified: false, reason: "submit-failed" };

  const first = await waitUrlChange(ENTER_ESCALATE_MS);
  let landedUrl = first.url;
  let tabGone = first.tabGone;
  if (!landedUrl && !tabGone) {
    // ESCALATE: fire the complementary submit path inside the same playbook
    // call — still zero LLM, zero snapshot. If the site hydrates its search
    // handlers late, this is exactly the retry that lands.
    const secondaryOk = submitTrusted ? await tryEnter() : await tryButton();
    if (secondaryOk) {
      const second = await waitUrlChange(SUBMIT_WAIT_BUDGET_MS - ENTER_ESCALATE_MS);
      landedUrl = second.url;
      tabGone = second.tabGone;
    }
  }
  if (!landedUrl) {
    // verified:true — the INPUT skill did its job (presence + typed value both
    // confirmed above); the failure was submit/navigation, not the input.
    // verified:false here bumps the input's mismatch streak for a site quirk
    // (Enter ignored) and eventually demotes a perfectly good skill — that
    // exact false demotion silently disabled the playbook for a whole
    // morning (2026-11-26). outcome stays "fail": session stats stay honest.
    skillsClient.reportSkillAttempt(intake, { skillId: input.id, taskId, verified: true, actedEarly: true, outcome: "fail", notes: "playbook: URL never changed after submit (both paths)" });
    return { ran: true, verified: false, reason: "url-did-not-change" };
  }
  // SETTLE: an initial change can be an intermediate client-side redirect
  // (SPA router bounce) rather than the final results URL — keep polling a
  // short extra fixed window, taking the LATEST url seen, before verifying.
  if (!tabGone) {
    const settleDeadline = Date.now() + URL_POLL_INTERVAL_MS * 4;
    while (Date.now() < settleDeadline) {
      await new Promise((r) => setTimeout(r, URL_POLL_INTERVAL_MS));
      let t;
      try { t = await chrome.tabs.get(tabId); } catch { break; }
      if (t.url) landedUrl = t.url;
    }
  }

  // 4. cheap verification: learned URL-pattern prefix first (one string
  // comparison, ~0ms); RECOVERY if that's absent/unmatched: one cheap-check
  // of the results_grid skill (DOM presence -> pixel-diff -> cookie-banner
  // retry, allowLlmFallback:false) BEFORE giving up to the caller's full
  // agent-loop fallback. allowLlmFallback is OFF here specifically — layer 3
  // is a real scoped-vision network round-trip (up to 15s), which would
  // silently break this module's "zero LLM turns before results" guarantee
  // if it ran as part of what's supposed to be the CHEAP recovery step.
  let verified = false, verifyLayer = "none";
  const resultsUrlSkill = byRole.results_verification;
  if (resultsUrlSkill && resultsUrlSkill.status === "trusted" && !resultsUrlSkill.stale && resultsUrlSkill.urlPattern) {
    try {
      verified = urlPatternMatches(resultsUrlSkill.urlPattern, new URL(landedUrl).pathname);
      verifyLayer = "url-pattern";
    } catch { /* malformed URL — fall through to the DOM-anchor recovery below */ }
  }
  if (!verified) {
    const grid = byRole.results_grid;
    if (grid) {
      const chain = await skillsClient.runCheapCheckChain(intake, cdp, tabId, grid, taskId, { actedEarly: true, allowLlmFallback: false });
      verified = chain.matched;
      verifyLayer = `results_grid:${chain.layer}`;
    }
  }

  const totalMs = Date.now() - t0;
  const notes = `playbook search (verify:${verifyLayer})`;
  skillsClient.reportSkillAttempt(intake, { skillId: input.id, taskId, verified, actedEarly: true, outcome: verified ? "success" : "fail", latencySavedMs: verified ? totalMs : undefined, notes });
  if (submit) skillsClient.reportSkillAttempt(intake, { skillId: submit.id, taskId, verified, actedEarly: true, outcome: verified ? "success" : "fail", notes });
  if (resultsUrlSkill) skillsClient.reportSkillAttempt(intake, { skillId: resultsUrlSkill.id, taskId, verified, actedEarly: true, outcome: verified ? "success" : "fail", notes });

  // fillX/Y/viewportW/H ride along so the caller (taskintake.js) can report a
  // synthetic action+nav step pair to the daemon — this module bypasses
  // agent.js's executeAction entirely (that's the whole point: zero LLM
  // round-trips), but lib/skills.js's post-task extraction keys off exactly
  // that step log to learn/confirm a results_verification skill. Without
  // this, a domain that's fully taken over by the playbook would never
  // generate another learning signal for it — see skill-playbook-v1 memory.
  return {
    ran: true, verified, landedUrl, totalMs, verifyLayer, reason: verified ? null : "unverified-after-recovery",
    fillX: inputCheck.x, fillY: inputCheck.y, viewportW: input.viewportW, viewportH: input.viewportH,
  };
}

/** Segment-aware match of a stored url_pattern against a live pathname.
 *  The daemon stores patterns in TWO shapes (both real, seen in prod):
 *  first observation saves the raw pathname ("/w/wholesale-dupont-cable.html",
 *  no trailing slash) while every narrowing via commonPathPrefix appends a
 *  trailing "/" as the whole-segment marker ("/w/...-cable.html/"). A raw
 *  startsWith therefore false-negatives exactly at the segment boundary —
 *  the one case that matters (landing page IS the pattern's last segment).
 *  Comparing split segments handles both stored shapes and never matches a
 *  mere character-prefix ("/cart" must not match "/category-electronics"). */
function urlPatternMatches(pattern, pathname) {
  const patSegs = String(pattern || "").split("/").filter(Boolean);
  const pathSegs = String(pathname || "").split("/").filter(Boolean);
  if (!patSegs.length) return false;
  return patSegs.every((seg, i) => pathSegs[i] === seg);
}

/** Cheap-check (one Runtime.evaluate, no screenshot) that the SEARCH INPUT
 *  still holds the text we just typed — catches an SPA re-render silently
 *  dropping the keystrokes mid-type. Prefers the skill's `selectorHint`
 *  (same best-effort-selector-first pattern as skills-client.js's
 *  domPresenceCheck) over raw `elementFromPoint` at (x,y) — a point lookup
 *  alone can be fooled by an autocomplete dropdown/overlay that appears
 *  directly over the input's coordinates while typing, misreading EITHER a
 *  real loss of text as "fine" (overlay happens to contain the query text)
 *  or a perfectly fine input as "lost" (overlay covers it with something
 *  else). `point` is the live coords domPresenceCheck most recently
 *  resolved, used only when the selector is absent/fails. */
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
  return !!v?.ok && v.value.includes(expected);
}
