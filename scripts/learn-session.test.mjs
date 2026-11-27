#!/usr/bin/env node
// LEARN: unit tests for the per-task glue (lib/learn/session.js) — when skills
// are planned and replayed before the first model call, what the model is told
// afterwards, how a model-issued {"tool":"skill"} call is validated, and when
// the learning pass runs after a task. Store is real (in-memory KV); the
// model, the approval prompt and the skill runner are stand-ins.
//   node scripts/learn-session.test.mjs
import assert from "node:assert/strict";

globalThis.chrome = { debugger: { onDetach: { addListener() {} }, onEvent: { addListener() {} } }, runtime: { getPlatformInfo() {} } };

const { LearningSession, formatReport, learnTrace, storeKey } = await import("../lib/learn/session.js");
const { SkillStore, memoryKv } = await import("../lib/learn/store.js");

let pass = 0, fail = 0;
async function check(name, fn) {
  try { await fn(); pass++; console.log(`  ok — ${name}`); }
  catch (e) { fail++; console.error(`  FAIL — ${name}\n    ${e.stack || e.message}`); }
}

const T = (role, name) => ({ role, tag: "x", name, ctx: ["form:search"] });
const SKILLS = () => [
  { name: "open_site", description: "Open the site", params: [], start: { host: "shop.test" }, steps: [{ tool: "navigate", url: "https://shop.test/", expect: [] }] },
  { name: "search_for", description: "Search for a product", params: [{ name: "query", description: "what to search", example: "usb cable" }], start: { host: "shop.test" },
    steps: [{ tool: "fill", target: T("searchbox", "Search"), value: "{{query}}", expect: [] }, { tool: "click", target: { ...T("button", "Search"), type: "submit" }, expect: [] }] },
  { name: "open_cart", description: "Open the cart", params: [], start: { host: "shop.test" }, steps: [{ tool: "click", target: T("link", "Cart"), expect: [] }] },
];

async function make({ settings = {}, url = "about:blank", llm, approve = async () => true, available, scope = "", storeAt = "shop.test" } = {}) {
  const store = new SkillStore(memoryKv());
  await store.mergeLearned(storeAt, {
    skills: SKILLS(),
    playbook: { name: "find_product", params: [{ name: "q", example: "usb cable" }], chain: [{ skill: "open_site", args: {} }, { skill: "search_for", args: { query: "{{q}}" } }], goal: "Go to shop.test and search for usb cable", args: { q: "usb cable" } },
  });
  const log = { notes: [], chips: [], approvals: [], llm: [], runs: [] };
  const tools = { cdp: {}, getTargetTab: async () => ({ id: 1, url, title: "t" }) };
  const session = new LearningSession({
    tools, store, kind: "chat", available, scope,
    getSettings: () => ({ learnEnabled: true, learnUseSkills: true, ...settings }),
    llm: async (p) => { log.llm.push(p); if (!llm) throw new Error("no model"); return llm(p); },
    ui: {
      note: (t) => log.notes.push(t),
      chip: (label) => { log.chips.push(label); return { setResult() {} }; },
      approve: async (info) => { log.approvals.push(info); return approve(info); },
    },
  });
  // stand-in runner: every skill "succeeds" unless listed in failOn
  session.failOn = new Map();
  session._runner = () => ({
    async runChain(domain, chain, byName, opts) {
      log.runs.push({ domain, chain, opts });
      const results = []; let failed = null, ran = 0;
      for (const c of chain) {
        ran++;
        const s = byName.get(c.skill);
        if (session.failOn.has(c.skill)) { failed = { ok: false, skill: c.skill, args: c.args, done: 0, total: s.steps.length, failedAt: 0, reason: session.failOn.get(c.skill), blame: true }; results.push(failed); break; }
        results.push({ ok: true, skill: c.skill, args: c.args, done: s.steps.length, total: s.steps.length });
      }
      return { ok: !failed, results, failed, notRun: chain.slice(ran), ms: 1234, steps: results.reduce((n, r) => n + r.done, 0) };
    },
  });
  return { session, store, log };
}

const planner = (chain, remaining = "") => async (p) => { assert.match(p.system, /SKILL-PLANNER/); return JSON.stringify({ chain, remaining }); };

