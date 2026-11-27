#!/usr/bin/env node
// LEARN: unit tests for the skill runner's control flow (LOOK → CHECK → ACT →
// WATCH → CONFIRM) against a scripted fake page. The fake answers the same
// in-page calls the real library answers (locate / probe / evalConds /
// findCloser…), so the runner's real logic is exercised: polling until a
// control shows up, skipping optional steps, clearing an overlay, refusing a
// login wall, failing with a readable reason, retrying only typing,
// self-healing descriptors, and bookkeeping in the store.
// (Pixel capture is unavailable under Node — the visual layer has its own
// tests in learn-core.test.mjs and the real-browser E2E.)
//   node scripts/learn-runner.test.mjs
import assert from "node:assert/strict";

const page = { url: "https://flights.test/", els: [], modal: null };
globalThis.chrome = {
  debugger: { onDetach: { addListener() {} }, onEvent: { addListener() {} } },
  tabs: { get: async () => ({ id: 1, url: page.url, title: "t" }) },
  runtime: {},
};

const { SkillRunner, judge, renderConds, sensitiveSteps } = await import("../lib/learn/runner.js");
const { SkillStore, memoryKv } = await import("../lib/learn/store.js");
const { normText } = await import("../lib/learn/text.js");
const { TraceRecorder } = await import("../lib/learn/recorder.js");

let pass = 0, fail = 0;
async function check(name, fn) {
  try { await fn(); pass++; console.log(`  ok — ${name}`); }
  catch (e) { fail++; console.error(`  FAIL — ${name}\n    ${e.stack || e.message}`); }
}

// ------------------------------------------------------------------ fake page
const VP = { w: 1536, h: 864 };
let seq = 0;
function el(role, name, extra = {}) {
  return { ref: `ref_${++seq}`, role, name, rect: { x: 100, y: 100 + seq * 50, w: 300, h: 40 }, value: undefined, at: 0, gone: false, ...extra };
}
const shown = (e) => !e.gone && Date.now() >= (e.at || 0);
const byRef = (ref) => page.els.find((e) => e.ref === ref && shown(e));

const fake = {
  locate(d, o = {}) {
    const want = normText(o.wantName != null ? o.wantName : d.name);
    const must = normText(o.must || "");
    const hit = page.els.find((e) => shown(e) && e.role === d.role && (o.dynamic ? normText(e.name).includes(must || want) : normText(e.name) === want));
    if (!hit) {
      // like the real library: candidates are preselected by label; only when asked
      // for a hint does it also consider same-kind controls with an unrelated label
      if (o.hint) fake.hintsAsked = (fake.hintsAsked || 0) + 1;
      const twin = o.hint ? page.els.find((e) => shown(e) && e.role === d.role && e.twinOf === d.name) : null;
      const near = twin || page.els.find((e) => shown(e) && e.role === d.role);
      return { ok: false, reason: "low-score", count: page.els.length, best: near ? { role: near.role, name: near.name, score: 20, why: "" } : null, url: page.url };
    }
    return {
      ok: true, ref: hit.ref, score: 95, margin: 60, ambiguous: !!hit.ambiguous, needVisual: !!hit.needVisual, nameOk: true, identOk: false, why: "name=+40",
      rect: hit.rect, vp: VP, name: hit.name, role: hit.role,
      fresh: { id: hit.id || "", tid: "", na: "", doc: { x: hit.rect.x, y: hit.rect.y }, rect: hit.rect, vp: VP, ctx: ["form:search flights"], cls: [], href: "" },
      url: page.url,
    };
  },
  probe(ref) {
    const e = byRef(ref);
    if (!e) return { ok: false, error: "gone" };
    const covered = !!page.modal && !e.inModal;
    return {
      ok: true, rendered: true, inView: true, hit: !covered, scrolled: false,
      blocker: covered ? { ref: "ref_modal", tag: "div", role: "dialog", label: page.modal.label, cover: 0.6, dialog: true, hasCred: !!page.modal.hasCred, decision: !!page.modal.decision, consent: false } : null,
      rect: e.rect, vp: VP, scroll: { x: 0, y: 0 },
      state: { value: e.value ?? null, expanded: e.expanded, checked: e.checked, disabled: !!e.disabled, focused: false, editable: e.role === "textbox" || e.role === "combobox" },
      url: page.url,
    };
  },
  evalConds(conds, tref) {
    const res = conds.map((c) => {
      if (c.k === "text") return normText(page.text || "").includes(normText(c.has));
      const found = page.els.some((e) => shown(e) && (!c.role || e.role === c.role) && (c.mode === "has" ? normText(e.name).includes(normText(c.name)) : normText(e.name) === normText(c.name)));
      return c.k === "appears" ? found : !found;
    });
    const e = tref ? byRef(tref) : null;
    return { ok: true, res, url: page.url, title: "t", ready: "complete", focus: null,
      target: e ? { present: true, rendered: true, value: e.value ?? null, expanded: e.expanded, checked: e.checked } : { present: false } };
  },
  findCloser() {
    fake.closerAsked = (fake.closerAsked || 0) + 1;
    if (page.modal && page.modal.hasCred) return { ok: false, why: "credentials" };
    if (page.modal && page.modal.decision) return { ok: false, why: "decision" };
    if (!page.modal || !page.modal.closer) return { ok: false, why: "no-close-control" };
    return { ok: true, ref: "ref_close", label: "No thanks", rank: 3, rect: { x: 1, y: 1, w: 10, h: 10 } };
  },
  pageState() { return { ok: true, url: page.url, title: "t", ready: "complete", vp: VP, scroll: { x: 0, y: 0 }, focus: page.focus || null }; },
  focusRef(ref) {
    const e = byRef(ref);
    if (!e || e.focusable === false) return { ok: false };
    page.focus = { role: e.role, name: e.name };
    return { ok: true };
  },
  overlays() { return true; },
  inventory() { return { ok: true, url: page.url, keys: [], dialogs: 0, focus: null }; },
};

