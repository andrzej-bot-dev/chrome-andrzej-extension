// LEARN — planner: map a new task onto learned skills.
//
// Two paths, cheapest first:
//   1. EXACT REPEAT — the normalized goal text was seen before (a recurring
//      task): the stored chain + arguments replay with ZERO model calls.
//   2. ONE small model call — goal + this site's skill catalog in, a chain
//      [{skill, args}] out. No page content, no DOM: a few hundred tokens,
//      instead of one full agent turn per click. The model also converts
//      values into each parameter's example format ("5 stycznia 2027" ->
//      "2027-01-05"), which is exactly the part that needs language skills.
//
// The reply is validated against the catalog (known skill, every parameter
// present) and truncated at the first invalid entry, so a sloppy plan
// degrades to "run a shorter prefix, the agent does the rest".
//
// Pure module (the LLM is injected) — scripts/learn-planner.test.mjs.

import { normalizeGoal, renderTemplate, cleanLine, extractJson, slug, normText, isReplayableGoal } from "./text.js";
import { etld1, hostnameOf } from "../domain.js";

const MAX_CHAIN = 16;

const SYSTEM = `[SKILL-PLANNER v1]
You map a browser task onto skills that were LEARNED earlier on this website. A skill is a recorded, verified macro: running it performs several clicks/keystrokes instantly, without an AI model. Use skills whenever they fit — that is the whole point.

Return ONE JSON object, nothing else:
{"chain":[{"skill":"<name>","args":{"<param>":"<value>"}}],"remaining":"<what is still left for the agent after the chain — empty if nothing>"}

RULES
- "chain" = the skills to run NOW, in order, starting from the CURRENT PAGE. Cover as much of the task as the skills allow: the whole flow if possible, otherwise its first part (the agent continues by hand afterwards and may call more skills later).
- Use only skills from the list, with exactly their parameter names. Every parameter needs a value.
- Take values from the TASK text. Write each value in the SAME FORMAT as that parameter's example (same date format, same kind of name) — convert when the task states it differently.
- If the task needs the same skill several times, list it several times.
- A skill that opens the site / starts the flow must come first unless the current page is already there. Skills that dismiss banners or popups are safe to include.
- Never invent parameters or guess values the task does not give. If no skill fits, return {"chain":[],"remaining":""}.`;

