#!/usr/bin/env node
// tab-stream frames — end-to-end check in a REAL browser.
//
// Runs real tasks through the extension (flight-search fixture, scripted
// stand-in model, stand-in daemon — same setup as learn-e2e.mjs) while the
// stand-in daemon asks for stream frames far faster than the real one does
// (every E2E_SHOT_MS, default 150 ms), so frames keep landing on top of the
// task's own screenshots (learning crops, replay look-checks). Every page the
// fixture serves gets four coloured squares fixed to the viewport corners; a
// frame is RIGHT when it shows them in its own four corners — a frame of a tab
// left scaled/shifted by overlapping captures, of the wrong part of a scrolled
// page, or of the real window instead of the emulated viewport, does not.
//
//   for each profile (desktop, phone-android):
//     1. first visit       model-driven, learning crops on every action
//     2. similar task      skill replay (look-checks poll the screen ~10x/s)
//     3. form below the fold   the page is scrolled 1500px while frames are taken
//   then, on a plain (non-task) tab: the viewport gains an infobar's worth of
//   height and loses it again (the debugger infobar going away and coming
//   back) — frames must keep one size and keep coming.
//
// Asserted: every frame sent carries viewportWidth/Height, its bitmap is that
// viewport x dsf, a task's frames all have one size, no frame is wrong — and
// every task gets done (taking frames must not get in the way of the task: a
// screenshot in flight on an emulated tab makes clicks land elsewhere).
//
// The extension is loaded from a temporary COPY whose daemon URL points at this
// script's stand-in (the real one is hard-wired to :18880, where a real daemon
// may be running).
//
//   node scripts/e2e/stream-capture-e2e.mjs
//   env: CHROME_BIN, E2E_EXT_SRC=<extension checkout to test, default: this one>, E2E_OUT=<dir for frames + summary.json>,
//        E2E_SHOT_MS, E2E_PROFILES=desktop,phone-android (none: plain tab only), E2E_PORT_BASE (5 ports from here, default 4470), E2E_HEADFUL=1 (+ E2E_NATIVE_DPR on a HiDPI screen), E2E_TOUCH=1 (see PROFILES), E2E_TASK_TIMEOUT (ms per task, default 180000), E2E_DEADLINE (ms for the whole run, default 900000), E2E_VERBOSE=1, E2E_SW_LOG=1
// Bounded: every wait has a deadline (CDP commands, HTTP calls, tasks, the run as a whole), and however the run
// ends — pass, fail, deadline, SIGINT/SIGTERM — Chrome is killed and the temporary profile + extension copy removed.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { startFixture } from "./fixture-site.mjs";
import { startMockLlm } from "./mock-llm.mjs";
import { startWsServer } from "./mini-ws.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const EXT_SRC = path.resolve(process.env.E2E_EXT_SRC || REPO);
const PORT_BASE = Number(process.env.E2E_PORT_BASE) || 4470;
const [SITE_PORT, FIXTURE_PORT, LLM_PORT, CDP_PORT, DAEMON_PORT] = [0, 1, 2, 3, 4].map((i) => PORT_BASE + i);
const SITE = `http://127.0.0.1:${SITE_PORT}/`;
const SHOT_MS = Number(process.env.E2E_SHOT_MS) || 150;
const VERBOSE = !!process.env.E2E_VERBOSE;
const TASK_TIMEOUT = Number(process.env.E2E_TASK_TIMEOUT) || 180000;
const DEADLINE = Number(process.env.E2E_DEADLINE) || 900000;
const CDP_TIMEOUT = 15000;  // one DevTools command of this script
const HTTP_TIMEOUT = 10000; // one call to Chrome's /json endpoints
const NATIVE_DPR = Number(process.env.E2E_NATIVE_DPR) || 1; // device pixel ratio of a non-emulated tab (headless: 1)
const TOKEN = "e2e-token";
const OUT = path.resolve(process.env.E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), "andrzej-stream-e2e-out-")));

