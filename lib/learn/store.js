// LEARN — persistent store for learned skills, playbooks and pending traces.
//
// Layout (chrome.storage.local — local to this browser profile, never synced):
//   learn1:idx           { domains: { "<domain>": { skills, playbooks, updatedAt } } }
//   learn1:d:<domain>    { v, domain, skills:{id:Skill}, playbooks:{id:Playbook}, log:[…] }
//   learn1:pending       [ trace, … ]   recorded sessions waiting for the learning pass
//
// One document per site keeps every write small (a skill run only rewrites
// its own site's doc) and makes "forget this site" a single key removal.
//
// All mutations are serialized through one promise chain: several tab groups
// (and the options page, through its own store instance — that's why reads
// never cache) can finish tasks at the same moment, and read-modify-write on
// the same key must not interleave.
//
// The KV backend is injected so the whole store runs under plain Node with
// memoryKv() (scripts/learn-store.test.mjs).

import { hash32, normalizeGoal, cleanLine, slug, urlOrigin, hasTemplate, isReplayableGoal, isUnsafeLabel } from "./text.js";
import { etld1, hostnameOf } from "../domain.js";

const K_IDX = "learn1:idx";
const K_DOMAIN = (d) => `learn1:d:${d}`;
const K_PENDING = "learn1:pending";

export const MAX_SKILLS_PER_DOMAIN = 60;
export const MAX_PLAYBOOKS_PER_DOMAIN = 30;
const MAX_LOG = 30;
const MAX_PENDING = 4;
const MAX_GOALS_PER_PLAYBOOK = 10;
const MAX_NOPLAN = 60;

// A skill that has never replayed successfully is dropped after this many
// consecutive blamed failures; a proven one gets one more chance.
const DISABLE_AFTER_CANDIDATE = 2;
const DISABLE_AFTER_TRUSTED = 3;
const TRUST_AFTER_OK = 2;

export function chromeKv() {
  return {
    async get(key) { const r = await chrome.storage.local.get(key); return r?.[key]; },
    async set(key, value) { await chrome.storage.local.set({ [key]: value }); },
    async remove(key) { await chrome.storage.local.remove(key); },
  };
}

export function memoryKv(initial = {}) {
  const m = new Map(Object.entries(initial));
  return {
    async get(key) { const v = m.get(key); return v === undefined ? undefined : structuredClone(v); },
    async set(key, value) { m.set(key, structuredClone(value)); },
    async remove(key) { m.delete(key); },
    _map: m,
  };
}

function emptyDoc(domain) {
  return { v: 1, domain, skills: {}, playbooks: {}, log: [], updatedAt: 0 };
}

function emptyStats() {
  return { runs: 0, ok: 0, fail: 0, streak: 0, lastRunAt: 0, lastOkAt: 0, lastFail: "", avgMs: 0, saved: 0 };
}

/** Identity of WHAT a skill does (tools + targets + value templates), used to
 *  recognise "the same skill learned again under another name". */
export function skillSignature(skill) {
  const parts = (skill.steps || []).map((s) => {
    const t = s.target ? `${s.target.role || ""}|${s.target.nameTpl || s.target.name || ""}|${s.target.na || ""}` : "";
    const flags = [s.pressEnter ? "E" : "", s.clear === false ? "A" : "", s.optional ? "O" : "", s.dblclick ? "D" : "", s.byValue ? "V" : "", s.to || "", s.dy || ""].join("");
    return [s.tool, t, s.value ?? "", s.key ?? "", s.url ?? "", s.label ?? "", flags].join("~");
  });
  return hash32(parts.join("\n"));
}

function chainSignature(chain) {
  return hash32((chain || []).map((c) => c.skill).join(">"));
}

const IMPORT_TOOLS = new Set(["click", "fill", "press", "select_option", "navigate", "back", "forward", "scroll", "hover"]);

function plainStrings(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj && typeof obj === "object" ? obj : {})) out[slug(k, 32)] = cleanLine(v, 300);
  return out;
}

function cleanImportParams(raw) {
  const out = [];
  for (const p of Array.isArray(raw) ? raw.slice(0, 10) : []) {
    if (!p || typeof p !== "object") continue;
    const name = slug(p.name, 32);
    if (name && !out.some((x) => x.name === name)) out.push({ name, description: cleanLine(p.description, 160), example: cleanLine(p.example, 300) });
  }
  return out;
}

const SITE_OF_KEY = (key) => String(key).split("@")[0];

