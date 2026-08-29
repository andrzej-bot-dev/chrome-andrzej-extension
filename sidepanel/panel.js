// Side panel — THIN VIEW. All logic (WS to OpenClaw, agent loop,
// transcripts) lives in the service worker; the panel only renders and sends
// commands via Port. The panel is tied to a tab group (?group=<id>) — it exists
// only on tabs in that group, and the agent keeps working when the panel disappears.

import { renderMarkdown } from "./md.js";

const $ = (id) => document.getElementById(id);
const chatEl = $("chat");

let groupId = Number(new URLSearchParams(location.search).get("group"));
let port = null;
let currentModel = "";
let assistantName = "assistant";     // bot name from settings (e.g. "Andrzej")
let modelSelected = false;           // true when a valid model is chosen
let lastAppliedModel = "";            // track what was sent to avoid duplicate select-backend
let pendingBubble = null;          // streaming response bubble
const chips = new Map();           // id -> chip handle (browser actions)
const srvChips = new Map();        // itemId -> chip handle (server tools)
const approvalCards = new Map();   // id -> approval card
const errorLog = [];                // rolling error log for modal

// ---------------------------------------------------------------- rendering

function scrollDown() { chatEl.scrollTop = chatEl.scrollHeight; }

function formatTimestamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function addMsg(role, text) {
  const wrap = document.createElement("div");
  wrap.className = `msg ${role}`;
  if (role !== "system") {
    const header = document.createElement("div");
    header.className = "msg-header";
    const who = document.createElement("span");
    who.className = "who";
    who.textContent = role === "user" ? "You" : `${assistantName}${currentModel ? " · " + currentModel : ""}`;
    if (role === "assistant") who.style.opacity = "0.5";
    header.appendChild(who);
    const ts = document.createElement("span");
    ts.className = "timestamp";
    ts.textContent = formatTimestamp();
    header.appendChild(ts);
    wrap.appendChild(header);
  }
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  if (role === "assistant") bubble.innerHTML = renderMarkdown(text);
  else bubble.textContent = text;
  wrap.appendChild(bubble);
  // Copy button (shown on hover)
  if (role !== "system" && text) {
    const copyBtn = document.createElement("button");
    copyBtn.className = "copy-btn";
    copyBtn.title = "Copy message";
    copyBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
    copyBtn.addEventListener("click", () => {
      navigator.clipboard.writeText(text).then(() => {
        copyBtn.classList.add("copied");
        setTimeout(() => copyBtn.classList.remove("copied"), 1500);
      });
    });
    wrap.appendChild(copyBtn);
  }
  chatEl.appendChild(wrap);
  scrollDown();
  return bubble;
}

function addChipEl(label, why, status = "…") {
  const chip = document.createElement("div");
  chip.className = "action-chip";
  const top = document.createElement("div");
  top.className = "label";
  const lab = document.createElement("span");
  lab.textContent = label;
  top.appendChild(lab);
  const st = document.createElement("span");
  st.className = "status";
  st.textContent = status;
  top.appendChild(st);
  chip.appendChild(top);
  // Why text below
  if (why) {
    const w = document.createElement("span");
    w.className = "why";
    w.textContent = why;
    chip.appendChild(w);
  }

  chatEl.appendChild(chip);
  scrollDown();
  return {
    el: chip,
    setResult(ok, note, fullError) {
      chip.classList.add(ok ? "ok" : "fail");
      st.textContent = note || (ok ? "ok" : "error");
      // On error: show modal with full details when chip is clicked
      if (!ok) {
        chip.style.cursor = "pointer";
        chip.addEventListener("click", () => showErrorModal(fullError || note || "Unknown error", label));
      }
      scrollDown();
    },
  };
}

function systemNote(text) { addMsg("system", text); }

function showErrorModal(errorText, context) {
  const modal = $("error-modal");
  const log = $("error-log");
  const ts = formatTimestamp();
  log.textContent = `[${ts}] ${context || "Error"}\n\n${errorText}`;
  modal.classList.remove("hidden");
}

