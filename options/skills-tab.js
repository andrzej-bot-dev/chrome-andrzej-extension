// Settings → "Skills" tab: see and manage what the learning system
// (lib/learn/) has learned. Reads the same store the service worker writes
// (chrome.storage.local) and re-renders when it changes, so skills show up
// here the moment a task has been learned from.
//
// Everything rendered here originates from web pages (element labels) or a
// model reply (skill names/descriptions) — it is inserted as TEXT only, never
// as HTML.
import { SkillStore, chromeKv } from "../lib/learn/store.js";

const store = new SkillStore(chromeKv());

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  }
  return el;
}

function ago(ts) {
  if (!ts) return "never";
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

function stepText(step) {
  const t = step.target || {};
  const label = t.dynamic ? t.nameTpl : t.name;
  const what = label ? `${t.role || "element"} “${label}”` : (t.role || "");
  switch (step.tool) {
    case "navigate": return `open ${step.url}`;
    case "fill": return `type ${step.value === "" ? "(empty)" : `“${step.value}”`} into ${what}${step.pressEnter ? " + Enter" : ""}`;
    case "select_option": return `select “${step.label}” in ${what}`;
    case "press": return `press ${step.key}`;
    case "scroll": return `scroll ${step.to || (step.dy ? step.dy + "px" : "down")}`;
    case "back": return "go back";
    case "forward": return "go forward";
    case "hover": return `hover ${what}`;
    default: return `${step.tool} ${what}`;
  }
}

function expectText(step) {
  const bits = [];
  for (const c of step.expect || []) {
    if ((c.miss || 0) >= 2 && !(c.hit > 0)) continue; // no longer consulted
    if (c.k === "url") bits.push(`URL → ${c.path}`);
    else if (c.k === "urlChanged") bits.push("URL changes");
    else if (c.k === "value") bits.push(`field shows “${c.eq ?? c.has}”`);
    else if (c.k === "selected") bits.push(`“${c.has}” selected`);
    else if (c.k === "state") bits.push(`${c.attr}=${c.val}`);
    else if (c.k === "targetGone") bits.push("it disappears");
    else if (c.k === "appears") bits.push(`${c.role} “${c.name}” appears`);
    else if (c.k === "gone") bits.push(`${c.role} “${c.name}” goes away`);
  }
  if (step.visual && step.visual !== "none") bits.push(`screen changes (${step.visual})`);
  return bits.slice(0, 4).join(" · ");
}

function statusBadge(skill) {
  const map = { trusted: ["set", "trusted"], candidate: ["dirty", "new"], disabled: ["none", "disabled"] };
  const [cls, text] = map[skill.status] || map.candidate;
  return h("span", { class: `key-badge ${cls}`, text });
}

function skillCard(domain, skill, rerender) {
  const st = skill.stats || {};
  const params = (skill.params || []).map((p) => p.name).join(", ");
  const stats = [
    `${skill.steps.length} step${skill.steps.length === 1 ? "" : "s"}`,
    st.runs ? `replayed ${st.ok}× ok${st.fail ? `, ${st.fail}× failed` : ""}` : "not replayed yet",
    st.avgMs ? `~${(st.avgMs / 1000).toFixed(1)}s` : "",
    st.saved ? `≈${st.saved} model steps saved` : "",
    `learned ${ago(skill.updatedAt)}`,
  ].filter(Boolean).join(" · ");

  const steps = h("ol", { class: "sk-steps" }, skill.steps.map((step) => h("li", {},
    step.sig?.thumb ? h("img", { class: "sk-thumb", src: `data:image/jpeg;base64,${step.sig.thumb}`, alt: "", title: "how this control looked when it was learned" }) : null,
    h("span", { class: "sk-step-main" },
      h("span", { text: stepText(step) }),
      step.optional ? h("span", { class: "sk-opt", text: " optional" }) : null,
      expectText(step) ? h("span", { class: "sk-expect", text: `→ ${expectText(step)}` }) : null,
    ),
  )));

  const toggle = h("button", {
    type: "button", class: "ghost sk-btn", text: skill.status === "disabled" ? "Enable" : "Disable",
    onclick: async () => { await store.setStatus(domain, skill.id, skill.status === "disabled" ? "candidate" : "disabled"); rerender(); },
  });
  const del = h("button", {
    type: "button", class: "ghost sk-btn", text: "Delete",
    onclick: async () => { if (confirm(`Delete the skill "${skill.name}"?`)) { await store.removeSkill(domain, skill.id); rerender(); } },
  });

  return h("details", { class: `sk-card${skill.status === "disabled" ? " off" : ""}` },
    h("summary", {},
      h("span", { class: "sk-name", text: `${skill.name}(${params})` }),
      statusBadge(skill),
      h("span", { class: "sk-desc", text: skill.description || "" }),
    ),
    h("div", { class: "hint", text: stats }),
    skill.status === "disabled" && st.lastFail ? h("div", { class: "hint sk-fail", text: `Disabled after repeated failures — last: ${st.lastFail}. It is re-enabled automatically when a task re-learns it.` }) : null,
    (skill.params || []).length ? h("div", { class: "hint", text: `Parameters: ${skill.params.map((p) => `${p.name} — ${p.description || "value"} (e.g. “${p.example}”)`).join("; ")}` }) : null,
    steps,
    h("div", { class: "sk-actions" }, toggle, del),
  );
}

function domainBlock(doc, rerender) {
  const skills = Object.values(doc.skills || {}).sort((a, b) => (a.order ?? 1e9) - (b.order ?? 1e9) || String(a.name).localeCompare(String(b.name)));
  const playbooks = Object.values(doc.playbooks || {}).filter((p) => !p.adhoc);
  const remembered = Object.values(doc.playbooks || {}).reduce((n, p) => n + (p.goals || []).length, 0);
  const head = `${doc.domain} — ${skills.length} skill${skills.length === 1 ? "" : "s"}${playbooks.length ? ` · ${playbooks.length} playbook${playbooks.length === 1 ? "" : "s"}` : ""} · updated ${ago(doc.updatedAt)}`;
  return h("details", { class: "sk-site", open: true },
    h("summary", {}, h("span", { class: "sk-site-name", text: head })),
    skills.map((s) => skillCard(doc.domain, s, rerender)),
    playbooks.length ? h("div", { class: "sk-pb" },
      h("div", { class: "hint", text: "Playbooks (whole-task chains):" }),
      playbooks.map((p) => h("div", { class: "sk-pb-row" },
        h("b", { text: p.name }), h("span", { text: `: ${(p.chain || []).map((c) => c.skill).join(" → ")}` }),
      )),
    ) : null,
    remembered ? h("div", { class: "hint", text: `${remembered} task${remembered === 1 ? "" : "s"} remembered word-for-word — repeating one replays with no planning call.` }) : null,
    h("div", { class: "sk-actions" }, h("button", {
      type: "button", class: "ghost sk-btn", text: `Forget everything for ${doc.domain}`,
      onclick: async () => { if (confirm(`Forget all skills learned on ${doc.domain}?`)) { await store.removeDomain(doc.domain); rerender(); } },
    })),
  );
}

async function render() {
  const root = document.getElementById("skills-root");
  if (!root) return;
  const domains = await store.listDomains();
  const pending = await store.listPending();
  const blocks = [];
  for (const d of domains) {
    const doc = await store.getDomain(d.domain);
    if (doc && Object.keys(doc.skills || {}).length) blocks.push(domainBlock(doc, render));
  }
  const nodes = blocks.length ? blocks : [h("p", { class: "hint", text: "Nothing learned yet. Run a task to the end (the assistant must finish with a verified result) — afterwards the skills it learned for that site appear here." })];
  if (pending.length) nodes.push(h("p", { class: "hint", text: `${pending.length} finished task${pending.length === 1 ? "" : "s"} waiting to be learned from (retried automatically).` }));
  root.replaceChildren(...nodes);
}

function download(name, text) {
  const a = h("a", { href: URL.createObjectURL(new Blob([text], { type: "application/json" })), download: name });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

export function initSkillsTab() {
  let timer = null;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !Object.keys(changes).some((k) => k.startsWith("learn1:"))) return;
    clearTimeout(timer);
    timer = setTimeout(render, 250);
  });
  document.getElementById("sk-export")?.addEventListener("click", async () => {
    download(`andrzej-skills-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(await store.exportAll(), null, 1));
  });
  const file = document.getElementById("sk-import-file");
  document.getElementById("sk-import")?.addEventListener("click", () => file?.click());
  file?.addEventListener("change", async () => {
    const f = file.files?.[0];
    if (!f) return;
    try {
      const n = await store.importAll(JSON.parse(await f.text()));
      alert(`Imported skills for ${n} site${n === 1 ? "" : "s"}.`);
    } catch (e) { alert(`Import failed: ${e.message}`); }
    file.value = "";
    render();
  });
  document.getElementById("sk-clear")?.addEventListener("click", async () => {
    if (confirm("Forget ALL learned skills, on every site?")) { await store.clearAll(); render(); }
  });
  render();
}