function isHttp(u) { return /^https?:\/\//i.test(String(u || "")); }

/**
 * Sites a goal could be about, most specific first: URLs/domains written in
 * the goal, the tab the user is on, then stored sites whose name is mentioned
 * ("aliexpress", "allegro").
 */
export function candidateDomains(goal, currentUrl, knownDomains = []) {
  const out = [];
  const add = (d) => { if (d && !out.includes(d)) out.push(d); };
  const text = String(goal || "");
  const re = /(?:https?:\/\/)?(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|(?:[a-z0-9-]+\.)+[a-z]{2,})(?::\d+)?(?:\/[^\s"'<>)\]]*)?/gi;
  let m;
  while ((m = re.exec(text))) {
    const raw = m[0].replace(/[.,;:!?)\]]+$/, "");
    const host = hostnameOf(/^https?:\/\//i.test(raw) ? raw : "https://" + raw);
    add(etld1(host.replace(/^www\./, "")));
  }
  if (isHttp(currentUrl)) add(etld1(hostnameOf(currentUrl)));
  const n = " " + normText(text).replace(/[^a-z0-9]+/g, " ") + " ";
  for (const d of knownDomains) {
    const label = String(d).split(".")[0];
    if (label.length >= 4 && n.includes(" " + label + " ")) add(d);
  }
  return out;
}

/** One catalog line for a skill — the same text the planner and the agent loop see. */
export function skillLine(skill) {
  const params = (skill.params || []).map((p) => `${p.name}: ${cleanLine(p.description, 60) || "value"}, e.g. ${JSON.stringify(cleanLine(p.example, 40))}`).join("; ");
  const st = skill.stats || {};
  const proof = st.runs ? ` [${skill.steps.length} step${skill.steps.length === 1 ? "" : "s"} · replayed ok ${st.ok}/${st.runs}]` : ` [${skill.steps.length} step${skill.steps.length === 1 ? "" : "s"} · new]`;
  return `- ${skill.name}(${params}) — ${cleanLine(skill.description, 160) || "(no description)"}${proof}`;
}

function argsComplete(skill, args) {
  return (skill.params || []).every((p) => args && args[p.name] != null && String(args[p.name]).trim() !== "");
}

/** Did the planner already conclude (for this exact goal, with the skills as
 *  they are now) that nothing fits? Then don't ask it again. */
export function knownNoPlan(doc, goal) {
  const norm = normalizeGoal(goal);
  return !!norm && Array.isArray(doc?.noplan) && doc.noplan.includes(norm);
}

/** Zero-LLM path: has this exact task (normalized text) been planned/learned before? */
export function findExactPlan(doc, goal) {
  const norm = normalizeGoal(goal);
  if (!norm || !doc) return null;
  // Only a self-contained task description may replay word for word: "yes" or
  // "the second one" means something else in every conversation, and a goal
  // with "tomorrow" in it means something else every day.
  if (!isReplayableGoal(goal)) return null;
  const usable = new Map(Object.values(doc.skills || {}).filter((s) => s.status !== "disabled").map((s) => [s.name, s]));
  const pbs = Object.values(doc.playbooks || {}).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  for (const pb of pbs) {
    const g = (pb.goals || []).find((x) => x.norm === norm);
    if (!g) continue;
    let chain;
    if (Array.isArray(g.resolved)) chain = g.resolved.map((c) => ({ skill: c.skill, args: { ...(c.args || {}) } }));
    else {
      chain = (pb.chain || []).map((c) => ({
        skill: c.skill,
        args: Object.fromEntries(Object.entries(c.args || {}).map(([k, v]) => [k, renderTemplate(v, g.args || {}).text])),
      }));
    }
    if (chain.length && chain.every((c) => usable.has(c.skill) && argsComplete(usable.get(c.skill), c.args))) {
      return { chain, playbook: pb.name, source: "exact", remaining: "" };
    }
  }
  return null;
}

export function buildPlannerPrompt({ goal, url = "", domain, skills, playbooks = [] }) {
  const pbLines = playbooks
    .filter((p) => !p.adhoc && (p.chain || []).length)
    .slice(0, 6)
    .map((p) => `- ${p.name}: ${p.chain.map((c) => c.skill).join(" → ")}${p.goals && p.goals[0] ? ` (learned from: ${JSON.stringify(cleanLine(p.goals[0].text, 160))})` : ""}`);
  const user = [
    `TASK: ${cleanLine(goal, 2000)}`,
    `CURRENT PAGE: ${isHttp(url) ? cleanLine(url, 200) : "(blank tab)"}`,
    "",
    `LEARNED SKILLS on ${domain}:`,
    skills.map(skillLine).join("\n"),
    ...(pbLines.length ? ["", "KNOWN-GOOD CHAINS (how these skills were combined before):", pbLines.join("\n")] : []),
  ].join("\n");
  return { system: SYSTEM, user };
}

/** Validate a planner reply against the catalog. Returns { chain, remaining } (chain may be empty). */
export function parsePlan(text, skills) {
  const json = typeof text === "string" ? extractJson(text) : text;
  const byName = new Map(skills.map((s) => [s.name, s]));
  const chain = [];
  const raw = Array.isArray(json?.chain) ? json.chain : [];
  for (const c of raw.slice(0, MAX_CHAIN)) {
    if (!c || typeof c !== "object") break;
    const name = slug(c.skill || c.name || "");
    const skill = byName.get(name);
    if (!skill) break; // unknown skill — keep the valid prefix only
    const args = {};
    const given = c.args && typeof c.args === "object" ? c.args : {};
    let complete = true;
    for (const p of skill.params || []) {
      const v = given[p.name];
      if (v === undefined || v === null || String(v).trim() === "") { complete = false; break; }
      args[p.name] = cleanLine(String(v), 300);
    }
    if (!complete) break;
    chain.push({ skill: name, args });
  }
  return { chain, remaining: cleanLine(json?.remaining, 400) };
}

/**
 * Plan with one model call. `llm` is async ({system, user}) => string.
 * Returns { chain, remaining, source:"llm" }; chain is [] when nothing fits or
 * the reply was unusable (the caller then just runs the normal agent loop).
 */
export async function planWithLlm(llm, { goal, url, domain, skills, playbooks }) {
  if (!skills.length) return { chain: [], remaining: "", source: "llm" };
  const prompt = buildPlannerPrompt({ goal, url, domain, skills, playbooks });
  let text;
  // planning is a small call — if it takes this long, doing the task the normal way is faster
  try { text = await llm({ system: prompt.system, user: prompt.user, timeoutMs: 45000, kind: "plan" }); }
  catch (e) { return { chain: [], remaining: "", source: "llm", error: String(e?.message || e) }; }
  const plan = parsePlan(text, skills);
  return { ...plan, source: "llm" };
}

/** The [LEARNED SKILLS] block injected into the agent loop's context for a site. */
export function contextBlock(domain, skills) {
  if (!skills.length) return "";
  return [
    `[LEARNED SKILLS — ${domain}] Verified macros recorded from earlier successful tasks on this site. Each one performs several steps instantly and checks every step on screen. PREFER them over doing the same clicks yourself:`,
    skills.slice(0, 30).map(skillLine).join("\n"),
    `Run one: {"tool":"skill","name":"<name>","args":{…}} · several in one go: {"tool":"skill_chain","chain":[{"name":"<name>","args":{…}}, …]}. Give every parameter, in the same format as its example.`,
  ].join("\n");
}
