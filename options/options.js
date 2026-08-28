// Settings page — auto-saving. No "Save" button: every field persists shortly
// after you stop typing (debounced). Model lists are searchable comboboxes —
// plain <select> doesn't scale to OpenRouter's 300+ models.
import { loadSettings, saveSettings } from "../lib/settings.js";
import { OpenClawGateway } from "../lib/gateway.js";
import { DirectBackend } from "../lib/direct.js";
import { PROVIDER_PRESETS } from "../lib/providers.js";
import { brandSvg } from "../lib/brandicons.js";

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------- tabs

function wireTabs() {
  const btns = [...document.querySelectorAll(".tabs button")];
  btns.forEach((btn) => btn.addEventListener("click", () => {
    btns.forEach((b) => b.classList.toggle("active", b === btn));
    const id = btn.dataset.tab;
    document.querySelectorAll(".tab-pane").forEach((p) => p.classList.toggle("active", p.id === `tab-${id}`));
  }));
}

// ---------------------------------------------------------------- state

const PICKERS = {};     // pid -> { models: [{id,name,contextLength,pricingIn,pricingOut,vision}], byId: Map, selId: "" }
let STORED_KEYS = {};   // keys as last saved (for the badge)
let MODELS_CACHE = {};  // last fetched model lists (persisted for the panel catalog)
let saveTimer = null;

// ---------------------------------------------------------------- helpers

function fmtPrice(v) {
  if (v == null) return null;
  if (v === 0) return "free";
  return "$" + (v >= 10 ? v.toFixed(1) : v.toFixed(2));
}

// Meta line for a model: context · price per 1M tokens · vision
function metaLine(m) {
  if (!m) return "";
  const parts = [];
  if (m.contextLength) parts.push(Math.round(m.contextLength / 1000) + "k ctx");
  const pin = fmtPrice(m.pricingIn), pout = fmtPrice(m.pricingOut);
  if (pin || pout) parts.push(`${pin || "?"}/M in · ${pout || "?"}/M out`);
  if (m.vision) parts.push("👁 vision");
  return parts.join(" · ");
}

function statusFlash(text, ok = true) {
  const st = $("status");
  st.textContent = text;
  st.className = ok ? "ok" : "err";
  setTimeout(() => { st.textContent = ""; st.className = ""; }, 1800);
}

// ---------------------------------------------------------------- auto-save

const AUTO_FIELDS = [
  { id: "gw-url", pick: (v) => ["gatewayUrl", v.trim().replace(/\/+$/, "")] },
  { id: "gw-url-remote", pick: (v) => ["gatewayUrlRemote", v.trim().replace(/\/+$/, "")] },
  { id: "gw-token", pick: (v) => ["gatewayToken", v.trim()] },
  { id: "a-name", pick: (v) => ["assistantName", v.trim() || "Andrzej"] },
  { id: "a-mode", pick: (v) => ["actionMode", v] },
  { id: "a-maxsteps", num: true, clamp: [1, 1000, 200], key: "maxSteps" },
  { id: "a-maxtok", num: true, clamp: [256, 128000, 8192], key: "directMaxTokens" },
  { id: "a-fanconcurrency", num: true, clamp: [1, 20, 4], key: "fanOutConcurrency" },
  { id: "a-fanmaxtasks", num: true, clamp: [1, 50, 10], key: "fanOutMaxTasks" },
  { id: "a-fantimeout", num: true, clamp: [30, 600, 180], key: "fanOutWorkerTimeout", ms: true },
  { id: "a-fandepth", num: true, clamp: [1, 5, 2], key: "fanOutMaxDepth" },
];
const AUTO_CHECKS = ["a-screenshots", "a-debug"]; // {checked} -> same-named keys

