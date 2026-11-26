#!/usr/bin/env node
// page-watch-resume-v1: deterministic unit tests for the playbook step
// runner's resume/remediation semantics (lib/playbook.js), supervised typing
// recovery (lib/cdp.js's humanTypeSupervised), and the dismissal playbook's
// credential guardrail (lib/skills-client.js's runDismissalPlaybook). Plain
// assertions + a tiny runner (no test framework dependency), same convention
// as scripts/nav-humanize.test.mjs — run with `node scripts/pagewatch-resume.test.mjs`.
//
// These are "mock cdp" tests: no real Chrome tab, no real page. Runtime.evaluate
// calls are intercepted by matching stable, already-unique substrings of the
// REAL expression strings lib/skills-client.js and lib/playbook.js build (the
// same code path a live run takes) — nothing here re-implements their logic,
// it only supplies canned answers to "what does the page look like right now".
import assert from "node:assert/strict";

globalThis.chrome = { debugger: { onDetach: { addListener() {} }, onEvent: { addListener() {} } } };

const skillsClient = await import("../lib/skills-client.js");
const playbook = await import("../lib/playbook.js");
const { CDPController } = await import("../lib/cdp.js");

let pass = 0, fail = 0;
async function check(name, fn) {
  try { await fn(); pass++; console.log(`  ok — ${name}`); }
  catch (e) { fail++; console.error(`  FAIL — ${name}\n    ${e.stack || e.message}`); }
}

function fakeIntake(skills) {
  const intake = {
    _skillWaiters: new Map(),
    _skillLlmWaiters: new Map(),
    attempts: [],
    skillFetchProfiles: [], // viewport-profiles: every profile id sent on get-domain-skills
    send(msg) {
      if (msg.type === "get-domain-skills") {
        intake.skillFetchProfiles.push(msg.profile); // viewport-profiles: parse the new field
        queueMicrotask(() => skillsClient.resolveDomainSkills(intake, { id: msg.id, skills }));
      } else if (msg.type === "skill-attempt") {
        intake.attempts.push(msg);
      } else if (msg.type === "skill-verify-llm") {
        queueMicrotask(() => skillsClient.resolveSkillVerifyLlm(intake, { id: msg.id, verdict: { answer: "no" } }));
      }
    },
  };
  return intake;
}

const INPUT_X = 111, INPUT_Y = 111;
const DISMISS_X = 333, DISMISS_Y = 333;

function makeSkill({ id, role, status = "trusted", stale = false, x, y, urlPattern }) {
  return { id, role, status, stale, x, y, viewportW: 1536, viewportH: 864, selectorHint: "", cropHash: null, urlPattern: urlPattern || null };
}

