// Direct LLM client (direct mode — "without OpenClaw"): talks directly to a provider's API
// in OpenAI-compatible or Anthropic-compatible format. Maintains its own
// conversation history per session (APIs are stateless), streams responses (SSE)
// and exposes the same interface as OpenClawGateway, so the rest of the extension
// (controller, agent loop) works unchanged.

import { getPreset } from "./providers.js";
import { pruneEphemeralHistory, estimateMessagesTokens, estimateTokens } from "./agent/context.js";

// ETAP 10: LLM 429 handling — do NOT fail the task on rate limits. Retry with
// exponential backoff: 10s → 30s → 60s → 120s, max 10 attempts (~10 min).
// Overridable per deployment via settings.llmRetryScheduleMs (used by tests).
const RATE_LIMIT_SCHEDULE_MS = [10000, 30000, 60000, 120000, 120000, 120000, 120000, 120000, 120000]; // 10 tries = 9 waits
const isRateLimitError = (e) => /\b429\b|rate.?limit/i.test(String(e?.message || e));
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); reject(signal.reason || new Error("aborted")); }, { once: true });
});

export class DirectBackend extends EventTarget {
  constructor({ getSettings, debug }) {
    super();
    this.getSettings = getSettings;
    this.debug = debug || (() => {});
    this.kind = "direct";
    this.connected = true;               // no persistent connection — readiness checked per request
    this.supportsAttachments = true;
    this.histories = new Map();          // sessionKey -> [permanent messages]
    this.toolContexts = new Map();        // sessionKey -> [ephemeral tool messages (rebuilt each turn)]
    this.lastUsage = new Map();          // sessionKey -> {input, output, cacheRead, cacheWrite, at} from the last API response
    this._systemTokens = new Map();      // sessionKey -> estimated tokens of the last system message
    this.sessionUsage = new Map();       // sessionKey -> cumulative {usd, in, out, reqs, exact} (cost badge)
    this.busy = new Set();
    this.aborts = new Map();             // sessionKey -> AbortController
    this.providerId = "";
    this.model = "";
    this.thinkingOverride = "";          // task-model-ctx (pt.11): per-task effort, bypasses settings.modelThinking
  }

  setSelection(providerId, model) {
    this.providerId = providerId || "";
    this.model = model || "";
  }

  /** task-model-ctx (pt.11): daemon-pinned reasoning effort for THIS backend
   *  instance only — never touches settings.modelThinking (the panel's own
   *  per-model map), same non-mutating pattern as setSelection() above. */
  setThinkingOverride(effort) {
    this.thinkingOverride = effort || "";
  }

  config() {
    const s = this.getSettings();
    const p = getPreset(this.providerId);
    if (!p) return null;
    const apiKey = (s.providerKeys?.[this.providerId] || "").trim();
    const baseUrl = (s.providerBaseUrls?.[this.providerId] || p.baseUrl).replace(/\/+$/, "");
    return {
      ...p, apiKey, baseUrl,
      model: this.model,
      maxTokens: Math.max(256, Number(s.directMaxTokens) || 8192),
      // per-model thinking effort set in the panel ("auto" = provider default);
      // a task-pinned override (task-model-ctx pt.11) takes priority over it.
      thinking: this.thinkingOverride || s.modelThinking?.[`${this.providerId}::${this.model}`] || "auto",
    };
  }

  ready() { const c = this.config(); return !!(c && c.apiKey); }

  // ---- interface compatible with OpenClawGateway ----
  sessionMatches(key, other) { return !!key && key === other; }
  isBusy(sessionKey) { return this.busy.has(sessionKey); }
  resetSession(sessionKey) {
    this.histories.delete(sessionKey);
    this.toolContexts.delete(sessionKey);
    this.lastUsage.delete(sessionKey);
  }

  /** Clear tool context at the start of each agent turn. */
  resetTurn(sessionKey) {
    this.toolContexts.delete(sessionKey);
    // The last usage reading measured a context whose ephemeral part was just
    // dropped — keeping it would trigger a spurious compaction at step 0.
    this.lastUsage.delete(sessionKey);
  }