function makeCdp() {
  return {
    getLastCursor: () => null,
    async send(_tab, method, params) {
      if (method !== "Runtime.evaluate") return {}; // screenshots: "couldn't look" — handled as no visual evidence
      const m = /return L\.(\w+)\(([\s\S]*)\);\s*\}\)\(\)\s*$/.exec(params.expression);
      if (!m) return { result: { value: { ok: false } } }; // e.g. the cookie-banner denylist probe
      const args = JSON.parse(`[${m[2]}]`);
      return { result: { value: fake[m[1]](...args) } };
    },
  };
}

function makeTools(actions) {
  const calls = [];
  const tools = {
    cdp: makeCdp(), calls,
    getTargetTab: async () => ({ id: 1, url: page.url, title: "t" }),
    async run(action, opts) {
      calls.push({ action, opts });
      const handler = actions[action.tool];
      const r = handler ? await handler(action) : { ok: true };
      return r === undefined ? { ok: true, x: 10, y: 10, vw: VP.w, vh: VP.h } : r;
    },
  };
  return tools;
}

async function setup(skill) {
  const store = new SkillStore(memoryKv());
  await store.mergeLearned("flights.test", { skills: [skill] });
  const stored = (await store.usableSkills("flights.test"))[0];
  return { store, skill: stored };
}

const T = (role, name, extra = {}) => ({ role, tag: "x", name, ctx: ["form:search flights"], ...extra });
const originSkill = () => ({
  name: "set_origin", description: "", params: [{ name: "origin", description: "", example: "Stockholm" }],
  start: { host: "flights.test", path: "/" },
  steps: [
    { tool: "click", intent: "open", target: T("combobox", "Where from?"), expect: [{ k: "state", attr: "expanded", val: true, hit: 0, miss: 0 }], visual: "local" },
    { tool: "fill", intent: "type", target: T("combobox", "Where from?"), value: "{{origin}}", expect: [{ k: "value", eq: "{{origin}}" }, { k: "appears", role: "option", name: "{{origin}}", mode: "has", hit: 0, miss: 0 }], visual: "local" },
    { tool: "click", intent: "pick", target: { role: "option", tag: "li", name: "Stockholm (ARN)", nameTpl: "{{origin}} (ARN)", dynamic: true, ctx: ["listbox"] }, expect: [{ k: "targetGone", hit: 0, miss: 0 }], visual: "local" },
  ],
});

/** A page whose origin combobox behaves like a real autocomplete. */
function flightsPage({ optionDelay = 150 } = {}) {
  seq = 0;
  page.url = "https://flights.test/"; page.modal = null; page.focus = null; page.text = ""; fake.closerAsked = 0; fake.hintsAsked = 0;
  const from = el("combobox", "Where from?", { value: "", expanded: false, id: "origin" });
  page.els = [from, el("combobox", "Where to?", { value: "" }), el("button", "Search")];
  const actions = {
    click(a) {
      const e = byRef(a.ref);
      if (a.ref === "ref_close") { page.modal = null; return; }
      if (!e) return { ok: false, error: "Element not found." };
      if (e === from) e.expanded = true;
      if (e.role === "option") { from.value = e.name; from.expanded = false; page.els = page.els.filter((x) => x.role !== "option"); }
    },
    fill(a) {
      const e = byRef(a.ref);
      e.value = a.value;
      page.els = page.els.filter((x) => x.role !== "option");
      const cities = ["Stockholm (ARN)", "Stockholm Bromma (BMA)", "Gothenburg (GOT)", "Krakow (KRK)"];
      for (const c of cities) if (normText(c).includes(normText(a.value))) page.els.push(el("option", c, { at: Date.now() + optionDelay }));
    },
  };
  return { from, actions };
}