// ---------------------------------------------------------------------------
console.log("playbook: (a) RESUME — check() already met skips run() entirely for every step");
{
  await check("input already filled + tab already on the results URL -> zero clicks/keystrokes/key-presses", async () => {
    const calls = [];
    const RESULTS_URL = "https://x.com/search?q=cable";
    globalThis.chrome.tabs = { get: async () => ({ url: RESULTS_URL }) };

    const input = makeSkill({ id: "s1", role: "search_input", x: INPUT_X, y: INPUT_Y });
    const resultsVerif = makeSkill({ id: "s2", role: "results_verification", x: 0, y: 0, urlPattern: "/search/" });
    const intake = fakeIntake([input, resultsVerif]);

    const fakeCdp = {
      async send(tabId, method, params) {
        calls.push({ fn: "send", method });
        if (method !== "Runtime.evaluate") return {};
        const expr = params.expression;
        if (expr === "window.__agentPageWatch ? window.__agentPageWatch.getState() : null") return { result: { value: null } };
        if (expr.includes("__agentPageWatch")) return { result: { value: null } }; // inject/register
        if (expr.includes('!r.width || !r.height')) return { result: { value: { ok: true, x: INPUT_X, y: INPUT_Y, w: 40, h: 20 } } }; // domPresenceCheck
        if (expr.includes("const value = el.isContentEditable")) return { result: { value: { ok: true, value: "cable" } } }; // inputHoldsValue
        return { result: { value: null } };
      },
      async clickAtCoords() { calls.push({ fn: "clickAtCoords" }); },
      async pressKey() { calls.push({ fn: "pressKey" }); return { ok: true }; },
      async humanTypeSupervised() { calls.push({ fn: "humanTypeSupervised" }); return { ok: true }; },
    };
    const tools = { cdp: fakeCdp, getTargetTab: async () => ({ id: 1, url: "https://x.com/" }) };

    const result = await playbook.tryRunSearchPlaybook({ tools, intake, taskId: "t1", domain: "x.com", intent: "search_products", query: "cable", profile: "phone-android" });

    assert.equal(result.ran, true);
    assert.equal(result.verified, true, "url-pattern layer should verify without ever touching results_grid");
    assert.equal(result.landedUrl, RESULTS_URL);
    assert.ok(!calls.some((c) => c.fn === "clickAtCoords"), "FILL/SUBMIT must never click — everything was already satisfied");
    assert.ok(!calls.some((c) => c.fn === "humanTypeSupervised"), "FILL must never type — the input already held the query");
    assert.ok(!calls.some((c) => c.fn === "pressKey"), "SUBMIT must never press Enter — the tab was already on the results URL");
    // viewport-profiles: the active profile id must ride on the get-domain-skills
    // fetch AND on every skill-attempt the playbook reports.
    assert.ok(intake.skillFetchProfiles.includes("phone-android"), "get-domain-skills must carry the active profile id");
    assert.ok(intake.attempts.length > 0 && intake.attempts.every((a) => a.profile === "phone-android"), "every skill-attempt must carry the active profile id");
  });
}