function collectPatch() {
  const patch = {};
  for (const f of AUTO_FIELDS) {
    const el = $(f.id);
    if (!el) continue;
    if (f.num) {
      const [min, max, dflt] = f.clamp;
      const n = Math.max(min, Math.min(max, Number(el.value) || dflt));
      patch[f.key] = f.ms ? Math.max(30000, Math.min(600000, n * 1000)) : n;
    } else {
      const [k, v] = f.pick(el.value);
      patch[k] = v;
    }
  }
  // Checkbox fields (explicit keys — clearer than a mapping loop)
  if ($("a-screenshots")) patch.allowScreenshots = $("a-screenshots").checked;
  if ($("a-debug")) patch.debug = $("a-debug").checked;

  const providerKeys = {}, providerModels = {}, providerBaseUrls = {};
  for (const p of PROVIDER_PRESETS) {
    const k = $(`key-${p.id}`)?.value.trim();
    if (k) providerKeys[p.id] = k;
    const m = PICKERS[p.id]?.selId;
    if (m) providerModels[p.id] = m;
    const u = $(`url-${p.id}`)?.value.trim().replace(/\/+$/, "");
    if (u) providerBaseUrls[p.id] = u;
  }
  return { ...patch, providerKeys, providerModels, providerBaseUrls };
}

async function saveNow() {
  const patch = collectPatch();
  try {
    await saveSettings(patch);
    STORED_KEYS = { ...patch.providerKeys };
    statusFlash("✓ saved");
    for (const p of PROVIDER_PRESETS) updateKeyBadge(p.id);
  } catch (e) {
    statusFlash("save failed: " + e.message, false);
  }
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 700);
}

function wireAutoSave() {
  for (const f of AUTO_FIELDS) $(f.id)?.addEventListener("input", scheduleSave);
  for (const id of AUTO_CHECKS) $(id)?.addEventListener("change", scheduleSave);
  // Advanced: base URL overrides
  for (const p of PROVIDER_PRESETS) {
    $(`url-${p.id}`)?.addEventListener("input", scheduleSave);
  }
  // Provider keys auto-save too; badge shows "auto-saving…" until it lands
  for (const p of PROVIDER_PRESETS) {
    $(`key-${p.id}`)?.addEventListener("input", () => { updateKeyBadge(p.id); scheduleSave(); });
  }
  // Flush pending changes when the page goes away (guarded for non-browser contexts)
  const flushPending = () => { if (saveTimer) { clearTimeout(saveTimer); saveNow(); } };
  if (typeof addEventListener === "function") addEventListener("pagehide", flushPending);
  else if (typeof window !== "undefined") window.addEventListener("pagehide", flushPending);
}

// ---------------------------------------------------------------- key badges

function updateKeyBadge(pid) {
  const el = $(`kbadge-${pid}`);
  if (!el) return;
  const v = $(`key-${pid}`).value.trim();
  if (!v) { el.className = "key-badge none"; el.textContent = "no key"; }
  else if (STORED_KEYS[pid] === v) { el.className = "key-badge set"; el.textContent = "✓ key saved"; }
  else { el.className = "key-badge dirty"; el.textContent = "auto-saving…"; }
}

// ---------------------------------------------------------------- model combobox

function displayOf(m) { return m?.name || m?.id || ""; }

function setPickerModels(pid, models, selected) {
  const st = PICKERS[pid] ??= { models: [], byId: new Map(), selId: "" };
  st.models = models.filter((m) => m?.id);
  st.byId = new Map(st.models.map((m) => [m.id, m]));
  if (selected) st.selId = selected;
  const inp = $(`psearch-${pid}`);
  inp.disabled = !st.models.length;
  inp.placeholder = st.models.length ? "Search & pick a model…" : "no models yet — click Refresh models";
  const m = st.byId.get(st.selId) || { id: st.selId };
  inp.value = st.selId ? displayOf(m) : "";
  updateMeta(pid);
}

function updateMeta(pid) {
  const st = PICKERS[pid];
  const m = st?.selId ? (st.byId.get(st.selId) || { id: st.selId }) : null;
  const line = metaLine(m);
  $(`pmeta-${pid}`).textContent = m ? (m.id + (line ? "  ·  " + line : "")) : "";
}

