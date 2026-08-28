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

// ---------------------------------------------------------------- LLM providers

const MODEL_META = {};   // pid -> Map(modelId -> {name, contextLength, pricingIn, pricingOut, vision})
let STORED_KEYS = {};    // keys as loaded from storage (for the "saved/dirty" badge)
let MODELS_CACHE = {};   // last fetched model lists (persisted for the panel catalog)

function fmtPrice(v) {
  if (v == null) return null;
  if (v === 0) return "free";
  return "$" + (v >= 10 ? v.toFixed(1) : v.toFixed(2));
}

// Human-readable line for the selected model: vendor name, context, price per 1M tokens, vision.
function metaLine(m) {
  if (!m) return "";
  const parts = [];
  if (m.contextLength) parts.push(Math.round(m.contextLength / 1000) + "k ctx");
  const pin = fmtPrice(m.pricingIn), pout = fmtPrice(m.pricingOut);
  if (pin || pout) parts.push(`${pin || "?"}/M in · ${pout || "?"}/M out`);
  if (m.vision) parts.push("👁 vision");
  return parts.join(" · ");
}

function updateMeta(pid) {
  const sel = $(`pmodel-${pid}`);
  const m = MODEL_META[pid]?.get(sel.value);
  $(`pmeta-${pid}`).textContent = metaLine(m);
}

// Live-filters a provider's model dropdown as the user types in the search box.
function applyModelFilter(pid) {
  const q = ($(`pfilter-${pid}`).value || "").trim().toLowerCase();
  const sel = $(`pmodel-${pid}`);
  let visible = 0;
  for (const o of sel.options) {
    const hit = !q || o.textContent.toLowerCase().includes(q) || o.value.toLowerCase().includes(q);
    o.hidden = !hit;
    if (hit) visible++;
  }
  return { visible, total: sel.options.length };
}

function updateKeyBadge(pid) {
  const el = $(`kbadge-${pid}`);
  const v = $(`key-${pid}`).value.trim();
  if (!v) { el.className = "key-badge none"; el.textContent = "no key"; }
  else if (STORED_KEYS[pid] === v) { el.className = "key-badge set"; el.textContent = "✓ key saved"; }
  else { el.className = "key-badge dirty"; el.textContent = "press Save ↴"; }
}