/** Structural re-check of a skill coming from an import file. Returns a clean
 *  { name, description, params, steps, start } or null. */
function sanitizeImportedSkill(domainKey, raw) {
  if (!raw || typeof raw !== "object" || typeof raw.name !== "string" || !Array.isArray(raw.steps)) return null;
  if (!raw.steps.length || raw.steps.length > 24) return null;
  const site = SITE_OF_KEY(domainKey);
  const steps = [];
  for (const st of raw.steps) {
    if (!st || typeof st !== "object" || !IMPORT_TOOLS.has(st.tool)) return null;
    if (st.tool === "navigate") {
      const origin = urlOrigin(st.url);
      if (!origin || hasTemplate(origin) || !/^https?:\/\//.test(origin)) return null;
      if (etld1(hostnameOf(origin)) !== site) return null; // a skill may only open pages of its own site
    } else if (["click", "fill", "select_option", "hover"].includes(st.tool)) {
      if (!st.target || typeof st.target !== "object" || typeof st.target.role !== "string") return null;
      if (st.tool !== "fill" && [st.target.name, st.target.aria, st.target.text].some((l) => l && isUnsafeLabel(l))) return null; // pay / buy / delete / send never ride in on an import
      if (st.tool === "fill" && /password/i.test(String(st.target.type || ""))) return null;
    }
    let step;
    try { step = JSON.parse(JSON.stringify(st)); } catch { return null; }
    if (!Array.isArray(step.expect)) step.expect = [];
    steps.push(step);
  }
  return {
    name: slug(raw.name), description: cleanLine(raw.description, 240), params: cleanImportParams(raw.params), steps,
    start: raw.start && typeof raw.start === "object" ? { host: cleanLine(raw.start.host, 120), path: cleanLine(raw.start.path, 200), url: "" } : null,
  };
}

export class SkillStore {
  constructor(kv) {
    this.kv = kv;
    this._q = Promise.resolve();
  }

  /** Run `fn` exclusively (serialized with every other mutation). */
  _locked(fn) {
    const run = this._q.then(fn, fn);
    this._q = run.then(() => {}, () => {});
    return run;
  }

  // ---------------------------------------------------------------- reads

  async index() {
    return (await this.kv.get(K_IDX)) || { domains: {} };
  }

  async listDomains() {
    const idx = await this.index();
    return Object.entries(idx.domains || {})
      .map(([domain, meta]) => ({ domain, ...meta }))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  async getDomain(domain) {
    if (!domain) return null;
    const doc = await this.kv.get(K_DOMAIN(domain));
    return doc && doc.v === 1 ? doc : null;
  }

  /** Skills of a domain that may be used right now (not disabled), in the
   *  order they were learned — i.e. the order of the flow on the site, which
   *  is how a planner (model or person) reads them most easily.
   *  (chrome.storage does not preserve object key order, hence `order`.) */
  async usableSkills(domain) {
    const doc = await this.getDomain(domain);
    if (!doc) return [];
    return Object.values(doc.skills)
      .filter((s) => s.status !== "disabled" && Array.isArray(s.steps) && s.steps.length)
      .sort((a, b) => (a.order ?? 1e9) - (b.order ?? 1e9) || (a.createdAt || 0) - (b.createdAt || 0) || String(a.name).localeCompare(String(b.name)));
  }

  async hasSkills(domain) {
    const idx = await this.index();
    return !!(idx.domains?.[domain]?.skills > 0);
  }

  // ---------------------------------------------------------------- writes

  async _save(doc) {
    doc.updatedAt = Date.now();
    await this.kv.set(K_DOMAIN(doc.domain), doc);
    const idx = await this.index();
    idx.domains = idx.domains || {};
    idx.domains[doc.domain] = {
      skills: Object.values(doc.skills).filter((s) => s.status !== "disabled").length,
      total: Object.keys(doc.skills).length,
      playbooks: Object.keys(doc.playbooks).length,
      updatedAt: doc.updatedAt,
    };
    await this.kv.set(K_IDX, idx);
  }

  /**
   * Merge the result of a learning pass into the store.
   *   skills    compiled skills (see lib/learn/learner.js) — no id/stats yet
   *   playbook  optional { name, description, params, chain, goal, args }
   *   log       optional task log entry
   * A skill replaces an existing one when it has the same name OR the same
   * step signature (learned again under a different name). Stats survive the
   * replacement; a disabled skill that was re-learned gets a fresh chance.
   * Returns { added:[names], updated:[names], unchanged:[names], renamed:{new:old} }.
   */
  mergeLearned(domain, { skills = [], playbook = null, log = null } = {}) {
    return this._locked(async () => {
      const doc = (await this.getDomain(domain)) || emptyDoc(domain);
      const now = Date.now();
      const out = { added: [], updated: [], unchanged: [], renamed: {} };
      const byName = new Map(Object.values(doc.skills).map((s) => [s.name, s]));
      const bySig = new Map(Object.values(doc.skills).map((s) => [s.sig, s]));

      for (const raw of skills) {
        const sig = skillSignature(raw);
        let existing = byName.get(raw.name) || null;
        if (!existing && bySig.has(sig)) {
          existing = bySig.get(sig);
          out.renamed[raw.name] = existing.name; // caller rewrites the playbook chain
        }
        if (existing) {
          if (existing.sig === sig && existing.status !== "disabled") {
            // Same procedure: keep the proven steps (they may carry refreshed
            // descriptors), but adopt a better description / new examples.
            existing.description = raw.description || existing.description;
            for (const p of raw.params || []) {
              const ep = (existing.params || []).find((x) => x.name === p.name);
              if (ep && p.example) ep.example = p.example;
            }
            existing.updatedAt = now;
            out.unchanged.push(existing.name);
            continue;
          }
          const keptName = existing.name;
          Object.assign(existing, {
            description: raw.description, params: raw.params, steps: raw.steps, start: raw.start,
            sig, updatedAt: now, version: (existing.version || 1) + 1, source: raw.source || existing.source,
            status: existing.status === "disabled" ? "candidate" : existing.status,
          });
          existing.name = keptName;
          existing.stats = existing.stats || emptyStats();
          existing.stats.streak = 0;
          existing.stats.lastFail = "";
          out.updated.push(keptName);
          bySig.set(sig, existing);
          continue;
        }
        const id = `sk_${hash32(domain + "|" + raw.name + "|" + now + "|" + Math.random())}`;
        const skill = {
          id, domain, name: raw.name, description: raw.description || "", params: raw.params || [], steps: raw.steps || [],
          start: raw.start || null, sig, status: "candidate", stats: emptyStats(),
          createdAt: now, updatedAt: now, version: 1, source: raw.source || null,
          order: (doc.seq = (doc.seq || 0) + 1),
        };
        doc.skills[id] = skill;
        byName.set(skill.name, skill);
        bySig.set(sig, skill);
        out.added.push(skill.name);
      }

      if (playbook && Array.isArray(playbook.chain) && playbook.chain.length) {
        const chain = playbook.chain
          .map((c) => ({ skill: out.renamed[c.skill] || c.skill, args: c.args || {} }))
          .filter((c) => byName.has(c.skill));
        if (chain.length) {
          const csig = chainSignature(chain);
          let pb = Object.values(doc.playbooks).find((p) => p.name === playbook.name) || Object.values(doc.playbooks).find((p) => p.csig === csig);
          if (!pb) {
            const id = `pb_${hash32(domain + "|" + playbook.name + "|" + now)}`;
            pb = { id, domain, name: playbook.name, goals: [], stats: emptyStats(), createdAt: now };
            doc.playbooks[id] = pb;
          }
          Object.assign(pb, { description: playbook.description || pb.description || "", params: playbook.params || [], chain, csig, updatedAt: now });
          if (playbook.goal) this._rememberGoal(pb, playbook.goal, playbook.args || {});
          out.playbook = pb.name;
        }
      }

      if (log) { doc.log.unshift({ at: now, ...log }); doc.log.length = Math.min(doc.log.length, MAX_LOG); }
      // New or changed skills may fit goals the planner turned down before.
      if (out.added.length || out.updated.length) doc.noplan = [];
      this._evict(doc);
      await this._save(doc);
      return out;
    });
  }

  /** The planner found no learned skill that fits `goalText` — remember that,
   *  so the identical task doesn't pay for a planning call every time it runs.
   *  Forgotten as soon as the site's skills change (see mergeLearned). */
  rememberNoPlan(domain, goalText) {
    return this._locked(async () => {
      const doc = await this.getDomain(domain);
      const norm = normalizeGoal(goalText);
      if (!doc || !norm) return false;
      doc.noplan = (doc.noplan || []).filter((n) => n !== norm);
      doc.noplan.unshift(norm);
      doc.noplan.length = Math.min(doc.noplan.length, MAX_NOPLAN);
      await this._save(doc);
      return true;
    });
  }

  _rememberGoal(pb, goalText, args) {
    const norm = normalizeGoal(goalText);
    // A short reply ("yes", "the second one") or a goal with a relative date
    // must never be replayed word for word — see isReplayableGoal().
    if (!norm || !isReplayableGoal(goalText)) return;
    pb.goals = (pb.goals || []).filter((g) => g.norm !== norm);
    pb.goals.unshift({ norm, text: cleanLine(goalText, 300), args, at: Date.now() });
    pb.goals.length = Math.min(pb.goals.length, MAX_GOALS_PER_PLAYBOOK);
  }

  /** Remember that `goalText` resolved to this playbook with these args, so
   *  the identical task replays next time with zero planning calls. */
  rememberGoal(domain, playbookName, goalText, args) {
    return this._locked(async () => {
      const doc = await this.getDomain(domain);
      const pb = doc && Object.values(doc.playbooks).find((p) => p.name === playbookName);
      if (!pb) return false;
      this._rememberGoal(pb, goalText, args);
      await this._save(doc);
      return true;
    });
  }

  /** Remember an ad-hoc chain the planner produced for `goalText` (no named
   *  playbook existed for it) so the identical task skips planning next time. */
  rememberChain(domain, goalText, chain) {
    return this._locked(async () => {
      const doc = await this.getDomain(domain);
      if (!doc || !Array.isArray(chain) || !chain.length || !isReplayableGoal(goalText)) return false;
      const names = new Set(Object.values(doc.skills).map((s) => s.name));
      const clean = chain.filter((c) => names.has(c.skill)).map((c) => ({ skill: c.skill, args: c.args || {} }));
      if (!clean.length) return false;
      const csig = chainSignature(clean);
      const now = Date.now();
      let pb = Object.values(doc.playbooks).find((p) => p.csig === csig && p.adhoc);
      if (!pb) {
        const id = `pb_${hash32(doc.domain + "|adhoc|" + csig + "|" + now)}`;
        pb = { id, domain: doc.domain, name: `chain_${csig}`, description: "", params: [], adhoc: true, goals: [], stats: emptyStats(), createdAt: now };
        doc.playbooks[id] = pb;
      }
      // Ad-hoc chains store the RESOLVED args per goal (no task-level params).
      Object.assign(pb, { chain: clean.map((c) => ({ skill: c.skill, args: {} })), csig, updatedAt: now });
      const norm = normalizeGoal(goalText);
      pb.goals = (pb.goals || []).filter((g) => g.norm !== norm);
      pb.goals.unshift({ norm, text: cleanLine(goalText, 300), resolved: clean, at: now });
      pb.goals.length = Math.min(pb.goals.length, MAX_GOALS_PER_PLAYBOOK);
      this._evict(doc);
      await this._save(doc);
      return true;
    });
  }

  _evict(doc) {
    const skills = Object.values(doc.skills);
    if (skills.length > MAX_SKILLS_PER_DOMAIN) {
      const rank = (s) => (s.status === "disabled" ? 0 : s.status === "candidate" ? 1 : 2);
      skills.sort((a, b) => rank(a) - rank(b) || (a.stats?.lastOkAt || a.updatedAt || 0) - (b.stats?.lastOkAt || b.updatedAt || 0));
      for (const s of skills.slice(0, skills.length - MAX_SKILLS_PER_DOMAIN)) delete doc.skills[s.id];
    }
    const pbs = Object.values(doc.playbooks);
    if (pbs.length > MAX_PLAYBOOKS_PER_DOMAIN) {
      pbs.sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
      for (const p of pbs.slice(0, pbs.length - MAX_PLAYBOOKS_PER_DOMAIN)) delete doc.playbooks[p.id];
    }
    // Drop playbook chain entries whose skill no longer exists.
    const names = new Set(Object.values(doc.skills).map((s) => s.name));
    for (const p of Object.values(doc.playbooks)) {
      if (!(p.chain || []).every((c) => names.has(c.skill))) delete doc.playbooks[p.id];
    }
  }

  /**
   * Record the outcome of one replay of a skill and apply the trust rules.
   *   blame=false  the failure wasn't the skill's fault (wrong page, user stop,
   *                denied approval, a dialog asking for a decision) — counted
   *                as a run, not as a strike.
   *   version      the definition that actually ran. If a learning pass has
   *                replaced the skill since, neither the outcome nor the
   *                patches may touch the new definition.
   *   patches      self-healing refreshes from confirmed steps (see _applyPatches),
   *                written together with the stats — one storage write per run.
   * Returns the skill's status.
   */
  recordRun(domain, skillId, { ok, ms = 0, reason = "", blame = true, steps = 0, version = null, patches = null } = {}) {
    return this._locked(async () => {
      const doc = await this.getDomain(domain);
      const s = doc?.skills?.[skillId];
      if (!s) return null;
      if (version != null && (s.version || 1) !== version) return s.status;
      const st = (s.stats = s.stats || emptyStats());
      const now = Date.now();
      st.runs++; st.lastRunAt = now;
      if (ok) {
        st.ok++; st.streak = 0; st.lastOkAt = now; st.lastFail = "";
        st.avgMs = st.avgMs ? Math.round(st.avgMs * 0.7 + ms * 0.3) : Math.round(ms);
        st.saved += steps;
        if (s.status !== "disabled" && st.ok >= TRUST_AFTER_OK) s.status = "trusted";
      } else {
        st.fail++; st.lastFail = cleanLine(reason, 160);
        if (blame) {
          st.streak++;
          const limit = s.status === "trusted" ? DISABLE_AFTER_TRUSTED : DISABLE_AFTER_CANDIDATE;
          if (st.streak >= limit) s.status = "disabled";
        }
      }
      if (patches && patches.length) this._applyPatches(s, patches);
      await this._save(doc);
      return s.status;
    });
  }

  /** Self-healing: fold what confirmed steps saw (current ids, position, look,
   *  which evidence held) into the stored step definitions. */
  _applyPatches(skill, patches) {
    let dirty = false;
    for (const { idx, target, sig, expect } of patches) {
      const step = skill.steps[idx];
      if (!step) continue;
      if (target && step.target) { Object.assign(step.target, target); dirty = true; }
      if (sig && step.target) { step.sig = { ...(step.sig || {}), ...sig }; dirty = true; }
      // evidence counters (which learned postconditions really re-occur)
      if (Array.isArray(expect) && expect.length === (step.expect || []).length) { step.expect = expect; dirty = true; }
    }
    return dirty;
  }

  /** Apply descriptor refreshes on their own (see recordRun for the usual path). */
  refreshSteps(domain, skillId, patches, version = null) {
    if (!patches || !patches.length) return Promise.resolve(false);
    return this._locked(async () => {
      const doc = await this.getDomain(domain);
      const s = doc?.skills?.[skillId];
      if (!s) return false;
      if (version != null && (s.version || 1) !== version) return false;
      const dirty = this._applyPatches(s, patches);
      if (dirty) await this._save(doc);
      return dirty;
    });
  }

  setStatus(domain, skillId, status) {
    return this._locked(async () => {
      const doc = await this.getDomain(domain);
      const s = doc?.skills?.[skillId];
      if (!s) return false;
      s.status = status;
      if (status !== "disabled") { s.stats = s.stats || emptyStats(); s.stats.streak = 0; doc.noplan = []; }
      await this._save(doc);
      return true;
    });
  }

  removeSkill(domain, skillId) {
    return this._locked(async () => {
      const doc = await this.getDomain(domain);
      if (!doc?.skills?.[skillId]) return false;
      delete doc.skills[skillId];
      this._evict(doc);
      await this._save(doc);
      return true;
    });
  }

  removePlaybook(domain, playbookId) {
    return this._locked(async () => {
      const doc = await this.getDomain(domain);
      if (!doc?.playbooks?.[playbookId]) return false;
      delete doc.playbooks[playbookId];
      await this._save(doc);
      return true;
    });
  }

  removeDomain(domain) {
    return this._locked(async () => {
      await this.kv.remove(K_DOMAIN(domain));
      const idx = await this.index();
      if (idx.domains) delete idx.domains[domain];
      await this.kv.set(K_IDX, idx);
      return true;
    });
  }

  clearAll() {
    return this._locked(async () => {
      const idx = await this.index();
      for (const d of Object.keys(idx.domains || {})) await this.kv.remove(K_DOMAIN(d));
      await this.kv.set(K_IDX, { domains: {} });
      await this.kv.remove(K_PENDING);
      return true;
    });
  }

  addLog(domain, entry) {
    return this._locked(async () => {
      const doc = await this.getDomain(domain);
      if (!doc) return false;
      doc.log.unshift({ at: Date.now(), ...entry });
      doc.log.length = Math.min(doc.log.length, MAX_LOG);
      await this._save(doc);
      return true;
    });
  }

  // ---------------------------------------------------------------- export / import

  async exportAll() {
    const idx = await this.index();
    const domains = {};
    for (const d of Object.keys(idx.domains || {})) {
      const doc = await this.getDomain(d);
      if (doc) domains[d] = doc;
    }
    return { format: "andrzej-skills", v: 1, exportedAt: Date.now(), domains };
  }

  /**
   * Import an export file. Nothing in it is taken on trust: every skill is
   * re-checked structurally (known tools only, navigation only within its own
   * site, no template in a URL's origin), starts unproven ("candidate", empty
   * stats) and is MERGED into what is already stored — same-named skills are
   * replaced, everything else stays.
   * Returns the number of sites that received at least one skill.
   */
  importAll(data) {
    return this._locked(async () => {
      if (!data || data.format !== "andrzej-skills" || data.v !== 1 || typeof data.domains !== "object" || !data.domains) {
        throw new Error("Not an Andrzej skills export (format/v mismatch).");
      }
      const now = Date.now();
      let n = 0;
      for (const [domain, src] of Object.entries(data.domains)) {
        if (!src || src.v !== 1 || src.domain !== domain || typeof src.skills !== "object" || !/^[a-z0-9.@:_-]{1,120}$/i.test(domain)) continue;
        const doc = (await this.getDomain(domain)) || emptyDoc(domain);
        const byName = new Map(Object.values(doc.skills).map((s) => [s.name, s]));
        let added = 0;
        for (const raw of Object.values(src.skills || {})) {
          const clean = sanitizeImportedSkill(domain, raw);
          if (!clean) continue;
          const old = byName.get(clean.name);
          if (old) delete doc.skills[old.id];
          const id = `sk_${hash32(domain + "|" + clean.name + "|" + now + "|" + Math.random())}`;
          const skill = { id, domain, ...clean, sig: "", status: "candidate", stats: emptyStats(), createdAt: now, updatedAt: now, version: 1, order: (doc.seq = (doc.seq || 0) + 1), source: { imported: true, at: now } };
          skill.sig = skillSignature(skill);
          doc.skills[id] = skill;
          byName.set(skill.name, skill);
          added++;
        }
        if (!added) continue;
        for (const p of Object.values(src.playbooks || {})) {
          if (!p || typeof p.name !== "string" || !Array.isArray(p.chain) || p.adhoc) continue;
          const chain = p.chain.filter((c) => c && byName.has(c.skill)).map((c) => ({ skill: c.skill, args: plainStrings(c.args) }));
          if (chain.length !== p.chain.length) continue; // a chain with a hole is not the task
          const name = slug(p.name);
          for (const old of Object.values(doc.playbooks)) if (old.name === name) delete doc.playbooks[old.id];
          const id = `pb_${hash32(domain + "|" + name + "|" + now)}`;
          // remembered goals are NOT imported: what replays word for word here must have been planned here
          doc.playbooks[id] = { id, domain, name, description: cleanLine(p.description, 240), params: cleanImportParams(p.params), chain, csig: chainSignature(chain), goals: [], stats: emptyStats(), createdAt: now, updatedAt: now };
        }
        doc.noplan = [];
        this._evict(doc);
        await this._save(doc);
        n++;
      }
      return n;
    });
  }

  // ---------------------------------------------------------------- pending traces

  /** Persist a finished session's trace BEFORE the learning call, so a killed
   *  service worker can't lose it — resumePending() picks it up on restart. */
  pushPending(trace) {
    return this._locked(async () => {
      const list = (await this.kv.get(K_PENDING)) || [];
      const next = list.filter((t) => t.id !== trace.id);
      next.push(trace);
      while (next.length > MAX_PENDING) next.shift();
      await this.kv.set(K_PENDING, next);
      return true;
    });
  }

  async listPending() {
    return (await this.kv.get(K_PENDING)) || [];
  }

  removePending(id) {
    return this._locked(async () => {
      const list = (await this.kv.get(K_PENDING)) || [];
      await this.kv.set(K_PENDING, list.filter((t) => t.id !== id));
      return true;
    });
  }

  /** Bump a pending trace's attempt counter; returns the new count. */
  bumpPending(id) {
    return this._locked(async () => {
      const list = (await this.kv.get(K_PENDING)) || [];
      const t = list.find((x) => x.id === id);
      if (!t) return 0;
      t.attempts = (t.attempts || 0) + 1;
      await this.kv.set(K_PENDING, list);
      return t.attempts;
    });
  }
}

let _store = null;
/** The service worker's shared store (chrome.storage.local-backed). */
export function getStore() {
  if (!_store) _store = new SkillStore(chromeKv());
  return _store;
}
