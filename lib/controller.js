// ChatController — one instance per tab group (= one conversation).
// Lives in the service worker: holds the OpenClaw session, agent loop and transcript.
// Side panels (sidepanel/panel.js) are thin views connected via a Port;
// thanks to this, the agent keeps working even when you browse tabs outside the group
// and the panel is hidden.

import { AgentLoop } from "./agent.js";
import { BrowserTools } from "./tools.js";
import { getPreset } from "./providers.js";
import { LearningSession } from "./learn/session.js";
import { makeLearnLlm } from "./learn/llm.js";

export class ChatController {
  /**
   * @param {object} deps
   *  groupId        – tab group
   *  groups         – GroupManager (sessionKey mapping, lastActiveTab)
   *  getSettings    – () => settings (cached from background)
   *  ensureBackend  – async () => ready active backend (gateway or direct)
   *  getBackend     – () => active backend or null (without connecting)
   *  getConnState   – () => {state, reason} last connection status
   *  updateBadge    – () => void (refresh approval badge)
   *  buildCatalog   – async () => {groups, active} model catalog
   *  applySelection – async ({mode, provider, model}) => switch backend/model
   */
  constructor(deps) {
    this.d = deps;
    this.groupId = deps.groupId;
    this.sessionKey = null;
    this.ports = new Set();
    this.chipSeq = 0;
    this.pendingApproval = null;    // {id, resolve, info}
    this.pendingPrefill = null;     // text to insert into input after panel opens
    this.lastActivityAt = Date.now();
    this._turnBusy = false;          // a turn is in flight (express skills + agent loop), see handleSend

    this.tools = new BrowserTools({
      groupId: this.groupId,
      getLastActiveTabId: () => this.d.groups.lastActiveTab.get(this.groupId) ?? null,
    });

    const chat = {
      sessionKey: () => this.sessionKey,
      supportsAttachments: () => this.d.getBackend()?.supportsAttachments ?? true,
      /** Timestamp of last LLM partial — agent loop uses this for stuck detection. */
      lastPartialAt: 0,
      /** Chars received in the current stream — drives the "streaming (Xs · Nk chars)" label. */
      lastPartialLen: 0,
      /** First partial of ANY kind (incl. reasoning/thinking activity) — proxy TTFB. */
      firstPartialAt: 0,
      /** First CONTENT partial (excludes thinking) — true time-to-first-content. */
      firstContentAt: 0,
      send: async ({ text, attachments, systemMessage, ephemeral }) => {
        const be = await this.d.ensureBackend();
        this.lastActivityAt = Date.now();
        chat.lastPartialAt = Date.now();
        chat.lastPartialLen = 0;
        chat.firstPartialAt = 0;
        chat.firstContentAt = 0;
        const sendT0 = Date.now();
        return be.sendAndWaitFinal({
          sessionKey: this.sessionKey,
          text, attachments, systemMessage, ephemeral,
          onPartial: (t, activityOnly) => {
            const now = Date.now();
            chat.lastPartialAt = now;
            if (!activityOnly) {
              chat.lastPartialLen = (t || "").length;
              if (!chat.firstContentAt) {
                chat.firstContentAt = now;
                this.broadcast({ t: "dbg", kind: "llm_first", phase: "content", afterMs: now - sendT0 });
              }
            }
            if (!chat.firstPartialAt) {
              chat.firstPartialAt = now;
              // Only announce a "thinking" phase when the first-ever event is pure
              // activity — a content-first model must not emit a spurious thinking
              // row before its content row (Qwen cross-check finding).
              if (activityOnly) this.broadcast({ t: "dbg", kind: "llm_first", phase: "thinking", afterMs: now - sendT0 });
            }
            this.broadcast({ t: "partial", text: t, act: !!activityOnly });
          },
        });
      },
      cancel: () => this.d.getBackend()?.cancelRun(this.sessionKey),
      resetTurn: () => { this.d.getBackend()?.resetTurn?.(this.sessionKey); },
      storePermanent: (role, text) => {
        const be = this.d.getBackend();
        if (be?.kind === "direct") be.storePermanent?.(this.sessionKey, role, text);
      },
      // ---- context accounting (direct mode only — the gateway owns its own history) ----
      /** Can the turn context be compacted here? */
      canCompact: () => this.d.getBackend()?.kind === "direct",
      /** Drop the turn's tool context (the loop sends a recap message next). */
      compactTurn: () => {
        const be = this.d.getBackend();
        if (be?.kind === "direct") be.compactTurn?.(this.sessionKey);
      },
      /** Estimated tokens the NEXT request will carry (max of estimate & last usage). */
      contextTokens: () => {
        const be = this.d.getBackend();
        return be?.kind === "direct" ? (be.getContextTokens?.(this.sessionKey) || 0) : 0;
      },
      /** Token usage of the last API response, if the provider reported it. */
      usage: () => {
        const be = this.d.getBackend();
        return be?.kind === "direct" ? (be.getLastUsage?.(this.sessionKey) || null) : null;
      },
    };

    // LEARN: records every task, learns skills from verified successes and
    // replays them on later, similar tasks (lib/learn/). Direct-mode only —
    // learning/planning need a model the extension can call on its own.
    this.learning = new LearningSession({
      tools: this.tools,
      getSettings: this.d.getSettings,
      llm: makeLearnLlm({ getSettings: this.d.getSettings }),
      available: () => this.d.getSettings().backendMode === "direct",
      kind: "chat",
      ui: {
        note: (text) => this.systemNote(text, { persist: true }),
        chip: (label, why) => this.addChip(label, why),
        approve: (info) => this.agent.approveMacro(info),
        working: (label) => this.broadcast({ t: "working", on: true, label }),
        step: (ev) => this.broadcast({ t: "dbg", kind: "act", tool: `⚡${ev.tool}`, ms: ev.ms, ok: ev.status !== "failed" }),
      },
    });

    this.agent = new AgentLoop({
      chat,
      tools: this.tools,
      getSettings: this.d.getSettings,
      learning: this.learning,
      ui: {
        addAssistant: (text) => this.addAssistant(text),
        addChip: (label, why) => this.addChip(label, why),
        requestApproval: (info) => this.requestApproval(info),
        setWorking: (on, label) => {
          this.broadcast({ t: "working", on: !!on, label: label || "" });
          this.d.groups.updateStatus(this.groupId, on ? "working" : "idle", label || "");
        },
        systemNote: (text, opts) => this.systemNote(text, opts),
        addScreenshotThumb: (dataUrl) => this.broadcast({ t: "shot", dataUrl }),
        setProgressLabel: (label) => this.d.groups.updateProgressLabel(this.groupId, label),
        debug: (kind, data) => this.broadcast({ t: "dbg", kind, ...data }),
      },
    });
  }