function openPop(pid) {
  $(`ppop-${pid}`).classList.add("open");
  renderPickerList(pid);
}
function closePop(pid) {
  $(`ppop-${pid}`).classList.remove("open");
}

function filteredModels(pid, q) {
  const st = PICKERS[pid];
  const query = (q || "").trim().toLowerCase();
  if (!query) return st.models;
  return st.models.filter((m) =>
    m.id.toLowerCase().includes(query) || (m.name || "").toLowerCase().includes(query));
}

const MAX_ITEMS = 60;

function renderPickerList(pid, activeIdx = 0) {
  const pop = $(`ppop-${pid}`);
  const st = PICKERS[pid];
  const q = $(`psearch-${pid}`).value;
  const list = filteredModels(pid, q);
  pop.innerHTML = "";
  pop.dataset.active = activeIdx;
  if (!list.length) {
    pop.innerHTML = `<div class="model-empty">nothing matches "${q}" — try fewer letters or Refresh models</div>`;
    return;
  }
  const shown = list.slice(0, MAX_ITEMS);
  shown.forEach((m, i) => {
    const item = document.createElement("div");
    item.className = "model-item" + (i === activeIdx ? " active" : "") + (m.id === st.selId ? " picked" : "");
    const meta = metaLine(m);
    item.innerHTML = `<span class="mname"></span><span class="mmeta"></span>`;
    item.querySelector(".mname").textContent = displayOf(m) === m.id ? m.id : `${displayOf(m)} · ${m.id}`;
    item.querySelector(".mmeta").textContent = meta;
    item.addEventListener("mousedown", (e) => { e.preventDefault(); pickModel(pid, m.id); }); // mousedown beats blur
    pop.appendChild(item);
  });
  if (list.length > MAX_ITEMS) {
    const more = document.createElement("div");
    more.className = "model-empty";
    more.textContent = `… ${list.length - MAX_ITEMS} more — keep typing to narrow down`;
    pop.appendChild(more);
  }
  const activeEl = pop.querySelector(".model-item.active");
  activeEl?.scrollIntoView({ block: "nearest" });
}

function pickModel(pid, id) {
  const st = PICKERS[pid];
  st.selId = id;
  const m = st.byId.get(id) || { id };
  $(`psearch-${pid}`).value = displayOf(m);
  closePop(pid);
  updateMeta(pid);
  scheduleSave();
}

function wirePicker(pid) {
  const inp = $(`psearch-${pid}`);
  const pop = $(`ppop-${pid}`);

  inp.addEventListener("focus", () => { inp.select(); openPop(pid); });
  inp.addEventListener("input", () => renderPickerList(pid, 0));
  inp.addEventListener("keydown", (e) => {
    const items = filteredModels(pid, inp.value).slice(0, MAX_ITEMS);
    let idx = Number(pop.dataset.active || 0);
    if (e.key === "ArrowDown") { e.preventDefault(); idx = Math.min(items.length - 1, idx + 1); renderPickerList(pid, idx); }
    else if (e.key === "ArrowUp") { e.preventDefault(); idx = Math.max(0, idx - 1); renderPickerList(pid, idx); }
    else if (e.key === "Enter") {
      e.preventDefault();
      if (items[idx]) pickModel(pid, items[idx].id);
      else closePop(pid);
    }
    else if (e.key === "Escape") { closePop(pid); inp.blur(); }
  });
  inp.addEventListener("blur", () => {
    closePop(pid);
    // Accept an exact id/name typed manually; otherwise restore current selection
    const st = PICKERS[pid];
    const q = inp.value.trim().toLowerCase();
    if (q) {
      const exact = st.models.find((m) => m.id.toLowerCase() === q || (m.name || "").toLowerCase() === q);
      if (exact && exact.id !== st.selId) { pickModel(pid, exact.id); return; }
    }
    const m = st.selId ? (st.byId.get(st.selId) || { id: st.selId }) : null;
    inp.value = m ? displayOf(m) : "";
  });
  document.addEventListener("click", (e) => {
    if (!pop.contains(e.target) && e.target !== inp) closePop(pid);
  });
}

