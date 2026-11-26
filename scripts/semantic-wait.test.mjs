#!/usr/bin/env node
// action-fast-semantic-wait: deterministic unit tests for cdp.waitForExpected
// (the semantic postcondition primitive) and clickByRef's fallback ladder
// (_semanticSettle). Plain assertions + a tiny runner, same convention as
// scripts/pagewatch-resume.test.mjs — run with
//   node scripts/semantic-wait.test.mjs
//
// "Mock cdp" tests: no real Chrome tab. waitForExpected issues exactly one
// Runtime.evaluate per poll; the stub returns a canned page observation, so we
// drive the probe through its real matching/stability/timeout logic without
// re-implementing any of it. Covers the four required scenarios:
//   (a) hidden/background tab (probe is synchronous — never rAF-gated)
//   (b) a disappearing spinner  ({gone:selector})
//   (c) a stale selector that never appears (clean timeout + reason)
//   (d) no DOM mutation at all   (the _semanticSettle fallback ladder engages)
import assert from "node:assert/strict";

globalThis.chrome = { debugger: { onDetach: { addListener() {} }, onEvent: { addListener() {} } } };

const { CDPController } = await import("../lib/cdp.js");

let pass = 0, fail = 0;
async function check(name, fn) {
  try { await fn(); pass++; console.log(`  ok — ${name}`); }
  catch (e) { fail++; console.error(`  FAIL — ${name}\n    ${e.stack || e.message}`); }
}

// Build a mock CDPController whose send() returns the i-th scripted page
// observation, recording every expression it was asked to evaluate.
function mockCdp(observations) {
  const cdp = Object.create(CDPController.prototype);
  cdp._polls = 0;
  cdp._expressions = [];
  cdp.send = async (tabId, method, params) => {
    if (method !== "Runtime.evaluate") return {};
    cdp._expressions.push(params.expression);
    const idx = Math.min(cdp._polls, observations.length - 1);
    cdp._polls++;
    return { result: { value: observations[idx] } };
  };
  return cdp;
}

console.log("waitForExpected: (a) hidden/background tab — probe is synchronous, never rAF-gated");
{
  await check("resolves ok on a backgrounded tab without ever evaluating requestAnimationFrame", async () => {
    // A hidden tab would hang forever on an rAF-based wait. Model the selector
    // present from the first poll; require the default 2 stable polls.
    const cdp = mockCdp([
      { url: "https://x.com/results", selectorFound: true, selectorVisible: true, selectorText: "10 flights" },
    ]);
    const r = await cdp.waitForExpected.call(cdp, 1, { selector: ".flight", visible: true }, { pollMs: 5, timeoutMs: 2000 });
    assert.equal(r.ok, true, `expected ok, got ${JSON.stringify(r)}`);
    assert.equal(r.matched, true);
    assert.ok(cdp._expressions.length >= 2, "needs >=2 stable polls");
    assert.ok(cdp._expressions.every((e) => !/requestAnimationFrame/.test(e)), "probe must NEVER use requestAnimationFrame (hidden-tab safe)");
  });
}

console.log("waitForExpected: (b) disappearing spinner — {gone:selector}");
{
  await check("waits out a spinner present for the first polls, returns ok once it is gone & stable", async () => {
    const cdp = mockCdp([
      { url: "u", goneAbsent: false }, // spinner still up
      { url: "u", goneAbsent: false },
      { url: "u", goneAbsent: true },  // gone
      { url: "u", goneAbsent: true },  // gone (stable #2)
    ]);
    const r = await cdp.waitForExpected.call(cdp, 1, { gone: ".spinner" }, { pollMs: 5, timeoutMs: 2000, stable: 2 });
    assert.equal(r.ok, true, `expected ok, got ${JSON.stringify(r)}`);
    assert.equal(r.reason, "ok");
    assert.ok(cdp._polls >= 4, "should have polled through the spinner-present phase");
  });

  await check("a spinner that never leaves times out with reason still-present", async () => {
    const cdp = mockCdp([{ url: "u", goneAbsent: false }]);
    const r = await cdp.waitForExpected.call(cdp, 1, { gone: ".spinner" }, { pollMs: 5, timeoutMs: 120, stable: 2 });
    assert.equal(r.ok, false);
    assert.equal(r.reason, "still-present");
  });
}