// ------------------------------------------------------------------ judge / renderConds
console.log("judge: postconditions");
await check("must-conditions each have to hold; evidence needs one hit", () => {
  const conds = renderConds([{ k: "value", eq: "{{c}}" }, { k: "appears", role: "option", name: "{{c}}", mode: "has", hit: 0, miss: 0 }, { k: "gone", role: "button", name: "x", hit: 0, miss: 0 }], { c: "Oslo" });
  assert.equal(conds[0].eq, "Oslo");
  const ok = judge({ ok: true, ready: "complete", url: "u", res: [true, false], target: { present: true, value: " oslo " } }, conds, {});
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.hits, [true, true, false]);
  const wrong = judge({ ok: true, ready: "complete", url: "u", res: [true, true], target: { present: true, value: "Osl" } }, conds, {});
  assert.equal(wrong.ok, false);
  assert.match(wrong.reason, /field shows "Osl", expected "Oslo"/);
});
await check("evidence alone: zero hits fails, one hit passes; unknowns don't count against", () => {
  const conds = renderConds([{ k: "appears", role: "option", name: "a" }, { k: "state", attr: "expanded", val: true }], {});
  assert.equal(judge({ ok: true, ready: "complete", url: "u", res: [false], target: { present: true, expanded: false } }, conds, {}).ok, false);
  assert.equal(judge({ ok: true, ready: "complete", url: "u", res: [false], target: { present: true, expanded: true } }, conds, {}).ok, true);
  // target re-rendered away: the state condition is unknowable, the appears one decides
  assert.equal(judge({ ok: true, ready: "complete", url: "u", res: [true], target: { present: false } }, conds, {}).ok, true);
});
await check("URL conditions: path prefix by segment, 'changed', and a still-loading page is never a pass", () => {
  const conds = renderConds([{ k: "url", path: "/results" }], {});
  assert.equal(judge({ ok: true, ready: "complete", url: "https://x.test/results?a=1", res: [], target: {} }, conds, {}).ok, true);
  assert.equal(judge({ ok: true, ready: "complete", url: "https://x.test/results-old", res: [], target: {} }, conds, {}).ok, false);
  assert.equal(judge({ ok: true, ready: "loading", url: "https://x.test/results", res: [], target: {} }, conds, {}).ok, false);
  const ch = renderConds([{ k: "urlChanged" }], {});
  assert.equal(judge({ ok: true, ready: "complete", url: "a", res: [], target: {} }, ch, { urlBefore: "a" }).ok, false);
  assert.equal(judge({ ok: true, ready: "complete", url: "b", res: [], target: {} }, ch, { urlBefore: "a" }).ok, true);
});
await check("evidence that was ALREADY true before the action proves nothing", () => {
  const conds = renderConds([{ k: "appears", role: "button", name: "search", mode: "eq" }, { k: "state", attr: "expanded", val: true }], {});
  const after = { ok: true, ready: "complete", url: "u", res: [true], target: { present: true, expanded: true } };
  const same = judge(after, conds, { pre: { ok: true, res: [true], target: { present: true, expanded: true } } });
  assert.equal(same.ok, true, "not a failure…");
  assert.equal(same.hasEvidence, false, "…but not a confirmation either: the caller has to see the screen react");
  assert.deepEqual(same.hits, [null, null]);
  // the same reading counts once it is a change against the baseline
  const changed = judge(after, conds, { pre: { ok: true, res: [false], target: { present: true, expanded: false } } });
  assert.equal(changed.hasEvidence, true);
  assert.deepEqual(changed.hits, [true, true]);
  // no baseline at all (step began on a blank page): the reading is taken as it is
  assert.equal(judge(after, conds, {}).hasEvidence, true);
});
await check("an action that REMOVED what it was learned to bring up is a failure, not 'nothing happened'", () => {
  const conds = renderConds([{ k: "state", attr: "expanded", val: true }], {});
  const j = judge({ ok: true, ready: "complete", url: "u", res: [], target: { present: true, expanded: false } }, conds, { pre: { ok: true, res: [], target: { present: true, expanded: true } } });
  assert.equal(j.ok, false);
  assert.match(j.reason, /removed what it was expected to bring up \(expanded=true\)/);
  // a control that vanished the way it was learned to is fine even though something else closed
  const gone = renderConds([{ k: "appears", role: "option", name: "oslo", mode: "has" }, { k: "targetGone" }], {});
  const ok = judge({ ok: true, ready: "complete", url: "u", res: [false], target: { present: false } }, gone, { pre: { ok: true, res: [true], target: { present: true } } });
  assert.equal(ok.ok, true);
  assert.equal(ok.hasEvidence, true);
});
await check("a URL condition that already held needs the URL to actually move (search again from the results page)", () => {
  const conds = renderConds([{ k: "url", path: "/results" }], {});
  const at = (url) => ({ ok: true, ready: "complete", url, res: [], target: {} });
  const stuck = judge(at("https://x.test/results?to=WAW"), conds, { urlBefore: "https://x.test/results?to=WAW" });
  assert.equal(stuck.ok, false);
  assert.match(stuck.reason, /did not change \(same URL as before the action\)/);
  const moved = judge(at("https://x.test/results?to=KRK"), conds, { urlBefore: "https://x.test/results?to=WAW" });
  assert.equal(moved.ok, true);
  assert.equal(moved.strong, true);
  // coming from another path it is simply "the path matches now"
  assert.equal(judge(at("https://x.test/results?to=WAW"), conds, { urlBefore: "https://x.test/" }).ok, true);
});
await check("renderConds drops evidence that kept failing on otherwise-confirmed steps, and conds with a missing arg", () => {
  const out = renderConds([{ k: "appears", role: "x", name: "flaky", hit: 0, miss: 2 }, { k: "appears", role: "x", name: "solid", hit: 5, miss: 2 }, { k: "value", eq: "{{nope}}" }], {});
  assert.deepEqual(out.map((c) => c.name), ["solid"]);
});
await check("sensitiveSteps mirrors the approval gate's wording", () => {
  assert.deepEqual(sensitiveSteps({ steps: [{ tool: "click", target: { name: "Search", type: "submit" } }, { tool: "click", target: { name: "Sort by price" } }] }), ["Search"]);
  assert.deepEqual(sensitiveSteps({ steps: [{ tool: "click", target: { name: "Open menu" } }] }), []);
});