// ---------------------------------------------------------------------------
console.log("playbook: (b) REMEDIATION CYCLE — a blocker appears after FILL, gets dismissed, FILL's postcondition is re-validated, then SUBMIT proceeds");
{
  await check("FOCUS_LOST on first FILL attempt -> dismiss -> re-run FILL -> SUBMIT runs and navigates", async () => {
    const calls = [];
    const START_URL = "https://y.com/";
    const RESULTS_URL = "https://y.com/results?q=widget";
    // The banner is NOT there at page-load (SWEEP's own up-front check must
    // find nothing) — it appears mid-flight, exactly like the spec's "a
    // no-visual overlay starts blocking after typing finished" scenario.
    // humanTypeSupervised's fake below flips dismissSkillVisible=true at
    // the moment it simulates the steal, so remediation is the thing that
    // discovers and clears it, not SWEEP's initial pass.
    const world = { inputValue: "", dismissSkillVisible: false, blockerActive: true, tabUrl: START_URL };
    globalThis.chrome.tabs = { get: async () => ({ url: world.tabUrl }) };

    const input = makeSkill({ id: "s1", role: "search_input", x: INPUT_X, y: INPUT_Y });
    const dismissSkill = makeSkill({ id: "s3", role: "newsletter_close", x: DISMISS_X, y: DISMISS_Y });
    const intake = fakeIntake([input, dismissSkill]);

    const fakeCdp = {
      async send(tabId, method, params) {
        calls.push({ fn: "send", method });
        if (method !== "Runtime.evaluate") return {};
        const expr = params.expression;
        if (expr === "window.__agentPageWatch ? window.__agentPageWatch.getState() : null") {
          // No pagewatch signal needed here — humanTypeSupervised's own
          // run-failure reason is specific enough to classify FOCUS_LOST.
          return { result: { value: null } };
        }
        if (expr.includes("__agentPageWatch")) return { result: { value: null } };
        if (expr === "location.href") return { result: { value: world.tabUrl } };
        if (expr.includes("input[type=password], input[type=email]") && !expr.includes("querySelectorAll(\"button")) {
          return { result: { value: false } }; // dismissalGuardrailBlocks: not a login modal
        }
        if (expr.includes("ocxDismissed")) {
          return { result: { value: { ok: true, marker: "m1" } } }; // fingerprintClickPoint
        }
        if (expr.includes("markerStillHit")) {
          // dismissalSuccessCheck — "gone" once the fake click cleared it
          return { result: { value: { markerStillHit: world.dismissSkillVisible, rendered: world.dismissSkillVisible, url: world.tabUrl } } };
        }
        if (expr.includes('!r.width || !r.height')) {
          // domPresenceCheck — distinguish input vs the dismiss skill by embedded coords
          if (expr.includes(`elementFromPoint(${INPUT_X}, ${INPUT_Y})`)) return { result: { value: { ok: true, x: INPUT_X, y: INPUT_Y, w: 40, h: 20 } } };
          if (expr.includes(`elementFromPoint(${DISMISS_X}, ${DISMISS_Y})`)) {
            return { result: { value: world.dismissSkillVisible ? { ok: true, x: DISMISS_X, y: DISMISS_Y, w: 20, h: 20 } : { ok: false } } };
          }
          return { result: { value: { ok: false } } };
        }
        if (expr.includes("const value = el.isContentEditable")) return { result: { value: { ok: true, value: world.inputValue } } }; // inputHoldsValue
        return { result: { value: null } };
      },
      async clickAtCoords(tabId, x, y) {
        calls.push({ fn: "clickAtCoords", x, y });
        if (x === DISMISS_X && y === DISMISS_Y) { world.dismissSkillVisible = false; world.blockerActive = false; }
      },
      async pressKey() {
        calls.push({ fn: "pressKey" });
        world.tabUrl = RESULTS_URL; // simulate the SPA navigating once Enter actually lands
        return { ok: true };
      },
      async humanTypeSupervised(tabId, text) {
        calls.push({ fn: "humanTypeSupervised" });
        if (world.blockerActive) {
          world.dismissSkillVisible = true; // the banner "appears" at the exact moment the steal happens
          return { ok: false, reason: "focus-lost-recovery-exhausted" };
        }
        world.inputValue = text;
        return { ok: true };
      },
    };
    const tools = { cdp: fakeCdp, getTargetTab: async () => ({ id: 1, url: START_URL }) };

    const result = await playbook.tryRunSearchPlaybook({ tools, intake, taskId: "t2", domain: "y.com", intent: "search_products", query: "widget", profile: "phone-android" });

    assert.equal(result.ran, true);
    assert.equal(result.dismissals.length, 1, "exactly one dismissal should have happened");
    assert.equal(result.dismissals[0].via, "learned");
    const typeCalls = calls.filter((c) => c.fn === "humanTypeSupervised");
    assert.equal(typeCalls.length, 2, "FILL must retry exactly once after the dismissal clears the blocker");
    assert.equal(world.inputValue, "widget", "the retyped value must be correct once the blocker is gone");
    assert.ok(calls.some((c) => c.fn === "pressKey"), "SUBMIT must have run after FILL's postcondition was re-validated as met");
    assert.equal(result.landedUrl, RESULTS_URL, "SUBMIT must have actually navigated");
  });
}