// (the daemon owns the profile catalog and sends the entry with the task — this is its phone-android entry)
// …except for touch, which is off unless E2E_TOUCH=1: with a touch profile the extension turns on
// Emulation.setEmitTouchEventsForMouse, and Chrome (149) then never acknowledges
// Input.dispatchMouseEvent{mousePressed} — the task's first click hangs for good (tool.click; same on
// main, nothing to do with frames). What matters to the stream is the emulated device viewport, which
// is all there without touch. With E2E_TOUCH=1 the run fails at that click, in bounded time.
const TOUCH = !!process.env.E2E_TOUCH;
const PROFILES = {
  desktop: null,
  "phone-android": {
    id: "phone-android", native: false, cssViewport: { width: 412, height: 915 }, dsf: 2, mobile: true, touch: TOUCH, ...(TOUCH ? { maxTouchPoints: 5 } : {}),
    screenWidth: 412, screenHeight: 915,
    uaTemplate: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{MAJOR}.0.0.0 Mobile Safari/537.36",
    uaMetadata: { platform: "Android", platformVersion: "14.0.0", mobile: true, model: "Pixel 8", architecture: "", bitness: "64", wow64: false },
  },
};
const profileIds = (process.env.E2E_PROFILES || "desktop,phone-android").split(",").map((s) => s.trim()).filter((s) => s && s !== "none");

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
    this.ready = new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`DevTools socket ${wsUrl} did not open in ${CDP_TIMEOUT}ms`)), CDP_TIMEOUT);
      this.ws.addEventListener("open", () => { clearTimeout(timer); res(); });
      this.ws.addEventListener("error", () => { clearTimeout(timer); rej(new Error(`DevTools socket ${wsUrl} failed`)); });
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      const w = this.waiters.get(msg.id);
      if (w) { this.waiters.delete(msg.id); msg.error ? w.rej(new Error(msg.error.message)) : w.res(msg.result); }
    });
  }
  send(method, params = {}, timeout = CDP_TIMEOUT) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => { this.waiters.delete(id); rej(new Error(`${method} not answered in ${timeout}ms`)); }, timeout);
      this.waiters.set(id, { res: (v) => { clearTimeout(timer); res(v); }, rej: (e) => { clearTimeout(timer); rej(e); } });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (e) { clearTimeout(timer); this.waiters.delete(id); rej(e); }
    });
  }
  async evaluate(expression) {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch { /* gone */ } }
}

// ------------------------------------------------------------------ boot
const chromeBin = process.env.CHROME_BIN || ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].find((p) => fs.existsSync(p));
if (!chromeBin) { console.log("SKIP: no Chrome found (set CHROME_BIN)."); process.exit(0); }
if (spawnSync("python3", ["-I", "-c", "import PIL"]).status !== 0) { console.log("SKIP: python3 with Pillow is needed to look at the frames."); process.exit(0); }

const work = fs.mkdtempSync(path.join(os.tmpdir(), "andrzej-stream-e2e-"));
const profileDir = path.join(work, "profile"), extDir = path.join(work, "ext");
fs.mkdirSync(profileDir);
fs.cpSync(EXT_SRC, extDir, { recursive: true, filter: (src) => !/(^|\/)(\.[^/]+|node_modules|scripts)(\/|$)/.test(path.relative(EXT_SRC, src)) });
{
  const file = path.join(extDir, "lib/taskintake.js");
  const src = fs.readFileSync(file, "utf8");
  const patched = src.replace('"ws://127.0.0.1:18880/ws"', `"ws://127.0.0.1:${DAEMON_PORT}/ws"`);
  if (patched === src) { console.error("could not point the extension copy at the stand-in daemon (WS_URL not found)"); process.exit(2); }
  fs.writeFileSync(file, patched);
}
fs.mkdirSync(OUT, { recursive: true });

// The fixture, behind a proxy that pins a coloured square to each viewport corner — and declares a
// device-width viewport, like any site made for phones: without it an emulated phone lays the page
// out 980px wide and scales it down (marks included), and the task's clicks miss their targets.
const VIEWPORT_META = `<meta name="viewport" content="width=device-width, initial-scale=1, minimum-scale=1">`;
const MARKS = `<div aria-hidden="true" style="position:fixed;inset:0;pointer-events:none;z-index:2147483647">`
  + `<i style="position:absolute;left:0;top:0;width:40px;height:40px;background:#f0f"></i><i style="position:absolute;right:0;top:0;width:40px;height:40px;background:#0ff"></i>`
  + `<i style="position:absolute;left:0;bottom:0;width:40px;height:40px;background:#ff0"></i><i style="position:absolute;right:0;bottom:0;width:40px;height:40px;background:#0f0"></i></div>`;