console.log("express: before the first model call");
await check("an identical goal replays the remembered chain with NO model call", async () => {
  const { session, log } = await make({});
  session.begin("go to shop.test and search for usb cable");
  const ex = await session.express("Go to shop.test and search for USB cable.");
  assert.equal(ex.ran, true);
  assert.equal(ex.source, "exact");
  assert.equal(log.llm.length, 0);
  assert.deepEqual(log.runs[0].chain, [{ skill: "open_site", args: {} }, { skill: "search_for", args: { query: "usb cable" } }]);
  assert.match(ex.preface, /^\[LEARNED SKILLS REPORT\]/);
  assert.match(ex.preface, /✓ search_for\(query="usb cable"\) — 2 steps done and confirmed/);
});
await check("a new goal costs exactly one planning call; the chain is validated and approved as a whole", async () => {
  const { session, log } = await make({ llm: planner([{ skill: "open_site", args: {} }, { skill: "search_for", args: { query: "hdmi adapter" } }], "report the cheapest one") });
  session.begin("x");
  const ex = await session.express("Find an hdmi adapter on shop.test");
  assert.equal(ex.ran, true);
  assert.equal(ex.plannerCalls, 1);
  assert.equal(log.llm.length, 1);
  assert.match(log.llm[0].user, /- search_for\(query: what to search, e\.g\. "usb cable"\)/);
  assert.equal(log.approvals.length, 1);
  assert.equal(log.approvals[0].sensitive, true, "the chain contains a submit button");
  assert.match(log.approvals[0].description, /open_site\(\) → search_for\(query="hdmi adapter"\)/);
  assert.equal(log.approvals[0].origin, "https://shop.test");
  assert.match(ex.preface, /Still to do: report the cheapest one/);
  assert.ok(log.notes.some((n) => /Using 2 learned skills for shop\.test \(3 steps, 1 planning call\)/.test(n)));
});
await check("a declined approval runs nothing and leaves the page untouched", async () => {
  const { session, log } = await make({ approve: async () => false });
  session.begin("x");
  const ex = await session.express("Go to shop.test and search for usb cable");
  assert.equal(ex.ran, false);
  assert.equal(log.runs.length, 0);
  assert.ok(log.notes.some((n) => /not approved/.test(n)));
});
await check("a chain that stops midway is reported precisely: what is done, what failed, what was not run", async () => {
  const { session } = await make({ llm: planner([{ skill: "open_site", args: {} }, { skill: "search_for", args: { query: "x" } }, { skill: "open_cart", args: {} }]) });
  session.failOn.set("search_for", 'cannot find searchbox "Search" — closest on screen: searchbox "Find products"');
  session.begin("x");
  const ex = await session.express("search x on shop.test then open the cart");
  assert.equal(ex.ran, true);
  assert.equal(ex.ok, false);
  assert.match(ex.preface, /✓ open_site\(\) — 1 step done and confirmed/);
  assert.match(ex.preface, /✗ search_for\(query="x"\) — FAILED at step 1\/2: cannot find searchbox "Search" — closest on screen: searchbox "Find products"/);
  assert.match(ex.preface, /· not run: open_cart\(\)/);
  assert.match(ex.preface, /do NOT redo the ✓ ones/);
});
await check("no fit: an empty plan runs nothing — and the same goal is not planned again", async () => {
  const { session, log } = await make({ llm: planner([]) });
  session.begin("x");
  assert.equal((await session.express("Summarize the page at shop.test")).ran, false);
  assert.equal(log.llm.length, 1);
  await new Promise((r) => setTimeout(r, 20)); // rememberNoPlan is fire-and-forget
  assert.equal((await session.express("summarize the page at shop.test")).ran, false);
  assert.equal(log.llm.length, 1, "known no-fit goal must not pay for planning again");
});
await check("a broken planner (throws / garbage / unknown skill) degrades to the normal agent loop", async () => {
  for (const llm of [async () => { throw new Error("429"); }, async () => "sure thing!", planner([{ skill: "teleport", args: {} }])]) {
    const { session, log } = await make({ llm });
    session.begin("x");
    const ex = await session.express("do something on shop.test");
    assert.equal(ex.ran, false);
    assert.equal(log.runs.length, 0);
  }
});
await check("switched off (setting, or no model available) → nothing is planned or recorded", async () => {
  for (const o of [{ settings: { learnUseSkills: false, learnEnabled: false } }, { available: () => false }]) {
    const { session, log } = await make({ ...o, llm: planner([{ skill: "open_site", args: {} }]) });
    session.begin("x");
    assert.equal((await session.express("Go to shop.test and search for usb cable")).ran, false);
    assert.equal(log.llm.length, 0);
    assert.equal(session.recorder.active, false);
    assert.equal(await session.contextFor("https://shop.test/"), "");
  }
});
await check("a site with no skills is never planned for", async () => {
  const { session, log } = await make({ llm: planner([]) });
  session.begin("x");
  assert.equal((await session.express("Go to elsewhere.example and do things")).ran, false);
  assert.equal(log.llm.length, 0);
});

