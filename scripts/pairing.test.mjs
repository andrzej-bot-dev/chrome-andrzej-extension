#!/usr/bin/env node
// Device pairing: redeemPair/pairDevice against a mocked fetch + chrome.storage.
//   node scripts/pairing.test.mjs
import assert from "node:assert/strict";

const store = {};
globalThis.chrome = {
  storage: {
    local: {
      get: async (k) => { const keys = typeof k === "string" ? [k] : Array.isArray(k) ? k : Object.keys(k || {}); return Object.fromEntries(keys.filter((x) => x in store).map((x) => [x, store[x]])); },
      set: async (o) => { Object.assign(store, o); },
    },
  },
};

let passed = 0;
const t = async (name, fn) => { await fn(); passed++; console.log("ok  " + name); };

const P = await import("../lib/pairing.js");
const { saveSettings, loadSettings, DEFAULTS } = await import("../lib/settings.js");

const calls = [];
const mkFetch = (res) => async (url, init) => {
  calls.push({ url, init });
  if (res instanceof Error) throw res;
  return { status: res.status, ok: res.status >= 200 && res.status < 300, json: async () => res.body };
};
const run = (res, code = "K7M2-XQ49", settings = { instanceName: "pi5" }) => {
  calls.length = 0;
  return P.pairDevice({ base: "https://tabs.andrzej.party/", code, settings, saveSettings, fetchImpl: mkFetch(res) });
};

await t("defaults: pairBase = PAIR_DEFAULT_BASE", () => {
  assert.equal(DEFAULTS.pairBase, P.PAIR_DEFAULT_BASE);
  assert.equal(P.PAIR_DEFAULT_BASE, "https://tabs.andrzej.party");
});
await t("(a) success: settings saved with wsUrl+token, body has code+instance", async () => {
  const r = await run({ status: 200, body: { wsUrl: "wss://tabs.andrzej.party/ws", token: "tok123" } });
  assert.equal(r.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://tabs.andrzej.party/api/pair/redeem");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].init.body), { code: "K7M2-XQ49", instance: "pi5" });
  const s = await loadSettings();
  assert.equal(s.daemonWsUrl, "wss://tabs.andrzej.party/ws");
  assert.equal(s.browserAgentToken, "tok123");
  assert.equal(s.pairBase, "https://tabs.andrzej.party");
  assert.equal(r.message, "✅ Sparowano — połączono jako pi5 przez wss://tabs.andrzej.party/ws");
});
await t("success with empty instanceName sends the generated inst-xxxx", async () => {
  await run({ status: 200, body: { wsUrl: "wss://x/ws", token: "t" } }, "k7m2xq49", { instanceName: "" });
  assert.match(JSON.parse(calls[0].init.body).instance, /^inst-[0-9a-f]{4}$/);
});
await t("(b) 400: inline error, settings NOT overwritten", async () => {
  const before = JSON.stringify(store);
  const r = await run({ status: 400, body: { error: "invalid or expired code" } });
  assert.equal(r.ok, false);
  assert.equal(r.message, "❌ Kod nieprawidłowy lub wygasł");
  assert.equal(JSON.stringify(store), before);
});
await t("(c) 429: rate-limit message, settings untouched", async () => {
  const before = JSON.stringify(store);
  const r = await run({ status: 429, body: {} });
  assert.equal(r.ok, false);
  assert.equal(r.message, "❌ Zbyt wiele prób — spróbuj za 10 min");
  assert.equal(JSON.stringify(store), before);
});
await t("(d) network error: message with base, settings untouched", async () => {
  const before = JSON.stringify(store);
  const r = await run(new TypeError("fetch failed"));
  assert.equal(r.ok, false);
  assert.equal(r.message, "❌ Brak połączenia z https://tabs.andrzej.party");
  assert.equal(JSON.stringify(store), before);
});
await t("(e) malformed code never hits the network", async () => {
  for (const bad of ["", "abc", "K7M2", "K7M2-XQ4", "K7M2-XQ4!"]) {
    const r = await run({ status: 200, body: { wsUrl: "w", token: "t" } }, bad);
    assert.equal(r.ok, false, bad);
    assert.equal(r.kind, "format");
    assert.equal(calls.length, 0, bad);
  }
});
await t("200 with a broken body is an error, not a save", async () => {
  const before = JSON.stringify(store);
  const r = await run({ status: 200, body: { wsUrl: "wss://x" } });
  assert.equal(r.ok, false);
  assert.equal(JSON.stringify(store), before);
});
await t("normalizePairCode: uppercase + auto dash, max 9", () => {
  assert.equal(P.normalizePairCode("k7m2xq49zz"), "K7M2-XQ49");
  assert.equal(P.normalizePairCode("k7m"), "K7M");
  assert.equal(P.normalizePairCode("k7m2-xq"), "K7M2-XQ");
});

console.log(`\n${passed} passed`);
