#!/usr/bin/env node
// LEARN — end-to-end test in a REAL browser.
//
// Launches Chrome for Testing with this extension loaded, a local flight-
// search fixture site, a scripted stand-in for the LLM and a stand-in for the
// browser-agent daemon, then drives real tasks through the extension's real
// code path (lib/taskintake.js -> agent loop -> tools -> CDP):
//
//   1. first visit      the "model" clicks through the site step by step;
//                       afterwards the learning pass must produce skills
//   2. similar task     other cities/date: skills replay, the model is only
//                       asked to plan (1 call) and to read the result
//   3. identical task   replays with zero planning calls
//   4. site redesign    ids / classes / order / positions changed
//   5. popup in the way a newsletter modal covers the form
//   6. breaking change  a field was renamed: the skill fails cleanly, the
//                       model finishes by hand (using the remaining skills),
//                       and the skill is re-learned
//   7. after re-learn   the repaired skill replays
//   8. partial task     only the first part of the flow is needed
//   9. scrolled page    the form is far below the fold (screenshot crops must
//                       follow the scroll position)
//  10-11. side panel    the same learn → replay cycle through the chat
//                       controller (lib/controller.js), incl. the approval
//                       prompt for a macro that contains a submit button
//  12. settings page    the Skills tab renders what was learned
//
//   node scripts/e2e/learn-e2e.mjs            (env: CHROME_BIN, E2E_PROFILE, E2E_HEADFUL=1, E2E_VERBOSE=1, E2E_DUMP=<dir>,
//                                               E2E_MAX=<n scenarios>, E2E_TASK_TIMEOUT=<ms>, E2E_NO_FRAMES=1)
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { startFixture, price } from "./fixture-site.mjs";
import { startMockLlm } from "./mock-llm.mjs";
import { startWsServer } from "./mini-ws.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SITE_PORT = 4455, LLM_PORT = 4456, CDP_PORT = 9377, DAEMON_PORT = 18880;
const SITE = `http://127.0.0.1:${SITE_PORT}/`;
const VERBOSE = !!process.env.E2E_VERBOSE;
const TASK_TIMEOUT = Number(process.env.E2E_TASK_TIMEOUT) || 240000;
const TOKEN = "e2e-token";

