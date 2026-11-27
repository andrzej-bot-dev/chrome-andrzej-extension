#!/usr/bin/env node
// viewport-profiles: deterministic unit tests for the profile resolver/applier
// (lib/profiles.js), the profile threading + catalog caching in the skills
// client (lib/skills-client.js), and the emulated-frame capture path
// (lib/stream.js). Plain assertions + a tiny runner, same convention as
// scripts/pagewatch-resume.test.mjs — run with `node scripts/viewport-profiles.test.mjs`.
//
// "mock cdp/chrome" tests: no real Chrome, no real page. A recorder cdp.send
// captures the exact CDP commands applyProfile emits; a mock chrome.debugger
// feeds canned screenshot data to the stream capture path.
import assert from "node:assert/strict";

let pass = 0, fail = 0;
async function check(name, fn) {
  try { await fn(); pass++; console.log(`  ok — ${name}`); }
  catch (e) { fail++; console.error(`  FAIL — ${name}\n    ${e.stack || e.message}`); }
}

// ---- the daemon's exact profile catalog (ground-truth shapes, 4 entries) ----
const DESKTOP = { id: "desktop", label: "Pulpit", native: true, cssViewport: { width: 1504, height: 732 }, dsf: 1, mobile: false, touch: false, screenWidth: 1536, screenHeight: 864, uaTemplate: null, uaMetadata: null };
const DESKTOP_1366 = { id: "desktop-1366", label: "Pulpit 1366", native: false, cssViewport: { width: 1366, height: 768 }, dsf: 1, mobile: false, touch: false, screenWidth: 1366, screenHeight: 768, uaTemplate: null, uaMetadata: null };
const PHONE = {
  id: "phone-android", label: "Telefon (Android)", native: false,
  cssViewport: { width: 412, height: 915 }, dsf: 2, mobile: true, touch: true, maxTouchPoints: 5,
  screenWidth: 412, screenHeight: 915,
  uaTemplate: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{MAJOR}.0.0.0 Mobile Safari/537.36",
  uaMetadata: { platform: "Android", platformVersion: "14.0.0", mobile: true, model: "Pixel 8", architecture: "", bitness: "64", wow64: false },
};
const TABLET = {
  id: "tablet-android", label: "Tablet (Android)", native: false,
  cssViewport: { width: 800, height: 1280 }, dsf: 2, mobile: true, touch: true, maxTouchPoints: 5,
  screenWidth: 800, screenHeight: 1280,
  uaTemplate: "Mozilla/5.0 (Linux; Android 14; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{MAJOR}.0.0.0 Safari/537.36",
  uaMetadata: { platform: "Android", platformVersion: "14.0.0", mobile: false, model: "Pixel Tablet", architecture: "", bitness: "64", wow64: false },
};
const CATALOG = [DESKTOP, DESKTOP_1366, PHONE, TABLET];

// navigator must exist before lib/profiles.js reads it (realChromeMajor reads
// it at CALL time, so this is enough). Node 24 exposes navigator as a read-only
// getter, so install our mock via defineProperty (the inner object stays
// mutable — the regex-fallback test flips userAgentData on it).
const MOCK_NAV = {
  userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
  userAgentData: { brands: [{ brand: "Chromium", version: "141" }, { brand: "Not=A?Brand", version: "24" }, { brand: "Google Chrome", version: "141" }] },
};
Object.defineProperty(globalThis, "navigator", { value: MOCK_NAV, configurable: true, writable: true });

const profiles = await import("../lib/profiles.js");
const skillsClient = await import("../lib/skills-client.js");

function recorderCdp() {
  const sends = [];
  return { sends, async send(tabId, method, params) { sends.push({ method, params }); return {}; } };
}
const byMethod = (sends, m) => sends.filter((s) => s.method === m);

