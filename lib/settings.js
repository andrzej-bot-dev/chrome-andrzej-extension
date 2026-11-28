// Common settings (chrome.storage.local) for the panel and options page.

export const DEFAULTS = {
  gatewayUrl: "ws://raspberrypi.local:18789",
  gatewayUrlRemote: "",        // e.g. wss://openclaw.codingwithdawid.com — tried when local doesn't respond
  gatewayToken: "",
  assistantName: "Andrzej",
  selectedModel: "",           // last selected OpenClaw model ("" = gateway default)
  actionMode: "auto",           // "ask" | "auto" — auto by default
  maxSteps: 400,                // hard cap on agent iterations per prompt (smarter loop: verification passes + self-confirmation consume extra steps)
  _maxStepsBumpedV2: false,     // one-time migration flag (background.js raises stale installs to 200)
  _maxStepsBumpedV3: false,     // one-time migration flag (background.js raises stale installs to 400 for the smarter, verification-heavy loop)
  allowScreenshots: true,
  actionCursorOverlay: true,   // in-page orange cursor + click/type trace while the agent drives (content/visual-indicator.js)
  debug: false,
  allowedSites: [],            // origins with autopilot enabled
  allowedRules: [],            // per-action standing approvals: {origin, tool, label}
  sessionKey: "",              // current session

  // backend mode: "openclaw" (gateway on Raspberry Pi) or "direct" (LLM via API)
  backendMode: "direct",
  directProvider: "",          // provider id in direct mode (e.g. "anthropic")
  directModel: "",             // provider model in direct mode
  directMaxTokens: 8192,       // response token limit in direct mode
  contextTokenLimit: 0,        // model context window override (tokens); 0 = auto (provider preset, else 100k)
  providerKeys: {},            // { providerId: apiKey }
  providerModels: {},          // { providerId: selected model } — from provider's model list
  providerBaseUrls: {},        // { providerId: overridden baseUrl } (advanced)
  providerModelsCache: {},     // { providerId: [{id,name,contextLength,pricingIn,pricingOut,vision}] } — last fetched /models
  modelThinking: {},           // { "providerId::modelId": "off"|"low"|"medium"|"high" } — thinking effort per model (absent = auto)
  fallbackModel: "",           // ETAP 10: optional secondary model id — after 3 consecutive 429s, one call goes to this
  llmRetryScheduleMs: null,    // ETAP 10: 429 backoff schedule override (array of ms); null = built-in 10s/30s/60s/120s…

  // LEARN (lib/learn/): learn reusable skills from tasks that finished
  // successfully, and replay them on later similar tasks without the model.
  learnEnabled: true,          // record tasks + run the learning pass after a verified "done"
  learnUseSkills: true,        // use learned skills (express replay before the loop + the model's "skill" tool)

  // Browser-agent daemon link (taskintake.js, FUNC-1) — ws://127.0.0.1:18880/ws.
  // Empty = idle (no daemon tasks), matching the spec's "brak token -> idle, log".
  browserAgentToken: "",
  daemonWsUrl: "ws://127.0.0.1:18880/ws", // multi-instance: which daemon this extension connects to
  pairBase: "https://tabs.andrzej.party", // device pairing: HTTP base of the daemon (redeem only — NOT daemonWsUrl; = PAIR_DEFAULT_BASE in lib/pairing.js)
  instanceName: "",            // multi-instance: [a-z0-9][a-z0-9-]{0,31}; empty = auto "inst-xxxx" (persisted, lib/daemon-link.js)
  acceptTasks: true,           // false = stay connected (tab preview, DO MODE, human-click) but receive no new tasks

  // ETAP 6 tabs watchdog (lib/stream.js): a tab with an open debugger and no
  // capture activity for longer than this gets detached; about:blank system
  // tabs are also closed. Hours, default 24.
  tabIdleHours: 24,
};

export async function loadSettings() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULTS));
  return { ...DEFAULTS, ...stored };
}

export async function saveSettings(patch) {
  await chrome.storage.local.set(patch);
}

export function onSettingsChanged(cb) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local") cb(changes);
  });
}