await check("skills are kept per scope: what was learned on the phone layout is not replayed on the desktop one", async () => {
  assert.equal(storeKey("shop.test"), "shop.test");
  assert.equal(storeKey("shop.test", "phone"), "shop.test@phone");
  const desktop = await make({ storeAt: "shop.test@phone", llm: planner([{ skill: "open_site", args: {} }]) });
  desktop.session.begin("x");
  assert.equal((await desktop.session.express("Go to shop.test and search for usb cable")).ran, false);
  assert.equal(desktop.log.llm.length, 0, "not even planned for");
  assert.equal(await desktop.session.contextFor("https://shop.test/"), "");
  const phone = await make({ storeAt: "shop.test@phone", scope: "phone" });
  phone.session.begin("x");
  const ex = await phone.session.express("Go to shop.test and search for usb cable");
  assert.equal(ex.ran, true);
  assert.equal(phone.log.runs[0].domain, "shop.test@phone", "run bookkeeping goes to the scoped entry");
  assert.equal(phone.log.runs[0].opts.site, "shop.test", "…while the site guard uses the real site");
  assert.equal(phone.log.approvals[0].origin, "https://shop.test");
  assert.match(await phone.session.contextFor("https://shop.test/"), /^\[LEARNED SKILLS — shop\.test\]/);
});
await check("stop during the planning call: nothing runs, the call is cancelled and no 'nothing fits' memory is written", async () => {
  const { session, log, store } = await make({});
  let cancelled = 0, release;
  const slow = async (p) => { log.llm.push(p); assert.equal(p.kind, "plan"); await new Promise((r) => { release = r; }); return JSON.stringify({ chain: [], remaining: "" }); };
  slow.cancel = (kind) => { assert.equal(kind, "plan"); cancelled++; release?.(); };
  session.llm = slow;
  session.begin("x");
  const pending = session.express("Find a kettle on shop.test please, the cheapest one");
  await new Promise((r) => setTimeout(r, 30));
  session.stop();
  const ex = await pending;
  assert.equal(ex.ran, false);
  assert.equal(cancelled, 1);
  assert.equal(log.runs.length, 0);
  await new Promise((r) => setTimeout(r, 20));
  const doc = await store.getDomain("shop.test");
  assert.equal(Object.keys(doc.noplan || {}).length, 0, "an aborted call says nothing about whether skills fit");
});
await check("stop between approval and run: the approved chain is not started", async () => {
  const { session, log } = await make({ approve: async () => { session.stop(); return true; } });
  session.begin("x");
  const ex = await session.express("Go to shop.test and search for usb cable");
  assert.equal(ex.ran, false);
  assert.equal(log.runs.length, 0);
});

