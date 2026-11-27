// Pure helpers for the browser-agent daemon link (multi-instance): instance
// name normalisation/generation, the hello payload and the reconnect signature.
// No imports — taskintake.js and the options page both use it.

export const DEFAULT_DAEMON_WS_URL = "ws://127.0.0.1:18880/ws";
export const GENERATED_NAME_KEY = "instanceNameGenerated"; // chrome.storage.local — stable "inst-xxxx" when instanceName is empty

/** Lowercase, [a-z0-9-] only, must start with [a-z0-9], max 32 chars. "" when nothing usable is left. */
export function normalizeInstanceName(raw) {
  return String(raw ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+/, "").slice(0, 32);
}

export function generateInstanceName() {
  const bytes = new Uint8Array(2);
  globalThis.crypto.getRandomValues(bytes);
  return "inst-" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The effective instance name: settings.instanceName (normalised) or the persisted generated one (created once). */
export async function resolveInstanceName(settings) {
  const set = normalizeInstanceName(settings?.instanceName);
  if (set) return set;
  const stored = await chrome.storage.local.get(GENERATED_NAME_KEY);
  const have = normalizeInstanceName(stored?.[GENERATED_NAME_KEY]);
  if (have) return have;
  const fresh = generateInstanceName();
  await chrome.storage.local.set({ [GENERATED_NAME_KEY]: fresh });
  return fresh;
}

export function daemonUrl(settings) {
  return (settings?.daemonWsUrl || "").trim() || DEFAULT_DAEMON_WS_URL;
}

export function acceptsTasks(settings) {
  return settings?.acceptTasks !== false;
}

export function buildHello({ token, version, instance, acceptTasks }) {
  return { type: "hello", token, version, instance, acceptTasks: acceptTasks !== false };
}

/** Anything in here changing means the WS must be re-established (new URL) or re-announced (hello). */
export function connectionSignature(settings, instance) {
  return JSON.stringify([
    daemonUrl(settings),
    (settings?.browserAgentToken || "").trim(),
    instance ?? normalizeInstanceName(settings?.instanceName),
    acceptsTasks(settings),
  ]);
}