  async init() {
    this.sessionKey = await this.d.groups.getSessionKey(this.groupId);
    if (!this.sessionKey) {
      this.sessionKey = makeSessionKey();
      await this.d.groups.setSessionKey(this.groupId, this.sessionKey);
    } else {
      this.agent.markPreambleSent(this.sessionKey); // existing session already had the preamble
    }
    return this;
  }

  // ------------------------------------------------------------- transcript

  async loadTranscripts() {
    const { transcripts = {} } = await chrome.storage.local.get("transcripts");
    return transcripts;
  }

  async persist(entry) {
    if (!this.sessionKey) return;
    const transcripts = await this.loadTranscripts();
    const t = transcripts[this.sessionKey] || { title: "", updatedAt: 0, messages: [] };
    t.messages.push(entry);
    if (t.messages.length > 200) t.messages = t.messages.slice(-200);
    if (!t.title && entry.role === "user") t.title = String(entry.text || "").slice(0, 60);
    t.updatedAt = Date.now();
    transcripts[this.sessionKey] = t;
    const keys = Object.keys(transcripts).sort((a, b) => transcripts[b].updatedAt - transcripts[a].updatedAt);
    for (const k of keys.slice(30)) delete transcripts[k];
    await chrome.storage.local.set({ transcripts });
  }

  // ------------------------------------------------------------- ports (panels)

  async attach(port) {
    this.ports.add(port);
    port.onDisconnect.addListener(() => this.ports.delete(port));
    port.onMessage.addListener((msg) => this.onPanelMessage(msg).catch(e => {
      this.broadcast({ t: "note", text: "Error: " + e.message });
    }));

    const transcripts = await this.loadTranscripts();
    const t = this.sessionKey && transcripts[this.sessionKey];
    const settings = this.d.getSettings();
    // Determine current model label for display
    let currentModel = "";
    if (settings.backendMode === "direct") {
      currentModel = settings.directModel || "";
    } else if (settings.selectedModel) {
      currentModel = settings.selectedModel;
    }
    port.postMessage({
      t: "state",
      currentModel,
      assistantName: settings.assistantName || "Andrzej",
      debug: settings.debug,
      transcript: t?.messages || [],
      conn: this.d.getConnState(),
      working: this.agent.running,
      approval: this.pendingApproval ? { id: this.pendingApproval.id, ...this.pendingApproval.info } : null,
      prefill: this.pendingPrefill,
    });
    this.pendingPrefill = null;
    this.refreshSite();
    this.pushCatalog(port);
  }