// ---------------------------------------------------------------------------
console.log("humanTypeSupervised: (c) focus stolen mid-burst -> re-focus -> final value is still correct");
{
  await check("a steal right after the first burst recovers via a re-click and finishes with the exact text", async () => {
    const world = { value: "", focused: true, reads: 0 };
    const cdp = Object.create(CDPController.prototype);
    cdp.send = async (tabId, method, params) => {
      if (method === "Input.dispatchKeyEvent" && params.type === "keyDown" && params.text) world.value += params.text;
      if (method === "Input.insertText") world.value += params.text;
      if (method === "Runtime.evaluate" && /mac: \/mac\/i\.test/.test(params.expression)) {
        world.reads++;
        if (world.reads === 1) world.focused = false; // the steal — observed on the very first probe read
        return { result: { value: { ok: true, value: world.value, focused: world.focused, mac: false } } };
      }
      return {};
    };
    cdp.clickAtCoords = async () => { world.focused = true; }; // the supervised recovery's re-click

    const res = await cdp.humanTypeSupervised.call(cdp, 1, "hello world", { fast: true, probeX: 10, probeY: 20 });
    assert.equal(res.ok, true, `expected success, got ${JSON.stringify(res)}`);
    assert.ok(res.recoveries >= 1, "a focus-lost recovery must have been counted");
    assert.equal(world.value, "hello world", "final DOM value must be exactly the intended text despite the mid-burst steal");
  });

  await check("a diverged value (something else got typed in) clears and restarts, bounded by MAX_RECOVERIES", async () => {
    const world = { value: "xx", focused: true, reads: 0 };
    const cdp = Object.create(CDPController.prototype);
    cdp.send = async (tabId, method, params) => {
      if (method === "Input.dispatchKeyEvent" && params.type === "keyDown" && params.text) world.value += params.text;
      if (method === "Input.insertText") world.value += params.text;
      if (method === "Runtime.evaluate" && /mac: \/mac\/i\.test/.test(params.expression)) {
        world.reads++;
        return { result: { value: { ok: true, value: world.value, focused: true, mac: false } } };
      }
      return {};
    };
    cdp.selectAllAndDelete = async () => { world.value = ""; };

    const res = await cdp.humanTypeSupervised.call(cdp, 1, "ok", { fast: true, probeX: 10, probeY: 20 });
    assert.equal(res.ok, true, `expected eventual success, got ${JSON.stringify(res)}`);
    assert.equal(world.value, "ok");
  });
}

// ---------------------------------------------------------------------------
console.log("runDismissalPlaybook: (d) GUARDRAIL — an overlay holding a password/email input is never dismissed, by either layer, and never even attempted/reported");
{
  await check("a learned dismiss skill AND the denylist both back off when the overlay looks like a login modal", async () => {
    const calls = [];
    const dismissSkill = makeSkill({ id: "s4", role: "modal_close", x: DISMISS_X, y: DISMISS_Y });
    const intake = fakeIntake([dismissSkill]);
    const fakeCdp = {
      async send(tabId, method, params) {
        calls.push({ fn: "send", method });
        const expr = params.expression;
        if (expr === "location.href") return { result: { value: "https://z.com/" } };
        // findDenylistBannerTarget's shape is the most specific (also mentions
        // the credential selector via its inlined guardrail) — check it first.
        if (expr.includes("querySelectorAll(\"button, [role='button'], a\")") && expr.includes("ok: true, x: r.left")) {
          return { result: { value: { ok: false } } }; // the only candidate was credential-guarded -> nothing usable
        }
        if (expr.includes("input[type=password], input[type=email]")) {
          return { result: { value: true } }; // dismissalGuardrailBlocks: yes, this is a login modal
        }
        if (expr.includes('!r.width || !r.height')) {
          return { result: { value: { ok: true, x: DISMISS_X, y: DISMISS_Y, w: 20, h: 20 } } }; // domPresenceCheck: it IS visible
        }
        return { result: { value: null } };
      },
      async clickAtCoords() { calls.push({ fn: "clickAtCoords" }); },
    };

    const result = await skillsClient.runDismissalPlaybook(intake, fakeCdp, 1, { taskId: "t3", skills: [dismissSkill], attemptedSkillIds: new Set() });

    assert.equal(result.dismissed, false);
    assert.ok(!calls.some((c) => c.fn === "clickAtCoords"), "the guardrail must prevent the click from ever happening");
    assert.equal(intake.attempts.length, 0, "a guardrail-blocked skill must never even be reported as an attempt");
  });
}