// ---------------------------------------------------------------------------
console.log("resolveUserAgent: (a) {MAJOR} substitution + CH metadata from the real brand list");
{
  await check("phone UA: {MAJOR} -> real Chrome major (userAgentData brands), metadata from catalog facts", () => {
    const ua = profiles.resolveUserAgent(PHONE);
    assert.ok(ua, "non-null for a profile with a uaTemplate");
    assert.equal(ua.userAgent, "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36");
    assert.equal(ua.userAgentMetadata.platform, "Android");
    assert.equal(ua.userAgentMetadata.mobile, true);
    assert.equal(ua.userAgentMetadata.model, "Pixel 8");
    // every brand version-matched to the real major, brand NAMES preserved
    assert.deepEqual(ua.userAgentMetadata.brands.map((b) => b.brand), ["Chromium", "Not=A?Brand", "Google Chrome"]);
    assert.ok(ua.userAgentMetadata.brands.every((b) => b.version === "141"), "brands version-matched to the real major");
    assert.deepEqual(ua.userAgentMetadata.fullVersionList, ua.userAgentMetadata.brands);
  });

  await check("tablet UA: no 'Mobile' token, CH mobile:false (real tablets send Sec-CH-UA-Mobile: ?0)", () => {
    const ua = profiles.resolveUserAgent(TABLET);
    assert.ok(!/Mobile/.test(ua.userAgent), "tablet UA string must not carry the Mobile token");
    assert.equal(ua.userAgentMetadata.mobile, false);
    assert.equal(ua.userAgentMetadata.model, "Pixel Tablet");
  });

  await check("uaTemplate:null (desktop / desktop-1366) -> null (keep the real UA, no override)", () => {
    assert.equal(profiles.resolveUserAgent(DESKTOP), null);
    assert.equal(profiles.resolveUserAgent(DESKTOP_1366), null);
  });

  await check("regex fallback when userAgentData is unavailable -> minimal single Chromium brand", () => {
    const saved = globalThis.navigator.userAgentData;
    globalThis.navigator.userAgentData = undefined;
    try {
      const ua = profiles.resolveUserAgent(PHONE);
      assert.ok(/Chrome\/141\.0\.0\.0/.test(ua.userAgent), "major still parsed from navigator.userAgent");
      assert.deepEqual(ua.userAgentMetadata.brands, [{ brand: "Chromium", version: "141" }]);
    } finally { globalThis.navigator.userAgentData = saved; }
  });
}