$("btn-close-modal")?.addEventListener("click", () => $("error-modal").classList.add("hidden"));
$("error-modal")?.addEventListener("click", (e) => {
  if (e.target === $("error-modal")) $("error-modal").classList.add("hidden");
});

function addShot(dataUrl) {
  const bubble = addMsg("system", "");
  bubble.textContent = "";
  const img = document.createElement("img");
  img.src = dataUrl;
  img.className = "shot-thumb";
  img.style.margin = "0 auto";
  bubble.appendChild(img);
  scrollDown();
}

// ---- Debug drawer (bottom of sidebar): live timeline of what the agent is doing ----
let dbgLlmStartAt = 0;
function dbgFmtMs(ms) { return ms == null ? "?" : (ms >= 10000 ? `${Math.round(ms / 1000)}s` : `${(ms / 1000).toFixed(1)}s`); }
function dbgAdd(cls, text) {
  const log = $("dbg-log");
  if (!log) return;
  const el = document.createElement("div");
  el.className = `dbg-row dbg-${cls}`;
  const ts = document.createElement("span");
  ts.className = "t";
  ts.textContent = new Date().toTimeString().slice(0, 8);
  el.appendChild(ts);
  el.appendChild(document.createTextNode(text));
  log.appendChild(el);
  while (log.children.length > 400) log.removeChild(log.firstChild);
  if (!$("#debug-drawer").classList.contains("collapsed")) log.scrollTop = log.scrollHeight;
}
function onDbg(msg) {
  switch (msg.kind) {
    case "llm_start":
      dbgLlmStartAt = Date.now();
      dbgAdd("llm", `LLM #${msg.step + 1} start${msg.step ? ` (round-trip ${msg.step})` : ""}`);
      break;
    case "llm_first":
      dbgAdd("llm", `  ↳ first ${msg.phase} token after ${dbgFmtMs(msg.afterMs)}`);
      break;
    case "llm_done": {
      dbgLlmStartAt = 0;
      const live = $("dbg-live");
      if (live) live.textContent = "";
      const parts = [`total ${dbgFmtMs(msg.totalMs)}`];
      if (msg.ttfbMs != null) parts.push(`TTFB ${dbgFmtMs(msg.ttfbMs)}`);
      if (msg.thinkMs != null) parts.push(`🧠 ${dbgFmtMs(msg.thinkMs)}`);
      if (msg.streamMs != null) parts.push(`stream ${dbgFmtMs(msg.streamMs)}`);
      parts.push(`ctx ~${msg.ctxK}k tok`, `out ${msg.outChars} ch`);
      dbgAdd(msg.totalMs > 20000 ? "wait" : "llm", `LLM #${msg.step + 1} done · ${parts.join(" · ")}`);
      break;
    }
    case "act": dbgAdd("act", `${msg.tool} · ${dbgFmtMs(msg.ms)} · ${msg.ok ? "ok" : "FAIL"}`); break;
    case "wait": dbgAdd("wait", `⏳ ${msg.why} · ${dbgFmtMs(msg.ms)}`); break;
    case "snap": dbgAdd("snap", `snapshot (${msg.kind}) · ${(msg.chars / 1000).toFixed(1)}k ch`); break;
    case "compact": dbgAdd("info", `🧹 compact @ ~${msg.usedK}k / ${msg.limitK}k tok`); break;
    case "progress": dbgAdd("info", `▸ ${msg.label}`); break;
  }
}
$("dbg-bar")?.addEventListener("click", (e) => {
  if (e.target.id === "dbg-clear") { $("dbg-log").innerHTML = ""; return; }
  $("#debug-drawer").classList.toggle("collapsed");
});

function setWorking(on, label) {
  $("working").classList.toggle("hidden", !on);
  if (label) $("working-label").textContent = label;
  $("btn-send").disabled = !!on;
  if (!on && dbgLlmStartAt) {
    dbgLlmStartAt = 0;
    const live = $("dbg-live");
    if (live) live.textContent = "";
  }
}

