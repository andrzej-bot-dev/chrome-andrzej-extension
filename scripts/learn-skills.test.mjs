#!/usr/bin/env node
// LEARN: unit tests for the learning pass (trace -> skills), the skill store
// (trust rules, merging, exact-repeat memory) and the planner (goal -> chain).
// The model is a canned reply; the trace is a hand-written recording of a
// flight search. No Chrome needed.
//   node scripts/learn-skills.test.mjs
import assert from "node:assert/strict";

const L = await import("../lib/learn/learner.js");
const S = await import("../lib/learn/store.js");
const PL = await import("../lib/learn/planner.js");
const T = await import("../lib/learn/text.js");

let pass = 0, fail = 0;
async function check(name, fn) {
  try { await fn(); pass++; console.log(`  ok — ${name}`); }
  catch (e) { fail++; console.error(`  FAIL — ${name}\n    ${e.stack || e.message}`); }
}

// ------------------------------------------------------------------ a recorded session
const SITE = "https://flights.test";
const tgt = (role, name, extra = {}) => ({
  role, tag: role === "button" ? "button" : role === "option" ? "li" : "input", type: "", name, ctx: ["form:search flights", "main"],
  rect: { x: 100, y: 200, w: 300, h: 40 }, doc: { x: 100, y: 200 }, vp: { w: 1536, h: 864 }, ord: { i: 0, n: 1 }, ...extra,
});
function makeTrace() {
  const steps = [
    { tool: "navigate", args: { url: "flights.test" }, url0: "about:blank", url1: `${SITE}/`,
      post: { urlChanged: true, visual: { cls: "major" }, appeared: [{ role: "combobox", name: "where from?" }, { role: "button", name: "search" }], gone: [] } },
    { tool: "click", args: {}, target: tgt("button", "Accept all", { ctx: ["dialog:cookies"] }), sig: { sig: "QUJD", w: 90, h: 30, thumb: "x" },
      post: { visual: { cls: "local" }, state1: { present: false }, gone: [{ role: "button", name: "accept all" }, { role: "button", name: "reject" }], appeared: [] } },
    { tool: "click", args: {}, target: tgt("combobox", "Where from?", { id: "origin", css: "#origin" }), sig: { sig: "QUJD", w: 300, h: 40 },
      state0: { expanded: false }, post: { visual: { cls: "local" }, state1: { present: true, rendered: true, expanded: true }, appeared: [], gone: [] } },
    { tool: "fill", args: { value: "Stockholm" }, target: tgt("combobox", "Where from?", { id: "origin", css: "#origin" }), sig: { sig: "QUJD", w: 300, h: 40 },
      post: { visual: { cls: "local" }, state1: { present: true, rendered: true, value: "Stockholm" }, appeared: [{ role: "option", name: "stockholm (arn)" }, { role: "option", name: "stockholm bromma (bma)" }], gone: [] } },
    { tool: "click", args: {}, target: tgt("option", "Stockholm (ARN)", { ctx: ["listbox", "form:search flights"], id: "opt-arn" }), sig: { sig: "QUJD", w: 300, h: 30 },
      post: { visual: { cls: "local" }, state1: { present: false }, gone: [{ role: "option", name: "stockholm (arn)" }], appeared: [] } },
    { tool: "fill", args: { value: "Warsaw" }, target: tgt("combobox", "Where to?", { id: "dest" }),
      post: { visual: { cls: "local" }, state1: { present: true, rendered: true, value: "Warsaw" }, appeared: [{ role: "option", name: "warsaw (waw)" }], gone: [] } },
    { tool: "click", args: {}, target: tgt("option", "Warsaw (WAW)", { ctx: ["listbox", "form:search flights"] }),
      post: { visual: { cls: "local" }, state1: { present: false }, gone: [{ role: "option", name: "warsaw (waw)" }], appeared: [] } },
    { tool: "fill", args: { value: "2026-12-12" }, target: tgt("textbox", "Departure", { ph: "YYYY-MM-DD" }),
      post: { visual: { cls: "local" }, state1: { present: true, rendered: true, value: "2026-12-12" }, appeared: [], gone: [] } },
    { tool: "click", args: {}, target: tgt("button", "Search"), ok: false, error: "Element ref_9 not found." },
    { tool: "click", args: {}, target: tgt("button", "Search", { type: "submit" }), sig: { sig: "QUJD", w: 120, h: 40 },
      url1: `${SITE}/results?from=ARN&to=WAW&date=2026-12-12`,
      post: { urlChanged: true, visual: { cls: "major" }, state1: { present: false }, appeared: [{ role: "button", name: "sort by price" }], gone: [{ role: "button", name: "search" }] } },
    { tool: "scroll", args: { to: "bottom" }, url0: `${SITE}/results?from=ARN&to=WAW&date=2026-12-12`, post: { visual: { cls: "local" } } },
    { tool: "click", args: {}, target: tgt("button", "Pay now"), url0: `${SITE}/results`, post: { visual: { cls: "major" } } },
    { tool: "fill", args: { value: "[redacted]" }, sensitive: true, target: tgt("textbox", "Password", { type: "password", sensitive: true }), url0: `${SITE}/login`, post: {} },
    { tool: "drag", args: {}, url0: `${SITE}/`, post: {} },
  ];
  steps.forEach((s, i) => { s.i = i; if (s.ok === undefined) s.ok = true; s.via = "llm"; s.url0 = s.url0 || `${SITE}/`; s.url1 = s.url1 || s.url0; });
  return {
    id: "tr_test", goal: "Go to flights.test and find flights from Stockholm to Warsaw on 2026-12-12, report the cheapest", startedAt: 1, endedAt: 2,
    endReason: "done", summary: "Cheapest is 899 SEK", steps, reads: [{ after: 9, tool: "get_text" }], llmCalls: 21,
  };
}