  /**
   * CONTEXT COMPACTION: drop the whole ephemeral tool context of the current
   * turn. The agent loop calls this when the context window is nearly full and
   * replaces the dropped history with a recap message it sends next.
   */
  compactTurn(sessionKey) {
    this.toolContexts.set(sessionKey, []);
    // The last usage reading described the pre-compaction context — drop it so
    // the loop doesn't keep seeing a stale "context full" figure and re-compact.
    this.lastUsage.delete(sessionKey);
  }

  /** Usage from the last API response (input/output/cache tokens), if any. */
  getLastUsage(sessionKey) { return this.lastUsage.get(sessionKey) || null; }

  /** Cumulative usage of a session ({usd, in, out, reqs, exact}) — for the panel badge. */
  getSessionUsage(sessionKey) { return this.sessionUsage.get(sessionKey) || null; }

  /**
   * Per-session cost accounting: convert the request's token usage to USD —
   * exact for OpenRouter (it reports usage.cost), estimated from the cached
   * /models pricing otherwise — accumulate per session, and emit a "usage"
   * event for the UI.
   */
  _accumulateUsage(sessionKey, u, cfg) {
    if (!u || !(u.input || u.output || u.cacheRead || u.cacheWrite)) return;
    let exact = false, usd = 0;
    if (Number.isFinite(Number(u.cost))) { usd = Number(u.cost); exact = true; }
    else {
      const m = (this.getSettings().providerModelsCache?.[this.providerId] || [])
        .find((x) => x.id === cfg?.model);
      if (m && Number.isFinite(m.pricingIn) && Number.isFinite(m.pricingOut)) {
        const inTok = (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
        usd = inTok / 1e6 * m.pricingIn + (u.output || 0) / 1e6 * m.pricingOut;
      }
    }
    const rec = this.sessionUsage.get(sessionKey) || { usd: 0, in: 0, out: 0, reqs: 0, exact: false, updatedAt: 0 };
    rec.usd += usd;
    rec.in += (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
    rec.out += (u.output || 0);
    rec.reqs += 1;
    if (exact) rec.exact = true;
    rec.updatedAt = Date.now();
    this.sessionUsage.set(sessionKey, rec);
    try { this.dispatchEvent(new CustomEvent("usage", { detail: { sessionKey, usage: { ...rec } } })); } catch { /* no listeners */ }
  }

  /**
   * Best-effort size of the NEXT request's context in tokens: the maximum of a
   * chars/4 estimate over everything we'd send and the last real usage reading.
   */
  getContextTokens(sessionKey) {
    const est = estimateMessagesTokens([
      ...(this.histories.get(sessionKey) || []),
      ...(this.toolContexts.get(sessionKey) || []),
    ]) + (this._systemTokens.get(sessionKey) || 0);
    const u = this.lastUsage.get(sessionKey);
    const measured = u ? (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0) : 0;
    return Math.max(est, measured);
  }

  /** Store a permanent message in history without making an LLM call. */
  storePermanent(sessionKey, role, text) {
    const h = this.histories.get(sessionKey) || [];
    h.push({ role, text, images: [] });
    this.histories.set(sessionKey, h);
  }

  ping() { return true; }
  makeSessionKey() {
    const r = (crypto.randomUUID?.() || Math.random().toString(36).slice(2)).replace(/-/g, "").slice(0, 10);
    return `direct-${r}`;
  }
  close() {
    for (const a of this.aborts.values()) { try { a.abort("close"); } catch { /* ignore */ } }
    this.aborts.clear();
    this.busy.clear();
  }

  emitStatus() {
    const c = this.config();
    const ok = !!(c && c.apiKey);
    this.dispatchEvent(new CustomEvent("status", {
      detail: { state: ok ? "online" : "offline", reason: ok ? c.label : "Add a provider API key in settings." },
    }));
  }

  // ---- models ----
  async listModels() {
    const c = this.config();
    if (!c) return [];
    // OpenRouter's /models catalog is public — list it even without a key (chat still needs one).
    if (!c.apiKey && c.id !== "openrouter") return [];
    try {
      const live = c.format === "anthropic" ? await this._listAnthropic(c) : await this._listOpenAI(c);
      if (live.length) return live;
    } catch (e) { this.debug("×", `models.list(${c.id}): ${e.message}`); }
    return []; // no hardcoded fallback — models must come from the API
  }

  async _listOpenAI(c) {
    const res = await fetch(`${c.baseUrl}/models`, { headers: this._openaiHeaders(c) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const arr = data?.data || data?.models || (Array.isArray(data) ? data : []);
    return arr.map((m) => {
      const id = String(m.id || m.name || m).replace(/^models\//, "");
      if (!id) return null;
      const pin = Number(m.pricing?.prompt);
      const pout = Number(m.pricing?.completion);
      return {
        id,
        name: typeof m.name === "string" && m.name !== id ? m.name : "",
        contextLength: Number(m.context_length) || 0,
        pricingIn: Number.isFinite(pin) ? pin * 1e6 : null,    // $ per 1M input tokens
        pricingOut: Number.isFinite(pout) ? pout * 1e6 : null, // $ per 1M output tokens
        vision: Array.isArray(m.architecture?.input_modalities) && m.architecture.input_modalities.includes("image"),
      };
    }).filter(Boolean);
  }

  async _listAnthropic(c) {
    const res = await fetch(`${c.baseUrl}/v1/models`, { headers: this._anthropicHeaders(c) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    return (data?.data || []).map((m) => ({ id: m.id, name: m.display_name || m.id }));
  }

  _openaiHeaders(c) {
    const h = { "content-type": "application/json" };
    if (c.apiKey) h.authorization = `Bearer ${c.apiKey}`;
    if (c.id === "openrouter") {
      // Optional attribution headers (see openrouter.ai/docs#headers)
      h["HTTP-Referer"] = "https://github.com/andrzej-bot-dev/chrome-andrzej-extension";
      h["X-Title"] = "Andrzej for Chrome";
    }
    return h;
  }
  _anthropicHeaders(c) {
    return {
      "content-type": "application/json",
      "x-api-key": c.apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-dangerous-direct-browser-access": "true",
    };
  }

  // ---- chat ----
  async sendAndWaitFinal({ sessionKey, text, attachments = [], timeoutMs = 300000, onPartial, systemMessage, ephemeral = false }) {
    const c = this.config();
    if (!c) throw new Error("No provider selected in settings.");
    if (!c.apiKey) throw new Error(`No API key for "${c.label}". Add one in settings.`);
    if (this.busy.has(sessionKey)) throw new Error("This conversation is still replying — wait or stop it.");

    const images = (this.supportsAttachments ? attachments : []).map((a) => ({
      mimeType: a.mimeType || "image/jpeg",
      data: stripDataUrl(a.dataUrl),
    }));

    if (ephemeral) {
      // Tool/navigation context — stored separately, NOT in permanent history
      const ctx = this.toolContexts.get(sessionKey) || [];
      ctx.push({ role: "user", text: text ?? "", images });
      this.toolContexts.set(sessionKey, ctx);
    } else {
      // Permanent message
      const h = this.histories.get(sessionKey) || [];
      h.push({ role: "user", text: text ?? "", images });
      this.histories.set(sessionKey, h);
    }

    this.busy.add(sessionKey);
    const ac = new AbortController();
    this.aborts.set(sessionKey, ac);
    const timer = setTimeout(() => ac.abort("timeout"), timeoutMs);

    // Declare before try — catch block needs access to these
    const history = this.histories.get(sessionKey) || [];
    const toolCtx = this.toolContexts.get(sessionKey) || [];

    // CONTEXT ECONOMY:
    // 1. Prune stale bulky sections (old DOM snapshots) from earlier messages —
    //    only the newest ones ride along in full. Workers keep their working log
    //    in `history` (ephemeral:false), the planner in `toolCtx` — prune both.
    // 2. Collapse a very long permanent history (many past turns) into
    //    head + tail with an omission note.
    // Pruned messages stay byte-identical afterwards, so they remain a stable,
    // cacheable prefix; `stableCtxIdx` marks where that prefix ends.
    pruneEphemeralHistory(history, 2);
    collapseOldHistory(history);
    const stableCtxIdx = pruneEphemeralHistory(toolCtx, 2);

    if (systemMessage) this._systemTokens.set(sessionKey, estimateTokens(systemMessage));

    // Combine: permanent history (stable, cached prefix) + tool context (ephemeral, uncached tail)
    const allMessages = [...history, ...toolCtx];
    const activeList = ephemeral ? toolCtx : history; // which list to push assistant reply to
    const stableIdx = stableCtxIdx >= 0 ? history.length + stableCtxIdx : history.length - 1;

    let assistant = "";
    // Shared content-liveness ref for the two-tier SSE watchdog (updated on every
    // CONTENT delta; reasoning/keepalive traffic does NOT reset the content clock).
    const lastContentAt = { at: 0 };
    const onDelta = (chunk) => { assistant += chunk; lastContentAt.at = Date.now(); onPartial?.(assistant, false); };
    // Keep-alive for non-content token streams (reasoning/thinking deltas): re-broadcast
    // the accumulated text (or a thinking placeholder) so the agent-loop stall detector
    // sees activity while the model is thinking, not only when content starts flowing.
    // activityOnly=true — reasoning/keepalive traffic keeps the "streaming" label alive
    // but does NOT count toward received chars or content-TTFB (a pure-thinking stream
    // must not masquerade as content in the timing note).
    const onActivity = () => onPartial?.(assistant || "🧠 thinking…", true);
    // Per-request accumulator: message_start and message_delta of the SAME
    // request combine, but nothing leaks across requests (an aborted stream
    // must not mix this request's input with the previous request's output).
    const currentUsage = {};
    const onUsage = (u) => {
      Object.assign(currentUsage, u);
      this.lastUsage.set(sessionKey, { ...currentUsage, at: Date.now() });
    };
    try {
      // ETAP 10: 429 backoff wrapper (shared by both provider formats).
      const schedule = Array.isArray(this.getSettings()?.llmRetryScheduleMs) && this.getSettings().llmRetryScheduleMs.length
        ? this.getSettings().llmRetryScheduleMs : RATE_LIMIT_SCHEDULE_MS;
      const fallbackModel = String(this.getSettings()?.fallbackModel || "").trim();
      let attempt = 0, fallbackTried = false, answeredModel = c.model;
      for (;;) {
        try {
          if (c.format === "anthropic") await this._callAnthropic(c, allMessages, { onDelta, onActivity, onUsage, signal: ac.signal, systemMessage, permanentCount: history.length, stableIdx, lastContentAt });
          else await this._callOpenAI(c, allMessages, { onDelta, onActivity, onUsage, signal: ac.signal, systemMessage, lastContentAt });
          break;
        } catch (e) {
          if (!isRateLimitError(e) || attempt >= schedule.length) throw e;
          // S2: a 429 can land AFTER the stream already emitted partial text.
          // Discard that buffer (and reset the UI to match) BEFORE retrying, so
          // the second attempt does not concatenate onto the first's output.
          if (assistant) { assistant = ""; try { onPartial?.("", false); } catch { /* ui gone */ } }
          attempt++;
          const waitMs = schedule[attempt - 1];
          this.debug?.(`⏳ LLM rate limit — czekam ${Math.round(waitMs / 1000)}s (próba ${attempt}/${schedule.length + 1})`);
          await sleep(waitMs, ac.signal);
          // Optional secondary model: after 3 consecutive 429s, give the
          // fallback ONE call; if it also 429s, continue on the primary model.
          if (attempt >= 3 && fallbackModel && !fallbackTried) {
            fallbackTried = true;
            const c2 = { ...c, model: fallbackModel };
            this.debug?.(`🔀 3× rate limit — jedna próba na modelu zapasowym (${fallbackModel})`);
            try {
              if (c2.format === "anthropic") await this._callAnthropic(c2, allMessages, { onDelta, onActivity, onUsage, signal: ac.signal, systemMessage, permanentCount: history.length, stableIdx, lastContentAt });
              else await this._callOpenAI(c2, allMessages, { onDelta, onActivity, onUsage, signal: ac.signal, systemMessage, lastContentAt });
              answeredModel = fallbackModel;
              break;
            } catch (e2) { if (!isRateLimitError(e2)) throw e2; }
          }
        }
      }
      // S4: when a fallback was involved, record which model actually produced
      // the reply — otherwise the task log can't tell who answered.
      if (fallbackTried) this.debug?.(`✅ odpowiedź wygenerowana przez: ${answeredModel}${answeredModel === fallbackModel ? " (model zapasowy)" : " (model główny, po nieudanej próbie zapasowego)"}`);

      // Store assistant reply in the correct list
      activeList.push({ role: "assistant", text: assistant, images: [] });
      if (ephemeral) this.toolContexts.set(sessionKey, toolCtx);
      else this.histories.set(sessionKey, history);
      this._accumulateUsage(sessionKey, currentUsage, c);
      return assistant;
    } catch (e) {
      if (ac.signal.aborted) {
        // aborted by user/timeout — keep partial reply in the correct list
        if (assistant) activeList.push({ role: "assistant", text: assistant, images: [] });
        if (ephemeral) this.toolContexts.set(sessionKey, toolCtx);
        else this.histories.set(sessionKey, history);
        return assistant || null;
      }
      // Remove the failed user message from whichever list it was added to
      activeList.pop();
      if (ephemeral) this.toolContexts.set(sessionKey, toolCtx);
      else this.histories.set(sessionKey, history);
      throw new Error(friendly(e, c));
    } finally {
      clearTimeout(timer);
      this.busy.delete(sessionKey);
      this.aborts.delete(sessionKey);
    }
  }

  cancelRun(sessionKey) {
    this.aborts.get(sessionKey)?.abort("user");
    this.busy.delete(sessionKey);
  }

  // ---- OpenAI-compatible ----
  async _callOpenAI(c, history, { onDelta, onActivity, onUsage, signal, systemMessage, lastContentAt }) {
    const messages = [];
    if (systemMessage) messages.push({ role: "system", content: systemMessage });
    for (const m of history) {
      messages.push({
        role: m.role,
        content: m.images?.length
          ? [{ type: "text", text: m.text }, ...m.images.map((im) => ({ type: "image_url", image_url: { url: `data:${im.mimeType};base64,${im.data}` } }))]
          : m.text,
      });
    }
    const body = (tokenField, withUsage, withReasoning) => JSON.stringify({
      model: c.model, messages, stream: true, [tokenField]: c.maxTokens,
      ...(withUsage ? { stream_options: { include_usage: true } } : {}),
      ...(withReasoning ? reasoningParams(c.id, c.thinking) : {}),
    });

    // Adaptive 400 handling: gpt-5/o-series reject max_tokens (want
    // max_completion_tokens); some OpenAI-compatible servers reject
    // stream_options or don't know the thinking/reasoning params. Adjust the
    // offending field and retry, max twice.
    let tokenField = "max_tokens", withUsage = true, withReasoning = !!c.thinking && c.thinking !== "auto", res;
    for (let attempt = 0; ; attempt++) {
      res = await fetch(`${c.baseUrl}/chat/completions`, {
        method: "POST", headers: this._openaiHeaders(c), body: body(tokenField, withUsage, withReasoning), signal,
      });
      if (res.ok) break;
      const errText = await safeText(res);
      if (res.status === 400 && attempt < 2) {
        if (/max_completion_tokens/i.test(errText) && tokenField === "max_tokens") { tokenField = "max_completion_tokens"; continue; }
        if (/stream_options|include_usage/i.test(errText) && withUsage) { withUsage = false; continue; }
        if (/reasoning|thinking|enable_thinking/i.test(errText) && withReasoning) { withReasoning = false; continue; }
      }
      throw new Error(`HTTP ${res.status}: ${errText}`.slice(0, 400));
    }
    await streamSSE(res, (json) => {
      if (json.error) throw new Error(json.error.message || "provider error");
      const delta = json.choices?.[0]?.delta;
      if (typeof delta?.content === "string" && delta.content) onDelta(delta.content);
      else if (delta?.reasoning || delta?.reasoning_details?.length) onActivity?.(); // thinking tokens — not dead
      if (json.usage && onUsage) {
        // OpenAI's prompt_tokens INCLUDES cached_tokens; report input exclusive
        // of the cached part so getContextTokens' provider-agnostic sum
        // (input + cacheRead + cacheWrite) equals the true prompt size.
        const cached = json.usage.prompt_tokens_details?.cached_tokens || 0;
        onUsage({
          input: Math.max(0, (json.usage.prompt_tokens || 0) - cached),
          output: json.usage.completion_tokens || 0,
          cacheRead: cached,
          cacheWrite: 0,
          cost: json.usage.cost, // OpenRouter reports exact USD per request
        });
      }
    }, { onActivity, lastContentAt });
  }

  // ---- Anthropic-compatible ----
  async _callAnthropic(c, allMessages, { onDelta, onActivity, onUsage, signal, systemMessage, permanentCount = 0, stableIdx = -1, lastContentAt }) {
    const messages = allMessages.map((m) => ({
      role: m.role,
      content: m.images?.length
        ? [{ type: "text", text: m.text }, ...m.images.map((im) => ({ type: "image", source: { type: "base64", media_type: im.mimeType, data: im.data } }))]
        : m.text,
    }));

    // Cache breakpoints (Anthropic allows 4; we use up to 3):
    //  1. system prompt — never changes within a session
    //  2. last permanent message — stable across the whole turn
    //  3. last STABLE ephemeral message (already pruned, will never mutate) —
    //     rolls forward each step so the growing tool context is cached too,
    //     instead of being re-uploaded at full price on every step.
    const markCacheable = (idx) => {
      if (idx < 0 || idx >= messages.length) return;
      const msg = messages[idx];
      if (typeof msg.content === "string") {
        msg.content = [{ type: "text", text: msg.content, cache_control: { type: "ephemeral" } }];
      } else if (Array.isArray(msg.content) && msg.content.length) {
        msg.content[msg.content.length - 1].cache_control = { type: "ephemeral" };
      }
    };
    markCacheable(permanentCount - 1);
    if (stableIdx > permanentCount - 1) markCacheable(stableIdx);

    const body = { model: c.model, max_tokens: c.maxTokens, stream: true, messages };
    // Thinking budget (Claude): off by default; an explicit effort maps to a
    // token budget. max_tokens must exceed the budget — raise it when needed.
    const THINK_BUDGET = { low: 1024, medium: 4096, high: 16384 };
    const budget = THINK_BUDGET[c.thinking];
    if (budget) {
      body.thinking = { type: "enabled", budget_tokens: budget };
      body.max_tokens = Math.max(c.maxTokens, budget + 2048);
    }
    if (systemMessage) {
      // Cache the system prompt too
      body.system = [{ type: "text", text: systemMessage, cache_control: { type: "ephemeral" } }];
    }
    const res = await fetch(`${c.baseUrl}/v1/messages`, {
      method: "POST",
      headers: this._anthropicHeaders(c),
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await safeText(res))}`.slice(0, 400));
    await streamSSE(res, (json) => {
      if (json.type === "error") throw new Error(json.error?.message || "Anthropic error");
      if (json.type === "content_block_delta" && json.delta?.type === "text_delta") onDelta(json.delta.text || "");
      if (json.type === "content_block_delta" && json.delta?.type === "thinking_delta") onActivity?.();
      if (json.type === "message_start" && json.message?.usage && onUsage) {
        const u = json.message.usage;
        onUsage({
          input: u.input_tokens || 0,
          cacheRead: u.cache_read_input_tokens || 0,
          cacheWrite: u.cache_creation_input_tokens || 0,
        });
      }
      if (json.type === "message_delta" && json.usage?.output_tokens != null && onUsage) {
        onUsage({ output: json.usage.output_tokens });
      }
    }, { onActivity, lastContentAt });
  }
}

// ---- helpers ----

/**
 * Collapse a very long PERMANENT history (many past turns) into head + tail
 * with an omission note, so multi-day conversations can't crowd out the
 * context either. Mutates the array in place. Only message TEXT is touched —
 * roles keep alternating, so provider role-order rules still hold.
 */
function collapseOldHistory(history, maxChars = 120000, keepHead = 2, keepTail = 10) {
  if (!Array.isArray(history) || history.length <= keepHead + keepTail + 2) return;
  let total = 0;
  for (const m of history) total += (m?.text || "").length;
  if (total <= maxChars) return;
  let omitted = history.length - keepHead - keepTail;
  // Keep roles alternating across the seam (Anthropic requires it): if the
  // first kept tail message has the same role as the last head message, omit
  // one more so the sequence stays user/assistant/user/…
  if (history[keepHead - 1]?.role === history[keepHead + omitted]?.role) omitted++;
  if (omitted >= history.length - keepHead) return; // degenerate — nothing sane to keep
  history.splice(keepHead, omitted);
  const first = history[keepHead];
  history[keepHead] = {
    ...first,
    text: `[NOTE: ${omitted} earlier messages of this conversation were omitted to stay within the context limit.]\n\n${first.text || ""}`,
  };
}

function stripDataUrl(u) {
  const m = /^data:[^;,]+;base64,(.*)$/s.exec(u || "");
  return m ? m[1] : (u || "");
}

/**
 * Map the user's per-model thinking-effort choice to provider-specific request
 * params (spread into the OpenAI-compatible body):
 *   openrouter   : reasoning {effort} / {enabled:false} — normalized for every vendor
 *   openai/gemini: reasoning_effort (o-series / gpt-5 / Gemini OpenAI-compat)
 *   zai, deepseek: thinking {type: enabled|disabled} (hybrid toggle — no levels)
 *   qwen         : enable_thinking (DashScope compatible-mode toggle)
 * "auto" and other providers send nothing — provider defaults rule. Anthropic
 * uses a token budget instead (see _callAnthropic). If a server rejects an
 * unknown param, _callOpenAI's adaptive 400 retry strips them and retries.
 */
function reasoningParams(providerId, effort) {
  if (!effort || effort === "auto") return {};
  const on = effort !== "off";
  if (providerId === "openrouter") {
    if (!on) return { reasoning: { enabled: false } };
    return ["low", "medium", "high"].includes(effort) ? { reasoning: { effort } } : {};
  }
  if (providerId === "openai" || providerId === "gemini") return on ? { reasoning_effort: effort } : {};
  if (providerId === "zai" || providerId === "deepseek") return { thinking: { type: on ? "enabled" : "disabled" } };
  if (providerId === "qwen") return { enable_thinking: on };
  return {};
}

async function safeText(res) { try { return await res.text(); } catch { return ""; } }

function friendly(e, c) {
  const msg = String(e?.message || e);
  if (/\b401\b|unauthorized|invalid.*key|authentication/i.test(msg)) return `Bad API key for ${c.label}. Check in settings.`;
  if (/\b403\b|permission|forbidden/i.test(msg)) return `${c.label}: access denied (403) — check key permissions or model access.`;
  if (/\b404\b/.test(msg)) return `${c.label}: not found (404) — wrong model "${c.model}" or API address.`;
  if (/\b429\b|rate.?limit|quota/i.test(msg)) return `${c.label}: rate limit exceeded (429) — try later.`;
  if (/Failed to fetch|NetworkError|network error/i.test(msg)) return `${c.label}: can't reach API (network/CORS).`;
  return `${c.label}: ${msg}`;
}

// SSE parser working for both OpenAI and Anthropic — we only care about `data:` lines.
async function streamSSE(res, onJson, { onActivity, idleMs = 45000, contentIdleMs = 180000, lastContentAt } = {}) {
  if (!res.body) throw new Error("No response stream.");
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  const t0 = Date.now();
  let buf = "";
  let lastChunkAt = t0;
  while (true) {
    // Two-tier watchdog (cross-check findings: DeepSeek — keepalives alone defeated
    // the idle watchdog, letting :free queueing hang until the global timeout):
    //   transport: no chunks at all for idleMs → dead stream
    //   content:   no CONTENT token for contentIdleMs even while keepalives/thinking
    //             deltas flow → provider queueing; abort instead of hanging.
    // Timer is always cleared when read() wins (fixes per-chunk timer leak — Qwen).
    const sinceContent = Date.now() - ((lastContentAt && lastContentAt.at) || t0);
    const wait = Math.max(250, Math.min(idleMs, contentIdleMs - sinceContent));
    let timer;
    const timeoutP = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("_watchdog")), wait); });
    timeoutP.catch(() => {}); // race loser — avoid unhandled rejection
    let value, done;
    try {
      ({ value, done } = await Promise.race([reader.read(), timeoutP]));
    } catch {
      try { await reader.cancel(); } catch { /* already closed */ }
      if (Date.now() - lastChunkAt >= idleMs) {
        throw new Error(`Stream stalled — no data from provider for ${Math.round(idleMs / 1000)}s`);
      }
      throw new Error(`No content tokens for ${Math.round((Date.now() - ((lastContentAt && lastContentAt.at) || t0)) / 1000)}s (provider queueing?) — aborting instead of waiting out the global timeout.`);
    } finally { clearTimeout(timer); }
    if (done) break;
    lastChunkAt = Date.now();
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line.startsWith(":")) { onActivity?.(); continue; } // SSE keepalive comment
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      if (!data) continue;
      let json;
      try { json = JSON.parse(data); } catch { continue; }
      onJson(json); // a thrown error (e.g. error frame) propagates to the caller
    }
  }
}