// ---------------------------------------------------------------- provider rows

function buildProviderRows(keys, models, urls) {
  const wrap = $("providers");
  const orWrap = $("or-body");
  const urlWrap = $("provider-urls");
  wrap.innerHTML = "";
  orWrap.innerHTML = "";
  urlWrap.innerHTML = "";
  for (const p of PROVIDER_PRESETS) {
    const row = document.createElement("div");
    row.className = "prov-row";
    row.innerHTML = `
      <div class="prov-head">
        ${brandSvg(p.id, 24)}
        <span class="pname">${p.label}</span>
        <span class="key-badge none" id="kbadge-${p.id}">no key</span>
        <span class="pfmt">${p.format === "anthropic" ? "Anthropic-compatible" : "OpenAI-compatible"}</span>
      </div>
      <div class="prov-line">
        <input type="password" id="key-${p.id}" placeholder="API key (${p.keyHint})" autocomplete="off">
        <button type="button" class="ghost eye" id="eye-${p.id}" title="Show / hide key">👁</button>
        <a href="${p.keysUrl}" target="_blank" rel="noopener" class="prov-key">get a key ↗</a>
      </div>
      <div class="prov-model">
        <div class="model-box prov-line">
          <input type="text" id="psearch-${p.id}" placeholder="no models yet — click Refresh models" autocomplete="off" spellcheck="false" disabled>
          <button type="button" class="ghost prov-test" data-id="${p.id}" style="height:100%">Refresh</button>
          <div class="model-pop" id="ppop-${p.id}"></div>
        </div>
        <div class="model-meta" id="pmeta-${p.id}"></div>
        <div class="prov-result" id="pres-${p.id}"></div>
      </div>`;
    (p.aggregator ? orWrap : wrap).appendChild(row);
    $(`key-${p.id}`).value = keys[p.id] || "";
    updateKeyBadge(p.id);
    setPickerModels(p.id, MODELS_CACHE[p.id] || [], models[p.id] || "");
    wirePicker(p.id);

    // Fetch models when a key lands (blur / paste)
    const keyInput = $(`key-${p.id}`);
    const maybeFetch = () => {
      const val = keyInput.value.trim();
      if (val && val.length > 5) fetchModels(p.id);
    };
    keyInput.addEventListener("blur", maybeFetch);
    keyInput.addEventListener("paste", () => setTimeout(maybeFetch, 100));

    // Show/hide the key
    $(`eye-${p.id}`).addEventListener("click", (e) => {
      const show = keyInput.type === "password";
      keyInput.type = show ? "text" : "password";
      e.currentTarget.textContent = show ? "🙈" : "👁";
    });

    // Advanced: base URL override row
    const urlRow = document.createElement("div");
    urlRow.innerHTML = `<label>${p.label}</label><input type="text" id="url-${p.id}" placeholder="${p.baseUrl}">`;
    urlWrap.appendChild(urlRow);
    $(`url-${p.id}`).value = urls[p.id] || "";
  }
}

// Fetches the current model list from a provider (live /models) and fills the picker.
async function fetchModels(pid) {
  const out = $(`pres-${pid}`);
  out.className = "prov-result";
  out.textContent = "fetching…";
  const key = $(`key-${pid}`).value.trim();
  const urlOverride = $(`url-${pid}`)?.value.trim();
  const p = PROVIDER_PRESETS.find((x) => x.id === pid);
  // OpenRouter's /models is public — the catalog can be browsed without a key.
  if (!key && !p?.aggregator) { out.className = "prov-result err"; out.textContent = "enter an API key first"; return; }
  const be = new DirectBackend({
    getSettings: () => ({
      providerKeys: { [pid]: key },
      providerBaseUrls: urlOverride ? { [pid]: urlOverride } : {},
      directMaxTokens: 1024,
    }),
  });
  be.setSelection(pid, "");
  try {
    const models = await be.listModels();
    setPickerModels(pid, models, PICKERS[pid]?.selId || "");
    // Persist the list so the side panel can show the catalog for non-active providers too
    MODELS_CACHE[pid] = models;
    saveSettings({ providerModelsCache: { ...MODELS_CACHE } }); // fire & forget
    out.className = "prov-result ok";
    out.textContent = `OK ✓ ${models.length} models${key ? " — search above" : " (public catalog — add a key to chat)"}`;
  } catch (e) {
    out.className = "prov-result err";
    out.textContent = "error: " + e.message;
  }
}