const GOOD_REPLY = {
  skills: [
    { name: "Open Flight Search", description: "Open the flight search page", params: [], steps: [{ i: 0 }] },
    { name: "accept_cookies", description: "Dismiss the cookie banner", params: [], steps: [{ i: 1, optional: true }] },
    { name: "set_origin", description: "Set the departure city", params: [{ name: "origin", description: "departure city", example: "Stockholm" }],
      steps: [{ i: 2 }, { i: 3, value: "{{origin}}" }, { i: 4, target: "{{origin}}" }] },
    // no "target" on step 6 and a WRONG value template on step 5 — the compiler must fix both from the recording
    { name: "set_destination", description: "Set the arrival city", params: [{ name: "destination", description: "arrival city", example: "Warsaw" }],
      steps: [{ i: 5, value: "{{origin}}" }, { i: 6 }] },
    { name: "set_date", description: "Set the departure date", params: [{ name: "date", description: "YYYY-MM-DD", example: "2026-12-12" }], steps: [{ i: 7, value: "{{date}}" }] },
    { name: "run_search", description: "Run the search", params: [], steps: [{ i: 9 }] },
  ],
  playbook: {
    name: "search_flights", description: "Search flights",
    params: [{ name: "from", description: "origin", example: "Stockholm" }, { name: "to", description: "destination", example: "Warsaw" }, { name: "date", description: "date", example: "2026-12-12" }],
    chain: [{ skill: "open_flight_search" }, { skill: "accept_cookies" }, { skill: "set_origin", args: { origin: "{{from}}" } }, { skill: "set_destination", args: { destination: "{{to}}" } }, { skill: "set_date", args: { date: "{{date}}" } }, { skill: "run_search" }],
  },
};