const fixture = await startFixture(FIXTURE_PORT);
const site = http.createServer(async (req, res) => {
  try {
    const up = await fetch(`http://127.0.0.1:${FIXTURE_PORT}${req.url}`, { headers: req.headers.cookie ? { cookie: req.headers.cookie } : {} });
    let body = await up.text();
    const type = up.headers.get("content-type") || "text/html; charset=utf-8";
    if (/html/.test(type) && body) {
      body = body.includes("</body>") ? body.replace("</body>", `${MARKS}</body>`) : body + MARKS;
      body = /<head[^>]*>/i.test(body) ? body.replace(/<head[^>]*>/i, (m) => m + VIEWPORT_META) : VIEWPORT_META + body;
    }
    res.writeHead(up.status, { "content-type": type, "cache-control": "no-store" });
    res.end(body);
  } catch (e) { res.writeHead(502); res.end(String(e)); }
});
await new Promise((r) => site.listen(SITE_PORT, "127.0.0.1", r));
const llm = await startMockLlm(LLM_PORT, { verbose: VERBOSE });

// stand-in daemon
let daemonConn = null, shotSink = null;
const inbox = [];
const listeners = new Set();
const openSpans = new Map(); // sid -> {task, name, cat, at}
const daemon = await startWsServer(DAEMON_PORT, "/ws", (conn) => {
  daemonConn = conn;
  conn.onMessage = (text) => {
    let msg; try { msg = JSON.parse(text); } catch { return; }
    if (msg.type === "shot") {
      if (msg.reason === "vision_check") conn.send({ type: "vision_result", id: msg.id, verdict: { answer: "NO — an ordinary page, no captcha." } });
      else shotSink?.(msg);
      return;
    }
    if (msg.type === "get-domain-skills") { conn.send({ type: "domain-skills", id: msg.id, skills: [] }); return; }
    if (msg.type === "get-domain-context") { conn.send({ type: "domain-context", id: msg.id, domain: msg.domain, text: "" }); return; }
    // (the spans a task has open say what it was doing, should it never finish — see runTask)
    if (msg.type === "trace-open") { openSpans.set(msg.sid, { task: msg.id, name: msg.name, cat: msg.cat, at: Date.now() }); return; }
    if (msg.type === "trace-close") { openSpans.delete(msg.sid); return; }
    if (msg.type === "trace" || msg.type === "tabs") return;
    inbox.push(msg);
    for (const l of listeners) l(msg);
    if (VERBOSE && (msg.type === "log" || msg.type === "result")) console.log(`  [ext:${msg.type}] ${String(msg.msg || JSON.stringify(msg.result || "")).replace(/\s+/g, " ").slice(0, 220)}`);
  };
});

const chrome = spawn(chromeBin, [
  `--user-data-dir=${profileDir}`, `--remote-debugging-port=${CDP_PORT}`,
  "--no-first-run", "--no-default-browser-check", "--disable-default-apps", "--disable-search-engine-choice-screen",
  "--password-store=basic", // (no OS keyring: where one is installed but locked, every network request of a fresh profile waits on it forever)
  "--disable-features=Translate,OptimizationHints,MediaRouter,DialMediaRouteProvider",
  `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`,
  "--window-size=1536,960", "--disable-gpu-vsync", "--disable-frame-rate-limit",
  ...(process.env.E2E_HEADFUL ? [] : ["--headless=new"]),
  "about:blank",
], { stdio: ["ignore", "ignore", VERBOSE ? "inherit" : "ignore"] });