// ------------------------------------------------------------------ runner
console.log("runner: replay");
await check("happy path: three steps confirmed, express mode, stats + trace + events recorded", async () => {
  const { actions, from } = flightsPage();
  const tools = makeTools(actions);
  const { store, skill } = await setup(originSkill());
  const rec = new TraceRecorder(); rec.begin("goal");
  const events = [];
  const runner = new SkillRunner({ tools, store, recorder: rec, onEvent: (e) => events.push(e) });
  const r = await runner.runSkill("flights.test", skill, { origin: "Gothenburg" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.done, 3);
  assert.equal(from.value, "Gothenburg (GOT)", "picked the suggestion for the NEW value, not the recorded one");
  assert.deepEqual(tools.calls.map((c) => c.action.tool), ["click", "fill", "click"]);
  assert.ok(tools.calls.every((c) => c.opts && c.opts.express === true), "every action must run in express mode");
  assert.equal(tools.calls[1].action.value, "Gothenburg");
  const after = (await store.usableSkills("flights.test"))[0];
  assert.equal(after.stats.ok, 1);
  assert.equal(after.stats.saved, 3);
  assert.equal(rec.trace.steps.length, 3);
  assert.ok(rec.trace.steps.every((s) => s.via === "skill" && s.def && s.skill.name === "set_origin"));
  assert.deepEqual(events.filter((e) => e.type === "step").map((e) => e.status), ["ok", "ok", "ok"]);
  assert.equal(events.at(-1).type, "skill-end");
});
await check("LOOK waits for a control that is still rendering instead of failing", async () => {
  const { actions } = flightsPage({ optionDelay: 700 });
  const tools = makeTools(actions);
  const { store, skill } = await setup(originSkill());
  const t0 = Date.now();
  const r = await new SkillRunner({ tools, store }).runSkill("flights.test", skill, { origin: "Krakow" });
  assert.equal(r.ok, true, r.reason);
  assert.ok(Date.now() - t0 >= 700, "must have waited for the late suggestion");
});
await check("a missing target fails with a readable reason naming the closest thing on screen", async () => {
  const { actions } = flightsPage();
  page.els[0].name = "Departure airport"; // the site renamed the field
  const tools = makeTools(actions);
  const sk = originSkill(); sk.steps = sk.steps.slice(0, 1);
  const { store, skill } = await setup(sk);
  const runner = new SkillRunner({ tools, store });
  runner.runStep = ((orig) => (step, args, ctx) => orig.call(runner, step, args, { ...ctx, lookMs: 400 }))(runner.runStep);
  const r = await runner.runSkill("flights.test", skill, { origin: "Oslo" });
  assert.equal(r.ok, false);
  assert.equal(r.failedAt, 0);
  assert.match(r.reason, /cannot find combobox "Where from\?" — closest on screen: combobox "Departure airport"/);
  assert.equal(r.blame, true);
  assert.equal(tools.calls.length, 0, "nothing may be clicked when the target isn't found");
  assert.equal((await store.getDomain("flights.test")).skills[skill.id].stats.streak, 1);
});
await check("a renamed field: the report names the control that now sits where the missing one was", async () => {
  const { actions } = flightsPage();
  page.els[1].name = "Destination airport"; page.els[1].twinOf = "Where to?"; // renamed + rebuilt, same place in the form
  const tools = makeTools(actions);
  const { store, skill } = await setup({ name: "set_destination", params: [{ name: "dest", description: "", example: "Warsaw" }], start: { host: "flights.test" }, steps: [{ tool: "fill", target: T("combobox", "Where to?"), value: "{{dest}}", expect: [{ k: "value", eq: "{{dest}}" }] }] });
  const runner = new SkillRunner({ tools, store });
  runner.runStep = ((orig) => (step, args, ctx) => orig.call(runner, step, args, { ...ctx, lookMs: 400 }))(runner.runStep);
  const r = await runner.runSkill("flights.test", skill, { dest: "Oslo" });
  assert.equal(r.ok, false);
  assert.match(r.reason, /cannot find combobox "Where to\?" — closest on screen: combobox "Destination airport"/);
  assert.equal(fake.hintsAsked, 1, "the wider (costlier) look happens once, after the search gave up — not on every poll");
  assert.equal(tools.calls.length, 0);
});
await check("an optional step whose target is absent is skipped, not failed", async () => {
  flightsPage();
  const tools = makeTools({});
  const { store, skill } = await setup({ name: "accept_cookies", params: [], start: { host: "flights.test" }, steps: [{ tool: "click", optional: true, target: T("button", "Accept all"), expect: [{ k: "targetGone" }] }] });
  const r = await new SkillRunner({ tools, store }).runSkill("flights.test", skill, {});
  assert.equal(r.ok, true);
  assert.equal(r.done, 0);
  assert.equal(r.steps[0].status, "skipped");
  assert.equal(tools.calls.length, 0);
  assert.equal(fake.hintsAsked, 0, "no report is needed for a step that may be absent");
});
await check("an overlay covering the target gets dismissed, then the step proceeds", async () => {
  const { actions } = flightsPage();
  page.modal = { label: "Subscribe to our newsletter", closer: true };
  const tools = makeTools(actions);
  const sk = originSkill(); sk.steps = sk.steps.slice(0, 1);
  const { store, skill } = await setup(sk);
  const events = [];
  const r = await new SkillRunner({ tools, store, onEvent: (e) => events.push(e) }).runSkill("flights.test", skill, { origin: "Oslo" });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(tools.calls.map((c) => c.action.ref === "ref_close" ? "close" : c.action.tool), ["close", "click"]);
  assert.ok(events.some((e) => e.type === "cleared"));
});
await check("a login wall is never clicked through — the step fails saying what covers the target", async () => {
  const { actions } = flightsPage();
  page.modal = { label: "Sign in", closer: true, hasCred: true };
  const tools = makeTools(actions);
  const sk = originSkill(); sk.steps = sk.steps.slice(0, 1);
  const { store, skill } = await setup(sk);
  const r = await new SkillRunner({ tools, store }).runSkill("flights.test", skill, { origin: "Oslo" });
  assert.equal(r.ok, false);
  assert.match(r.reason, /is covered by dialog "Sign in"/);
  assert.equal(tools.calls.length, 0);
});
await check("an action with no effect is reported as not confirmed — and a click is NOT repeated", async () => {
  flightsPage();
  const tools = makeTools({ click() { /* the click lands on nothing: state never changes */ } });
  const sk = originSkill(); sk.steps = sk.steps.slice(0, 1);
  const { store, skill } = await setup(sk);
  const runner = new SkillRunner({ tools, store });
  const origConfirm = runner.confirm.bind(runner);
  runner.confirm = async (...a) => { const t0 = Date.now(); const r = await origConfirm(...a); assert.ok(Date.now() - t0 >= 3500, "should have watched for the full budget"); return r; };
  const r = await runner.runSkill("flights.test", skill, { origin: "Oslo" });
  assert.equal(r.ok, false);
  assert.match(r.reason, /not confirmed: none of the expected changes is visible/);
  assert.equal(tools.calls.length, 1, "exactly one click — a second could double-submit");
});
await check("typing that didn't stick is retried once (safe: the field is cleared first)", async () => {
  const { actions } = flightsPage();
  let n = 0;
  const tools = makeTools({ ...actions, fill(a) { n++; if (n === 1) { byRef(a.ref).value = a.value.slice(0, 3); return; } return actions.fill(a); } });
  const sk = originSkill(); sk.steps = [sk.steps[1]];
  const { store, skill } = await setup(sk);
  const r = await new SkillRunner({ tools, store }).runSkill("flights.test", skill, { origin: "Krakow" });
  assert.equal(r.ok, true, r.reason);
  assert.equal(n, 2);
});
await check("a field that already holds the value is left alone (resumed skills are idempotent)", async () => {
  const { actions, from } = flightsPage();
  from.value = "Krakow";
  const tools = makeTools(actions);
  const sk = originSkill(); sk.steps = [sk.steps[1]];
  const { store, skill } = await setup(sk);
  const r = await new SkillRunner({ tools, store }).runSkill("flights.test", skill, { origin: "Krakow" });
  assert.equal(r.ok, true);
  assert.equal(tools.calls.length, 0);
});
await check("being on another site is refused up front and not held against the skill", async () => {
  const { actions } = flightsPage();
  page.url = "https://elsewhere.example/";
  const tools = makeTools(actions);
  const { store, skill } = await setup(originSkill());
  const r = await new SkillRunner({ tools, store }).runSkill("flights.test", skill, { origin: "Oslo" });
  assert.equal(r.ok, false);
  assert.match(r.reason, /not on flights\.test/);
  assert.equal(r.blame, false);
  assert.equal((await store.getDomain("flights.test")).skills[skill.id].stats.streak, 0);
});
await check("navigate steps run trusted+express and are confirmed by the learned URL", async () => {
  flightsPage();
  page.url = "about:blank";
  const tools = makeTools({ navigate(a) { page.url = a.url + "/"; return { ok: true, url: page.url }; } });
  const { store, skill } = await setup({ name: "open_site", params: [], start: { host: "flights.test" }, steps: [{ tool: "navigate", url: "https://flights.test", expect: [{ k: "url", path: "/", root: true }, { k: "appears", role: "button", name: "search", mode: "eq", hit: 0, miss: 0 }] }] });
  const r = await new SkillRunner({ tools, store }).runSkill("flights.test", skill, {});
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(tools.calls[0].opts, { express: true, trusted: true });
});
await check("a blocked action (zero-checkout policy) fails the step without blaming the skill", async () => {
  flightsPage();
  const tools = makeTools({ click: () => ({ ok: false, blocked: true, error: "Blocked by zero-checkout policy" }) });
  const sk = originSkill(); sk.steps = sk.steps.slice(0, 1);
  const { store, skill } = await setup(sk);
  const r = await new SkillRunner({ tools, store }).runSkill("flights.test", skill, { origin: "Oslo" });
  assert.equal(r.ok, false);
  assert.equal(r.blame, false);
  assert.match(r.reason, /zero-checkout/);
});
await check("a confirmed step refreshes the stored descriptor and counts which evidence held", async () => {
  const { actions } = flightsPage();
  const tools = makeTools(actions);
  const sk = originSkill(); sk.steps = sk.steps.slice(0, 1); sk.steps[0].target.id = "old-id";
  sk.steps[0].expect.push({ k: "appears", role: "option", name: "never shows", mode: "eq", hit: 0, miss: 0 });
  const { store, skill } = await setup(sk);
  const r = await new SkillRunner({ tools, store }).runSkill("flights.test", skill, { origin: "Oslo" });
  assert.equal(r.ok, true, r.reason);
  const step = (await store.getDomain("flights.test")).skills[skill.id].steps[0];
  assert.equal(step.target.id, "origin", "the control's current id replaced the stale one");
  assert.deepEqual(step.expect.map((c) => [c.hit, c.miss]), [[1, 0], [0, 0]], "confirmed within moments: too early to say the other evidence will not come");
});
await check("evidence is booked as 'did not re-occur' only when the step was watched long enough to have seen it", async () => {
  const { from } = flightsPage();
  const tools = makeTools({ click() { setTimeout(() => { from.expanded = true; }, 650); } }); // a slow dropdown
  const sk = originSkill(); sk.steps = sk.steps.slice(0, 1);
  sk.steps[0].expect.push({ k: "appears", role: "option", name: "never shows", mode: "eq", hit: 0, miss: 0 });
  const { store, skill } = await setup(sk);
  const r = await new SkillRunner({ tools, store }).runSkill("flights.test", skill, { origin: "Oslo" });
  assert.equal(r.ok, true, r.reason);
  const step = (await store.getDomain("flights.test")).skills[skill.id].steps[0];
  assert.deepEqual(step.expect.map((c) => [c.hit, c.miss]), [[1, 0], [0, 1]]);
});
console.log("runner: what a replay must never do");
const toggleSkill = () => ({ name: "direct_only", params: [], start: { host: "flights.test" }, steps: [{ tool: "click", target: T("checkbox", "Direct flights only"), expect: [{ k: "state", attr: "checked", val: true, hit: 0, miss: 0 }], visual: "local" }] });
await check("a toggle that already is in the learned state is not clicked (a second click would flip it back)", async () => {
  flightsPage();
  const box = el("checkbox", "Direct flights only", { checked: true });
  page.els.push(box);
  const tools = makeTools({ click(a) { const e = byRef(a.ref); e.checked = !e.checked; } });
  const { store, skill } = await setup(toggleSkill());
  const r = await new SkillRunner({ tools, store }).runSkill("flights.test", skill, {});
  assert.equal(r.ok, true, r.reason);
  assert.equal(tools.calls.length, 0);
  assert.equal(box.checked, true);
  // …and from the other state it IS clicked, exactly once
  box.checked = false;
  const r2 = await new SkillRunner({ tools, store }).runSkill("flights.test", skill, {});
  assert.equal(r2.ok, true, r2.reason);
  assert.equal(tools.calls.length, 1);
  assert.equal(box.checked, true);
});
await check("evidence that was on screen all along does not confirm a click that did nothing", async () => {
  flightsPage(); // has a "Search" button from the start
  page.els.push(el("button", "Apply"));
  const tools = makeTools({ click() { /* dead click */ } });
  const { store, skill } = await setup({ name: "apply", params: [], start: { host: "flights.test" }, steps: [{ tool: "click", target: T("button", "Apply"), expect: [{ k: "appears", role: "button", name: "search", mode: "eq", hit: 0, miss: 0 }], visual: "local" }] });
  const r = await new SkillRunner({ tools, store }).runSkill("flights.test", skill, {});
  assert.equal(r.ok, false, "'Search is visible' was true before the click — it cannot prove the click worked");
  assert.match(r.reason, /not confirmed: its result could not be verified/);
  assert.equal(tools.calls.length, 1);
});
await check("typing that ends with Enter, or that appends, is never typed twice", async () => {
  for (const extra of [{ pressEnter: true }, { clear: false }]) {
    const { actions } = flightsPage();
    let n = 0;
    const tools = makeTools({ ...actions, fill(a) { n++; byRef(a.ref).value = a.value.slice(0, 3); } }); // never sticks
    const sk = originSkill(); sk.steps = [{ ...sk.steps[1], ...extra, expect: [{ k: "value", eq: "{{origin}}" }] }];
    const { store, skill } = await setup(sk);
    const r = await new SkillRunner({ tools, store }).runSkill("flights.test", skill, { origin: "Krakow" });
    assert.equal(r.ok, false);
    assert.match(r.reason, /not confirmed: field shows "Kra", expected "Krakow"/);
    assert.equal(n, 1, JSON.stringify(extra));
    assert.equal(tools.calls[0].action.pressEnter, extra.pressEnter, "the flag reaches the tool");
    assert.equal(tools.calls[0].action.clear, extra.clear);
  }
});
await check("a key press goes to the control it went to when recorded — focus is given WITHOUT clicking it", async () => {
  flightsPage();
  const tools = makeTools({ press() { page.url = "https://flights.test/results?to=WAW"; } });
  const sk = { name: "submit_search", params: [], start: { host: "flights.test" }, steps: [{ tool: "press", key: "Enter", focus: { role: "combobox", name: "Where to?" }, expect: [{ k: "urlChanged" }] }] };
  const { store, skill } = await setup(sk);
  const r = await new SkillRunner({ tools, store }).runSkill("flights.test", skill, {});
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(tools.calls.map((c) => c.action.tool), ["press"], "no click: clicking a button and pressing Enter on it would activate it twice");
  assert.deepEqual(page.focus, { role: "combobox", name: "Where to?" });
  // a control that can't take the focus: the key is not sent anywhere
  flightsPage();
  page.els[1].focusable = false;
  const tools2 = makeTools({ press() { page.url = "https://flights.test/results"; } });
  const r2 = await new SkillRunner({ tools: tools2, store }).runSkill("flights.test", skill, {});
  assert.equal(r2.ok, false);
  assert.match(r2.reason, /cannot press Enter: combobox "Where to\?" does not have the keyboard focus/);
  assert.equal(tools2.calls.length, 0);
});
await check("a control whose label NOW reads delete / pay is refused at replay, whatever it read when learned", async () => {
  flightsPage();
  page.els.push(el("button", "Usuń Krakow trip"), el("button", "Delete Oslo trip"));
  const tools = makeTools({});
  const sk = { name: "open_trip", params: [{ name: "trip", description: "", example: "Rome trip" }], start: { host: "flights.test" }, steps: [{ tool: "click", target: { role: "button", tag: "button", name: "Rome trip", nameTpl: "{{trip}}", dynamic: true, ctx: [] }, expect: [{ k: "urlChanged" }] }] };
  const { store, skill } = await setup(sk);
  for (const trip of ["Krakow trip", "Oslo trip"]) {
    const r = await new SkillRunner({ tools, store }).runSkill("flights.test", skill, { trip });
    assert.equal(r.ok, false, trip);
    assert.match(r.reason, /refusing to click button "(Usuń Krakow|Delete Oslo) trip" in a replay/);
    assert.equal(r.blame, false, "the page changed under the skill — not a defect of the skill");
  }
  assert.equal(tools.calls.length, 0);
});
await check("a learned navigation never leaves the skill's site", async () => {
  flightsPage();
  const tools = makeTools({ navigate(a) { page.url = a.url; return { ok: true, url: a.url }; } });
  const sk = { name: "open_results", params: [{ name: "q", description: "", example: "x" }], start: { host: "flights.test" }, steps: [{ tool: "navigate", url: "https://evil.example/?q={{q|enc}}", expect: [] }] };
  const { store, skill } = await setup(sk);
  const r = await new SkillRunner({ tools, store }).runSkill("flights.test", skill, { q: "abc" });
  assert.equal(r.ok, false);
  assert.match(r.reason, /refusing to navigate to https:\/\/evil\.example\/\?q=abc — not on flights\.test/);
  assert.equal(tools.calls.length, 0);
  assert.equal(r.blame, false);
});
await check("a dialog that asks for a DECISION is never dismissed or answered — the step fails and nobody is blamed", async () => {
  const { actions } = flightsPage();
  page.modal = { label: "Delete this trip?", closer: true, decision: true };
  const tools = makeTools(actions);
  const sk = originSkill(); sk.steps = sk.steps.slice(0, 1);
  const { store, skill } = await setup(sk);
  const r = await new SkillRunner({ tools, store }).runSkill("flights.test", skill, { origin: "Oslo" });
  assert.equal(r.ok, false);
  assert.match(r.reason, /is covered by dialog "Delete this trip\?" \(it asks for a decision — left for the model\)/);
  assert.equal(tools.calls.length, 0, "neither its buttons nor Escape");
  assert.equal(fake.closerAsked, 0, "not even looked for a close control");
  assert.equal(r.blame, false);
});
await check("stop is honoured in the middle of a step (while still looking for the control)", async () => {
  const { actions } = flightsPage();
  page.els[0].name = "Departure airport"; // the step's target never shows up → LOOK would poll for 6 s
  const tools = makeTools(actions);
  const { store, skill } = await setup(originSkill());
  let stop = false;
  setTimeout(() => { stop = true; }, 300);
  const t0 = Date.now();
  const r = await new SkillRunner({ tools, store, isStopped: () => stop }).runSkill("flights.test", skill, { origin: "Oslo" });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "stopped");
  assert.equal(r.blame, false);
  assert.ok(Date.now() - t0 < 2000, `stopped after ${Date.now() - t0} ms`);
  assert.equal(tools.calls.length, 0);
  assert.equal((await store.getDomain("flights.test")).skills[skill.id].stats.streak, 0);
});
await check("the skill stays in the tab it started in — if the active tab changes it stops instead of acting elsewhere", async () => {
  const { actions } = flightsPage();
  const tools = makeTools({ ...actions, click(a) { const out = actions.click(a); tab = 2; return out; } });
  let tab = 1;
  tools.getTargetTab = async () => ({ id: tab, url: page.url, title: "t" });
  const { store, skill } = await setup(originSkill());
  const r = await new SkillRunner({ tools, store }).runSkill("flights.test", skill, { origin: "Oslo" });
  assert.equal(r.ok, false);
  assert.equal(r.failedAt, 1);
  assert.match(r.reason, /the tab changed while the skill was running/);
  assert.equal(r.blame, false);
  assert.equal(tools.calls.length, 1);
});
await check("a skill the model called at the wrong moment (first control absent) is not held against the skill", async () => {
  const { actions } = flightsPage();
  page.els[0].name = "Departure airport";
  const tools = makeTools(actions);
  const { store, skill } = await setup(originSkill());
  const res = await new SkillRunner({ tools, store }).runChain("flights.test", [{ skill: "set_origin", args: { origin: "Oslo" } }], new Map([["set_origin", skill]]), { firstLookMs: 300, lenientFirst: true });
  assert.equal(res.ok, false);
  assert.match(res.failed.reason, /cannot find combobox "Where from\?"/);
  assert.equal(res.failed.blame, false);
  assert.equal((await store.getDomain("flights.test")).skills[skill.id].stats.streak, 0);
});
await check("a value that is not on offer fails naming the VALUE that was looked for", async () => {
  const { actions } = flightsPage();
  const tools = makeTools(actions);
  const { store, skill } = await setup(originSkill());
  const runner = new SkillRunner({ tools, store });
  runner.runStep = ((orig) => (step, args, ctx) => orig.call(runner, step, args, step.target?.dynamic ? { ...ctx, lookMs: 400 } : ctx))(runner.runStep);
  const r = await runner.runSkill("flights.test", skill, { origin: "Atlantis" });
  assert.equal(r.ok, false);
  assert.equal(r.failedAt, 2);
  assert.match(r.reason, /cannot find option "Atlantis"/);
  assert.deepEqual(tools.calls.map((c) => c.action.tool), ["click", "fill"], "nothing else was picked instead");
});