function onPartial(fullText, activityOnly) {
  if (dbgLlmStartAt) {
    const el = Math.round((Date.now() - dbgLlmStartAt) / 1000);
    const live = $("dbg-live");
    if (live) live.textContent = activityOnly
      ? `LLM… ${el}s · 🧠 thinking`
      : `LLM… ${el}s · ${(((fullText || "").length) / 1000).toFixed(1)}k ch`;
  }
  let cut = fullText.split(/```(?:browser|json)/)[0];
  // Also strip bare (unfenced) JSON action blocks the model may emit without
  // fences — cut at the start of the line so partial JSON never flashes in the bubble.
  const bareMatch = cut.match(/\n[ \t]*\{\s*"tool"\s*:/);
  if (bareMatch) {
    cut = cut.slice(0, bareMatch.index + 1);
  } else if (/^\s*\{\s*"tool"\s*:/.test(cut)) {
    cut = "";
  }
  if (!pendingBubble) pendingBubble = addMsg("assistant", "");
  pendingBubble.innerHTML = renderMarkdown(cut);
  scrollDown();
}

function onAssistantFinal(text) {
  if (pendingBubble) {
    pendingBubble.innerHTML = renderMarkdown(text);
    pendingBubble = null;
  } else {
    addMsg("assistant", text);
  }
}

function addApprovalCard({ id, description, why, origin, sensitive, label }) {
  const card = document.createElement("div");
  card.className = "approval";
  const q = document.createElement("div");
  q.className = "q";
  q.innerHTML = `${sensitive ? "⚠️ <b>Sensitive action.</b> " : ""}${assistantName} wants to: <b></b>${why ? `<div class="muted"></div>` : ""}`;
  q.querySelector("b").textContent = description;
  if (why) q.querySelector(".muted").textContent = "Reason: " + why;
  card.appendChild(q);

  const btns = document.createElement("div");
  btns.className = "buttons";
  const mk = (cls, label, val) => {
    const b = document.createElement("button");
    b.className = cls; b.textContent = label;
    b.addEventListener("click", () => send({ t: "approval", id, answer: val }));
    btns.appendChild(b);
  };
  mk("yes", "Execute", "yes");
  mk("", "Reject", "no");
  if (origin && !sensitive) mk("always", "Always on this site", "always");
  if (origin && !sensitive && label) mk("always", `Always allow “${label.length > 24 ? label.slice(0, 24) + "…" : label}” here`, "always-action");
  card.appendChild(btns);

  const verdict = document.createElement("div");
  verdict.className = "verdict";
  card.appendChild(verdict);

  chatEl.appendChild(card);
  scrollDown();
  approvalCards.set(id, { card, verdict });
}

function finishApprovalCard(id, verdictText) {
  const a = approvalCards.get(id);
  if (!a) return;
  a.card.classList.add("done");
  a.verdict.textContent = verdictText;
  approvalCards.delete(id);
}

/** Live session-spend badge (USD; OpenRouter = exact, others = estimate). */
function setCostBadge(msg) {
  const el = $("cost-badge");
  if (!el) return;
  if (!msg || !(msg.usd > 0)) { el.textContent = "–"; return; }
  el.textContent = (msg.exact ? "" : "≈") + "$" + (msg.usd < 1 ? msg.usd.toFixed(4) : msg.usd.toFixed(2));
  el.title = `Session spend (USD)\n${msg.in || 0} in / ${msg.out || 0} out tokens · ${msg.reqs || 0} requests` + (msg.exact ? " · exact (provider-reported)" : " · estimated from cached model prices");
}

/** After N consecutive approvals on one site: offer one-click site autopilot. */
function addYoloCard(origin) {
  const card = document.createElement("div");
  card.className = "approval yolo";
  const q = document.createElement("div");
  q.className = "q";
  q.textContent = `You've approved 5 actions on ${origin} — enable auto-actions for this site?`;
  card.appendChild(q);
  const btns = document.createElement("div");
  btns.className = "buttons";
  const yes = document.createElement("button");
  yes.className = "yes"; yes.textContent = "Auto-actions here";
  yes.addEventListener("click", () => { send({ t: "allow-site", origin }); card.remove(); });
  const no = document.createElement("button");
  no.textContent = "Keep asking";
  no.addEventListener("click", () => card.remove());
  btns.append(yes, no);
  card.appendChild(btns);
  chatEl.appendChild(card);
  scrollDown();
}

function renderTranscript(messages) {
  chatEl.innerHTML = "";
  chips.clear(); srvChips.clear(); approvalCards.clear();
  pendingBubble = null;
  if (!messages?.length) {
    systemNote(`Connected. This conversation is pinned to this tab group — I can read pages and take actions: click, fill, navigate. Drag more tabs into the group to expand my scope.`);
    return;
  }
  for (const m of messages) {
    if (m.role === "chip") addChipEl(m.text, null, m.note || (m.ok ? "ok" : "error")).el.classList.add(m.ok ? "ok" : "fail");
    else addMsg(m.role, m.text);
  }
}

// ---------------------------------------------------------------- status / site bar

function setConnState(state, detail = "") {
  const dot = $("conn-dot");
  const dotClass = state === "online" ? "online" : state === "offline" ? "offline" : "connecting";
  dot.className = "dot " + dotClass;
  dot.title = state === "online" ? `Connected${detail ? " — " + detail : ""}`
    : state === "pairing" ? "Waiting for device approval"
    : state === "connecting" ? "Connecting…"
    : `Disconnected${detail ? ": " + detail : ""}`;
  const showHint = state === "offline" || state === "pairing";
  $("offline-hint").classList.toggle("hidden", !showHint);
  if (showHint) {
    $("offline-hint").querySelector("b").textContent =
      state === "pairing" ? "Waiting for device approval." : "No provider connection.";
    $("offline-reason").textContent = detail || "";
  }
}

function setSite({ allowed, origin }) {
  if (!$("site-allow")) return;
  $("site-allow").checked = !!allowed;
  $("site-allow").disabled = !origin;
}

// Model catalog — searchable, provider-grouped combobox. The same model name can
// exist at several providers (DeepSeek direct vs via OpenRouter), so the provider
// is always visible as a group header in the results.
let CATALOG = { groups: [], active: null };
let currentSel = { group: "", model: "" };   // effective selection (group key + full model id)
const MAX_ITEMS = 80;

function shortName(id) { return (id || "").replace(/^.*\//, ""); }
function groupLabel(key) { return CATALOG.groups.find((g) => g.key === key)?.label || key; }

function setCatalog({ groups, active }) {
  CATALOG = { groups: groups || [], active: active || null };
  if (!CATALOG.groups.some((g) => g.models.length)) {
    modelSelected = false;
    currentModel = "";
    currentSel = { group: "", model: "" };
    $("model-btn").textContent = "Choose model…";
    $("model-btn").title = "Select model / provider";
    closeModelPop();
    updateSendState();
    updateThinkUI();
    return;
  }
  // Resolve the effective selection: the saved one if still valid, else the first available
  const g = CATALOG.groups.find((x) => x.key === CATALOG.active?.group && x.models.length)
    || CATALOG.groups.find((x) => x.models.length);
  let m = "";
  if (g) {
    m = (CATALOG.active?.group === g.key && CATALOG.active.model && g.models.some((x) => x.id === CATALOG.active.model))
      ? CATALOG.active.model
      : (g.models[0]?.id || "");
  }
  applyModelSelection(g?.key || "", m, { notify: false });
  // Apply the backend's saved selection to the controller once (auto-select)
  if (m && CATALOG.active?.model && !lastAppliedModel) {
    lastAppliedModel = `${g.key}::${m}`;
    send({ t: "select-backend", group: g.key, model: m });
  }
  renderModelList();
}

function applyModelSelection(groupKey, modelId, { notify = true } = {}) {
  modelSelected = !!modelId;
  currentSel = { group: groupKey, model: modelId || "" };
  if (modelId) currentModel = shortName(modelId);
  $("model-btn").textContent = modelSelected ? currentModel : "Choose model…";
  $("model-btn").title = modelSelected ? `${groupLabel(groupKey)} · ${modelId}` : "Select model / provider";
  updateSendState();
  updateThinkUI();
  if (notify) {
    lastAppliedModel = `${groupKey}::${modelId}`;
    send({ t: "select-backend", group: groupKey, model: modelId });
  }
}

// ---- popover ----
function openModelPop() {
  $("model-pop").classList.remove("hidden");
  $("model-search").value = "";
  renderModelList();
  $("model-search").focus();
}
function closeModelPop() { $("model-pop").classList.add("hidden"); }

function renderModelList() {
  const listEl = $("model-list");
  const q = ($("model-search").value || "").trim().toLowerCase();
  listEl.innerHTML = "";
  const frag = document.createDocumentFragment();
  let shown = 0, overflow = false, anyGroup = false;
  for (const g of CATALOG.groups) {
    if (overflow) break;
    const models = g.models.filter((m) => fuzzyMatch(`${m.id} ${m.label || ""}`, q));
    if (!models.length) continue;
    anyGroup = true;
    const h = document.createElement("div");
    h.className = "model-grp";
    h.textContent = g.label;
    frag.appendChild(h);
    for (const m of models) {
      if (shown >= MAX_ITEMS) { overflow = true; break; }
      const it = document.createElement("div");
      it.className = "model-it" + (currentSel.group === g.key && currentSel.model === m.id ? " picked" : "");
      it.dataset.group = g.key;
      it.dataset.model = m.id;
      const nm = document.createElement("span"); nm.className = "nm"; nm.textContent = m.label || m.id;
      const mid = document.createElement("span"); mid.className = "mid"; mid.textContent = m.id;
      it.append(nm, mid);
      frag.appendChild(it);
      shown++;
    }
  }
  if (!anyGroup && CATALOG.groups.some((g) => g.models.length)) {
    const n = document.createElement("div");
    n.className = "model-note";
    n.textContent = `nothing matches "${q}"`;
    frag.appendChild(n);
  }
  if (overflow) {
    const n = document.createElement("div");
    n.className = "model-note";
    n.textContent = "… more results — keep typing to narrow down";
    frag.appendChild(n);
  }
  listEl.appendChild(frag);
  listEl.querySelector(".model-it")?.classList.add("active");
}

/** Token-AND fuzzy match: every whitespace-separated query token must appear somewhere
 *  in the haystack — so "deepseek flash" matches "deepseek v4 flash". */
function fuzzyMatch(text, q) {
  if (!q) return true;
  const h = text.toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every((t) => h.includes(t));
}

// ---- thinking effort (per model) ----
// 🧠 slider: auto | off | low | medium | high. Stored per model in
// chrome.storage (modelThinking) and read by DirectBackend on EVERY request —
// a change applies to the very next LLM call, no reload or restart needed.
const THINK_LEVELS = ["auto", "off", "low", "medium", "high"];
const THINK_DESC = {
  auto: "auto — provider default",
  off: "off — no thinking tokens (fastest)",
  low: "low — short reasoning",
  medium: "medium — normal reasoning",
  high: "high — deep reasoning (slowest)",
};

function thinkKey() {
  if (!currentSel.group.startsWith("direct:") || !currentSel.model) return "";
  return `${currentSel.group.slice(7)}::${currentSel.model}`;
}

// Single cached map per panel session — the slider is the only writer, so a
// cache avoids read-modify-write races when sliding fast across stops.
let thinkMapCache = null;
async function getThinkingMap() {
  if (!thinkMapCache) {
    const { modelThinking = {} } = await chrome.storage.local.get("modelThinking");
    thinkMapCache = modelThinking;
  }
  return thinkMapCache;
}

async function updateThinkUI() {
  const key = thinkKey();
  const btn = $("think-btn");
  btn.disabled = !key;
  $("think-model").textContent = currentSel.model ? shortName(currentSel.model) : "—";
  if (!key) {
    $("think-slider").value = 0;
    $("think-val").textContent = THINK_DESC.auto;
    $("think-hint").textContent = "Gateway mode — thinking is set in OpenClaw";
    btn.classList.remove("on");
    return;
  }
  const map = await getThinkingMap();
  const level = map[key] && THINK_LEVELS.includes(map[key]) ? map[key] : "auto";
  $("think-slider").value = THINK_LEVELS.indexOf(level);
  $("think-val").textContent = THINK_DESC[level];
  $("think-hint").textContent = `Applies to ${shortName(currentSel.model)} only`;
  btn.classList.toggle("on", level !== "auto");
}

function updateSendState() {
  const btn = $("btn-send");
  const input = $("input");
  const disabled = !modelSelected;
  btn.disabled = disabled;
  btn.style.opacity = disabled ? "0.4" : "";
  btn.style.cursor = disabled ? "not-allowed" : "";
  input.placeholder = disabled ? "Select a model first…" : "Message…";
}

function renderHistory(items) {
  const list = $("history-list");
  list.innerHTML = "";
  if (!items.length) { list.innerHTML = `<p class="muted" style="padding:10px">No saved conversations.</p>`; return; }
  for (const it of items) {
    const item = document.createElement("div");
    item.className = "hist-item";
    if (it.current) item.style.borderColor = "var(--accent)";
    const del = document.createElement("span");
    del.className = "del"; del.textContent = "🗑";
    del.addEventListener("click", (e) => { e.stopPropagation(); send({ t: "history-del", key: it.key }); });
    const title = document.createElement("div");
    title.textContent = (it.current ? "● " : "") + it.title;
    const when = document.createElement("div");
    when.className = "when";
    when.textContent = new Date(it.updatedAt).toLocaleString("en-US");
    if (it.usd != null) when.textContent += ` · ≈$${it.usd < 1 ? it.usd.toFixed(4) : it.usd.toFixed(2)}`;
    item.append(del, title, when);
    item.addEventListener("click", () => {
      send({ t: "history-pick", key: it.key });
      $("history-pane").classList.add("hidden");
    });
    list.appendChild(item);
  }
}

// ---------------------------------------------------------------- port to SW

function send(msg) {
  try { port?.postMessage(msg); } catch { /* disconnected — reconnect in progress */ }
}

function onMessage(msg) {
  switch (msg.t) {
    case "state": {
      currentModel = msg.currentModel || "";
      assistantName = msg.assistantName || msg.currentModel || "assistant";
      renderTranscript(msg.transcript);
      setConnState(msg.conn?.state || "offline", msg.conn?.reason || "");
      setWorking(msg.working, `working…`);
      if (msg.approval) addApprovalCard(msg.approval);
      if (msg.prefill) { $("input").value = msg.prefill; autoGrow(); $("input").focus(); }
      break;
    }
    case "user": addMsg("user", msg.text); break;
    case "assistant": onAssistantFinal(msg.text); break;
    case "partial": onPartial(msg.text, msg.act); break;
    case "dbg": onDbg(msg); break;
    case "note": systemNote(msg.text); pendingBubble = null; break;
    case "chip-add": chips.set(msg.id, addChipEl(msg.label, msg.why)); break;
    case "chip-res": chips.get(msg.id)?.setResult(msg.ok, msg.note, msg.fullError); chips.delete(msg.id); break;
    case "srv-act": {
      const icon = msg.kind === "command" ? "🖥️" : msg.kind === "patch" ? "📝" : msg.kind === "search" ? "🔍" : "🔧";
      if ((msg.phase === "start" || !srvChips.has(msg.itemId)) && msg.phase !== "end") {
        if (!srvChips.has(msg.itemId)) srvChips.set(msg.itemId, addChipEl(`${icon} ${msg.title}`, null));
      }
      if (msg.phase === "end") {
        srvChips.get(msg.itemId)?.setResult(msg.status === "completed", msg.status === "completed" ? "ok" : msg.status);
        srvChips.delete(msg.itemId);
      }
      break;
    }
    case "approval-req": addApprovalCard(msg); break;
    case "approval-done": finishApprovalCard(msg.id, msg.verdict); break;
    case "working": setWorking(msg.on, msg.label); if (!msg.on) pendingBubble = null; break;
    case "conn": setConnState(msg.state, msg.reason); break;
    case "site": setSite(msg); break;
    case "catalog": setCatalog(msg); break;
    case "shot": addShot(msg.dataUrl); break;
    case "history": renderHistory(msg.items); break;
    case "reset": renderTranscript(msg.transcript || []); break;
    case "prefill": $("input").value = msg.text; autoGrow(); $("input").focus(); break;
    case "cost": setCostBadge(msg); break;
    case "yolo-nudge": addYoloCard(msg.origin); break;
  }
}

function connectPort() {
  if (!Number.isFinite(groupId)) {
    systemNote("This panel is not pinned to a tab group. Click the extension icon 🦞 on a tab to start.");
    return;
  }
  port = chrome.runtime.connect({ name: `panel-${groupId}` });
  port.onMessage.addListener(onMessage);
  port.onDisconnect.addListener(() => {
    port = null;
    setTimeout(connectPort, 500); // wakes the service worker and restores state
  });
  send({ t: "get-cost" }); // restore the session-spend badge after (re)connect
  // Auto-focus input when panel connects
  setTimeout(() => $("input").focus(), 100);
}

// ---------------------------------------------------------------- interactions

function autoGrow() {
  const input = $("input");
  input.style.height = "auto";
  input.style.height = Math.max(100, Math.min(input.scrollHeight, 300)) + "px";
}

function sendMessage() {
  if (!modelSelected) return;
  const input = $("input");
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  autoGrow();
  send({ t: "send", text, includePage: true });
}

$("btn-send").addEventListener("click", sendMessage);
$("input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendMessage(); }
});
$("input").addEventListener("input", autoGrow);
// Escape closes modals/panes first, then clears input
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (!$("think-pop").classList.contains("hidden")) {
      $("think-pop").classList.add("hidden");
      return;
    }
    if (!$("error-modal").classList.contains("hidden")) {
      $("error-modal").classList.add("hidden");
      return;
    }
    if (!$("history-pane").classList.contains("hidden")) {
      $("history-pane").classList.add("hidden");
      return;
    }
    const input = $("input");
    if (input.value) { input.value = ""; autoGrow(); input.focus(); }
    else input.blur();
  }
});
$("btn-stop").addEventListener("click", () => send({ t: "stop" }));
$("btn-new").addEventListener("click", () => send({ t: "new-chat" }));
$("btn-settings").addEventListener("click", () => chrome.runtime.openOptionsPage());
$("btn-open-options").addEventListener("click", () => chrome.runtime.openOptionsPage());
$("btn-reconnect").addEventListener("click", () => send({ t: "reconnect" }));
// Model combobox interactions
$("model-btn").addEventListener("click", (e) => {
  e.stopPropagation();
  if ($("model-pop").classList.contains("hidden")) openModelPop(); else closeModelPop();
});
$("model-search").addEventListener("input", () => renderModelList());
$("model-search").addEventListener("keydown", (e) => {
  const items = [...$("model-list").querySelectorAll(".model-it")];
  if (e.key === "Escape") { e.stopPropagation(); closeModelPop(); return; }
  if (!items.length) return;
  let idx = items.findIndex((it) => it.classList.contains("active"));
  if (e.key === "ArrowDown") { e.preventDefault(); idx = (idx + 1) % items.length; }
  else if (e.key === "ArrowUp") { e.preventDefault(); idx = (idx - 1 + items.length) % items.length; }
  else if (e.key === "Enter") {
    e.preventDefault();
    const it = items[Math.max(0, idx)];
    applyModelSelection(it.dataset.group, it.dataset.model);
    closeModelPop();
    return;
  } else return;
  items.forEach((it, i) => it.classList.toggle("active", i === idx));
  items[idx].scrollIntoView({ block: "nearest" });
});
$("model-list").addEventListener("click", (e) => {
  const it = e.target.closest(".model-it");
  if (!it) return;
  applyModelSelection(it.dataset.group, it.dataset.model);
  closeModelPop();
});
document.addEventListener("click", (e) => {
  const box = document.querySelector(".model-box");
  if (!box?.contains(e.target)) closeModelPop();
});
$("think-btn").addEventListener("click", (e) => {
  e.stopPropagation();
  if ($("think-btn").disabled) return;
  const pop = $("think-pop");
  if (pop.classList.contains("hidden")) { pop.classList.remove("hidden"); updateThinkUI(); }
  else pop.classList.add("hidden");
});
$("think-slider").addEventListener("input", async (e) => {
  const key = thinkKey();
  if (!key) return;
  const level = THINK_LEVELS[Number(e.target.value)] || "auto";
  $("think-val").textContent = THINK_DESC[level];
  $("think-hint").textContent = `Applies to ${shortName(currentSel.model)} only`;
  $("think-btn").classList.toggle("on", level !== "auto");
  const map = await getThinkingMap();
  if (level === "auto") delete map[key]; else map[key] = level;
  await chrome.storage.local.set({ modelThinking: map });
});
document.addEventListener("click", (e) => {
  const box = document.querySelector(".think-box");
  if (!box?.contains(e.target)) $("think-pop").classList.add("hidden");
});
$("site-allow").addEventListener("change", (e) => send({ t: "site-toggle", allowed: e.target.checked }));
$("btn-history").addEventListener("click", () => {
  const pane = $("history-pane");
  pane.classList.toggle("hidden");
  if (!pane.classList.contains("hidden")) send({ t: "history-list" });
});
$("btn-history-close").addEventListener("click", () => $("history-pane").classList.add("hidden"));