// ---------------------------------------------------------------- init

async function init() {
  wireTabs();

  const origin = `chrome-extension://${chrome.runtime.id}`;
  $("ext-origin").value = origin;
  $("ext-config").value = JSON.stringify({
    gateway: {
      bind: "lan",
      auth: { mode: "token", token: "YOUR_LONG_RANDOM_TOKEN" },
      controlUi: { allowedOrigins: [origin] },
    },
  }, null, 2);

  const s = await loadSettings();
  $("gw-url").value = s.gatewayUrl;
  $("gw-url-remote").value = s.gatewayUrlRemote;
  $("gw-token").value = s.gatewayToken;
  $("a-name").value = s.assistantName;
  $("a-mode").value = s.actionMode;
  $("a-maxsteps").value = s.maxSteps;
  $("a-maxtok").value = s.directMaxTokens;
  $("a-screenshots").checked = s.allowScreenshots;
  $("a-debug").checked = s.debug;
  $("a-fanconcurrency").value = s.fanOutConcurrency ?? 4;
  $("a-fanmaxtasks").value = s.fanOutMaxTasks ?? 10;
  $("a-fantimeout").value = Math.round((s.fanOutWorkerTimeout ?? 180000) / 1000);
  $("a-fandepth").value = s.fanOutMaxDepth ?? 2;

  STORED_KEYS = { ...(s.providerKeys || {}) };
  MODELS_CACHE = { ...(s.providerModelsCache || {}) };
  buildProviderRows(s.providerKeys || {}, s.providerModels || {}, s.providerBaseUrls || {});
  wireAutoSave();

  // Auto-fetch models on init for providers with a key (+ OpenRouter's public catalog, keyless)
  for (const p of PROVIDER_PRESETS) {
    if (s.providerKeys?.[p.id] || (p.aggregator && !(s.providerModelsCache?.[p.id]?.length))) {
      fetchModels(p.id);
    }
  }

  document.querySelectorAll(".prov-test").forEach((b) =>
    b.addEventListener("click", () => fetchModels(b.dataset.id)));
}

// ---------------------------------------------------------------- gateway test

$("btn-test").addEventListener("click", async () => {
  const out = $("test-result");
  out.className = "";
  out.textContent = "Connecting…";
  const gw = new OpenClawGateway({
    urls: [$("gw-url").value.trim(), $("gw-url-remote").value.trim()].filter(Boolean),
    token: $("gw-token").value.trim(),
  });
  try {
    const hello = await gw.connect({ timeoutMs: 8000 });
    let modelsInfo = "";
    try {
      const models = await gw.listModels();
      modelsInfo = models?.length
        ? `\nModels (${models.length}): ${models.slice(0, 8).map(m => m.id || m).join(", ")}${models.length > 8 ? "…" : ""}`
        : "\n(model list unavailable)";
    } catch (e) {
      modelsInfo = `\n(couldn't fetch models: ${e.message})`;
    }
    out.className = "ok";
    out.textContent = `Connected ✓  ${hello?.serverInfo || ""}\nAddress: ${hello?.url || ""}${modelsInfo}`;
  } catch (e) {
    out.className = "err";
    out.textContent = `Connection error: ${e.message}\n\nCheck:\n• gateway is listening on LAN (not just loopback)\n• address/port and token\n• README → "Raspberry Pi configuration" section`;
  } finally {
    gw.close();
  }
});

init();
