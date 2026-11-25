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

// Matches the common ways a goal phrases a product/text search — deliberately
// narrow (one well-defined intent) rather than a general-purpose classifier;
// anything that doesn't match just skips the playbook, no harm done.
const SEARCH_INTENT_RE = /(?:search|wyszukaj|szukaj|find)(?:\s+(?:for|on|w))?\s+(?:["“']([^"”']{1,120})["”']|([a-z0-9][\w .,'-]{1,80}?))(?=\s+(?:and|on|in|then|,|\.|$))/i;

/** Best-effort extraction of a search query from free-text goal, e.g.
 *  `Go to aliexpress.com, search for 'dupont cable' and report the cheapest
 *  price` -> {intent:"search_products", query:"dupont cable"}. Returns null
 *  if the goal doesn't look search-shaped (the common case — most tasks
 *  aren't a plain search, and this must never misfire into treating an
 *  unrelated goal as one). */
export function detectSearchIntent(goalText) {
  const m = SEARCH_INTENT_RE.exec(String(goalText || ""));
  if (!m) return null;
  const query = (m[1] || m[2] || "").trim();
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
  const inputCheck = await skillsClient.domPresenceCheck(cdp, tabId, input);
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
  let valueOk = await inputHoldsValue(cdp, tabId, inputCheck.x, inputCheck.y, query);
  if (!valueOk) {
    try {
      await cdp.clickAtCoords(tabId, inputCheck.x, inputCheck.y, { fast: true });
      await cdp.humanType(tabId, query, { fast: true });
      valueOk = await inputHoldsValue(cdp, tabId, inputCheck.x, inputCheck.y, query);
    } catch { /* retry failed — valueOk stays false, handled below */ }
  }
  if (!valueOk) {
    skillsClient.reportSkillAttempt(intake, { skillId: input.id, taskId, verified: false, actedEarly: true, outcome: "fail", notes: "playbook: input lost its typed value after retry" });
    return { ran: true, verified: false, reason: "input-lost-value" };
  }

  // 2. submit: trusted submit_button coords if we have them, else Enter.
  const submit = byRole.submit_button;
  let submitOk = false;
  if (submit && submit.status === "trusted" && !submit.stale) {
    const submitCheck = await skillsClient.domPresenceCheck(cdp, tabId, submit);
    if (submitCheck.ok) {
      try { await cdp.clickAtCoords(tabId, submitCheck.x, submitCheck.y, { fast: true }); submitOk = true; }
      catch { /* fall through to Enter */ }
    }
  }
  if (!submitOk) {
    try { await cdp.pressKey(tabId, "enter"); submitOk = true; }
    catch (e) { return { ran: true, verified: false, reason: `submit-failed: ${e.message}` }; }
  }

  // 3. adaptive wait: poll the tab's own URL — no fixed sleep, no snapshot.
  const startUrl = tab.url;
  const deadline = Date.now() + SUBMIT_WAIT_BUDGET_MS;
  let landedUrl = startUrl;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, URL_POLL_INTERVAL_MS));
    let t;
    try { t = await chrome.tabs.get(tabId); } catch { break; } // tab closed/navigated away from under us
    if (t.url && t.url !== startUrl) { landedUrl = t.url; break; }
  }
  if (landedUrl === startUrl) {
    skillsClient.reportSkillAttempt(intake, { skillId: input.id, taskId, verified: false, actedEarly: true, outcome: "fail", notes: "playbook: URL never changed after submit" });
    return { ran: true, verified: false, reason: "url-did-not-change" };
  }

  // 4. cheap verification: learned URL-pattern prefix first (one string
  // comparison, ~0ms); RECOVERY if that's absent/unmatched: one cheap-check
  // of the results_grid skill (DOM presence -> pixel-diff -> cookie-banner
  // retry) BEFORE giving up to the caller's full agent-loop fallback — this
  // is the "cheap-check before full snapshot" recovery path, not a second
  // full page analysis.
  let verified = false, verifyLayer = "none";
  const resultsUrlSkill = byRole.results_verification;
  if (resultsUrlSkill && resultsUrlSkill.status === "trusted" && !resultsUrlSkill.stale && resultsUrlSkill.urlPattern) {
    try {
      verified = new URL(landedUrl).pathname.startsWith(resultsUrlSkill.urlPattern);
      verifyLayer = "url-pattern";
    } catch { /* malformed URL — fall through to the DOM-anchor recovery below */ }
  }
  if (!verified) {
    const grid = byRole.results_grid;
    if (grid) {
      const chain = await skillsClient.runCheapCheckChain(intake, cdp, tabId, grid, taskId, { actedEarly: true });
      verified = chain.matched;
      verifyLayer = `results_grid:${chain.layer}`;
    }
  }

  const totalMs = Date.now() - t0;
  const notes = `playbook search (verify:${verifyLayer})`;
  skillsClient.reportSkillAttempt(intake, { skillId: input.id, taskId, verified, actedEarly: true, outcome: verified ? "success" : "fail", latencySavedMs: verified ? totalMs : undefined, notes });
  if (submit) skillsClient.reportSkillAttempt(intake, { skillId: submit.id, taskId, verified, actedEarly: true, outcome: verified ? "success" : "fail", notes });
  if (resultsUrlSkill) skillsClient.reportSkillAttempt(intake, { skillId: resultsUrlSkill.id, taskId, verified, actedEarly: true, outcome: verified ? "success" : "fail", notes });

  return { ran: true, verified, landedUrl, totalMs, verifyLayer, reason: verified ? null : "unverified-after-recovery" };
}

/** Cheap-check (one Runtime.evaluate, no screenshot) that the element at
 *  (x,y) still holds the text we just typed — catches an SPA re-render
 *  silently dropping the keystrokes mid-type. Same selectorHint-or-
 *  elementFromPoint fallback shape as skills-client.js's domPresenceCheck. */
async function inputHoldsValue(cdp, tabId, x, y, expected) {
  let result;
  try {
    result = await cdp.send(tabId, "Runtime.evaluate", {
      expression: `(() => {
        const el = document.elementFromPoint(${Number(x)}, ${Number(y)});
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
