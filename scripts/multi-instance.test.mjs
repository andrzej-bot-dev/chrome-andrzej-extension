#!/usr/bin/env node
// multi-instance: hello payload (instance normalisation + generated name), the
// reconnect signature, and acceptTasks=false (preview keeps working, dispatch
// is refused). Stubbed chrome.* + WebSocket, like the other scripts/*.test.mjs.
//   node scripts/multi-instance.test.mjs
import assert from "node:assert/strict";

const store = {};
const handlers = () => ({ addListener() {}, removeListener() {} });
globalThis.chrome = new Proxy({
  storage: {
    local: {
      get: async (k) => { const keys = typeof k === "string" ? [k] : Array.isArray(k) ? k : Object.keys(k || {}); return Object.fromEntries(keys.filter((x) => x in store).map((x) => [x, store[x]])); },
      set: async (o) => { Object.assign(store, o); },
    },
    onChanged: handlers(),
  },
  tabs: new Proxy({}, { get: () => handlers() }),
  runtime: { onMessage: handlers(), onConnect: handlers() },
}, { get: (t, p) => t[p] ?? new Proxy({}, { get: () => handlers() }) });

class FakeWS {
  static OPEN = 1;
  static all = [];
  constructor(url) { this.url = url; this.readyState = 1; this.sent = []; this.l = {}; FakeWS.all.push(this); }
  addEventListener(t, f) { (this.l[t] ||= []).push(f); }
  send(d) { this.sent.push(JSON.parse(d)); }
  close() { this.readyState = 3; }
  fire(t, ev) { (this.l[t] || []).forEach((f) => f(ev)); }
}
globalThis.WebSocket = FakeWS;

let passed = 0;
const t = async (name, fn) => { await fn(); passed++; console.log("ok  " + name); };

const L = await import("../lib/daemon-link.js");
const { TaskIntake } = await import("../lib/taskintake.js");
const { DEFAULTS } = await import("../lib/settings.js");

// (a) hello payload -----------------------------------------------------------
await t("defaults keep the old URL, accept tasks, empty instance", () => {
  assert.equal(DEFAULTS.daemonWsUrl, "ws://127.0.0.1:18880/ws");
  assert.equal(DEFAULTS.instanceName, "");
  assert.equal(DEFAULTS.acceptTasks, true);
});
await t("normalizeInstanceName", () => {
  assert.equal(L.normalizeInstanceName("MacBook Pro"), "macbook-pro");
  assert.equal(L.normalizeInstanceName("  --Mac_Book!  "), "mac-book-");
  assert.equal(L.normalizeInstanceName("pi5"), "pi5");
  assert.equal(L.normalizeInstanceName("ąęł"), "");
  assert.equal(L.normalizeInstanceName(null), "");
  const long = L.normalizeInstanceName("a".repeat(80));
  assert.equal(long.length, 32);
  for (const n of ["MacBook", "x y z", "-lead", "9lives", "a".repeat(50)]) assert.match(L.normalizeInstanceName(n), /^[a-z0-9][a-z0-9-]{0,31}$/);
});
await t("generated name: inst-xxxx hex, persisted and stable", async () => {
  const a = await L.resolveInstanceName({ instanceName: "" });
  assert.match(a, /^inst-[0-9a-f]{4}$/);
  assert.equal(store[L.GENERATED_NAME_KEY], a);
  assert.equal(await L.resolveInstanceName({ instanceName: "" }), a);
  assert.equal(await L.resolveInstanceName({}), a);
});
await t("explicit name wins (normalised) and does not touch the generated one", async () => {
  const gen = store[L.GENERATED_NAME_KEY];
  assert.equal(await L.resolveInstanceName({ instanceName: "MacBook M3" }), "macbook-m3");
  assert.equal(store[L.GENERATED_NAME_KEY], gen);
});
await t("buildHello shape", () => {
  assert.deepEqual(L.buildHello({ token: "T", version: "v", instance: "pi5", acceptTasks: true }), { type: "hello", token: "T", version: "v", instance: "pi5", acceptTasks: true });
  assert.equal(L.buildHello({ token: "T", version: "v", instance: "x", acceptTasks: false }).acceptTasks, false);
});

// (b) reconnect signature -----------------------------------------------------
const base = { daemonWsUrl: "ws://127.0.0.1:18880/ws", browserAgentToken: "tok", instanceName: "pi5", acceptTasks: true };
await t("signature changes for each of the 4 fields, not for others", () => {
  const sig = (o) => L.connectionSignature({ ...base, ...o }, L.normalizeInstanceName({ ...base, ...o }.instanceName));
  const s0 = sig({});
  assert.notEqual(sig({ daemonWsUrl: "ws://mac.local:18880/ws" }), s0);
  assert.notEqual(sig({ browserAgentToken: "tok2" }), s0);
  assert.notEqual(sig({ instanceName: "mac" }), s0);
  assert.notEqual(sig({ acceptTasks: false }), s0);
  assert.equal(sig({ assistantName: "x", maxSteps: 3 }), s0);
});