const chromeGone = new Promise((r) => chrome.once("exit", r));
let cleaning = false;
async function cleanup(code) {
  if (cleaning) return;
  cleaning = true;
  clearTimeout(deadline);
  setTimeout(() => process.exit(code), 15000).unref(); // (whatever below gets stuck — the run still ends)
  try { daemonConn?.close(); } catch { /* ignore */ }
  try { chrome.kill("SIGTERM"); } catch { /* ignore */ }
  await Promise.race([
    Promise.allSettled([fixture.close(), llm.close(), daemon.close(), new Promise((r) => { site.closeAllConnections?.(); site.close(r); })]),
    sleep(3000), // (a kept-alive proxy→fixture connection must not hold the exit)
  ]);
  if (!(await Promise.race([chromeGone.then(() => true), sleep(4000).then(() => false)]))) {
    try { chrome.kill("SIGKILL"); } catch { /* ignore */ }
    await Promise.race([chromeGone, sleep(2000)]);
  }
  await sleep(300);
  try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* best-effort */ }
  process.exit(code);
}
/** Write what there is to summary.json and end the run. */
function abort(code, error) {
  console.error(`\nERROR: ${error}`);
  try { fs.writeFileSync(path.join(OUT, "summary.json"), JSON.stringify({ ...summary, problems, error }, null, 2)); } catch { /* ignore */ }
  return cleanup(code);
}
const deadline = setTimeout(() => abort(3, `the run did not finish in ${DEADLINE}ms`), DEADLINE);
process.on("SIGINT", () => cleanup(130));
process.on("SIGTERM", () => cleanup(143)); // (`timeout` sends this — Chrome and the temp dir must not outlive the script)

// ------------------------------------------------------------------ frames
let reqSeq = 0;
/** Ask for frames of `tabId` every SHOT_MS until stop() — replies are saved under OUT/<label>/. */
function streamFrames(label, tabId) {
  const dir = path.join(OUT, label);
  fs.mkdirSync(dir, { recursive: true });
  const shots = [];
  const mine = new Set();
  shotSink = (msg) => {
    if (!mine.has(msg.reqId)) return;
    const b64 = msg.jpegB64 || msg.pngB64 || null;
    const file = msg.ok && b64 ? `${String(shots.length).padStart(4, "0")}.${msg.fmt === "png" ? "png" : "jpg"}` : null;
    if (file) fs.writeFileSync(path.join(dir, file), Buffer.from(b64, "base64"));
    shots.push({ ok: !!msg.ok, error: msg.error || null, file, fmt: msg.fmt, vw: msg.viewportWidth ?? null, vh: msg.viewportHeight ?? null, profile: msg.profile || null, dsf: msg.dsf || null });
  };
  const ask = () => { const reqId = `shot-${++reqSeq}`; mine.add(reqId); daemonConn.send({ type: "shot-req", reqId, tabId, format: "jpeg", quality: 50 }); };
  ask();
  const timer = setInterval(ask, SHOT_MS);
  return { shots, dir, stop: async () => { clearInterval(timer); await sleep(400); shotSink = null; } };
}

/** Look at the saved frames: pixel size, and which of the four corner marks sit in the frame's corners
 *  (sampled 20 CSS px in from each: inside a 40 px mark with or without a 15 px scrollbar beside it). */
const LOOK = `
import sys, json, os
from PIL import Image
MARKS = [(255, 0, 255), (0, 255, 255), (255, 255, 0), (0, 255, 0)]
out = {}
d = sys.argv[1]
widths = json.loads(sys.argv[2])
for name in sorted(os.listdir(d)):
    if not name.endswith(('.jpg', '.png')): continue
    im = Image.open(os.path.join(d, name)).convert('RGB')
    w, h = im.size
    i = max(2, round(20 * w / widths[name])) if widths.get(name) else 20
    pts = [(i, i), (w - 1 - i, i), (i, h - 1 - i), (w - 1 - i, h - 1 - i)]
    marks = [sum((a - b) ** 2 for a, b in zip(im.getpixel(p), m)) ** 0.5 < 90 for p, m in zip(pts, MARKS)]
    ext = im.resize((64, 64)).getextrema()
    out[name] = {'w': w, 'h': h, 'marks': marks, 'blank': all(hi - lo < 16 for lo, hi in ext)}
print(json.dumps(out))
`;
function lookAt(dir, cssWidths) {
  const r = spawnSync("python3", ["-I", "-c", LOOK, dir, JSON.stringify(cssWidths)], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 120000 });
  if (r.status !== 0) throw new Error(`frame analysis failed: ${r.error?.message || r.stderr}`);
  return JSON.parse(r.stdout);
}