// ---------------------------------------------------------------------------
console.log("finalize attribution: (f) SWEEP failure must never report search_input (review B1 invariant)");
{
  await check("un-dismissable banner at SWEEP -> only dismissal attempts reported, input/submit untouched", async () => {
    const calls = [];
    const START_URL = "https://w.com/";
    const world = { dismissSkillVisible: true, tabUrl: START_URL }; // banner NEVER clears
    globalThis.chrome.tabs = { get: async () => ({ url: world.tabUrl }) };

    const input = makeSkill({ id: "s1", role: "search_input", x: INPUT_X, y: INPUT_Y });
    const dismissSkill = makeSkill({ id: "s3", role: "newsletter_close", x: DISMISS_X, y: DISMISS_Y });
    const intake = fakeIntake([input, dismissSkill]);

    const fakeCdp = {
      async send(tabId, method, params) {
        calls.push({ fn: "send", method });
        if (method !== "Runtime.evaluate") return {};
        const expr = params.expression;
        if (expr === "window.__agentPageWatch ? window.__agentPageWatch.getState() : null") return { result: { value: null } };
        if (expr.includes("__agentPageWatch")) return { result: { value: null } };
        if (expr === "location.href") return { result: { value: world.tabUrl } };
        if (expr.includes("input[type=password], input[type=email]") && !expr.includes("querySelectorAll(\"button")) return { result: { value: false } };
        if (expr.includes("ocxDismissed")) return { result: { value: { ok: true, marker: "m1" } } };
        if (expr.includes("markerStillHit")) return { result: { value: { markerStillHit: world.dismissSkillVisible, rendered: world.dismissSkillVisible, url: world.tabUrl } } };
        if (expr.includes("!r.width || !r.height")) {
          if (expr.includes(`elementFromPoint(${DISMISS_X}, ${DISMISS_Y})`)) return { result: { value: world.dismissSkillVisible ? { ok: true, x: DISMISS_X, y: DISMISS_Y, w: 20, h: 20 } : { ok: false } } };
          return { result: { value: { ok: false } } };
        }
        return { result: { value: null } };
      },
      async clickAtCoords(tabId, x, y) { calls.push({ fn: "clickAtCoords", x, y }); }, // click never clears the banner
      async pressKey() { calls.push({ fn: "pressKey" }); return { ok: true };
      },
      async humanTypeSupervised() { calls.push({ fn: "humanTypeSupervised" }); return { ok: true };
      },
    };
    const tools = { cdp: fakeCdp, getTargetTab: async () => ({ id: 1, url: START_URL }) };

    const result = await playbook.tryRunSearchPlaybook({ tools, intake, taskId: "t-f1", domain: "w.com", intent: "search_products", query: "thing", profile: "phone-android" });

    assert.equal(result.ran, true);
    assert.equal(result.verified, false);
    assert.ok(String(result.reason || "").includes("sweep"), `failure must be attributed to SWEEP, got: ${result.reason}`);
    const skillIds = intake.attempts.map((a) => a.skillId);
    assert.ok(skillIds.length > 0, "the dismissal attempt itself must be reported");
    assert.ok(!skillIds.includes("s1"), "search_input must NOT be reported at all on a SWEEP failure — not even as fail");
    assert.ok(skillIds.every((id) => id === "s3"), "only dismissal attempts should appear");
  });
}