// ---------------------------------------------------------------------------
console.log("applyProfile: (b) desktop normalizes (clear/disable, no overrides); emulated profiles override");
{
  await check("desktop (native) on a fresh tab: clearDeviceMetrics + disable touch, NO setDeviceMetrics/UA override", async () => {
    const cdp = recorderCdp();
    const res = await profiles.applyProfile(cdp, 9001, DESKTOP); // fresh tabId — never overrode
    assert.equal(res.native, true);
    assert.equal(byMethod(cdp.sends, "Emulation.clearDeviceMetricsOverride").length, 1);
    assert.equal(byMethod(cdp.sends, "Emulation.setTouchEmulationEnabled")[0].params.enabled, false);
    assert.equal(byMethod(cdp.sends, "Emulation.setDeviceMetricsOverride").length, 0, "desktop must not set device metrics");
    assert.equal(byMethod(cdp.sends, "Emulation.setUserAgentOverride").length, 0, "a never-overridden tab must not touch the UA on normalize");
  });

  await check("phone: setDeviceMetricsOverride + UA override + touch(enabled,maxTouchPoints) + emitTouchForMouse", async () => {
    const cdp = recorderCdp();
    const res = await profiles.applyProfile(cdp, 9002, PHONE);
    assert.equal(res.native, false);
    const dm = byMethod(cdp.sends, "Emulation.setDeviceMetricsOverride")[0].params;
    assert.equal(dm.mobile, true); assert.equal(dm.width, 412); assert.equal(dm.height, 915);
    assert.equal(dm.deviceScaleFactor, 2); assert.equal(dm.screenWidth, 412);
    assert.equal(dm.screenOrientation.type, "portraitPrimary");
    const ua = byMethod(cdp.sends, "Emulation.setUserAgentOverride")[0].params;
    assert.ok(/Mobile/.test(ua.userAgent)); assert.equal(ua.platform, "Android");
    assert.equal(ua.userAgentMetadata.mobile, true);
    assert.equal(ua.acceptLanguage, undefined, "acceptLanguage must be left untouched (omitted)");
    const touch = byMethod(cdp.sends, "Emulation.setTouchEmulationEnabled")[0].params;
    assert.equal(touch.enabled, true); assert.equal(touch.maxTouchPoints, 5);
    assert.equal(byMethod(cdp.sends, "Emulation.setEmitTouchEventsForMouse").length, 1);
  });

  await check("desktop-1366: metrics-only — device metrics set, but NO UA override (uaTemplate null), touch disabled", async () => {
    const cdp = recorderCdp();
    await profiles.applyProfile(cdp, 9003, DESKTOP_1366);
    const dm = byMethod(cdp.sends, "Emulation.setDeviceMetricsOverride")[0].params;
    assert.equal(dm.mobile, false); assert.equal(dm.width, 1366); assert.equal(dm.height, 768);
    assert.equal(byMethod(cdp.sends, "Emulation.setUserAgentOverride").length, 0, "desktop-1366 must keep the real desktop UA");
    assert.equal(byMethod(cdp.sends, "Emulation.setTouchEmulationEnabled")[0].params.enabled, false);
    assert.equal(byMethod(cdp.sends, "Emulation.setEmitTouchEventsForMouse").length, 0);
  });

  await check("normalize AFTER an emulated UA override on the SAME tab restores the real UA", async () => {
    const cdp = recorderCdp();
    await profiles.applyProfile(cdp, 9004, PHONE); // overrides UA on tab 9004
    cdp.sends.length = 0;
    await profiles.applyProfile(cdp, 9004, DESKTOP); // normalize
    const uaCalls = byMethod(cdp.sends, "Emulation.setUserAgentOverride");
    assert.equal(uaCalls.length, 1, "a previously-overridden tab MUST be restored on normalize (stale-phone-UA defense)");
    assert.equal(uaCalls[0].params.userAgent, globalThis.navigator.userAgent, "restored to the real UA");
  });
}

// ---------------------------------------------------------------------------
console.log("skills-client: (c) profile threading + catalog caching");
{
  function fakeIntake() {
    const intake = {
      _skillWaiters: new Map(), _skillLlmWaiters: new Map(), sent: [],
      send(msg) {
        intake.sent.push(msg);
        if (msg.type === "get-domain-skills") {
          queueMicrotask(() => skillsClient.resolveDomainSkills(intake, { id: msg.id, skills: [], profiles: CATALOG }));
        }
      },
    };
    return intake;
  }

  await check("get-domain-skills carries the active profile id; the catalog on the reply is cached + lookupable", async () => {
    const intake = fakeIntake();
    await skillsClient.fetchDomainSkills(intake, "x.com", null, "tablet-android");
    const fetchMsg = intake.sent.find((m) => m.type === "get-domain-skills");
    assert.equal(fetchMsg.profile, "tablet-android");
    assert.equal(skillsClient.getProfile(intake, "phone-android")?.id, "phone-android");
    assert.equal(skillsClient.getProfile(intake, "desktop")?.native, true);
    assert.equal(skillsClient.getProfile(intake, "nope"), null);
  });

  await check("reportSkillAttempt threads profile + the new viewport_mismatch outcome", () => {
    const intake = fakeIntake();
    skillsClient.reportSkillAttempt(intake, { skillId: "s1", taskId: "t", verified: false, outcome: "viewport_mismatch", profile: "phone-android" });
    const msg = intake.sent.find((m) => m.type === "skill-attempt");
    assert.equal(msg.profile, "phone-android");
    assert.equal(msg.outcome, "viewport_mismatch");
  });

  await check("runCheapCheckChain stamps the active profile onto the attempt it reports", async () => {
    const intake = fakeIntake();
    const cdp = { async send(tabId, method, params) {
      if (method === "Runtime.evaluate" && params.expression.includes("!r.width || !r.height")) {
        return { result: { value: { ok: true, x: 10, y: 10, w: 5, h: 5 } } }; // domPresenceCheck match
      }
      return { result: { value: null } };
    } };
    const skill = { id: "sc", role: "search_input", status: "trusted", stale: false, x: 10, y: 10, selectorHint: "", cropHash: null };
    await skillsClient.runCheapCheckChain(intake, cdp, 1, skill, "t", { actedEarly: true, profile: "desktop-1366" });
    const a = intake.sent.filter((m) => m.type === "skill-attempt").pop();
    assert.equal(a.profile, "desktop-1366");
  });
}