console.log("model-facing: catalog + skill tool");
await check("the catalog is shown once per site per task — by current page, or by the site the goal names", async () => {
  const { session } = await make({});
  session.begin("x");
  const a = await session.contextFor("https://www.shop.test/cart");
  assert.match(a, /^\[LEARNED SKILLS — shop\.test\]/);
  assert.match(a, /- open_site\(\)[\s\S]*- search_for\(query: [\s\S]*- open_cart\(\)/, "in flow order");
  assert.equal(await session.contextFor("https://shop.test/other"), "", "already shown this task");
  session.begin("y");
  assert.match(await session.contextFor("about:blank", "Goal: find a cable on shop.test"), /shop\.test/);
  assert.equal(await session.contextFor("https://unknown.example/"), "");
});
await check("skill tool: runs a single skill or a chain; several spellings are accepted", async () => {
  const { session, log } = await make({ url: "https://shop.test/" });
  session.begin("x");
  const one = await session.runAction({ tool: "skill", name: "search_for", args: { query: "kettle" } });
  assert.equal(one.result.ok, true);
  assert.deepEqual(one.result.ran, [{ skill: "search_for", ok: true, steps_done: 2, steps_total: 2 }]);
  assert.match(one.hint, /do not repeat them/);
  assert.equal(log.runs[0].opts.firstLookMs > 0, true, "a model-issued call fails fast when its start isn't on screen");
  const chain = await session.runAction({ tool: "skill_chain", chain: [{ skill: "Search For", args: { query: 5 } }, { name: "open_cart" }] });
  assert.deepEqual(log.runs[1].chain, [{ skill: "search_for", args: { query: "5" } }, { skill: "open_cart", args: {} }]);
  assert.equal(chain.result.ok, true);
});
await check("skill tool: unknown skill, missing argument and denied approval come back as actionable errors (nothing runs)", async () => {
  const { session, log } = await make({ url: "https://shop.test/", approve: async () => false });
  session.begin("x");
  const unknown = await session.runAction({ tool: "skill", name: "fly_to_moon" });
  assert.equal(unknown.result.ok, false);
  assert.match(unknown.result.error, /No learned skill named "fly_to_moon"/);
  const missing = await session.runAction({ tool: "skill", name: "search_for", args: {} });
  assert.match(missing.result.error, /needs argument\(s\): query/);
  assert.deepEqual(missing.result.params, [{ name: "query", example: "usb cable" }]);
  const denied = await session.runAction({ tool: "skill", name: "open_cart" });
  assert.match(denied.result.error, /did not approve/);
  assert.equal((await session.runAction({ tool: "skill" })).result.ok, false);
  assert.equal(log.runs.length, 0);
});
await check("skill tool: model-supplied arguments are flattened to short strings, chains are capped, and a wrong moment is not held against the skill", async () => {
  const { session, log } = await make({ url: "https://shop.test/" });
  session.begin("x");
  await session.runAction({ tool: "skill", name: "search_for", args: { query: "  kettle\n\u0000 1.7 l ", extra: { nested: true }, list: ["a"] } });
  assert.deepEqual(log.runs[0].chain, [{ skill: "search_for", args: { query: "kettle 1.7 l", extra: "", list: "" } }]);
  assert.equal(log.runs[0].opts.lenientFirst, true);
  assert.equal(log.runs[0].opts.site, "shop.test");
  await session.runAction({ tool: "skill_chain", chain: Array.from({ length: 40 }, () => ({ name: "open_cart" })) });
  assert.equal(log.runs[1].chain.length, 16);
  const arr = await session.runAction({ tool: "skill", name: "search_for", args: ["kettle"] });
  assert.match(arr.result.error, /needs argument\(s\): query/, "an array is not an argument object");
});
await check("skill tool: a failed skill tells the model what failed and not to retry it blindly", async () => {
  const { session } = await make({ url: "https://shop.test/" });
  session.failOn.set("open_cart", 'link "Cart" is covered by dialog "Sign in"');
  session.begin("x");
  const r = await session.runAction({ tool: "skill_chain", chain: [{ name: "open_cart" }, { name: "open_site" }] });
  assert.equal(r.result.ok, false);
  assert.deepEqual(r.result.ran[0], { skill: "open_cart", ok: false, steps_done: 0, steps_total: 1, failed_step: 1, reason: 'link "Cart" is covered by dialog "Sign in"' });
  assert.deepEqual(r.result.not_run, ["open_site"]);
  assert.match(r.hint, /Continue MANUALLY[\s\S]*do not call the same skill again/);
});

console.log("end of task → learning");
const manualStep = (i, over = {}) => ({ i, tool: "click", args: {}, target: T("button", "Add to cart"), url0: "https://shop.test/p/1", url1: "https://shop.test/p/1", ok: true, via: "llm", post: { visual: { cls: "local" }, appeared: [{ role: "link", name: "view cart" }], gone: [] }, ...over });
const LEARN_REPLY = JSON.stringify({ skills: [{ name: "add_to_cart", description: "Add the open product to the cart", params: [], steps: [{ i: 0 }] }], playbook: null });

await check("only a verified success with model-driven actions is learned from", async () => {
  for (const endReason of ["ask", "step-limit", "stopped", "loop-stuck"]) {
    const { session, log, store } = await make({ llm: async () => LEARN_REPLY });
    session.begin("add it to the cart");
    session.recorder.trace.steps.push(manualStep(0));
    const out = await session.end({ endReason });
    assert.equal(out.learning, null, endReason);
    assert.equal(log.llm.length, 0);
    assert.equal((await store.listPending()).length, 0);
  }
  {
    // "done" that the loop merely accepted after unverified attempts
    const { session, log, store } = await make({ llm: async () => LEARN_REPLY });
    session.begin("add it to the cart on shop.test");
    session.recorder.trace.steps.push(manualStep(0));
    const out = await session.end({ endReason: "done", verified: false });
    assert.equal(out.learning, null);
    assert.equal(out.reason, "not a verified success");
    assert.equal(log.llm.length, 0);
    assert.equal((await store.listPending()).length, 0);
  }
  const { session, log } = await make({ llm: async () => LEARN_REPLY });
  session.begin("just read the page");
  assert.equal((await session.end({ endReason: "done" })).learning, null, "a task with no actions teaches nothing");
  assert.equal(log.llm.length, 0);
});
await check("a successful task with manual steps: trace is persisted, learned from, merged, and the user is told", async () => {
  const { session, log, store } = await make({ llm: async (p) => { assert.match(p.system, /SKILL-LEARNER/); assert.match(p.user, /#0 click button "Add to cart"/); return LEARN_REPLY; } });
  session.begin("add the product to the cart on shop.test");
  session.recorder.trace.steps.push(manualStep(0));
  const out = await session.end({ endReason: "done", summary: "added" });
  assert.equal((await store.listPending()).length, 1, "persisted BEFORE the model call (a killed worker can resume)");
  const res = await out.learning;
  assert.deepEqual(res[0].added, ["add_to_cart"]);
  assert.equal((await store.listPending()).length, 0);
  assert.ok((await store.usableSkills("shop.test")).some((s) => s.name === "add_to_cart"));
  assert.ok(log.notes.some((n) => /🎓 Learned on shop\.test: \+1 new \(add_to_cart\)/.test(n)));
});
await check("a pure replay teaches nothing new but makes the identical task free next time", async () => {
  const { session, log, store } = await make({ llm: planner([{ skill: "open_site", args: {} }, { skill: "search_for", args: { query: "kettle" } }]) });
  const goal = "find a kettle on shop.test";
  session.begin(goal);
  await session.express(goal);
  session.recorder.trace.steps.push({ i: 0, tool: "navigate", args: {}, ok: true, via: "skill", url0: "about:blank", url1: "https://shop.test/" });
  const out = await session.end({ endReason: "done" });
  assert.equal(out.learning, null);
  assert.equal(log.llm.length, 1, "only the planning call — no learning call");
  const { session: s2, log: l2 } = await make({});
  s2.store = store; // same store, new task
  s2.begin(goal);
  const again = await s2.express("Find a kettle on shop.test!");
  assert.equal(again.source, "exact");
  assert.equal(l2.llm.length, 0);
});
await check("a replay started by a message that only makes sense in its conversation is not remembered word for word", async () => {
  const { session, store } = await make({ llm: planner([{ skill: "open_site", args: {} }, { skill: "search_for", args: { query: "kettle" } }]) });
  const goal = "ok, shop.test"; // meaningful only after what was said before
  session.begin(goal);
  assert.equal((await session.express(goal)).ran, true);
  session.recorder.trace.steps.push({ i: 0, tool: "navigate", args: {}, ok: true, via: "skill", url0: "about:blank", url1: "https://shop.test/" });
  await session.end({ endReason: "done" });
  const { session: s2, log: l2 } = await make({ llm: planner([{ skill: "open_cart", args: {} }]) });
  s2.store = store;
  s2.begin(goal);
  const again = await s2.express(goal);
  assert.equal(again.source, "llm", "the same words next week may mean something else — it is planned afresh");
  assert.equal(l2.llm.length, 1);
  assert.deepEqual(l2.runs[0].chain, [{ skill: "open_cart", args: {} }]);
});
await check("learning is filed under the task's scope", async () => {
  const store = new SkillStore(memoryKv());
  const trace = { id: "t", goal: "add the product to the cart on shop.test", scope: "phone", steps: [manualStep(0)], reads: [], endedAt: 2, startedAt: 1 };
  const res = await learnTrace(trace, { store, llm: async () => LEARN_REPLY });
  assert.equal(res[0].domain, "shop.test@phone");
  assert.ok((await store.usableSkills("shop.test@phone")).some((s) => s.name === "add_to_cart"));
  assert.equal(await store.getDomain("shop.test"), null);
});
await check("stop AFTER the task ended (the host closing the task's tab) does not take the learning pass down", async () => {
  const { session, store } = await make({});
  const cancels = [];
  let release;
  const model = async (p) => { assert.notEqual(p.kind, "plan", "the learning call is not a planning call"); await new Promise((r) => { release = r; }); if (model.dead) throw new Error("cancelled"); return LEARN_REPLY; };
  model.cancel = (kind) => { cancels.push(kind); if (!kind) { model.dead = true; release?.(); } };
  session.llm = model;
  session.begin("add the product to the cart on shop.test");
  session.recorder.trace.steps.push(manualStep(0));
  const out = await session.end({ endReason: "done" });
  session.stop(); // e.g. TaskSession.cleanup() → tab removed → cancel("tab-closed")
  await new Promise((r) => setTimeout(r, 20));
  release();
  const res = await out.learning;
  assert.deepEqual(cancels, ["plan"], "only planning calls are aborted by stop");
  assert.deepEqual(res[0].added, ["add_to_cart"]);
  assert.equal((await store.listPending()).length, 0);
});
await check("a failing learning call is reported, keeps the trace for a retry, and gives up after 3 attempts", async () => {
  const { session, log, store } = await make({ llm: async () => { throw new Error("provider down"); } });
  session.begin("add to cart on shop.test");
  session.recorder.trace.steps.push(manualStep(0));
  const out = await session.end({ endReason: "done" });
  assert.equal(await out.learning, null);
  assert.ok(log.notes.some((n) => /Could not learn from this task \(provider down\)/.test(n)));
  const pending = await store.listPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].attempts, 1);
});
await check("learnTrace: skills the validator rejects are not stored and the reason is reported", async () => {
  const store = new SkillStore(memoryKv());
  const trace = { id: "t", goal: "pay", steps: [manualStep(0, { target: T("button", "Pay now") })], reads: [], endedAt: 2, startedAt: 1 };
  const res = await learnTrace(trace, { store, llm: async () => JSON.stringify({ skills: [{ name: "pay", steps: [{ i: 0 }] }] }) });
  assert.equal(res[0].added.length, 0);
  assert.match(res[0].reason, /irreversible/);
  assert.equal(await store.getDomain("shop.test"), null);
});
await check("formatReport: an all-optional skill with nothing to do reads as such", () => {
  const txt = formatReport("shop.test", { ok: true, notRun: [], failed: null, results: [{ ok: true, skill: "dismiss_notice", args: {}, done: 0, total: 1 }, { ok: true, skill: "open_cart", args: {}, done: 1, total: 1 }] }, { remaining: "" });
  assert.match(txt, /– dismiss_notice\(\) — nothing to do/);
  assert.match(txt, /✓ open_cart\(\) — 1 step done and confirmed/);
  assert.match(txt, /Everything those skills cover is DONE/);
});

console.log("model access for planning / learning");
const { makeLearnLlm } = await import("../lib/learn/llm.js");
await check("stop aborts planning calls only, and an aborted call never returns its partial reply", async () => {
  const pending = new Map(); // sessionKey -> resolve
  const cancelled = [];
  const backend = {
    sessionUsage: new Map(), _systemTokens: new Map(), reset: [],
    setSelection() {}, ready: () => true,
    sendAndWaitFinal: ({ sessionKey }) => new Promise((r) => pending.set(sessionKey, r)),
    cancelRun(key) { cancelled.push(key); pending.get(key)?.('{"chain":[{"sk'); }, // the stream ends with whatever had arrived
    resetSession(key) { this.reset.push(key); },
  };
  const llm = makeLearnLlm({ getSettings: () => ({ directProvider: "p", directModel: "m" }), makeBackend: () => backend });
  const plan = llm({ system: "s", user: "u", kind: "plan" });
  const learn = llm({ system: "s", user: "u" });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(pending.size, 2);
  llm.cancel("plan");
  await assert.rejects(plan, /cancelled/);
  assert.equal(cancelled.length, 1, "the learning pass in the background is not the user's to stop");
  const learnKey = [...pending.keys()].find((k) => !cancelled.includes(k));
  pending.get(learnKey)('{"skills":[]}');
  assert.equal(await learn, '{"skills":[]}');
  assert.equal(backend.reset.length, 2, "throwaway sessions are dropped either way");
  const other = llm({ system: "s", user: "u" });
  await new Promise((r) => setTimeout(r, 5));
  llm.cancel(); // no kind: everything in flight
  await assert.rejects(other, /cancelled/);
});
await check("no model selected / no API key is an immediate error, never a hang", async () => {
  await assert.rejects(makeLearnLlm({ getSettings: () => ({}) })({ system: "s", user: "u" }), /no model selected/);
  const noKey = makeLearnLlm({ getSettings: () => ({ directProvider: "p", directModel: "m" }), makeBackend: () => ({ setSelection() {}, ready: () => false }) });
  await assert.rejects(noKey({ system: "s", user: "u" }), /no API key/);
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
