// LLM provider presets for direct mode (like the Jan app).
// Just enter an API key — the address and format are here. baseUrl can be overridden
// in settings (advanced) if a provider changes their endpoint.
//
// format:
//   "openai"    — POST {baseUrl}/chat/completions, GET {baseUrl}/models, Bearer
//   "anthropic" — POST {baseUrl}/v1/messages, GET {baseUrl}/v1/models, x-api-key

export const PROVIDER_PRESETS = [
  {
    id: "openrouter",
    label: "OpenRouter",
    format: "openai",
    baseUrl: "https://openrouter.ai/api/v1",
    models: [],
    supportsVision: true,   // varies per model — checked live from the model list
    keysUrl: "https://openrouter.ai/settings/keys",
    keyHint: "sk-or-v1-…",
    aggregator: true,       // one key → every vendor's models (rendered as its own section)
  },
  {
    id: "anthropic",
    contextWindow: 200000,   // conservative input-context size (tokens) — compaction threshold
    label: "Claude (Anthropic)",
    format: "anthropic",
    baseUrl: "https://api.anthropic.com",
    models: [],
    supportsVision: true,
    keysUrl: "https://console.anthropic.com/settings/keys",
    keyHint: "sk-ant-…",
  },
  {
    id: "openai",
    contextWindow: 128000,   // conservative input-context size (tokens) — compaction threshold
    label: "ChatGPT (OpenAI)",
    format: "openai",
    baseUrl: "https://api.openai.com/v1",
    models: [],
    supportsVision: true,
    keysUrl: "https://platform.openai.com/api-keys",
    keyHint: "sk-…",
  },
  {
    id: "gemini",
    contextWindow: 1000000,   // conservative input-context size (tokens) — compaction threshold
    label: "Gemini (Google)",
    format: "openai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    models: [],
    supportsVision: true,
    keysUrl: "https://aistudio.google.com/apikey",
    keyHint: "AIza…",
  },
  {
    id: "deepseek",
    contextWindow: 128000,   // conservative input-context size (tokens) — compaction threshold
    label: "DeepSeek",
    format: "openai",
    baseUrl: "https://api.deepseek.com",
    models: [],
    supportsVision: false,
    keysUrl: "https://platform.deepseek.com/api_keys",
    keyHint: "sk-…",
  },
  {
    id: "zai",
    contextWindow: 128000,   // conservative input-context size (tokens) — compaction threshold
    label: "Z.ai (GLM)",
    format: "openai",
    baseUrl: "https://api.z.ai/api/paas/v4",
    models: [],
    supportsVision: false,
    keysUrl: "https://z.ai/manage-apikey/apikey-list",
    keyHint: "…",
  },
  {
    id: "qwen",
    contextWindow: 128000,   // conservative input-context size (tokens) — compaction threshold
    label: "Qwen (Alibaba)",
    format: "openai",
    baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    models: [],
    supportsVision: false,
    keysUrl: "https://bailian.console.alibabacloud.com/?tab=model#/api-key",
    keyHint: "sk-…",
  },
  {
    id: "kimi",
    contextWindow: 128000,   // conservative input-context size (tokens) — compaction threshold
    label: "Kimi (Moonshot)",
    format: "openai",
    baseUrl: "https://api.moonshot.ai/v1",
    models: [],
    supportsVision: false,
    keysUrl: "https://platform.moonshot.ai/console/api-keys",
    keyHint: "sk-…",
  },
];

export function getPreset(id) {
  return PROVIDER_PRESETS.find((p) => p.id === id) || null;
}