// Fills a provider's model dropdown. `models` is a list (strings or {id,…});
// `selected` is the model to select (preserved even if outside the list).
function fillModelSelect(pid, models, selected) {
  const sel = $(`pmodel-${pid}`);
  const cur = selected != null ? selected : sel.value;
  sel.innerHTML = "";
  const map = MODEL_META[pid] = new Map();
  const list = models.map((m) => (typeof m === "string" ? { id: m } : m)).filter((m) => m.id);
  list.sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));
  for (const m of list) map.set(m.id, m);
  let ids = [...new Set(list.map((m) => m.id))];
  if (cur && !ids.includes(cur)) ids = [cur, ...ids];
  if (!ids.length) {
    const o = document.createElement("option");
    o.value = ""; o.textContent = "no models loaded — click Refresh models"; o.disabled = true;
    sel.appendChild(o);
    sel.disabled = true;
  } else {
    sel.disabled = false;
    for (const id of ids) {
      const m = map.get(id) || { id };
      const o = document.createElement("option");
      o.value = id;
      o.textContent = m.name ? `${m.name} (${id})` : id;
      if (id === cur) o.selected = true;
      sel.appendChild(o);
    }
  }
  sel.value = cur && ids.includes(cur) ? cur : sel.value;
  const { visible, total } = applyModelFilter(pid);
  if (total) $(`pres-${pid}`).dataset.count = `${visible === total ? total : visible + " / " + total} models`;
  updateMeta(pid);
}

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
        <input type="text" class="model-filter" id="pfilter-${p.id}" placeholder="🔍 Filter models…" autocomplete="off">
        <div class="prov-line">
          <select id="pmodel-${p.id}" title="Model for this provider" disabled></select>
          <button type="button" class="ghost prov-test" data-id="${p.id}">Refresh models</button>
        </div>
        <div class="model-meta" id="pmeta-${p.id}"></div>
        <div class="prov-result" id="pres-${p.id}"></div>
      </div>`;
    (p.aggregator ? orWrap : wrap).appendChild(row);
    $(`key-${p.id}`).value = keys[p.id] || "";
    updateKeyBadge(p.id);
    fillModelSelect(p.id, MODELS_CACHE[p.id] || [], models[p.id] || "");

    // Key editing: badge reflects saved/dirty state; fetch models when a key lands
    const keyInput = $(`key-${p.id}`);
    const maybeFetch = () => {
      const val = keyInput.value.trim();
      if (val && val.length > 5) fetchModels(p.id);
    };
    keyInput.addEventListener("input", () => updateKeyBadge(p.id));
    keyInput.addEventListener("blur", maybeFetch);
    keyInput.addEventListener("paste", () => setTimeout(maybeFetch, 100));

    // Show/hide the key
    $(`eye-${p.id}`).addEventListener("click", (e) => {
      const show = keyInput.type === "password";
      keyInput.type = show ? "text" : "password";
      e.currentTarget.textContent = show ? "🙈" : "👁";
    });

    // Model search + meta line
    $(`pfilter-${p.id}`).addEventListener("input", () => {
      const { visible, total } = applyModelFilter(p.id);
      if (total) $(`pres-${p.id}`).dataset.count = `${visible === total ? total : visible + " / " + total} models`;
    });
    $(`pmodel-${p.id}`).addEventListener("change", () => updateMeta(p.id));

    // Auto-fetch models when API key is entered (on blur, with debounce)
    const keyInput = $(`key-${p.id}`);
    keyInput.addEventListener("blur", () => {
      const val = keyInput.value.trim();
      if (val && val.length > 5) {
        fetchModels(p.id);
      }
    });
    // Also auto-fetch on paste (common flow: paste key from clipboard)
    keyInput.addEventListener("paste", () => {
      setTimeout(() => {
        const val = keyInput.value.trim();
        if (val && val.length > 5) {
          fetchModels(p.id);
        }
      }, 100);
    });

    const urlRow = document.createElement("div");
    urlRow.innerHTML = `<label>${p.label}</label><input type="text" id="url-${p.id}" placeholder="${p.baseUrl}">`;
    urlWrap.appendChild(urlRow);
    $(`url-${p.id}`).value = urls[p.id] || "";
  }
}

// Fetches the current model list from a provider (live /models) and fills the dropdown.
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
    fillModelSelect(pid, models, $(`pmodel-${pid}`).value);
    // Persist the list so the side panel can show the catalog for non-active providers too
    MODELS_CACHE[pid] = models;
    saveSettings({ providerModelsCache: { ...MODELS_CACHE } }); // fire & forget
    out.className = "prov-result ok";
    out.textContent = `OK ✓ ${models.length} models${key ? " — pick one above" : " (public catalog — add a key to chat)"}`;
  } catch (e) {
    out.className = "prov-result err";
    out.textContent = "error: " + e.message;
  }
}

// ---------------------------------------------------------------- init / save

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
  // Auto-fetch models on init for providers with a key (+ OpenRouter's public catalog, keyless)
  for (const p of PROVIDER_PRESETS) {
    if (s.providerKeys?.[p.id] || (p.aggregator && !(s.providerModelsCache?.[p.id]?.length))) {
      fetchModels(p.id);
    }
  }

  document.querySelectorAll(".prov-test").forEach((b) =>
    b.addEventListener("click", () => fetchModels(b.dataset.id)));
}

$("btn-save").addEventListener("click", async () => {
  const providerKeys = {};
  const providerModels = {};
  const providerBaseUrls = {};
  for (const p of PROVIDER_PRESETS) {
    const k = $(`key-${p.id}`).value.trim();
    if (k) providerKeys[p.id] = k;
    const m = $(`pmodel-${p.id}`).value.trim();
    if (m) providerModels[p.id] = m;
    const u = $(`url-${p.id}`).value.trim().replace(/\/+$/, "");
    if (u) providerBaseUrls[p.id] = u;
  }
  await saveSettings({
    gatewayUrl: $("gw-url").value.trim().replace(/\/+$/, ""),
    gatewayUrlRemote: $("gw-url-remote").value.trim().replace(/\/+$/, ""),
    gatewayToken: $("gw-token").value.trim(),
    assistantName: $("a-name").value.trim() || "Andrzej",
    actionMode: $("a-mode").value,
    maxSteps: Math.max(1, Math.min(1000, Number($("a-maxsteps").value) || 200)),
    directMaxTokens: Math.max(256, Math.min(128000, Number($("a-maxtok").value) || 8192)),
    allowScreenshots: $("a-screenshots").checked,
    debug: $("a-debug").checked,
    fanOutConcurrency: Math.max(1, Math.min(20, Number($("a-fanconcurrency").value) || 4)),
    fanOutMaxTasks: Math.max(1, Math.min(50, Number($("a-fanmaxtasks").value) || 10)),
    fanOutWorkerTimeout: Math.max(30000, Math.min(600000, (Number($("a-fantimeout").value) || 180) * 1000)),
    fanOutMaxDepth: Math.max(1, Math.min(5, Number($("a-fandepth").value) || 2)),
    providerKeys,
    providerModels,
    providerBaseUrls,
  });
  const st = $("status");
  st.textContent = "Saved ✓";
  st.className = "ok";
  setTimeout(() => (st.textContent = ""), 2500);
});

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
