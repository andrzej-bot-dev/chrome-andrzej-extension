// LEARN — model access for the two learning-side calls (learner, planner).
//
// Uses its OWN DirectBackend instance with throwaway session keys, so these
// prompts never land in a conversation's history, never mark a chat session
// busy, and their token usage isn't booked onto the chat's cost badge. The
// provider/model default to whatever the user currently has selected; a
// daemon task passes its own pinned model.

import { DirectBackend } from "../direct.js";

/**
 * @param {object} o
 *  getSettings  () => settings
 *  selection    optional () => ({ provider, model }) — overrides the settings' selection
 *  log          optional (text) => void
 *  makeBackend  optional () => backend — tests substitute the provider client
 * @returns async ({ system, user, timeoutMs?, kind? }) => string, with a
 *          .cancel(kind?) method that aborts calls still in flight — all of
 *          them, or only those of one kind. "plan" is the call that chooses
 *          skills before a task: the user's stop button aborts that one. The
 *          learning pass that runs in the background AFTER a task is not
 *          theirs to stop (and a finished task closing its own tab must not
 *          take its lesson down with it).
 */
export function makeLearnLlm({ getSettings, selection = null, log = null, makeBackend = null }) {
  let backend = null;
  const live = new Map(); // sessionKey -> { cancelled }
  async function llm({ system, user, timeoutMs = 150000, kind = "" }) {
    const s = getSettings();
    const sel = (selection && selection()) || {};
    const provider = sel.provider || s.directProvider;
    const model = sel.model || s.directModel;
    if (!provider || !model) throw new Error("no model selected");
    if (!backend) backend = makeBackend ? makeBackend() : new DirectBackend({ getSettings, debug: log || (() => {}) });
    backend.setSelection(provider, model);
    if (!backend.ready()) throw new Error("no API key for the selected provider");
    const sessionKey = `learn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const call = { cancelled: false, kind };
    live.set(sessionKey, call);
    const t0 = Date.now();
    try {
      const reply = await backend.sendAndWaitFinal({ sessionKey, text: user, systemMessage: system, timeoutMs });
      // an aborted stream (stop, timeout) returns whatever arrived so far — never use a partial reply
      if (call.cancelled) throw new Error("cancelled");
      if (reply == null || Date.now() - t0 >= timeoutMs - 100) throw new Error("the model call timed out");
      return reply;
    } finally {
      live.delete(sessionKey);
      backend.resetSession(sessionKey);
      backend.sessionUsage.delete(sessionKey);
      backend._systemTokens.delete(sessionKey);
    }
  }
  llm.cancel = (kind = "") => {
    for (const [key, call] of live) {
      if (kind && call.kind !== kind) continue;
      call.cancelled = true;
      try { backend?.cancelRun(key); } catch { /* already finished */ }
    }
  };
  return llm;
}