// ---------------------------------------------------------------------------
console.log("finalize attribution: (g) VERIFY failure keeps search_input + submit_button verified:true/success");
{
  await check("URL lands on a NON-results page -> results_verification fails alone", async () => {
    const START_URL = "https://v.com/";
    const NON_RESULTS = "https://v.com/other?q=widget";
    const world = { inputValue: "", tabUrl: START_URL };
    globalThis.chrome.tabs = { get: async () => ({ url: world.tabUrl }) };

    const input = makeSkill({ id: "s1", role: "search_input", x: INPUT_X, y: INPUT_Y });
    const submit = makeSkill({ id: "s2", role: "submit_button", x: 222, y: 222 });
    const resultsVerif = makeSkill({ id: "s4", role: "results_verification", x: 0, y: 0, urlPattern: "/search/" });
    const intake = fakeIntake([input, submit, resultsVerif]);

    const fakeCdp = {
      async send(tabId, method, params) {
        if (method !== "Runtime.evaluate") return {};
        const expr = params.expression;
        if (expr === "window.__agentPageWatch ? window.__agentPageWatch.getState() : null") return { result: { value: null } };
        if (expr.includes("__agentPageWatch")) return { result: { value: null } };
        if (expr.includes("!r.width || !r.height")) {
          if (expr.includes(`elementFromPoint(${INPUT_X}, ${INPUT_Y})`)) return { result: { value: { ok: true, x: INPUT_X, y: INPUT_Y, w: 40, h: 20 } } };
          if (expr.includes("elementFromPoint(222, 222)")) return { result: { value: { ok: true, x: 222, y: 222, w: 60, h: 20 } } };
          return { result: { value: { ok: false } } };
        }
        if (expr.includes("const value = el.isContentEditable")) return { result: { value: { ok: true, value: world.inputValue } } };
        return { result: { value: null } };
      },
      async clickAtCoords() {},
      async pressKey() { world.tabUrl = NON_RESULTS; return { ok: true }; }, // navigates — but NOT to the results pattern
      async humanTypeSupervised(tabId, text) { world.inputValue = text; return { ok: true }; },
    };
    const tools = { cdp: fakeCdp, getTargetTab: async () => ({ id: 1, url: START_URL }) };

    const result = await playbook.tryRunSearchPlaybook({ tools, intake, taskId: "t-g1", domain: "v.com", intent: "search_products", query: "widget", profile: "phone-android" });

    assert.equal(result.ran, true);
    assert.equal(result.verified, false);
    const byId = Object.fromEntries(intake.attempts.map((a) => [a.skillId, a]));
    assert.equal(byId.s1?.verified, true, "search_input must stay verified:true on a VERIFY-stage failure");
    assert.equal(byId.s1?.outcome, "success");
    assert.equal(byId.s2?.verified, true, "submit_button must stay verified:true on a VERIFY-stage failure");
    assert.equal(byId.s2?.outcome, "success");
    assert.equal(byId.s4?.verified, false, "results_verification owns the VERIFY failure");
    assert.equal(byId.s4?.outcome, "fail");
  });
}

// ---------------------------------------------------------------------------
console.log("dismissal round-2: (h) fingerprint + success-check use the LIVE presence point (B3: drift vs stale skill coords)");
{
  await check("28px drift between skill coords and live presence -> both evals must use the LIVE point", async () => {
    const LIVE_X = 361, LIVE_Y = 333; // skill sits at (333,333), presence drifted +28px
    const seen = { fingerprintPoint: null, successPoint: null };
    const dismissSkill = makeSkill({ id: "s5", role: "newsletter_close", x: DISMISS_X, y: DISMISS_Y });
    const intake = fakeIntake([dismissSkill]);
    const fakeCdp = {
      async send(tabId, method, params) {
        if (method !== "Runtime.evaluate") return {};
        const expr = params.expression;
        if (expr.includes("ocxDismissed")) {
          const m = expr.match(/elementFromPoint\((\d+), (\d+)\)/);
          seen.fingerprintPoint = m ? `${m[1]},${m[2]}` : null;
          return { result: { value: { ok: true, marker: "m1" } } };
        }
        if (expr.includes("markerStillHit")) {
          // success-check interpolates coords as consts (px/py), not inline literals
          const m = expr.match(/const px = (\d+), py = (\d+)/);
          seen.successPoint = m ? `${m[1]},${m[2]}` : null;
          return { result: { value: { markerStillHit: false, rendered: false, url: "https://z.com/" } } };
        }
        if (expr.includes("input[type=password], input[type=email]") && !expr.includes("querySelectorAll(\"button")) return { result: { value: false } };
        if (expr.includes("!r.width || !r.height")) return { result: { value: { ok: true, x: LIVE_X, y: LIVE_Y, w: 20, h: 20 } } }; // LIVE drifted coords
        if (expr === "location.href") return { result: { value: "https://z.com/" } };
        return { result: { value: null } };
      },
      async clickAtCoords(tabId, x, y) {},
    };

    const result = await skillsClient.runDismissalPlaybook(intake, fakeCdp, 1, { taskId: "t-h1", skills: [dismissSkill], attemptedSkillIds: new Set() });

    assert.equal(result.dismissed, true);
    assert.equal(seen.fingerprintPoint, `${LIVE_X},${LIVE_Y}`, "fingerprint must mark the LIVE presence point");
    assert.equal(seen.successPoint, `${LIVE_X},${LIVE_Y}`, "post-click hit-test must query the SAME live point — stale skill coords resurrect the vacuous pass (B3)");
  });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