  broadcast(msg) {
    for (const port of this.ports) {
      try { port.postMessage(msg); } catch { /* port died */ }
    }
  }

  async pushCatalog(port = null) {
    try {
      const cat = await this.d.buildCatalog();
      const msg = { t: "catalog", ...cat };
      if (port) port.postMessage(msg); else this.broadcast(msg);
    } catch { /* no catalog — panel will show placeholder */ }
  }

  async refreshSite() {
    if (!this.ports.size) return;
    const info = await this.tools.tabInfo();
    let origin = "";
    try { origin = new URL(info.url || "").origin; } catch { /* chrome:// etc. */ }
    const settings = this.d.getSettings();
    this.broadcast({
      t: "site",
      origin,
      label: origin ? origin.replace(/^https?:\/\//, "") : (info.url || "—").slice(0, 40),
      allowed: !!origin && settings.allowedSites.includes(origin),
      restricted: !!info.restricted,
      tabCount: info.groupTabs?.length || 0,
    });
  }

  // ------------------------------------------------------------- UI adapters

  async addAssistant(text) {
    await this.persist({ role: "assistant", text, at: Date.now() });
    this.broadcast({ t: "assistant", text });
  }

  async addUser(text) {
    await this.persist({ role: "user", text, at: Date.now() });
    this.broadcast({ t: "user", text });
  }

  async systemNote(text, { persist = false } = {}) {
    if (persist) await this.persist({ role: "system", text, at: Date.now() });
    this.broadcast({ t: "note", text });
  }

  addChip(label, why) {
    const id = "c" + (++this.chipSeq);
    this.broadcast({ t: "chip-add", id, label, why: why || "" });
    return {
      setResult: (ok, note, fullError) => {
        this.persist({ role: "chip", text: label + (why ? " — " + why : ""), ok, note, at: Date.now() });
        this.broadcast({ t: "chip-res", id, ok, note: note || (ok ? "ok" : "error"), fullError: fullError || note || "" });
      },
    };
  }

  requestApproval(info) {
    return new Promise((resolve) => {
      const id = "a" + Date.now().toString(36);
      this.pendingApproval = { id, resolve, info };
      this.broadcast({ t: "approval-req", id, ...info });
      this.d.updateBadge();
    });
  }

  resolveApproval(id, answer) {
    if (!this.pendingApproval || this.pendingApproval.id !== id) return;
    const { resolve, info } = this.pendingApproval;
    this.pendingApproval = null;
    this.broadcast({ t: "approval-done", id, verdict: answer === "no" ? "Rejected" : "OK" });
    this.d.updateBadge();
    // YOLO nudge: after N consecutive approvals on one site, offer site autopilot once.
    this._allowStreaks ??= new Map();
    this._yoloNudged ??= new Set();
    const org = info?.origin;
    if (org) {
      if (answer === "no") this._allowStreaks.set(org, 0);
      else {
        const n = (this._allowStreaks.get(org) || 0) + 1;
        this._allowStreaks.set(org, n);
        if (n >= 5 && !info.sensitive && !this._yoloNudged.has(org)) {
          this._yoloNudged.add(org);
          this.broadcast({ t: "yolo-nudge", origin: org });
        }
      }
    }
    resolve(answer);
  }

  hasPendingApproval() { return !!this.pendingApproval; }

  // ------------------------------------------------------------- commands from panel

  async onPanelMessage(msg) {
    this.lastActivityAt = Date.now();
    switch (msg.t) {
      case "send": return this.handleSend(msg.text, { includePage: msg.includePage, includeShot: msg.includeShot });
      case "stop": {
        this.learning.stop(); // also halts a learned-skill replay that runs before/inside the loop
        this.agent.stop();
        if (this.pendingApproval) this.resolveApproval(this.pendingApproval.id, "no");
        this.broadcast({ t: "working", on: false });
        this.broadcast({ t: "note", text: "Stopped." });
        this.d.groups.updateProgressLabel(this.groupId, "");
        this.d.groups.updateStatus(this.groupId, "done", "Stopped");
        return;
      }
      case "approval": return this.resolveApproval(msg.id, msg.answer);
      case "new-chat": return this.newChat();
      case "select-backend": return this.selectBackend(msg.group, msg.model);
      case "history-list": {
        const transcripts = await this.loadTranscripts();
        const items = Object.entries(transcripts)
          .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
          .map(([key, t]) => ({ key, title: t.title || "(untitled)", updatedAt: t.updatedAt, current: key === this.sessionKey }));
        const { sessionCosts: costs = {} } = await chrome.storage.local.get("sessionCosts");
        for (const it of items) it.usd = costs[it.key]?.usd ?? null;
        this.broadcast({ t: "history", items });
        return;
      }
      case "history-pick": {
        this.agent.stop();
        this.d.getBackend()?.resetSession?.(this.sessionKey);
        this.sessionKey = msg.key;
        await this.d.groups.setSessionKey(this.groupId, msg.key);
        this.agent.markPreambleSent(msg.key);
        const transcripts = await this.loadTranscripts();
        this.broadcast({ t: "reset", transcript: transcripts[msg.key]?.messages || [] });
        await this.pushSessionCost(); // badge shows the picked session's spend
        return;
      }
      case "allow-site": {
        // One-click autopilot for one origin (from the YOLO nudge card).
        const { allowedSites = [] } = this.d.getSettings();
        const sites = new Set(allowedSites);
        if (msg.origin) sites.add(msg.origin);
        await chrome.storage.local.set({ allowedSites: [...sites], actionMode: "auto" });
        this.systemNote(`✅ Auto-actions enabled for ${msg.origin || "this site"}.`);
        this.refreshSite?.();
        return;
      }
      case "get-cost": {
        return this.pushSessionCost();
      }
      case "history-del": {
        const transcripts = await this.loadTranscripts();
        delete transcripts[msg.key];
        await chrome.storage.local.set({ transcripts });
        return this.onPanelMessage({ t: "history-list" });
      }
      case "site-toggle": {
        const info = await this.tools.tabInfo();
        let origin = "";
        try { origin = new URL(info.url || "").origin; } catch { return; }
        if (!origin) return;
        const settings = this.d.getSettings();
        const sites = new Set(settings.allowedSites);
        if (msg.allowed) { sites.add(origin); if (settings.actionMode !== "auto") await chrome.storage.local.set({ actionMode: "auto" }); }
        else sites.delete(origin);
        await chrome.storage.local.set({ allowedSites: [...sites] });
        return;
      }
      case "refresh-site": return this.refreshSite();
      case "refresh-models": return this.pushCatalog();
      case "reconnect": {
        try { await this.d.ensureBackend(); await this.pushCatalog(); }
        catch (e) { /* status went via broadcast; extra note for clarity */ this.systemNote(e.message); }
        return;
      }
      default: return;
    }
  }

  async handleSend(text, { includePage = false, includeShot = false } = {}) {
    text = String(text || "").trim();
    if (!text) return;
    if (this._turnBusy || this.agent.running || this.d.getBackend()?.isBusy(this.sessionKey)) {
      return this.systemNote(`${this.d.getSettings().assistantName} is still working — stop (■) or wait.`);
    }
    // Claimed BEFORE the first await: a second "send" arriving while the user
    // message is being persisted must not start a second turn on the same tab.
    this._turnBusy = true;
    try {
      await this._handleSend(text, { includePage, includeShot });
    } finally {
      this._turnBusy = false;
    }
  }

  async _handleSend(text, { includePage = false, includeShot = false } = {}) {
    await this.addUser(text);

    // raw OpenClaw commands (e.g. /status, /model, /new) — only in OpenClaw mode
    if (text.startsWith("/") && this.d.getSettings().backendMode === "openclaw") {
      this.broadcast({ t: "working", on: true, label: "Sending command…" });
      try {
        const be = await this.d.ensureBackend();
        const reply = await be.sendAndWaitFinal({
          sessionKey: this.sessionKey, text, timeoutMs: 60000,
          onPartial: (t) => this.broadcast({ t: "partial", text: t }),
        });
        if (reply != null) await this.addAssistant(reply);
        else this.systemNote("No response.");
      } catch (e) {
        this.systemNote("Error: " + e.message);
      } finally {
        this.broadcast({ t: "working", on: false });
      }
      return;
    }

    try {
      await this.d.ensureBackend();
      // Start each turn with a fresh tab-group progress label — the agent will
      // emit {"tool":"progress"} to set a new one as soon as it knows what it's doing.
      await this.d.groups.updateProgressLabel(this.groupId, "");

      // LEARN: start recording; then, BEFORE the first model call, replay
      // whatever previously learned skills cover of this task. The model then
      // starts from the resulting page with a report of what is already done.
      this.learning.begin(text);
      let preface = "";
      const ex = await this.learning.express(text);
      if (this.learning.stopped) {
        await this.learning.end({ endReason: "stopped" });
        this.broadcast({ t: "working", on: false });
        return;
      }
      if (ex.ran) { preface = ex.preface; includePage = true; }

      await this.agent.run(text, { includePage, includeShot, preface });
      // Reflect HOW the turn ended in the tab-group indicator, so an unfinished
      // task doesn't masquerade as a green "done".
      const reason = this.agent.endReason;
      // LEARN: close the trace; after a verified success the learning pass runs
      // in the background (model call only — the page is no longer needed).
      this.learning.end({ endReason: reason, summary: this.agent.lastSummary, verified: this.agent.doneVerified }).catch((e) => console.warn("[learn] end failed:", e?.message || e));
      if (reason === "stopped") {
        // the "stop" handler already set the indicator — leave it.
      } else if (reason === "step-limit" || reason === "no-reply") {
        this.d.groups.updateStatus(this.groupId, "paused", "Incomplete");
      } else {
        this.d.groups.updateStatus(this.groupId, "done", reason === "ask" ? "Waiting for you" : "Task complete");
      }
    } catch (e) {
      this.systemNote("Error: " + e.message);
      this.broadcast({ t: "working", on: false });
      this.d.groups.updateStatus(this.groupId, "error", e.message.slice(0, 40));
      this.learning.end({ endReason: "error" }).catch(() => {});
    }
  }

  async newChat() {
    this.agent.stop();
    this.d.getBackend()?.resetSession?.(this.sessionKey);
    this.sessionKey = makeSessionKey();
    await this.d.groups.setSessionKey(this.groupId, this.sessionKey);
    await this.d.groups.updateProgressLabel(this.groupId, "");
    await this.d.groups.updateStatus(this.groupId, "idle", "");
    this.broadcast({ t: "reset", transcript: [] });
    await this.pushSessionCost(); // fresh conversation → cost badge resets
  }

  /** Push the CURRENT session's cost to the panel (no record → badge resets). */
  async pushSessionCost() {
    const { sessionCosts = {} } = await chrome.storage.local.get("sessionCosts");
    this.broadcast({ t: "cost", ...(sessionCosts[this.sessionKey] || {}) });
  }

  /** Backend/model selection from the panel: "openclaw" or "direct:<providerId>". */
  async selectBackend(group, model) {
    if (this.agent.running || this.d.getBackend()?.isBusy(this.sessionKey)) {
      return this.systemNote("Wait for the current response to finish, then change the model again.");
    }
    if (group === "openclaw") {
      await this.d.applySelection({ mode: "openclaw", model });
      if (model) {
        this.broadcast({ t: "working", on: true, label: "Switching model…" });
        try {
          const be = await this.d.ensureBackend();
          const reply = await be.sendAndWaitFinal({
            sessionKey: this.sessionKey, text: `/model ${model}`, timeoutMs: 30000, onPartial: () => {},
          });
          if (reply) await this.addAssistant(reply);
        } catch (e) { this.systemNote("Couldn't change model: " + e.message); }
        finally { this.broadcast({ t: "working", on: false }); }
      }
    } else if (group.startsWith("direct:")) {
      const pid = group.slice("direct:".length);
      const s = this.d.getSettings();
      const chosen = model || s.providerModels?.[pid] || "";
      await this.d.applySelection({ mode: "direct", provider: pid, model: chosen });
      const label = getPreset(pid)?.label || pid;
      this.systemNote(`Model: ${label}${chosen ? " — " + chosen : ""}`);
    }
    this.pushCatalog();
  }

  /** Command from context menu (background). */
  async queuePrompt({ mode, text, includePage }) {
    if (mode === "send") {
      return this.handleSend(text, { includePage: !!includePage, includeShot: false });
    }
    if (this.ports.size) this.broadcast({ t: "prefill", text });
    else this.pendingPrefill = text;
  }

  /** Proactive agent message in this session (e.g. heartbeat/cron). */
  async onUnsolicited(text) {
    await this.addAssistant(text);
  }

  /** OpenClaw server tool activity ("agent" events). */
  onServerActivity(detail) {
    this.broadcast({ t: "srv-act", ...detail });
  }

  isBusy() {
    return this._turnBusy || this.agent.running || !!this.d.getBackend()?.isBusy(this.sessionKey) || !!this.pendingApproval;
  }

  async dispose() {
    this.agent.stop();
    if (this.pendingApproval) this.resolveApproval(this.pendingApproval.id, "no");
    for (const port of this.ports) { try { port.disconnect(); } catch { /* ignore */ } }
    this.ports.clear();
  }
}

function makeSessionKey() {
  const rand = (crypto.randomUUID?.() || Math.random().toString(36).slice(2)).replace(/-/g, "").slice(0, 10);
  return `chrome-ext:${rand}`;
}