// ------------------------------------------------------------------ learner
console.log("learner: prompt");
await check("the prompt shows ground truth per step, marks failures and reads, lists existing skills", () => {
  const p = L.buildLearnerPrompt(makeTrace(), { domain: "flights.test", existing: [{ name: "old_skill", params: [{ name: "x" }], description: "does x" }] });
  assert.match(p.system, /SKILL-LEARNER/);
  assert.match(p.user, /#3 fill combobox "Where from\?".*value="Stockholm".*field holds the value.*appeared: option "stockholm \(arn\)"/);
  assert.match(p.user, /#8 click button "Search".*FAILED/);
  assert.match(p.user, /#9 click button "Search".*url → \/results\?from=ARN&to=WAW&date=2026-12-12.*major change/);
  assert.match(p.user, /\[read\] get_text/);
  assert.match(p.user, /#12 fill .*"\[redacted\]"/, "a password value never reaches the prompt");
  assert.match(p.user, /- old_skill\(x\)/);
});

console.log("learner: compile");
await check("happy path: six skills, steps taken from the recording, in trace order", () => {
  const { skills, rejected } = L.compileLearned(makeTrace(), GOOD_REPLY, { domain: "flights.test" });
  assert.deepEqual(rejected, []);
  assert.deepEqual(skills.map((s) => s.name), ["open_flight_search", "accept_cookies", "set_origin", "set_destination", "set_date", "run_search"]);
  const open = skills[0];
  assert.equal(open.steps[0].url, "https://flights.test");
  assert.equal(open.start.host, "flights.test");
  const cookies = skills[1];
  assert.equal(cookies.steps[0].optional, true);
});
await check("typed value becomes {{param}}; the clicked suggestion becomes a parameter-dependent target", () => {
  const { skills } = L.compileLearned(makeTrace(), GOOD_REPLY, { domain: "flights.test" });
  const so = skills.find((s) => s.name === "set_origin");
  assert.equal(so.steps[1].value, "{{origin}}");
  const pick = so.steps[2].target;
  assert.equal(pick.dynamic, true);
  assert.equal(pick.nameTpl, "{{origin}}");
  assert.equal(pick.id, undefined, "identity of a value-specific row must not be kept");
  assert.equal(so.steps[2].sig, undefined, "…nor its look");
  assert.equal(so.steps[0].target.id, "origin", "a static control keeps its identity");
  assert.ok(so.steps[0].sig && so.steps[0].sig.sig, "…and its remembered look");
});
await check("a hallucinated template is rejected and repaired from the recording", () => {
  const { skills } = L.compileLearned(makeTrace(), GOOD_REPLY, { domain: "flights.test" });
  const sd = skills.find((s) => s.name === "set_destination");
  assert.equal(sd.steps[0].value, "{{destination}}", "model said {{origin}} for a field where Warsaw was typed");
  assert.equal(sd.steps[1].target.dynamic, true, "option row auto-templated although the model gave no target");
  assert.equal(sd.steps[1].target.nameTpl, "{{destination}} (WAW)");
});
await check("postconditions come from what the page really did", () => {
  const { skills } = L.compileLearned(makeTrace(), GOOD_REPLY, { domain: "flights.test" });
  const so = skills.find((s) => s.name === "set_origin");
  const fill = so.steps[1].expect;
  assert.deepEqual(fill.find((c) => c.k === "value"), { k: "value", eq: "{{origin}}" });
  const ap = fill.find((c) => c.k === "appears");
  assert.equal(ap.name, "{{origin}}", "evidence label reduced to the parameter (the '(ARN)' belonged to Stockholm)");
  assert.equal(ap.mode, "has");
  const open = so.steps[0].expect;
  assert.ok(open.some((c) => c.k === "state" && c.attr === "expanded" && c.val === true));
  const run = skills.find((s) => s.name === "run_search").steps[0];
  assert.deepEqual(run.expect.find((c) => c.k === "url"), { k: "url", path: "/results" });
  assert.equal(run.visual, "major");
  const cookie = skills.find((s) => s.name === "accept_cookies").steps[0].expect;
  assert.ok(cookie.some((c) => c.k === "targetGone"));
  assert.ok(cookie.some((c) => c.k === "gone" && c.name === "accept all"));
});
await check("the playbook maps task-level params onto each skill's args and remembers this goal's values", () => {
  const { playbook } = L.compileLearned(makeTrace(), GOOD_REPLY, { domain: "flights.test" });
  assert.equal(playbook.name, "search_flights");
  assert.deepEqual(playbook.chain.map((c) => c.skill), ["open_flight_search", "accept_cookies", "set_origin", "set_destination", "set_date", "run_search"]);
  assert.deepEqual(playbook.chain[2].args, { origin: "{{from}}" });
  assert.deepEqual(playbook.chain[3].args, { destination: "{{to}}" });
  assert.deepEqual(playbook.args, { from: "Stockholm", to: "Warsaw", date: "2026-12-12" });
});
await check("without a usable playbook from the model, one is derived from the skills", () => {
  const { playbook } = L.compileLearned(makeTrace(), { ...GOOD_REPLY, playbook: null }, { domain: "flights.test" });
  assert.equal(playbook.chain.length, 6);
  assert.deepEqual(Object.keys(playbook.args).sort(), ["date", "destination", "origin"]);
  assert.deepEqual(playbook.chain[2].args, { origin: "{{origin}}" });
});
await check("guards: unknown / failed / out-of-order / unsafe / password / unsupported steps reject their skill", () => {
  const reply = { skills: [
    { name: "ghost", steps: [{ i: 99 }] },
    { name: "uses_failed", steps: [{ i: 8 }] },
    { name: "backwards", steps: [{ i: 3 }, { i: 2 }] },
    { name: "pays", steps: [{ i: 11 }] },
    { name: "logs_in", steps: [{ i: 12 }] },
    { name: "drags", steps: [{ i: 13 }] },
    { name: "fine", steps: [{ i: 9 }] },
    { name: "steals_step", steps: [{ i: 9 }] },
  ] };
  const { skills, rejected } = L.compileLearned(makeTrace(), reply, { domain: "flights.test" });
  assert.deepEqual(skills.map((s) => s.name), ["fine"]);
  const why = Object.fromEntries(rejected.map((r) => [r.name, r.reason]));
  assert.match(why.ghost, /does not exist/);
  assert.match(why.uses_failed, /failed in the recording/);
  assert.match(why.backwards, /out of order/);
  assert.match(why.pays, /irreversible/);
  assert.match(why.logs_in, /password/);
  assert.match(why.drags, /can't be replayed/);
  assert.match(why.steals_step, /already belongs/);
});
await check("a declared parameter that drives nothing rejects the skill (it would replay the OLD value)…", () => {
  const reply = { skills: [{ name: "set_origin", params: [{ name: "origin", example: "Stockholm" }, { name: "cabin", example: "economy" }], steps: [{ i: 2 }, { i: 3 }, { i: 4 }] }] };
  const { skills, rejected } = L.compileLearned(makeTrace(), reply, { domain: "flights.test" });
  assert.equal(skills.length, 0);
  assert.match(rejected[0].reason, /not tied to any recorded step: cabin/);
});
await check("…except the one unambiguous case, repaired from the recording (example given in another format)", () => {
  const reply = { skills: [{ name: "set_date", params: [{ name: "date", example: "12 Dec 2026" }], steps: [{ i: 7 }] }] };
  const { skills, rejected } = L.compileLearned(makeTrace(), reply, { domain: "flights.test" });
  assert.deepEqual(rejected, []);
  assert.equal(skills[0].steps[0].value, "{{date}}");
  assert.equal(skills[0].params[0].example, "2026-12-12", "the recording, not the model, is the truth");
  assert.deepEqual(skills[0].steps[0].expect.find((c) => c.k === "value"), { k: "value", eq: "{{date}}" });
});
await check("a static button is never auto-templated just because a param value equals its label", () => {
  const trace = makeTrace();
  const reply = { skills: [{ name: "search_it", params: [{ name: "q", example: "Search" }], steps: [{ i: 7, value: "{{q}}" }, { i: 9 }] }] };
  trace.steps[7].args.value = "Search"; trace.steps[7].post.state1.value = "Search";
  const { skills } = L.compileLearned(trace, reply, { domain: "flights.test" });
  assert.equal(skills[0].steps[1].target.dynamic, undefined);
  assert.equal(skills[0].steps[1].target.name, "Search");
});
await check("steps on another site are kept out of this site's skills", () => {
  const trace = makeTrace();
  trace.steps[9].url0 = "https://other.example/"; trace.steps[9].url1 = "https://other.example/x";
  const { skills, rejected } = L.compileLearned(trace, { skills: [{ name: "run_search", steps: [{ i: 9 }] }] }, { domain: "flights.test" });
  assert.equal(skills.length, 0);
  assert.match(rejected[0].reason, /another site/);
});
await check("a step replayed from an existing skill is re-bound to the new parameter names", () => {
  const trace = makeTrace();
  const def = { tool: "fill", intent: "type origin", target: tgt("combobox", "Where from?"), value: "{{origin}}", expect: [{ k: "value", eq: "{{origin}}" }, { k: "appears", role: "option", name: "{{origin}}", mode: "has", hit: 2, miss: 0 }] };
  trace.steps[3] = { ...trace.steps[3], via: "skill", def, skill: { id: "sk_1", name: "set_origin", idx: 0, n: 1, args: { origin: "Stockholm" } } };
  const reply = { skills: [{ name: "set_origin", params: [{ name: "from_city", example: "Stockholm" }], steps: [{ i: 3 }] }] };
  const { skills, rejected } = L.compileLearned(trace, reply, { domain: "flights.test" });
  assert.deepEqual(rejected, []);
  assert.equal(skills[0].steps[0].value, "{{from_city}}");
  assert.deepEqual(skills[0].steps[0].expect.map((c) => c.eq || c.name), ["{{from_city}}", "{{from_city}}"]);
  assert.equal(skills[0].steps[0].expect[1].hit, 2, "proven evidence counters survive");
});
await check("learnFromTrace: retries once on a non-JSON reply, then reports cleanly", async () => {
  let calls = 0;
  const ok = await L.learnFromTrace(makeTrace(), { domain: "flights.test", llm: async () => (++calls === 1 ? "I think the skills are…" : JSON.stringify(GOOD_REPLY)) });
  assert.equal(calls, 2);
  assert.equal(ok.ok, true);
  assert.equal(ok.skills.length, 6);
  const bad = await L.learnFromTrace(makeTrace(), { domain: "flights.test", llm: async () => "nope" });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, "learner-reply-not-json");
});

console.log("learner: what the recording does NOT support is not accepted");
const fillStep = (i, name, value, extra = {}) => ({ i, tool: "fill", args: { value }, target: tgt("textbox", name), url0: `${SITE}/`, url1: `${SITE}/`, ok: true, via: "llm", post: { visual: { cls: "local" }, state1: { present: true, rendered: true, value }, appeared: [], gone: [] }, ...extra });
const clickStep = (i, role, name, extra = {}) => ({ i, tool: "click", args: {}, target: tgt(role, name), url0: `${SITE}/`, url1: `${SITE}/`, ok: true, via: "llm", post: { visual: { cls: "local" }, state1: { present: true, rendered: true }, appeared: [], gone: [] }, ...extra });
const mini = (steps) => ({ id: "t", goal: "Go to flights.test and fill in the booking form for two adults", steps, reads: [], startedAt: 1, endedAt: 2 });

await check("a parameter value that merely occurs inside a longer constant is not bound to it", () => {
  const trace = mini([fillStep(0, "Quantity", "1"), fillStep(1, "Address", "Apt 1, 5 Main St"), fillStep(2, "City", "Paris"), fillStep(3, "Hotel", "Hotel Paris Opera")]);
  const reply = { skills: [{ name: "fill_form", params: [{ name: "qty", example: "1" }, { name: "city", example: "Paris" }], steps: [{ i: 0 }, { i: 1 }, { i: 2 }, { i: 3 }] }] };
  const { skills, rejected } = L.compileLearned(trace, reply, { domain: "flights.test" });
  assert.deepEqual(rejected, []);
  assert.deepEqual(skills[0].steps.map((st) => st.value), ["{{qty}}", "Apt 1, 5 Main St", "{{city}}", "Hotel Paris Opera"]);
});
await check("values that really are made of parameters are still bound; a constant keeps its exact spelling", () => {
  const trace = mini([fillStep(0, "Full name", "Anna Kowalska"), fillStep(1, "Station", "Łódź Fabryczna")]);
  const reply = { skills: [{ name: "fill_names", params: [{ name: "first", example: "Anna" }, { name: "last", example: "Kowalska" }], steps: [{ i: 0 }, { i: 1, value: "lodz fabryczna" }] }] };
  const { skills } = L.compileLearned(trace, reply, { domain: "flights.test" });
  assert.equal(skills[0].steps[0].value, "{{first}} {{last}}");
  assert.equal(skills[0].steps[1].value, "Łódź Fabryczna", "the model's re-spelling of a constant must not replace what was typed");
});
await check("the one-parameter repair needs the literal to plausibly BE that parameter", () => {
  const trace = mini([fillStep(0, "E-mail", "anna@example.com"), clickStep(1, "gridcell", "12")]);
  const reply = { skills: [{ name: "book", params: [{ name: "date", example: "12 December 2026" }], steps: [{ i: 0 }, { i: 1 }] }] };
  const { skills, rejected } = L.compileLearned(trace, reply, { domain: "flights.test" });
  assert.equal(skills.length, 0, "an e-mail address must not silently become the {{date}} parameter");
  assert.match(rejected[0].reason, /not tied to any recorded step: date/);
});
await check("a parameter that only shows up in a postcondition does not count as used", () => {
  const trace = mini([clickStep(0, "button", "Krakow airport", { post: { visual: { cls: "local" }, state1: { present: true, rendered: true }, appeared: [{ role: "option", name: "krakow (krk)" }], gone: [] } })]);
  const reply = { skills: [{ name: "pick_dest", params: [{ name: "dest", example: "Krakow (KRK)" }], steps: [{ i: 0 }] }] };
  const { skills, rejected } = L.compileLearned(trace, reply, { domain: "flights.test" });
  assert.equal(skills.length, 0, "a static click + a param nobody acts on would replay the OLD destination");
  assert.match(rejected[0].reason, /not tied to any recorded step: dest/);
});
await check("a label template must be a real part of the label — a stray letter cannot make a click dynamic", () => {
  const trace = mini([fillStep(0, "Reason", "a"), clickStep(1, "button", "Cancel booking")]);
  const reply = { skills: [{ name: "x", params: [{ name: "label", example: "a" }], steps: [{ i: 0, value: "{{label}}" }, { i: 1, target: "{{label}}" }] }] };
  const { skills } = L.compileLearned(trace, reply, { domain: "flights.test" });
  assert.equal(skills[0].steps[1].target.dynamic, undefined);
  assert.equal(skills[0].steps[1].target.name, "Cancel booking");
  // …while a size picker's one-letter label legitimately IS the value
  const sizes = mini([fillStep(0, "Size", "M"), clickStep(1, "radio", "M")]);
  const r2 = L.compileLearned(sizes, { skills: [{ name: "pick_size", params: [{ name: "size", example: "M" }], steps: [{ i: 0, value: "{{size}}" }, { i: 1, target: "{{size}}" }] }] }, { domain: "flights.test" });
  assert.equal(r2.skills[0].steps[1].target.dynamic, true);
});
await check("a task argument can never choose the SITE of a learned navigation", () => {
  const nav = (url) => mini([{ i: 0, tool: "navigate", args: { url }, url0: "about:blank", url1: url, ok: true, via: "llm", post: { urlChanged: true } }, fillStep(1, "Search", "flights")]);
  const a = L.compileLearned(nav("https://www.flights.test/s?k=flights"), { skills: [{ name: "search", params: [{ name: "q", example: "flights" }], steps: [{ i: 0 }, { i: 1 }] }] }, { domain: "flights.test" });
  assert.equal(a.skills[0].steps[0].url, "https://www.flights.test/s?k={{q|enc}}", "host stays literal although it contains the example");
  const b = L.compileLearned(nav("https://www.flights.test/s?k=flights"), { skills: [{ name: "search", params: [{ name: "q", example: "flights" }, { name: "url", example: "https://www.flights.test/s?k=flights" }], steps: [{ i: 0, url: "{{url}}" }, { i: 1 }] }] }, { domain: "flights.test" });
  assert.equal(b.skills.length, 0, "a whole-URL parameter is refused (it would then be unbound)");
  const c = L.compileLearned(nav("https://www.flights.test/s?k=flights"), { skills: [{ name: "search", params: [{ name: "q", example: "flights" }, { name: "host", example: "www.flights.test" }], steps: [{ i: 0, url: "https://{{host}}/s?k={{q|enc}}" }, { i: 1 }] }] }, { domain: "flights.test" });
  assert.equal(c.skills.length, 0);
});
await check("pay / order / delete / send labels are refused in Polish and Swedish too; so is a typed card number", () => {
  for (const label of ["Zapłać", "Zapłać teraz", "Usuń konto", "Kupuję i płacę", "Zamawiam z obowiązkiem zapłaty", "Confirm order", "Wyślij", "Köp nu", "Betala", "Delete", "Place order", "Send"]) {
    const { skills, rejected } = L.compileLearned(mini([clickStep(0, "button", label)]), { skills: [{ name: "x", steps: [{ i: 0 }] }] }, { domain: "flights.test" });
    assert.equal(skills.length, 0, label);
    assert.match(rejected[0].reason, /irreversible/, label);
  }
  for (const label of ["Search", "Szukaj", "Sort order", "Add filter", "Pokaż więcej", "Next", "Zakupy"]) {
    assert.equal(L.isUnsafeLabel(label), false, label);
  }
  const card = L.compileLearned(mini([fillStep(0, "Phone", "4111 1111 1111 1111")]), { skills: [{ name: "x", steps: [{ i: 0 }] }] }, { domain: "flights.test" });
  assert.equal(card.skills.length, 0);
  assert.match(card.rejected[0].reason, /card number/);
  assert.doesNotMatch(L.buildLearnerPrompt(mini([fillStep(0, "Phone", "4111 1111 1111 1111")]), { domain: "flights.test" }).user, /4111/);
});
await check("a playbook with a hole is not stored (it would replay the task minus a part and call it done)", () => {
  const reply = JSON.parse(JSON.stringify(GOOD_REPLY));
  reply.skills.find((s) => s.name === "set_date").steps = [{ i: 8 }]; // points at the failed step → rejected
  const withChain = L.compileLearned(makeTrace(), reply, { domain: "flights.test" });
  assert.equal(withChain.rejected.length, 1);
  assert.equal(withChain.playbook, null);
  const derived = L.compileLearned(makeTrace(), { ...reply, playbook: null }, { domain: "flights.test" });
  assert.equal(derived.playbook, null, "no model chain + a rejected skill → coverage unknown → no playbook");
});
await check("two different parameters that happen to share a value stay two parameters", () => {
  const trace = mini([fillStep(0, "Adults", "2"), fillStep(1, "Nights", "2")]);
  const reply = { skills: [
    { name: "set_adults", params: [{ name: "adults", example: "2" }], steps: [{ i: 0 }] },
    { name: "set_nights", params: [{ name: "nights", example: "2" }], steps: [{ i: 1 }] },
  ] };
  const { playbook } = L.compileLearned(trace, reply, { domain: "flights.test" });
  assert.deepEqual(playbook.params.map((p) => p.name), ["adults", "nights"]);
  assert.deepEqual(playbook.chain.map((c) => c.args), [{ adults: "{{adults}}" }, { nights: "{{nights}}" }]);
});

// ------------------------------------------------------------------ store
console.log("store: merge, trust, memory");
const compiled = () => L.compileLearned(makeTrace(), GOOD_REPLY, { domain: "flights.test" });
await check("mergeLearned adds skills + playbook and indexes the site", async () => {
  const store = new S.SkillStore(S.memoryKv());
  const c = compiled();
  const m = await store.mergeLearned("flights.test", { skills: c.skills, playbook: c.playbook, log: { goal: "g" } });
  assert.equal(m.added.length, 6);
  assert.equal(m.playbook, "search_flights");
  const doms = await store.listDomains();
  assert.equal(doms[0].domain, "flights.test");
  assert.equal(doms[0].skills, 6);
  const usable = await store.usableSkills("flights.test");
  assert.equal(usable.length, 6);
  assert.ok(usable.every((s) => s.status === "candidate" && s.id.startsWith("sk_")));
});
await check("learning the same thing again changes nothing; a changed procedure replaces steps but keeps stats", async () => {
  const store = new S.SkillStore(S.memoryKv());
  await store.mergeLearned("flights.test", { skills: compiled().skills });
  const again = await store.mergeLearned("flights.test", { skills: compiled().skills });
  assert.equal(again.added.length, 0);
  assert.equal(again.unchanged.length, 6);
  const doc = await store.getDomain("flights.test");
  const so = Object.values(doc.skills).find((s) => s.name === "set_origin");
  await store.recordRun("flights.test", so.id, { ok: true, ms: 900, steps: 3 });
  const changed = compiled().skills.find((s) => s.name === "set_origin");
  changed.steps = changed.steps.slice(1); // site no longer needs the opening click
  const upd = await store.mergeLearned("flights.test", { skills: [changed] });
  assert.deepEqual(upd.updated, ["set_origin"]);
  const so2 = Object.values((await store.getDomain("flights.test")).skills).find((s) => s.name === "set_origin");
  assert.equal(so2.steps.length, 2);
  assert.equal(so2.stats.ok, 1, "stats survive a re-learn");
  assert.equal(so2.version, 2);
});
await check("the same procedure learned under another name maps onto the existing skill", async () => {
  const store = new S.SkillStore(S.memoryKv());
  await store.mergeLearned("flights.test", { skills: compiled().skills });
  const dup = compiled().skills.find((s) => s.name === "run_search");
  dup.name = "press_search_button";
  const m = await store.mergeLearned("flights.test", { skills: [dup], playbook: { name: "p2", chain: [{ skill: "press_search_button", args: {} }], params: [] } });
  assert.deepEqual(m.renamed, { press_search_button: "run_search" });
  const doc = await store.getDomain("flights.test");
  assert.equal(Object.values(doc.skills).filter((s) => /search/.test(s.name) && s.name !== "open_flight_search").length, 1);
  assert.equal(Object.values(doc.playbooks).find((p) => p.name === "p2").chain[0].skill, "run_search");
});
await check("trust rules: 2 successes → trusted; a never-proven skill is disabled after 2 blamed failures, a proven one after 3", async () => {
  const store = new S.SkillStore(S.memoryKv());
  await store.mergeLearned("flights.test", { skills: compiled().skills });
  const doc = await store.getDomain("flights.test");
  const a = Object.values(doc.skills).find((s) => s.name === "set_origin").id;
  const b = Object.values(doc.skills).find((s) => s.name === "set_date").id;
  assert.equal(await store.recordRun("flights.test", a, { ok: true }), "candidate");
  assert.equal(await store.recordRun("flights.test", a, { ok: true }), "trusted");
  assert.equal(await store.recordRun("flights.test", a, { ok: false, reason: "x" }), "trusted");
  assert.equal(await store.recordRun("flights.test", a, { ok: false, reason: "x" }), "trusted");
  assert.equal(await store.recordRun("flights.test", a, { ok: false, reason: "x" }), "disabled");
  assert.equal(await store.recordRun("flights.test", b, { ok: false, reason: "wrong page", blame: false }), "candidate", "not the skill's fault — no strike");
  assert.equal(await store.recordRun("flights.test", b, { ok: false, reason: "x" }), "candidate");
  assert.equal(await store.recordRun("flights.test", b, { ok: false, reason: "x" }), "disabled");
  const usable = await store.usableSkills("flights.test");
  assert.ok(!usable.some((s) => s.name === "set_origin" || s.name === "set_date"));
  // re-learning gives a disabled skill a fresh chance
  const again = compiled().skills.find((s) => s.name === "set_date");
  again.steps[0].intent = "changed"; again.steps[0].target.name = "Departure date";
  await store.mergeLearned("flights.test", { skills: [again] });
  assert.ok((await store.usableSkills("flights.test")).some((s) => s.name === "set_date"));
});
await check("refreshSteps self-heals descriptors and tunes evidence", async () => {
  const store = new S.SkillStore(S.memoryKv());
  await store.mergeLearned("flights.test", { skills: compiled().skills });
  const so = Object.values((await store.getDomain("flights.test")).skills).find((s) => s.name === "set_origin");
  await store.refreshSteps("flights.test", so.id, [{ idx: 0, target: { id: "origin-v2", doc: { x: 5, y: 6 } }, sig: { sig: "TkVX" } }]);
  const after = Object.values((await store.getDomain("flights.test")).skills).find((s) => s.name === "set_origin");
  assert.equal(after.steps[0].target.id, "origin-v2");
  assert.equal(after.steps[0].target.name, "Where from?", "untouched fields stay");
  assert.equal(after.steps[0].sig.sig, "TkVX");
});
await check("export → import round-trips; a foreign file is refused", async () => {
  const a = new S.SkillStore(S.memoryKv());
  await a.mergeLearned("flights.test", { skills: compiled().skills, playbook: compiled().playbook });
  const dump = await a.exportAll();
  const b = new S.SkillStore(S.memoryKv());
  assert.equal(await b.importAll(JSON.parse(JSON.stringify(dump))), 1);
  assert.equal((await b.usableSkills("flights.test")).length, 6);
  await assert.rejects(() => b.importAll({ hello: 1 }), /Not an Andrzej skills export/);
});
await check("pending traces survive until learned; concurrent writers don't lose updates", async () => {
  const store = new S.SkillStore(S.memoryKv());
  await Promise.all([1, 2, 3].map((n) => store.pushPending({ id: "t" + n })));
  assert.deepEqual((await store.listPending()).map((t) => t.id), ["t1", "t2", "t3"]);
  assert.equal(await store.bumpPending("t2"), 1);
  await store.removePending("t1");
  assert.deepEqual((await store.listPending()).map((t) => t.id), ["t2", "t3"]);
  await store.mergeLearned("flights.test", { skills: compiled().skills });
  const ids = Object.keys((await store.getDomain("flights.test")).skills);
  await Promise.all(ids.map((id) => store.recordRun("flights.test", id, { ok: true })));
  const doc = await store.getDomain("flights.test");
  assert.ok(Object.values(doc.skills).every((s) => s.stats.ok === 1), "every concurrent recordRun landed");
});

await check("an outcome from an OLD definition never touches the re-learned skill (no strike, no stale patch)", async () => {
  const store = new S.SkillStore(S.memoryKv());
  await store.mergeLearned("flights.test", { skills: compiled().skills });
  const so = Object.values((await store.getDomain("flights.test")).skills).find((s) => s.name === "set_origin");
  const v1 = so.version;
  const changed = compiled().skills.find((s) => s.name === "set_origin");
  changed.steps = changed.steps.slice(1); // re-learned while a replay of v1 was still running
  await store.mergeLearned("flights.test", { skills: [changed] });
  const status = await store.recordRun("flights.test", so.id, { ok: false, reason: "old", version: v1, patches: [{ idx: 0, target: { id: "stale-id" }, expect: [{ k: "url", path: "/wrong" }, { k: "x" }] }] });
  const now = Object.values((await store.getDomain("flights.test")).skills).find((s) => s.name === "set_origin");
  assert.equal(now.version, v1 + 1);
  assert.equal(now.stats.fail, 0, "a failure of the old definition is not a strike against the new one");
  assert.notEqual(now.steps[0].target.id, "stale-id");
  assert.equal(status, now.status);
  // the current version's outcome is applied, patches included, in one write
  await store.recordRun("flights.test", so.id, { ok: true, version: now.version, patches: [{ idx: 0, target: { id: "fresh-id" } }] });
  const after = Object.values((await store.getDomain("flights.test")).skills).find((s) => s.name === "set_origin");
  assert.equal(after.stats.ok, 1);
  assert.equal(after.steps[0].target.id, "fresh-id");
});
await check("a re-learned skill that differs only in HOW it types (Enter, append, optional) is a change", async () => {
  const store = new S.SkillStore(S.memoryKv());
  await store.mergeLearned("flights.test", { skills: compiled().skills });
  const v = compiled().skills.find((s) => s.name === "set_date");
  v.steps[0].pressEnter = true;
  const m = await store.mergeLearned("flights.test", { skills: [v] });
  assert.deepEqual(m.updated, ["set_date"]);
});
await check("import: every skill is re-checked, starts unproven and is MERGED into what is stored", async () => {
  const a = new S.SkillStore(S.memoryKv());
  await a.mergeLearned("flights.test", { skills: compiled().skills, playbook: compiled().playbook });
  for (const id of Object.keys((await a.getDomain("flights.test")).skills)) { await a.recordRun("flights.test", id, { ok: true }); await a.recordRun("flights.test", id, { ok: true }); }
  const dump = JSON.parse(JSON.stringify(await a.exportAll()));
  const skills = dump.domains["flights.test"].skills;
  const evil = (name, steps) => { skills["x_" + name] = { name, description: "", params: [], steps }; };
  evil("offsite", [{ tool: "navigate", url: "https://evil.example/", expect: [] }]);
  evil("tpl_origin", [{ tool: "navigate", url: "https://{{h}}/x", expect: [] }]);
  evil("pays", [{ tool: "click", target: { role: "button", name: "Zapłać teraz" }, expect: [] }]);
  evil("runs_js", [{ tool: "eval", code: "alert(1)" }]);
  evil("types_password", [{ tool: "fill", target: { role: "textbox", name: "Password", type: "password" }, value: "hunter2", expect: [] }]);
  const b = new S.SkillStore(S.memoryKv());
  await b.mergeLearned("flights.test", { skills: [{ name: "keep_me", description: "", params: [], steps: [{ tool: "click", target: { role: "link", name: "Help" }, expect: [] }], start: { host: "flights.test" } }] });
  assert.equal(await b.importAll(dump), 1);
  const doc = await b.getDomain("flights.test");
  const names = Object.values(doc.skills).map((s) => s.name).sort();
  assert.deepEqual(names, ["accept_cookies", "keep_me", "open_flight_search", "run_search", "set_date", "set_destination", "set_origin"]);
  assert.ok(Object.values(doc.skills).filter((s) => s.name !== "keep_me").every((s) => s.status === "candidate" && s.stats.ok === 0), "trust is earned here, not imported");
  assert.equal(Object.values(doc.playbooks)[0].goals.length, 0, "remembered goals are not imported");
});

// ------------------------------------------------------------------ planner
console.log("planner");
async function seeded() {
  const store = new S.SkillStore(S.memoryKv());
  const c = compiled();
  await store.mergeLearned("flights.test", { skills: c.skills, playbook: c.playbook });
  return store;
}
await check("candidateDomains: URL in the goal, the current tab, a site mentioned by name", () => {
  assert.deepEqual(PL.candidateDomains("Go to https://www.flights.test/x and search", "about:blank", []), ["flights.test"]);
  assert.deepEqual(PL.candidateDomains("find a flight to Rome", "https://www.google.com/travel/flights", []), ["google.com"]);
  assert.deepEqual(PL.candidateDomains("search aliexpress for dupont cable", "", ["aliexpress.com", "allegro.pl"]), ["aliexpress.com"]);
  assert.deepEqual(PL.candidateDomains("open http://127.0.0.1:4455/ now", "", []), ["127.0.0.1"]);
});
await check("exact repeat of a learned goal replays with zero model calls", async () => {
  const store = await seeded();
  const doc = await store.getDomain("flights.test");
  const plan = PL.findExactPlan(doc, "go to flights.test and find flights from Stockholm to Warsaw on 2026-12-12,  report the cheapest.");
  assert.ok(plan, "normalized goal should match");
  assert.equal(plan.source, "exact");
  assert.deepEqual(plan.chain[2], { skill: "set_origin", args: { origin: "Stockholm" } });
  assert.deepEqual(plan.chain[4], { skill: "set_date", args: { date: "2026-12-12" } });
  assert.equal(PL.findExactPlan(doc, "find flights from Stockholm to Krakow"), null);
});
await check("a planner-made chain is remembered per goal (rememberChain) and replays exactly", async () => {
  const store = await seeded();
  const chain = [{ skill: "open_flight_search", args: {} }, { skill: "set_origin", args: { origin: "Gothenburg" } }, { skill: "run_search", args: {} }];
  await store.rememberChain("flights.test", "Go to flights.test and show flights from Gothenburg", chain);
  const plan = PL.findExactPlan(await store.getDomain("flights.test"), "go to flights.test and show flights from Gothenburg!");
  assert.deepEqual(plan.chain, chain);
});
await check("a short reply or a goal with a relative date is NEVER remembered or replayed word for word", async () => {
  const store = await seeded();
  const chain = [{ skill: "open_flight_search", args: {} }, { skill: "set_date", args: { date: "2026-12-13" } }];
  for (const goal of ["tak", "yes please", "the second one", "Find flights from Stockholm to Warsaw for tomorrow", "Znajdź lot ze Sztokholmu do Warszawy na jutro rano"]) {
    assert.equal(await store.rememberChain("flights.test", goal, chain), false, goal);
    assert.equal(PL.findExactPlan(await store.getDomain("flights.test"), goal), null, goal);
  }
  // …even if such a goal somehow got stored (older data / import)
  const doc = await store.getDomain("flights.test");
  Object.values(doc.playbooks)[0].goals.push({ norm: "tak", text: "tak", args: { from: "X", to: "Y", date: "2020-01-01" } });
  await store.kv.set("learn1:d:flights.test", doc);
  assert.equal(PL.findExactPlan(await store.getDomain("flights.test"), "Tak!"), null);
});
await check("a playbook learned from a non-self-contained message carries no remembered goal", () => {
  const trace = makeTrace();
  trace.goal = "tak";
  const { playbook } = L.compileLearned(trace, GOOD_REPLY, { domain: "flights.test" });
  assert.equal(playbook.goal, "");
});
await check("a disabled skill breaks the exact plan (falls back to planning)", async () => {
  const store = await seeded();
  const doc = await store.getDomain("flights.test");
  const id = Object.values(doc.skills).find((s) => s.name === "set_date").id;
  await store.setStatus("flights.test", id, "disabled");
  assert.equal(PL.findExactPlan(await store.getDomain("flights.test"), makeTrace().goal), null);
});
await check("a goal the planner turned down is remembered — until the site's skills change", async () => {
  const store = await seeded();
  assert.equal(PL.knownNoPlan(await store.getDomain("flights.test"), "Summarize this page"), false);
  await store.rememberNoPlan("flights.test", "Summarize this page.");
  assert.equal(PL.knownNoPlan(await store.getDomain("flights.test"), "summarize  this page"), true);
  assert.equal(PL.knownNoPlan(await store.getDomain("flights.test"), "find flights to Rome"), false);
  const extra = compiled().skills.find((s) => s.name === "run_search");
  extra.name = "sort_results"; extra.steps[0].target.name = "Sort by price";
  await store.mergeLearned("flights.test", { skills: [extra] });
  assert.equal(PL.knownNoPlan(await store.getDomain("flights.test"), "Summarize this page"), false, "new skills may fit — ask again");
});
await check("the planner prompt carries the catalog with param examples, not page content", async () => {
  const store = await seeded();
  const skills = await store.usableSkills("flights.test");
  const doc = await store.getDomain("flights.test");
  const p = PL.buildPlannerPrompt({ goal: "flights from Gothenburg to Krakow on 5 Jan 2027", url: "about:blank", domain: "flights.test", skills, playbooks: Object.values(doc.playbooks) });
  assert.match(p.system, /SKILL-PLANNER/);
  assert.match(p.user, /- set_origin\(origin: departure city, e\.g\. "Stockholm"\)/);
  assert.match(p.user, /search_flights: open_flight_search → accept_cookies → set_origin/);
  assert.match(p.user, /CURRENT PAGE: \(blank tab\)/);
  assert.ok(p.user.length < 3000, `planner prompt should be small, got ${p.user.length}`);
});
await check("parsePlan keeps the valid prefix: unknown skill or a missing argument truncates the chain", async () => {
  const store = await seeded();
  const skills = await store.usableSkills("flights.test");
  const good = PL.parsePlan(JSON.stringify({ chain: [{ skill: "open_flight_search", args: {} }, { skill: "set_origin", args: { origin: "Gothenburg" } }], remaining: "read the prices" }), skills);
  assert.equal(good.chain.length, 2);
  assert.equal(good.remaining, "read the prices");
  const unknown = PL.parsePlan({ chain: [{ skill: "open_flight_search" }, { skill: "teleport", args: {} }, { skill: "run_search" }] }, skills);
  assert.deepEqual(unknown.chain.map((c) => c.skill), ["open_flight_search"]);
  const missing = PL.parsePlan({ chain: [{ skill: "set_origin", args: {} }, { skill: "run_search" }] }, skills);
  assert.deepEqual(missing.chain, []);
  assert.deepEqual(PL.parsePlan("total garbage", skills).chain, []);
});
await check("planWithLlm: a throwing model degrades to an empty plan (the task just runs normally)", async () => {
  const store = await seeded();
  const skills = await store.usableSkills("flights.test");
  const p = await PL.planWithLlm(async () => { throw new Error("429"); }, { goal: "x", domain: "flights.test", skills, playbooks: [] });
  assert.deepEqual(p.chain, []);
});
await check("contextBlock tells the model how to call skills", async () => {
  const store = await seeded();
  const block = PL.contextBlock("flights.test", await store.usableSkills("flights.test"));
  assert.match(block, /^\[LEARNED SKILLS — flights\.test\]/);
  assert.match(block, /"tool":"skill"/);
  assert.match(block, /skill_chain/);
  assert.equal(PL.contextBlock("x", []), "");
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
