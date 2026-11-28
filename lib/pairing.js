// Device pairing: redeem a short code from the PWA (Ustawienia → Instancje →
// "Sparuj urządzenie") at the daemon and get back the WS URL + token.
// Contract: POST {base}/api/pair/redeem (public) {code, instance} → 200 {wsUrl, token}
// | 400 {error} (bad/expired code) | 429 (rate limit). No imports besides daemon-link.
import { resolveInstanceName } from "./daemon-link.js";

export const PAIR_DEFAULT_BASE = "https://tabs.andrzej.party";
const CODE_RE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;

/** Uppercase, drop junk, auto-insert the dash: "k7m2xq49" → "K7M2-XQ49". Max 9 chars. */
export function normalizePairCode(raw) {
  const c = String(raw ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
  return c.length > 4 ? c.slice(0, 4) + "-" + c.slice(4) : c;
}

export function isValidPairCode(code) {
  return CODE_RE.test(String(code ?? ""));
}

export function normalizePairBase(raw) {
  return (String(raw ?? "").trim() || PAIR_DEFAULT_BASE).replace(/\/+$/, "");
}

const MESSAGES = {
  format: "❌ Kod nieprawidłowy lub wygasł",
  invalid: "❌ Kod nieprawidłowy lub wygasł",
  rate: "❌ Zbyt wiele prób — spróbuj za 10 min",
  badResponse: "❌ Nieprawidłowa odpowiedź daemona",
};
export const networkMessage = (base) => `❌ Brak połączenia z ${base}`;

export class PairError extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}

/** → {wsUrl, token}; throws PairError(kind: format|invalid|rate|network|response, message = user-facing text). */
export async function redeemPair({ base, code, instance, fetchImpl }) {
  const b = normalizePairBase(base);
  const c = normalizePairCode(code);
  if (!isValidPairCode(c)) throw new PairError("format", MESSAGES.format); // never hits the network
  let res;
  try {
    res = await (fetchImpl || globalThis.fetch)(b + "/api/pair/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: c, instance }),
    });
  } catch {
    throw new PairError("network", networkMessage(b));
  }
  if (res.status === 429) throw new PairError("rate", MESSAGES.rate);
  if (res.status === 400) throw new PairError("invalid", MESSAGES.invalid);
  if (!res.ok) throw new PairError("network", networkMessage(b));
  let data;
  try { data = await res.json(); } catch { data = null; }
  if (!data || typeof data.wsUrl !== "string" || !data.wsUrl || typeof data.token !== "string" || !data.token) {
    throw new PairError("response", MESSAGES.badResponse);
  }
  return { wsUrl: data.wsUrl, token: data.token };
}

/**
 * Full flow: redeem + persist through the regular save path. Settings are only
 * written on success. → {ok:true, instance, wsUrl, token, message} | {ok:false, kind, message}.
 */
export async function pairDevice({ base, code, settings, saveSettings, fetchImpl }) {
  const b = normalizePairBase(base);
  try {
    const instance = await resolveInstanceName(settings);
    const { wsUrl, token } = await redeemPair({ base: b, code, instance, fetchImpl });
    await saveSettings({ daemonWsUrl: wsUrl, browserAgentToken: token, pairBase: b });
    return { ok: true, instance, wsUrl, token, base: b, message: `✅ Sparowano — połączono jako ${instance} przez ${wsUrl}` };
  } catch (e) {
    if (e instanceof PairError) return { ok: false, kind: e.kind, message: e.message };
    return { ok: false, kind: "error", message: "❌ " + (e?.message || e) };
  }
}