const problems = [];
const summary = { extension: EXT_SRC, shotIntervalMs: SHOT_MS, runs: [] };
/** Sort a run's frames into right / blank / wrong and check sizes against the viewport reported with each. */
function judge(label, run, { expect = null, topOnly = false } = {}) {
  const ok = run.shots.filter((s) => s.ok);
  const seen = lookAt(run.dir, Object.fromEntries(ok.filter((s) => s.vw > 0).map((s) => [s.file, s.vw])));
  const sizes = new Map(), errors = new Map();
  let right = 0, blank = 0, wrong = 0, noDims = 0, sizeMismatch = 0;
  const wrongFiles = [];
  for (const s of run.shots.filter((x) => !x.ok)) { const k = String(s.error).replace(/\d+/g, "N").slice(0, 70); errors.set(k, (errors.get(k) || 0) + 1); }
  for (const s of ok) {
    const f = seen[s.file];
    const key = `${f.w}x${f.h}`;
    sizes.set(key, (sizes.get(key) || 0) + 1);
    if (!(s.vw > 0) || !(s.vh > 0)) noDims++;
    else {
      const scale = f.w / s.vw;
      if (Math.abs(f.h - s.vh * scale) > 2 + scale || Math.abs(scale - (s.dsf || NATIVE_DPR)) > 0.02) sizeMismatch++;
    }
    // (topOnly: the frame is the top part of the viewport by design — only the top marks are in its corners)
    const marksOk = topOnly ? f.marks[0] && f.marks[1] : f.marks.every(Boolean);
    if (marksOk) right++;
    else if (f.blank) blank++;
    else { wrong++; wrongFiles.push(s.file); }
  }
  const row = {
    label, ...(run.task ? { task: run.task } : {}), requests: run.shots.length, frames: ok.length, right, blank, wrong, withoutViewport: noDims, sizeMismatch,
    sizes: Object.fromEntries(sizes), viewports: [...new Set(ok.map((s) => `${s.vw}x${s.vh}${s.profile ? ` ${s.profile}@${s.dsf}` : ""}`))],
    errors: Object.fromEntries(errors), wrongFiles: wrongFiles.slice(0, 12),
  };
  summary.runs.push(row);
  console.log(`  frames: ${ok.length}/${run.shots.length} requests · right ${right} · blank ${blank} · WRONG ${wrong} · without viewport ${noDims} · size≠viewport ${sizeMismatch}`);
  console.log(`  sizes: ${JSON.stringify(row.sizes)} · viewports: ${JSON.stringify(row.viewports)}`);
  if (errors.size) console.log(`  not sent: ${JSON.stringify(row.errors)}`);
  if (wrongFiles.length) console.log(`  wrong frames: ${run.dir}/{${wrongFiles.slice(0, 12).join(",")}}`);
  const bad = (msg) => { problems.push(`${label}: ${msg}`); console.log(`  ✗ ${msg}`); };
  if (run.task && run.task !== "done") bad(`the task ended "${run.task}" (what the model saw: ${path.join(run.dir, "model.json")})`);
  if (ok.length < 5) bad(`only ${ok.length} frames`);
  if (wrong) bad(`${wrong} wrong frame(s)`);
  if (noDims) bad(`${noDims} frame(s) without viewportWidth/Height`);
  if (sizeMismatch) bad(`${sizeMismatch} frame(s) whose bitmap is not the reported viewport`);
  if (sizes.size > 1) bad(`frames of ${sizes.size} different sizes: ${[...sizes.keys()].join(", ")}`);
  if (expect && [...sizes.keys()].some((k) => k !== expect)) bad(`expected ${expect} frames`);
  return row;
}