// ---------------------------------------------------------------- composer resize

// Drag handle to resize the composer area (adjusts #composer height)
(() => {
  const handle = $("resize-handle");
  const composer = $("composer");
  const chat = $("chat");
  let dragging = false;
  let startY = 0;
  let startComposerHeight = 0;

  handle.addEventListener("mousedown", (e) => {
    dragging = true;
    startY = e.clientY;
    startComposerHeight = composer.getBoundingClientRect().height;
    document.body.style.cursor = "ns-resize";
    document.body.style.userSelect = "none";
    e.preventDefault();
  });

  document.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    const dy = startY - e.clientY; // up = positive = bigger
    const newHeight = Math.max(80, Math.min(startComposerHeight + dy, window.innerHeight - 100));
    composer.style.flex = `0 0 ${newHeight}px`;
    chat.scrollTop = chat.scrollHeight;
  });

  document.addEventListener("mouseup", () => {
    if (!dragging) return;
    dragging = false;
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  });
})();

// Group is taken from ?group= (subsequent tab activations). On a fresh open
// via click, the panel gets ?tab=<id> instead of a group (group doesn't exist yet) —
// we then ask the service worker, which creates/finds the group for this tab.
async function resolveGroupAndConnect() {
  if (!Number.isFinite(groupId)) {
    const params = new URLSearchParams(location.search);
    const tabId = Number(params.get("tab"));
    if (Number.isFinite(tabId)) {
      // Opened with explicit ?tab=<id>
      await tryBindTab(tabId);
    } else {
      // No URL params — opened via icon click with openPanelOnActionClick.
      // Query the active tab in this window.
      try {
        const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (active) await tryBindTab(active.id);
      } catch { /* query failed */ }
    }
  }
  connectPort();
}

async function tryBindTab(tabId) {
  for (let attempt = 0; attempt < 3 && !Number.isFinite(groupId); attempt++) {
    try {
      const res = await chrome.runtime.sendMessage({ t: "bind-tab", tabId });
      if (res && Number.isFinite(res.groupId)) { groupId = res.groupId; break; }
    } catch { /* SW might still be waking up — retry */ }
    await new Promise((r) => setTimeout(r, 250));
  }
}
resolveGroupAndConnect();