function findChrome() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  const base = path.join(os.homedir(), "Library/Caches/ms-playwright");
  try {
    for (const d of fs.readdirSync(base).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
      for (const arch of ["chrome-mac-arm64", "chrome-mac", "chrome-mac-x64"]) {
        const p = path.join(base, d, arch, "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
        if (fs.existsSync(p)) return p;
      }
    }
  } catch { /* no playwright cache */ }
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, { timeout = 20000, every = 150, what = "condition" } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for ${what}`);
    await sleep(every);
  }
}

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0; this.waiters = new Map();
    this.ready = new Promise((res, rej) => { this.ws.addEventListener("open", res); this.ws.addEventListener("error", rej); });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      const w = this.waiters.get(msg.id);
      if (w) { this.waiters.delete(msg.id); msg.error ? w.rej(new Error(msg.error.message)) : w.res(msg.result); }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((res, rej) => { this.waiters.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })); });
  }
  async evaluate(expression) {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch { /* gone */ } }
}

// ------------------------------------------------------------------ boot
const chromeBin = findChrome();
if (!chromeBin) { console.log("SKIP: no Chrome for Testing found (set CHROME_BIN)."); process.exit(0); }
const profile = process.env.E2E_PROFILE || fs.mkdtempSync(path.join(os.tmpdir(), "andrzej-e2e-"));
fs.rmSync(profile, { recursive: true, force: true });
fs.mkdirSync(profile, { recursive: true });

const fixture = await startFixture(SITE_PORT);
const llm = await startMockLlm(LLM_PORT, { verbose: VERBOSE });

// stand-in daemon
let daemonConn = null;
let visionChecks = 0;
const inbox = []; // every message from the extension
const listeners = new Set();
const daemon = await startWsServer(DAEMON_PORT, "/ws", (conn) => {
  daemonConn = conn;
  conn.onMessage = (text) => {
    let msg; try { msg = JSON.parse(text); } catch { return; }
    if (msg.type === "shot") {
      // The real daemon answers a vision_check through its vision model; the
      // extension's captcha fallback waits up to 60s for that answer.
      if (msg.reason === "vision_check") conn.send({ type: "vision_result", id: msg.id, verdict: { answer: "NO — an ordinary page, no captcha." } });
      visionChecks++;
      return;
    }
    // The real daemon answers these within milliseconds; unanswered, the extension waits out a 5s timeout each.
    if (msg.type === "get-domain-skills") { conn.send({ type: "domain-skills", id: msg.id, skills: [] }); return; }
    if (msg.type === "get-domain-context") { conn.send({ type: "domain-context", id: msg.id, domain: msg.domain, text: "" }); return; }
    if (msg.type === "trace" || msg.type === "trace-open" || msg.type === "trace-close" || msg.type === "tabs") return; // not needed here
    inbox.push(msg);
    for (const l of listeners) l(msg);
    if (VERBOSE && (msg.type === "log" || msg.type === "result")) console.log(`  [ext:${msg.type}] ${String(msg.msg || JSON.stringify(msg.result || "")).replace(/\s+/g, " ").slice(0, 220)}`);
  };
});

const chrome = spawn(chromeBin, [
  `--user-data-dir=${profile}`, `--remote-debugging-port=${CDP_PORT}`,
  "--no-first-run", "--no-default-browser-check", "--disable-default-apps", "--disable-search-engine-choice-screen",
  "--disable-features=Translate,OptimizationHints,MediaRouter,DialMediaRouteProvider",
  `--disable-extensions-except=${REPO}`, `--load-extension=${REPO}`,
  "--window-size=1536,960",
  // Headless Chrome on macOS still paces its frames off the physical display:
  // with the display asleep / the screen locked, background tabs stop producing
  // frames (no rAF, screenshots hang). These two flags decouple it. Set
  // E2E_NO_FRAMES=1 to run WITHOUT them — on a machine whose display is asleep
  // that exercises the degraded "can't look" path end to end.
  ...(process.env.E2E_NO_FRAMES ? [] : ["--disable-gpu-vsync", "--disable-frame-rate-limit"]),
  ...(process.env.E2E_HEADFUL ? [] : ["--headless=new"]),
  "about:blank",
], { stdio: ["ignore", "ignore", VERBOSE ? "inherit" : "ignore"] });

let failed = 0, passed = 0;
const rows = [];
async function cleanup(code) {
  try { daemonConn?.close(); } catch { /* ignore */ }
  try { chrome.kill("SIGTERM"); } catch { /* ignore */ }
  await Promise.allSettled([fixture.close(), llm.close(), daemon.close()]);
  await sleep(300);
  process.exit(code);
}
process.on("SIGINT", () => cleanup(130));

try {
  await until(async () => { try { return (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).ok; } catch { return false; } }, { timeout: 30000, what: "Chrome DevTools endpoint" });
  const targets = async () => (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
  // (Chrome ships component extensions of its own — ours is the one whose worker is background.js)
  const extTarget = await until(async () => (await targets()).find((t) => /^chrome-extension:\/\/[a-p]{32}\/background\.js$/.test(t.url)), { timeout: 30000, what: "the extension's service worker" });
  const extId = /^chrome-extension:\/\/([a-p]{32})\//.exec(extTarget.url)[1];
  const version = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json()).Browser;
  console.log(`Chrome: ${version} · extension ${extId} · profile ${profile}`);

  // an extension page gives stable access to chrome.storage (the service worker target comes and goes)
  const optUrl = `chrome-extension://${extId}/options/options.html`;
  const opened = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${optUrl}`, { method: "PUT" })).json();
  const ext = new Cdp(opened.webSocketDebuggerUrl);
  await ext.ready;
  await until(() => ext.evaluate("location.href.startsWith('chrome-extension://') && typeof chrome !== 'undefined' && !!chrome.storage && !!chrome.storage.local").catch(() => false), { what: `the options page (${opened.url})` });
  await ext.evaluate(`chrome.storage.local.set(${JSON.stringify({
    backendMode: "direct", directProvider: "openai", directModel: "mock-model",
    providerKeys: { openai: "sk-e2e" }, providerBaseUrls: { openai: `http://127.0.0.1:${LLM_PORT}/v1` },
    providerModels: { openai: "mock-model" },
    browserAgentToken: TOKEN, learnEnabled: true, learnUseSkills: true,
    _maxStepsBumpedV2: true, _maxStepsBumpedV3: true, _parkedOpenClawV1: true, maxSteps: 60,
  })})`);
  const hello = await until(() => inbox.find((m) => m.type === "hello"), { timeout: 30000, what: "the extension to connect to the daemon" });
  assert.equal(hello.token, TOKEN);
  console.log(`extension connected (version ${hello.version})\n`);

  const readStore = async () => {
    const all = await ext.evaluate("chrome.storage.local.get(null)");
    return { doc: all["learn1:d:127.0.0.1"] || null, idx: all["learn1:idx"] || null, pending: all["learn1:pending"] || [] };
  };
  const skillByName = (doc, name) => Object.values(doc?.skills || {}).find((s) => s.name === name);

  let taskSeq = 0;
  /** Dispatch a task exactly like the daemon would and collect everything about it. */
  async function runTask(goal, { waitLearn = false, timeout = TASK_TIMEOUT } = {}) {
    const id = `e2e-${++taskSeq}`;
    const mark = llm.calls.length, hitMark = fixture.hits.length, inboxMark = inbox.length;
    const t0 = Date.now();
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { listeners.delete(l); reject(new Error(`task ${id} timed out after ${timeout}ms`)); }, timeout);
      const l = (msg) => { if (msg.id === id && msg.type === "result") { clearTimeout(timer); listeners.delete(l); resolve(msg); } };
      listeners.add(l);
    });
    daemonConn.send({ type: "task", task: { id, goal, policy: { actionDelay: [40, 90], pageDwell: [120, 260], dwellScroll: false } } });
    const result = await done;
    const ms = Date.now() - t0;
    const mine = () => inbox.slice(inboxMark).filter((m) => m.id === id);
    if (waitLearn) await until(() => mine().some((m) => m.type === "log" && /🎓/.test(m.msg)), { timeout: 60000, what: "the learning pass to report" });
    else await sleep(400); // let trailing log lines arrive
    const calls = llm.calls.slice(mark);
    const count = (k) => calls.filter((c) => c.kind === k).length;
    const logs = mine().filter((m) => m.type === "log").map((m) => String(m.msg));
    const steps = mine().filter((m) => m.type === "progress" && m.step?.kind === "action").map((m) => m.step);
    return { id, result, ms, calls, agent: count("agent"), planner: count("planner"), learner: count("learner"), logs, steps, hits: fixture.hits.slice(hitMark) };
  }

  const MAX = Number(process.env.E2E_MAX) || 99;
  let ran = 0;
  async function scenario(name, fn) {
    if (ran++ >= MAX) return;
    process.stdout.write(`▶ ${name}\n`);
    try { await fn(); passed++; console.log(`  ✓ passed\n`); }
    catch (e) { failed++; console.log(`  ✗ FAILED: ${e.message}\n${VERBOSE ? e.stack : ""}`); }
    finally { Object.assign(fixture.state, { variant: "a", modal: false, modalDelay: 350, cookieOverForm: false, tall: false }); }
  }
  const record = (label, r) => {
    for (const s of r.steps.filter((x) => !x.ok && /^⚡/.test(x.note || ""))) console.log(`  ! replay stopped: ${s.note}`);
    rows.push({ label, status: r.result.status, agent: r.agent, planner: r.planner, learner: r.learner, s: (r.ms / 1000).toFixed(1) });
    console.log(`  → ${r.result.status} in ${(r.ms / 1000).toFixed(1)}s · model calls: ${r.agent} agent + ${r.planner} planner + ${r.learner} learner · ${JSON.stringify(r.result.result?.summary || r.result.result?.reason || "").slice(0, 110)}`);
  };
  const goalFor = (from, to, date) => `Go to ${SITE} and search flights from ${from} to ${to} departing ${date}, then report the cheapest price.`;
  const expectSearch = (r, fromCode, toCode, date) => {
    assert.equal(r.result.status, "done", `task status: ${JSON.stringify(r.result)}`);
    assert.deepEqual(r.hits, [`?from=${fromCode}&to=${toCode}&date=${date}`], "the site must have received exactly this search");
    assert.match(String(r.result.result.summary), new RegExp(`\\b${price(fromCode, toCode, date)} SEK`), "the reported price must be the real one");
  };

  let firstRun;
  await scenario("1. first visit — the model does everything; afterwards skills are learned", async () => {
    const r = firstRun = await runTask(goalFor("Stockholm", "Warsaw", "2026-12-12"), { waitLearn: true });
    record("first visit (learning)", r);
    if (process.env.E2E_DUMP) {
      fs.mkdirSync(process.env.E2E_DUMP, { recursive: true });
      fs.writeFileSync(path.join(process.env.E2E_DUMP, "run1-agent-prompts.txt"), r.calls.filter((c) => c.kind === "agent").map((c, i) => `===== call ${i} =====\n${c.lastUser}\n----- reply -----\n${c.reply}`).join("\n\n"));
    }
    expectSearch(r, "ARN", "WAW", "2026-12-12");
    assert.ok(r.agent >= 10, `expected a long model-driven run, got ${r.agent} agent calls`);
    assert.equal(r.planner, 0);
    assert.equal(r.learner, 1, "exactly one learning call after the task");
    const learnedLog = r.logs.find((l) => /🎓 Learned on 127\.0\.0\.1/.test(l));
    assert.ok(learnedLog, `no "learned" note in: ${r.logs.filter((l) => /🎓/.test(l)).join(" | ")}`);
    console.log(`  ${learnedLog}`);
    const { doc, pending } = await readStore();
    assert.ok(doc, "skills document missing from storage");
    if (process.env.E2E_DUMP) {
      fs.mkdirSync(process.env.E2E_DUMP, { recursive: true });
      for (const s of Object.values(doc.skills)) s.steps.forEach((st, i) => { if (st.sig?.thumb) fs.writeFileSync(path.join(process.env.E2E_DUMP, `${s.name}-${i}-${st.tool}.jpg`), Buffer.from(st.sig.thumb, "base64")); });
      fs.writeFileSync(path.join(process.env.E2E_DUMP, "skills.json"), JSON.stringify(doc, (k, v) => (k === "thumb" ? `<${String(v).length}b64>` : v), 2));
      fs.writeFileSync(path.join(process.env.E2E_DUMP, "learner-prompt.txt"), r.calls.find((c) => c.kind === "learner").lastUser);
      fs.writeFileSync(path.join(process.env.E2E_DUMP, "learner-reply.json"), r.calls.find((c) => c.kind === "learner").reply);
    }
    assert.deepEqual(Object.values(doc.skills).map((s) => s.name).sort(), ["dismiss_region_notice", "open_flight_search", "run_search", "set_date", "set_destination", "set_origin"]);
    assert.equal(pending.length, 0, "the pending trace must be removed after learning");
    const so = skillByName(doc, "set_origin");
    assert.deepEqual(so.steps.map((s) => s.tool), ["click", "fill", "click"]);
    assert.equal(so.steps[1].value, "{{origin}}");
    assert.equal(so.steps[2].target.dynamic, true, "the clicked suggestion must be parameter-dependent");
    // ---- the recording captured REAL visual + semantic evidence
    assert.ok(so.steps[0].sig?.sig, "target look (crop signature) was not captured");
    assert.ok(so.steps[0].sig.thumb, "target thumbnail missing");
    assert.equal(so.steps[0].target.name, "Where from?");
    assert.ok(so.steps[1].expect.some((c) => c.k === "value"), "fill must have a learned value postcondition");
    assert.ok(so.steps[1].expect.some((c) => c.k === "gone" && c.role === "option"), `typing filters the suggestion list — expected "option gone" evidence, got ${JSON.stringify(so.steps[1].expect)}`);
    assert.ok(so.steps[0].expect.some((c) => c.k === "state" && c.attr === "expanded" && c.val === true), `opening the field must be learned as expanded=true, got ${JSON.stringify(so.steps[0].expect)}`);
    assert.ok(so.steps[0].expect.some((c) => c.k === "appears" && c.role === "option"), "opening the field shows suggestions");
    assert.ok(["local", "major"].includes(so.steps[1].visual), `typing must have changed the screen visibly, got ${so.steps[1].visual}`);
    const rs = skillByName(doc, "run_search");
    assert.ok(rs.steps[0].expect.some((c) => c.k === "url" && c.path === "/results"), `run_search must expect the results URL: ${JSON.stringify(rs.steps[0].expect)}`);
    assert.ok(["local", "major"].includes(rs.steps[0].visual), `landing on the results page must be a visible change, got ${rs.steps[0].visual}`);
    const ck = skillByName(doc, "dismiss_region_notice");
    assert.equal(ck.steps[0].optional, true);
    assert.equal(Object.values(doc.playbooks)[0].name, "search_flights");
  });

  let express;
  await scenario("2. similar task (other cities + date) — replayed from skills, model only plans and reads", async () => {
    const r = express = await runTask(goalFor("Gothenburg", "Krakow", "2027-01-05"));
    record("similar task (express)", r);
    const replayed = r.steps.filter((s) => /^⚡/.test(s.note || ""));
    console.log(replayed.map((s) => `     ${String(s.ms).padStart(5)}ms  ${s.note}${s.phases ? `   [look ${s.phases.look} · check ${s.phases.check} · act ${s.phases.act} · confirm ${s.phases.confirm}]` : ""}`).join("\n"));
    expectSearch(r, "GOT", "KRK", "2027-01-05");
    assert.equal(r.planner, 1, "one small planning call");
    assert.ok(r.agent <= 2, `the model should only read the result, got ${r.agent} agent calls`);
    assert.equal(r.learner, 0, "a pure replay teaches nothing new");
    // Wall-clock on a busy machine is noise (and the stand-in model answers in ~5ms, a real one in seconds),
    // so time is reported, not asserted — the asserted saving is the number of model round-trips above.
    console.log(`  time: ${(r.ms / 1000).toFixed(1)}s replayed vs ${(firstRun.ms / 1000).toFixed(1)}s model-driven (with an instant stand-in model)`);
    assert.ok(replayed.length >= 7, `expected the replayed steps in the action log, got ${replayed.length}`);
    assert.ok(replayed.every((s) => s.ok), `a replayed step failed: ${JSON.stringify(replayed.filter((s) => !s.ok))}`);
    assert.ok(replayed.some((s) => /dismiss_region_notice.*skipped/.test(s.note)), "the notice is gone now — its optional step must be skipped");
    const looks = replayed.map((s) => (/👁 (\w+)/.exec(s.note) || [])[1]).filter(Boolean);
    assert.ok(looks.length >= 4, `visual precondition should have been checked on the static targets, got ${JSON.stringify(replayed.map((s) => s.note))}`);
    assert.ok(looks.filter((l) => l === "same").length >= looks.length - 1, `targets should LOOK the same on an unchanged site: ${looks.join(",")}`);
    assert.ok(replayed.filter((s) => (s.tool === "click" || s.tool === "fill") && !/skipped/.test(s.note)).every((s) => Number.isFinite(s.x) && Number.isFinite(s.y)), "replayed actions must carry real on-screen coordinates");
    const plannerPrompt = r.calls.find((c) => c.kind === "planner");
    assert.ok(plannerPrompt.promptChars < 6000, `planner prompt must stay small, got ${plannerPrompt.promptChars} chars`);
    const firstAgent = r.calls.find((c) => c.kind === "agent");
    assert.match(firstAgent.lastUser, /\[LEARNED SKILLS REPORT\]/);
    assert.match(firstAgent.lastUser, /✓ set_origin\(origin="Gothenburg"\)/);
    if (process.env.E2E_DUMP) fs.writeFileSync(path.join(process.env.E2E_DUMP, "express-first-message.txt"), firstAgent.lastUser);
    const { doc } = await readStore();
    assert.equal(skillByName(doc, "set_origin").stats.ok, 1);
    assert.equal(skillByName(doc, "run_search").stats.ok, 1);
  });

  await scenario("3. the identical task again — zero planning calls", async () => {
    const r = await runTask(goalFor("Gothenburg", "Krakow", "2027-01-05"));
    record("identical task (exact repeat)", r);
    expectSearch(r, "GOT", "KRK", "2027-01-05");
    assert.equal(r.planner, 0, "an identical goal must replay the remembered chain without planning");
    assert.ok(r.agent <= 2);
    const { doc } = await readStore();
    assert.equal(skillByName(doc, "set_origin").status, "trusted", "two confirmed replays make a skill trusted");
  });

  await scenario("4. site redesign (ids, classes, field order, positions all changed) — skills still find their controls", async () => {
    fixture.state.variant = "b";
    const r = await runTask(goalFor("Oslo", "Rome", "2027-02-10"));
    record("after a redesign", r);
    expectSearch(r, "OSL", "FCO", "2027-02-10");
    assert.ok(r.agent <= 2, `redesign should not need the model, got ${r.agent} agent calls`);
    const { doc } = await readStore();
    const t = skillByName(doc, "set_origin").steps[0].target;
    assert.equal(t.id, "fld-x1", "self-healing: the descriptor should now carry the control's new id");
  });

  await scenario("5. a newsletter modal pops up over the form — dismissed, replay continues", async () => {
    fixture.state.modal = true; fixture.state.modalDelay = 150;
    const r = await runTask(goalFor("Copenhagen", "Berlin", "2027-03-03"));
    record("popup in the way", r);
    expectSearch(r, "CPH", "BER", "2027-03-03");
    assert.ok(r.logs.some((l) => /cleared an overlay/.test(l)), `expected an overlay dismissal in the log: ${r.logs.filter((l) => /⚡/.test(l)).join(" | ")}`);
    assert.ok(r.agent <= 2);
  });

  await scenario("6. breaking change (destination field renamed + rebuilt) — clean failure, model finishes, skill re-learned", async () => {
    fixture.state.variant = "c";
    const r = await runTask(goalFor("Gdansk", "Oslo", "2027-04-04"), { waitLearn: true });
    record("breaking change (fallback + re-learn)", r);
    expectSearch(r, "GDN", "OSL", "2027-04-04");
    const failNote = r.steps.find((s) => !s.ok);
    assert.ok(failNote && /set_destination/.test(failNote.note) && /cannot find combobox "Where to\?"/.test(failNote.note), `expected a precise failure note, got ${JSON.stringify(failNote)}`);
    assert.match(failNote.note, /closest on screen: combobox "Destination airport"/);
    const firstAgent = r.calls.find((c) => c.kind === "agent");
    assert.match(firstAgent.lastUser, /✗ set_destination\(destination="Oslo"\) — FAILED at step 1\/2/);
    assert.match(firstAgent.lastUser, /· not run: set_date\(date="2027-04-04"\), run_search\(\)/);
    assert.ok(r.calls.some((c) => c.kind === "agent" && /"tool":"skill_chain"/.test(c.reply)), "the model should have used the not-run skills via skill_chain");
    assert.ok(r.agent >= 3 && r.agent <= 9, `model should only do the broken part by hand, got ${r.agent} calls`);
    assert.equal(r.learner, 1, "a run with manual steps is learned from");
    const { doc } = await readStore();
    const sd = skillByName(doc, "set_destination");
    assert.equal(sd.steps[0].target.name, "Destination airport", "set_destination must have been re-learned on the new field");
    assert.ok(sd.version >= 2);
    assert.notEqual(sd.status, "disabled");
  });

  await scenario("7. same site state, new trip — the repaired skill replays", async () => {
    fixture.state.variant = "c";
    const r = await runTask(goalFor("Berlin", "Warsaw", "2027-05-05"));
    record("after re-learn", r);
    expectSearch(r, "BER", "WAW", "2027-05-05");
    assert.ok(r.agent <= 2, `expected a full replay, got ${r.agent} agent calls`);
    assert.ok(r.steps.filter((s) => /^⚡/.test(s.note || "")).every((s) => s.ok));
  });

  await scenario("8. partial task — only the first part of the learned flow is needed", async () => {
    const r = await runTask(`Go to ${SITE} and set the departure airport to Rome, then stop and tell me the trip summary line.`);
    record("partial task", r);
    assert.equal(r.result.status, "done", JSON.stringify(r.result));
    assert.match(String(r.result.result.summary), /Trip: Rome \(FCO\)/);
    assert.equal(r.hits.length, 0, "no search must be submitted for this task");
    const used = [...new Set(r.steps.filter((s) => /^⚡/.test(s.note || "")).map((s) => (/^⚡ (\w+)/.exec(s.note) || [])[1]))];
    assert.ok(used.includes("set_origin") && !used.includes("run_search") && !used.includes("set_destination"), `only the needed skills should run, got ${used.join(",")}`);
    assert.ok(r.agent <= 2);
  });

  await scenario("9. the form is far below the fold — targets are scrolled to and still recognised by their look", async () => {
    fixture.state.tall = true;
    fixture.state.variant = "c"; // the layout set_destination was last (re-)learned on
    const r = await runTask(goalFor("Rome", "Gdansk", "2027-06-06"));
    record("scrolled page", r);
    expectSearch(r, "FCO", "GDN", "2027-06-06");
    assert.ok(r.agent <= 2);
    const replayed = r.steps.filter((s) => /^⚡/.test(s.note || "") && !/skipped/.test(s.note));
    const looks = replayed.map((s) => (/👁 (\w+)/.exec(s.note) || [])[1]).filter(Boolean);
    assert.ok(looks.length >= 4, `expected look checks, got ${JSON.stringify(replayed.map((s) => s.note))}`);
    assert.ok(looks.every((l) => l === "same" || l === "similar"), `controls must still LOOK like the learned ones after scrolling 1500px (a wrong crop would read "different"): ${looks.join(",")}`);
    assert.ok(replayed.filter((s) => s.tool === "click").every((s) => s.y > 0 && s.y < s.vh), "clicks must land inside the viewport after scrolling");
  });

  // ---------------------------------------------------------------- side panel (chat controller) path
  // The options page is an extension context: it can open the same Port a side
  // panel would and talk to the group's ChatController.
  async function chatOpen() {
    const gid = await ext.evaluate(`(async () => { const t = await chrome.tabs.create({ url: "about:blank", active: false }); return chrome.tabs.group({ tabIds: [t.id] }); })()`);
    await ext.evaluate(`(() => {
      const c = window.__chat = { msgs: [], approvals: [], port: chrome.runtime.connect({ name: "panel-${gid}" }) };
      c.port.onMessage.addListener((m) => {
        if (m.t === "partial" || m.t === "catalog" || m.t === "site" || m.t === "conn" || m.t === "shot") return;
        c.msgs.push(m);
        if (m.t === "approval-req") { c.approvals.push({ tool: m.tool, description: m.description, sensitive: m.sensitive }); c.port.postMessage({ t: "approval", id: m.id, answer: "yes" }); }
      });
      return true;
    })()`);
    await sleep(500);
    return gid;
  }
  async function chatSend(text, { waitLearn = false, timeout = TASK_TIMEOUT } = {}) {
    const mark = llm.calls.length, hitMark = fixture.hits.length;
    const from = await ext.evaluate("window.__chat.msgs.length");
    const t0 = Date.now();
    await ext.evaluate(`window.__chat.port.postMessage({ t: "send", text: ${JSON.stringify(text)} })`);
    const fresh = () => ext.evaluate(`window.__chat.msgs.slice(${from})`);
    await until(async () => { const m = await fresh(); return m.some((x) => x.t === "assistant") && m.some((x) => x.t === "working" && x.on === false); }, { timeout, every: 400, what: "the chat turn to finish" });
    const ms = Date.now() - t0;
    if (waitLearn) await until(async () => (await fresh()).some((x) => x.t === "note" && /🎓/.test(x.text)), { timeout: 60000, every: 400, what: "the learning note in the chat" });
    else await sleep(500);
    const msgs = await fresh();
    const calls = llm.calls.slice(mark);
    const count = (k) => calls.filter((c) => c.kind === k).length;
    return {
      ms, msgs, calls, agent: count("agent"), planner: count("planner"), learner: count("learner"),
      notes: msgs.filter((m) => m.t === "note").map((m) => m.text), assistant: msgs.filter((m) => m.t === "assistant").map((m) => m.text),
      chips: msgs.filter((m) => m.t === "chip-add").map((m) => m.label), chipResults: msgs.filter((m) => m.t === "chip-res"),
      approvals: await ext.evaluate("window.__chat.approvals.splice(0)"), hits: fixture.hits.slice(hitMark),
    };
  }
  const chatRecord = (label, r) => {
    rows.push({ label, status: "done", agent: r.agent, planner: r.planner, learner: r.learner, s: (r.ms / 1000).toFixed(1) });
    console.log(`  → ${(r.ms / 1000).toFixed(1)}s · model calls: ${r.agent} agent + ${r.planner} planner + ${r.learner} learner · ${JSON.stringify(r.assistant.at(-1) || "").slice(0, 110)}`);
  };
  const LOCAL = `http://localhost:${SITE_PORT}/`; // a different "site" for the store than 127.0.0.1
  const chatGoal = (from, to, date) => `Go to ${LOCAL} and search flights from ${from} to ${to} departing ${date}, then report the cheapest price.`;

  await scenario("10. side panel: a first task through the chat is learned from (with per-action approvals)", async () => {
    await chatOpen();
    const r = await chatSend(chatGoal("Warsaw", "Berlin", "2027-07-07"), { waitLearn: true });
    chatRecord("side panel: first visit", r);
    assert.deepEqual(r.hits, ["?from=WAW&to=BER&date=2027-07-07"]);
    assert.match(r.assistant.at(-1), new RegExp(`\\b${price("WAW", "BER", "2027-07-07")} SEK`));
    assert.ok(r.agent >= 10);
    assert.equal(r.learner, 1);
    assert.ok(r.approvals.some((a) => a.tool === "click" && a.sensitive), `the submit click must have gone through the approval prompt: ${JSON.stringify(r.approvals)}`);
    assert.ok(r.notes.some((n) => /🎓 Learned on localhost: \+6 new/.test(n)), `learning note missing: ${r.notes.join(" | ")}`);
    const all = await ext.evaluate("chrome.storage.local.get('learn1:d:localhost')");
    assert.equal(Object.keys(all["learn1:d:localhost"].skills).length, 6);
  });

  await scenario("11. side panel: a similar task replays the skills after ONE approval for the whole macro", async () => {
    const r = await chatSend(chatGoal("Oslo", "Krakow", "2027-08-08"));
    chatRecord("side panel: similar task", r);
    assert.deepEqual(r.hits, ["?from=OSL&to=KRK&date=2027-08-08"]);
    assert.match(r.assistant.at(-1), new RegExp(`\\b${price("OSL", "KRK", "2027-08-08")} SEK`));
    assert.equal(r.planner, 1);
    assert.ok(r.agent <= 2, `expected the model only to read the result, got ${r.agent}`);
    assert.equal(r.approvals.length, 1, `one approval for the whole macro, got ${JSON.stringify(r.approvals)}`);
    assert.equal(r.approvals[0].tool, "skill");
    assert.match(r.approvals[0].description, /Run learned skills: open_flight_search\(\) → /);
    assert.ok(r.notes.some((n) => /⚡ Using 6 learned skills for localhost/.test(n)));
    assert.ok(r.notes.some((n) => /learned steps done in .* without the model/.test(n)));
    assert.ok(r.chips.filter((c) => /^⚡ /.test(c)).length >= 5, `a chip per skill expected, got ${JSON.stringify(r.chips)}`);
    assert.ok(r.chipResults.every((c) => c.ok), "every skill chip must end green");
    assert.ok(r.chipResults.some((c) => /👁 verified/.test(c.note)));
  });

  await scenario("12. settings page: the Skills tab shows what was learned", async () => {
    await ext.evaluate("location.reload()").catch(() => {});
    await until(() => ext.evaluate("document.readyState === 'complete' && !!document.querySelector('[data-tab=skills]')").catch(() => false), { what: "options page reload" });
    await ext.evaluate("document.querySelector('[data-tab=skills]').click()");
    await until(() => ext.evaluate("document.querySelectorAll('#skills-root .sk-card').length >= 12").catch(() => false), { timeout: 10000, what: "skill cards to render" });
    const info = await ext.evaluate(`(() => {
      const first = document.querySelector('#skills-root .sk-card'); first.open = true;
      return {
        sites: [...document.querySelectorAll('.sk-site-name')].map((e) => e.textContent),
        names: [...document.querySelectorAll('.sk-site')].map((s) => [...s.querySelectorAll('.sk-name')].map((e) => e.textContent)),
        thumbs: document.querySelectorAll('.sk-thumb').length,
        learn: document.getElementById('a-learn').checked, use: document.getElementById('a-learn-use').checked,
        badges: [...document.querySelectorAll('.sk-card .key-badge')].map((e) => e.textContent),
      };
    })()`);
    assert.equal(info.sites.length, 2, JSON.stringify(info.sites));
    assert.ok(info.sites.some((s) => /^127\.0\.0\.1 — 6 skills · 1 playbook/.test(s)) && info.sites.some((s) => /^localhost — 6 skills/.test(s)), JSON.stringify(info.sites));
    assert.deepEqual(info.names[0], ["open_flight_search()", "dismiss_region_notice()", "set_origin(origin)", "set_destination(destination)", "set_date(date)", "run_search()"], "skills must be listed in flow order");
    assert.ok(info.thumbs >= 8, `expected thumbnails of the learned controls, got ${info.thumbs}`);
    assert.ok(info.learn && info.use);
    assert.ok(info.badges.includes("trusted"), `repeatedly replayed skills should be trusted: ${info.badges.join(",")}`);
    if (process.env.E2E_DUMP) {
      await ext.evaluate("document.querySelectorAll('#skills-root .sk-site')[1] && (document.querySelectorAll('#skills-root .sk-site')[1].open = false); window.scrollTo(0, 0); 1");
      const m = await ext.send("Page.getLayoutMetrics");
      const shot = await ext.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width: Math.min(900, m.cssContentSize.width), height: Math.min(1500, m.cssContentSize.height), scale: 1 } });
      fs.writeFileSync(path.join(process.env.E2E_DUMP, "options-skills-tab.png"), Buffer.from(shot.data, "base64"));
    }
    // toggling a checkbox persists (auto-save) and reaches the service worker
    await ext.evaluate("(() => { const c = document.getElementById('a-learn-use'); c.click(); return c.checked; })()");
    await until(async () => (await ext.evaluate("chrome.storage.local.get('learnUseSkills')")).learnUseSkills === false, { timeout: 5000, what: "the toggle to be saved" });
    const off = await runTask(goalFor("Stockholm", "Oslo", "2027-09-09"));
    record("skills switched off", off);
    assert.equal(off.planner, 0, "with skills switched off nothing may be planned or replayed");
    assert.ok(off.agent >= 10);
    await ext.evaluate("document.getElementById('a-learn-use').click()");
    await until(async () => (await ext.evaluate("chrome.storage.local.get('learnUseSkills')")).learnUseSkills === true, { timeout: 5000, what: "the toggle to be saved back" });
  });

  console.log("─".repeat(92));
  console.log("task".padEnd(40) + "status".padEnd(9) + "agent".padStart(6) + "planner".padStart(9) + "learner".padStart(9) + "seconds".padStart(10));
  for (const r of rows) console.log(r.label.padEnd(40) + r.status.padEnd(9) + String(r.agent).padStart(6) + String(r.planner).padStart(9) + String(r.learner).padStart(9) + r.s.padStart(10));
  console.log("─".repeat(92));
  console.log(`vision checks answered by the daemon stand-in: ${visionChecks}`);
  console.log(`\n${passed} passed, ${failed} failed`);
  ext.close();
} catch (e) {
  failed++;
  console.error("E2E harness error:", e);
}
await cleanup(failed ? 1 : 0);