try {
  const devtools = async (what, method = "GET") => (await fetch(`http://127.0.0.1:${CDP_PORT}/json/${what}`, { method, signal: AbortSignal.timeout(HTTP_TIMEOUT) })).json();
  await until(() => devtools("version").then((v) => !!v.Browser, () => false), { timeout: 60000, what: "Chrome DevTools endpoint" });
  const targets = () => devtools("list").catch(() => []);
  const extTarget = await until(async () => (await targets()).find((t) => /^chrome-extension:\/\/[a-p]{32}\/background\.js$/.test(t.url)), { timeout: 60000, what: "the extension's service worker" });
  const extId = /^chrome-extension:\/\/([a-p]{32})\//.exec(extTarget.url)[1];
  const browser = (await devtools("version")).Browser;
  const opened = await devtools(`new?chrome-extension://${extId}/options/options.html`, "PUT");
  const ext = new Cdp(opened.webSocketDebuggerUrl);
  await ext.ready;
  await until(() => ext.evaluate("location.href.startsWith('chrome-extension://') && typeof chrome !== 'undefined' && !!chrome.storage && !!chrome.storage.local").catch(() => false), { what: "the options page" });
  await ext.evaluate(`chrome.storage.local.set(${JSON.stringify({
    backendMode: "direct", directProvider: "openai", directModel: "mock-model",
    providerKeys: { openai: "sk-e2e" }, providerBaseUrls: { openai: `http://127.0.0.1:${LLM_PORT}/v1` },
    providerModels: { openai: "mock-model" },
    browserAgentToken: TOKEN, learnEnabled: true, learnUseSkills: true,
    _maxStepsBumpedV2: true, _maxStepsBumpedV3: true, _parkedOpenClawV1: true, maxSteps: 60,
  })})`);
  if (process.env.E2E_SW_LOG) { // the service worker's console, for debugging a run
    const sw = new Cdp(extTarget.webSocketDebuggerUrl);
    await sw.ready;
    sw.ws.addEventListener("message", (ev) => {
      const m = JSON.parse(ev.data);
      if (m.method === "Runtime.consoleAPICalled") console.log(`  [sw] ${m.params.args.map((x) => x.value ?? x.description ?? "").join(" ").slice(0, 300)}`);
    });
    await sw.send("Runtime.enable");
  }
  const hello = await until(() => inbox.find((m) => m.type === "hello"), { timeout: 60000, what: "the extension to connect to the stand-in daemon" });
  console.log(`${browser} · extension ${hello.version} from ${EXT_SRC}\nframes every ${SHOT_MS} ms → ${OUT}\n`);
  summary.browser = browser; summary.version = hello.version;

  let taskSeq = 0;
  /** Dispatch a task like the daemon would, streaming its tab from the moment the extension names it. */
  async function runTask(label, goal, profileId) {
    const id = `e2e-${++taskSeq}`;
    let run = null;
    const t0 = Date.now();
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { listeners.delete(l); reject(new Error(`task ${id} timed out after ${TASK_TIMEOUT}ms`)); }, TASK_TIMEOUT);
      const l = (msg) => {
        if (msg.id !== id) return;
        if (msg.type === "task-tab" && !run) run = streamFrames(label, msg.tabId);
        if (msg.type === "result") { clearTimeout(timer); listeners.delete(l); resolve(msg); }
      };
      listeners.add(l);
    });
    const profile = PROFILES[profileId];
    daemonConn.send({ type: "task", task: { id, goal, policy: { actionDelay: [40, 90], pageDwell: [120, 260], dwellScroll: false }, ...(profile ? { profileId, profile } : {}) } });
    let result;
    try { result = await done; }
    catch (e) {
      // Do not leave it running into the rest of the run: cancel, stop asking for frames.
      const stuck = [...openSpans.values()].filter((sp) => sp.task === id).map((sp) => `${sp.cat ? `${sp.cat}:` : ""}${sp.name} (${((Date.now() - sp.at) / 1000).toFixed(0)}s)`);
      daemonConn.send({ type: "cancel", id });
      await run?.stop();
      const frames = run ? run.shots.filter((x) => x.ok).length : 0;
      const notSent = [...new Set((run ? run.shots : []).filter((x) => !x.ok).map((x) => String(x.error).replace(/\d+/g, "N").slice(0, 70)))];
      throw new Error(`${label}: ${e.message} — ${frames} frame(s) streamed meanwhile${notSent.length ? ` (not sent: ${notSent.join("; ")})` : ""}; open spans: ${stuck.join(" > ") || "none"}`);
    }
    await run?.stop();
    console.log(`▶ ${label} — task ${result.status} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    if (!run) throw new Error("the extension never named the task's tab");
    run.task = result.status;
    // A task that did not get there: keep what the model was told and said, next to the frames.
    if (result.status !== "done") fs.writeFileSync(path.join(run.dir, "model.json"), JSON.stringify(llm.calls.filter((c) => c.at >= t0).map((c) => ({ kind: c.kind, told: c.lastUser, said: c.reply })), null, 1));
    await sleep(1500); // the learning pass / tab cleanup of this task must not run into the next one
    return run;
  }
  const goalFor = (from, to, date) => `Go to ${SITE} and search flights from ${from} to ${to} departing ${date}, then report the cheapest price.`;

  for (const profileId of profileIds) {
    const expect = PROFILES[profileId] ? `${PROFILES[profileId].cssViewport.width * PROFILES[profileId].dsf}x${PROFILES[profileId].cssViewport.height * PROFILES[profileId].dsf}` : null;
    judge(`${profileId}/1-first-visit`, await runTask(`${profileId}/1-first-visit`, goalFor("Stockholm", "Warsaw", "2026-12-12"), profileId), { expect });
    judge(`${profileId}/2-replay`, await runTask(`${profileId}/2-replay`, goalFor("Gothenburg", "Krakow", "2027-01-05"), profileId), { expect });
    fixture.state.tall = true;
    judge(`${profileId}/3-scrolled`, await runTask(`${profileId}/3-scrolled`, goalFor("Oslo", "Rome", "2027-02-10"), profileId), { expect });
    fixture.state.tall = false;
    console.log("");
  }

  // A plain tab (no task): the viewport gains an infobar's worth of height, then loses it again.
  {
    const label = "plain-tab/infobar-flip";
    const tabTarget = await devtools(`new?${SITE}`, "PUT");
    const page = new Cdp(tabTarget.webSocketDebuggerUrl);
    await page.ready;
    await until(() => page.evaluate("document.readyState === 'complete'").catch(() => false), { what: "the plain tab to load" });
    const tabId = await until(() => ext.evaluate(`chrome.tabs.query({}).then((tabs) => (tabs.find((t) => t.url === ${JSON.stringify(SITE)} && t.active) || {}).id || 0)`), { what: "the plain tab's id" });
    const { windowId, bounds } = await page.send("Browser.getWindowForTarget", { targetId: tabTarget.id });
    const inner = () => page.evaluate("innerHeight");
    const run = streamFrames(label, tabId);
    await sleep(2500);
    const h0 = await inner(); // (measured with the stream's debugger session — and its infobar — already there)
    await page.send("Browser.setWindowBounds", { windowId, bounds: { height: bounds.height + 56 } });
    await until(async () => (await inner()) === h0 + 56, { what: "the viewport to grow" });
    const atGrow = run.shots.length;
    await sleep(2500);
    const duringFlip = run.shots.slice(atGrow).filter((s) => s.ok).length;
    await page.send("Browser.setWindowBounds", { windowId, bounds: { height: bounds.height } });
    await until(async () => (await inner()) === h0, { what: "the viewport to shrink back" });
    const atBack = run.shots.length;
    await sleep(6000); // (a frame in flight across the resize may be lost — the ones after it must come)
    const afterFlip = run.shots.slice(atBack).filter((s) => s.ok).length;
    await run.stop();
    if (VERBOSE) console.log(run.shots.map((x) => (x.ok ? "F" : /in flight for this tab$/.test(x.error) ? "." : `[${x.error}]`)).join(""));
    console.log(`▶ ${label} — viewport height ${h0} → ${h0 + 56} → ${h0} (${duringFlip} frames while taller, ${afterFlip} after)`);
    // (while taller, a frame kept at its size ends 56px above the bottom marks — so only the top marks are checked here)
    judge(label, run, { topOnly: true });
    for (const [n, when] of [[duringFlip, "while the viewport was taller"], [afterFlip, "after the viewport shrank back"]]) {
      if (!n) { problems.push(`${label}: no frame ${when}`); console.log(`  ✗ no frame ${when}`); }
    }
    page.close();
  }

  fs.writeFileSync(path.join(OUT, "summary.json"), JSON.stringify({ ...summary, problems }, null, 2));
  console.log(`\n${problems.length ? `FAILED — ${problems.length} problem(s):\n  ${problems.join("\n  ")}` : "PASSED — every frame showed its tab's viewport and said how big it is"}`);
  await cleanup(problems.length ? 1 : 0);
} catch (e) {
  if (VERBOSE) console.error(e.stack);
  await abort(2, String(e.message || e));
}