// ---------------------------------------------------------------------------
console.log("stream.js: (d) emulated frames show the device viewport + carry profile/dsf; desktop frames stay plain");
{
  const TAB = 7777;
  // Mock chrome before importing lib/stream.js (it pulls lib/cdp.js, whose
  // module scope registers chrome.debugger.onDetach).
  const debuggerCalls = [];
  globalThis.chrome = {
    debugger: {
      onDetach: { addListener() {} }, onEvent: { addListener() {} },
      async sendCommand(_t, method, params) {
        debuggerCalls.push({ method, params });
        if (method === "Page.captureScreenshot") return { data: "ZmFrZQ==" };
        if (method === "Runtime.evaluate") return { result: { value: { w: 1504, h: 732 } } }; // getViewportSize (desktop path)
        return {};
      },
    },
    tabs: {
      async get() { return { id: TAB, url: "https://x.com/", active: true, windowId: 1 }; },
      async query() { return []; },
      onCreated: { addListener() {} }, onRemoved: { addListener() {} }, onUpdated: { addListener() {} }, onActivated: { addListener() {} },
    },
    storage: { session: { get: async () => ({}), set: async () => {} }, local: { get: async () => ({}) } },
    runtime: { sendMessage: async () => {} },
  };

  const stream = await import("../lib/stream.js");
  const { liveAttachedTabs } = await import("../lib/cdp.js");

  const shots = [];
  stream.init({ send: (m) => { if (m.type === "shot") shots.push(m); } });
  stream.markTaskTab(TAB, true, "task1");  // task-owned
  liveAttachedTabs.add(TAB);               // already attached, so captureViaDebugger won't try to attach

  async function waitShot() {
    const start = shots.length;
    await new Promise((resolve) => {
      const iv = setInterval(() => { if (shots.length > start) { clearInterval(iv); resolve(); } }, 5);
    });
    return shots[shots.length - 1];
  }

  await check("non-desktop (phone) frame: a plain capture under the device-metrics override; payload has profile+dsf", async () => {
    stream.setStreamTabProfile(TAB, PHONE);
    debuggerCalls.length = 0;
    stream.handleShotReq({ reqId: "r1", tabId: TAB });
    const shot = await waitShot();
    const cap = debuggerCalls.find((c) => c.method === "Page.captureScreenshot");
    // No clip: under the override a plain capture IS the device viewport, and a
    // clip is in document coordinates — {x:0,y:0} showed the top of the page
    // however far it was scrolled (scripts/stream-capture.test.mjs has the rest).
    assert.equal(cap.params.clip, undefined);
    assert.equal(shot.profile, "phone-android");
    assert.equal(shot.dsf, 2);
    assert.equal(shot.viewportWidth, 412);
    assert.equal(shot.viewportHeight, 915);
  });

  await check("desktop (native) frame: no clip, no profile/dsf — the capture path is unchanged", async () => {
    stream.setStreamTabProfile(TAB, DESKTOP); // native -> clears the record
    debuggerCalls.length = 0;
    stream.handleShotReq({ reqId: "r2", tabId: TAB });
    const shot = await waitShot();
    const cap = debuggerCalls.find((c) => c.method === "Page.captureScreenshot");
    assert.equal(cap.params.clip, undefined, "desktop capture must not pass a clip");
    assert.equal(shot.profile, undefined, "desktop frame must not carry a profile field");
    assert.equal(shot.dsf, undefined, "desktop frame must not carry a dsf field");
    assert.equal(shot.viewportWidth, 1504, "desktop frame keeps the getViewportSize-probed CSS viewport");
  });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