console.log("waitForExpected: (c) stale/false selector that never appears — clean timeout + reason + evidence");
{
  await check("times out with reason selector-missing and returns the observed evidence", async () => {
    const cdp = mockCdp([{ url: "https://x.com/here", selectorFound: false, selectorVisible: false, selectorText: "" }]);
    const t0 = Date.now();
    const r = await cdp.waitForExpected.call(cdp, 1, { selector: ".will-never-exist" }, { pollMs: 10, timeoutMs: 150 });
    assert.equal(r.ok, false, `expected timeout, got ${JSON.stringify(r)}`);
    assert.equal(r.matched, false);
    assert.equal(r.reason, "selector-missing");
    assert.ok(r.waitedMs >= 100, `should have waited ~the full budget, got ${r.waitedMs}`);
    assert.equal(r.observed.url, "https://x.com/here", "timeout must carry the last observed page state for the LLM");
    assert.ok(Date.now() - t0 >= 100);
  });

  await check("an empty expect object short-circuits to empty-expect (never spins)", async () => {
    const cdp = mockCdp([{ url: "u" }]);
    const r = await cdp.waitForExpected.call(cdp, 1, {}, { pollMs: 5, timeoutMs: 500 });
    assert.equal(r.ok, false);
    assert.equal(r.reason, "empty-expect");
    assert.equal(cdp._polls, 0, "must not poll at all for an empty expect");
  });
}

console.log("_semanticSettle: (d) no DOM mutation — the fallback ladder engages (expect -> urlChanged -> network-idle)");
{
  await check("an expect that times out with the URL unchanged falls through to a bounded network-idle and reports expect_timeout", async () => {
    const cdp = Object.create(CDPController.prototype);
    const order = [];
    // expect never matches; urlChanged never matches; network-idle is the last rung.
    cdp.waitForExpected = async (tabId, expect) => {
      if (expect && expect.urlChanged) { order.push("urlChanged"); return { ok: false, matched: false, waitedMs: 1, reason: "url-unchanged", observed: { url: "same" } }; }
      order.push("expect"); return { ok: false, matched: false, waitedMs: 1, reason: "selector-missing", observed: { url: "same" } };
    };
    cdp.waitForNetworkIdle = async () => { order.push("network-idle"); };
    const res = await cdp._semanticSettle.call(cdp, 1, { expect: { selector: ".x" }, baseline: { url: "same" }, isLink: false });
    assert.equal(res.waitOutcome, "expect_timeout", `expected expect_timeout, got ${JSON.stringify(res)}`);
    assert.deepEqual(order, ["expect", "urlChanged", "network-idle"], "ladder order must be expect -> urlChanged -> network-idle");
  });

  await check("no expect on a non-link settles via a short network-idle (dom-settle), not a blind wait", async () => {
    const cdp = Object.create(CDPController.prototype);
    let idleArgs = null;
    cdp.waitForNetworkIdle = async (tabId, quietMs, timeoutMs) => { idleArgs = { quietMs, timeoutMs }; };
    const res = await cdp._semanticSettle.call(cdp, 1, { expect: null, baseline: { url: "u" }, isLink: false });
    assert.equal(res.waitOutcome, "dom-settle");
    assert.ok(idleArgs && idleArgs.timeoutMs <= 800, `dom-settle must be short (<=800ms), got ${JSON.stringify(idleArgs)}`);
  });

  await check("no expect on a link uses urlChanged as the default postcondition", async () => {
    const cdp = Object.create(CDPController.prototype);
    cdp.waitForExpected = async (tabId, expect) => {
      assert.ok(expect.urlChanged, "link default must be urlChanged");
      return { ok: true, matched: true, waitedMs: 1, reason: "ok", observed: { url: "new" } };
    };
    const res = await cdp._semanticSettle.call(cdp, 1, { expect: null, baseline: { url: "old" }, isLink: true });
    assert.equal(res.waitOutcome, "url-changed");
    assert.equal(res.reason, "ok");
  });
}

console.log(`\n=== ${pass}/${pass + fail} passed ===`);
if (fail) process.exit(1);