const mk = (over = {}) => {
  let settings = { ...base, ...over };
  const ti = new TaskIntake({ getSettings: () => settings });
  return { ti, set: (o) => { settings = { ...settings, ...o }; return ti.refresh(); } };
};
await t("refresh: hello carries instance+acceptTasks; unchanged signature = no reconnect; each field change reconnects", async () => {
  FakeWS.all.length = 0;
  const { ti, set } = mk();
  await ti.refresh();
  assert.equal(FakeWS.all.length, 1);
  assert.equal(FakeWS.all[0].url, base.daemonWsUrl);
  FakeWS.all[0].fire("open");
  assert.deepEqual(FakeWS.all[0].sent[0], { type: "hello", token: "tok", version: "0.3.2-multi-instance", instance: "pi5", acceptTasks: true });
  await ti.refresh(); await set({ maxSteps: 5 });
  assert.equal(FakeWS.all.length, 1, "no reconnect when nothing relevant changed");
  let n = 1;
  for (const patch of [{ daemonWsUrl: "ws://mac:18880/ws" }, { browserAgentToken: "tok2" }, { instanceName: "mac" }, { acceptTasks: false }]) {
    await set(patch);
    n++;
    assert.equal(FakeWS.all.length, n, "reconnect for " + Object.keys(patch)[0]);
    assert.equal(FakeWS.all[n - 2].readyState, 3, "old socket closed");
    FakeWS.all[n - 1].fire("open");
  }
  const last = FakeWS.all[n - 1];
  assert.equal(last.url, "ws://mac:18880/ws");
  assert.deepEqual(last.sent[0], { type: "hello", token: "tok2", version: "0.3.2-multi-instance", instance: "mac", acceptTasks: false });
  ti.disconnect();
});
await t("empty instanceName → generated name in hello; empty URL → default", async () => {
  FakeWS.all.length = 0;
  const { ti } = mk({ instanceName: "", daemonWsUrl: "" });
  await ti.refresh();
  FakeWS.all[0].fire("open");
  assert.equal(FakeWS.all[0].url, L.DEFAULT_DAEMON_WS_URL);
  assert.equal(FakeWS.all[0].sent[0].instance, store[L.GENERATED_NAME_KEY]);
  ti.disconnect();
});

// (c) acceptTasks=false: preview stays, dispatch refused ------------------------
await t("acceptTasks=false: connected, shot-req/human-click still routed, task refused", async () => {
  FakeWS.all.length = 0;
  const { ti } = mk({ acceptTasks: false });
  await ti.refresh();
  const ws = FakeWS.all[0];
  ws.fire("open");
  assert.equal(ws.readyState, 1, "stays connected");
  assert.equal(ws.sent[0].acceptTasks, false);
  let started = 0;
  ti.sessions.set = ti.sessions.set.bind(ti.sessions);
  const origSet = ti.sessions.set; ti.sessions.set = (...a) => { started++; return origSet(...a); };
  await ti.onMessage({ type: "task", task: { id: "t1", goal: "open https://example.com", site: "example.com" } });
  assert.equal(started, 0, "no session created");
  assert.equal(ti.sessions.size, 0);
  assert.ok(ws.sent.some((m) => m.type === "log" && m.id === "t1" && /acceptTasks=false/.test(m.msg)));
  // preview/control messages are not gated: they reach lib/stream.js (stubbed chrome makes it fail
  // harmlessly) rather than being dropped by an acceptTasks check
  for (const type of ["shot-req", "human-click"]) {
    await ti.onMessage({ type, id: "x", tabId: 1 }).catch(() => {});
  }
  assert.equal(ws.sent.filter((m) => m.type === "log" && /acceptTasks/.test(m.msg || "")).length, 1, "only the task was refused");
  ti.disconnect();
});
await t("acceptTasks=true: task passes the gate (session is created)", async () => {
  const { ti } = mk({ acceptTasks: true });
  let created = false;
  const origSet = Map.prototype.set;
  ti.sessions = new Map();
  ti.sessions.set = (k, v) => { created = true; throw new Error("stop-here"); };
  await ti.acceptTask({ id: "t2", goal: "open https://example.com", site: "example.com" }).catch((e) => assert.equal(e.message, "stop-here"));
  assert.equal(created, true);
});

console.log(`\n${passed} tests passed`);
process.exit(0);