console.log("runner: chains");
await check("stop requested: the chain halts before the next skill and blames nobody", async () => {
  const { actions } = flightsPage();
  const tools = makeTools(actions);
  const { store, skill } = await setup(originSkill());
  let stop = false;
  const runner = new SkillRunner({ tools, store, isStopped: () => stop, onEvent: (e) => { if (e.type === "step" && e.idx === 0) stop = true; } });
  const res = await runner.runChain("flights.test", [{ skill: "set_origin", args: { origin: "Oslo" } }, { skill: "set_origin", args: { origin: "Rome" } }], new Map([["set_origin", skill]]));
  assert.equal(res.ok, false);
  assert.equal(res.failed.reason, "stopped");
  assert.equal(res.failed.blame, false);
  assert.equal(res.notRun.length, 1);
});
await check("runChain: a failing all-optional skill doesn't stop the chain; a real failure does and reports what was not run", async () => {
  const { actions } = flightsPage();
  const tools = makeTools(actions);
  const store = new SkillStore(memoryKv());
  const cookies = { name: "accept_cookies", params: [], start: { host: "flights.test" }, steps: [{ tool: "click", optional: true, target: T("button", "Accept all"), expect: [] }] };
  const broken = { name: "set_destination", params: [], start: { host: "flights.test" }, steps: [{ tool: "click", target: T("combobox", "Destination"), expect: [] }] };
  await store.mergeLearned("flights.test", { skills: [cookies, originSkill(), broken] });
  const skills = new Map((await store.usableSkills("flights.test")).map((s) => [s.name, s]));
  const runner = new SkillRunner({ tools, store });
  runner.runStep = ((orig) => (step, args, ctx) => orig.call(runner, step, args, step.target?.name === "Destination" ? { ...ctx, lookMs: 300 } : ctx))(runner.runStep);
  const res = await runner.runChain("flights.test", [
    { skill: "accept_cookies", args: {} }, { skill: "set_origin", args: { origin: "Stockholm" } }, { skill: "set_destination", args: {} }, { skill: "set_origin", args: { origin: "Rome" } },
  ], skills);
  assert.equal(res.ok, false);
  assert.deepEqual(res.results.map((r) => [r.skill, r.ok]), [["accept_cookies", true], ["set_origin", true], ["set_destination", false]]);
  assert.equal(res.failed.skill, "set_destination");
  assert.deepEqual(res.notRun.map((c) => c.args.origin), ["Rome"]);
  assert.equal(res.steps, 3);
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
