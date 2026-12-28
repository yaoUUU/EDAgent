import type { Model } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import type { PiModelProvider } from "./adapter.js";
import { createCredentialFilter } from "./credential-filter.js";

const defaultBaseUrl = "https://dashscope.aliyuncs.com/compatible-mode/v1";
const supportedModelId = "qwen4-max";

function invalid(message: string): never {
  throw Object.assign(new Error(message), { code: "config_error" });
}

export function createBailianProvider(apiKey: string, modelId = supportedModelId,
  baseUrl = defaultBaseUrl, enableThinking = false): PiModelProvider {
  const key = apiKey.trim();
  if (modelId !== supportedModelId) invalid("百炼的 EDAGENT_MODEL 当前只支持 qwen4-max。");
  if (!key) invalid("请在环境变量或根目录 .env 中配置 DASHSCOPE_API_KEY。");
  const endpoint = URL.parse(baseUrl.trim());
  if (!endpoint || endpoint.protocol !== "https:" || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || !/\/v1\/?$/.test(endpoint.pathname)) {
    invalid("DASHSCOPE_BASE_URL 必须是以 /v1 结尾且不含凭据的 HTTPS 接入地址。");
  }

  const model: Model<"openai-completions"> = {
    id: modelId,
    name: "Qwen4-Max",
    api: "openai-completions",
    provider: "bailian",
    baseUrl: endpoint.href.replace(/\/$/, ""),
    input: ["text"],
    reasoning: true,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_000_000,
    maxTokens: 131_072,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      maxTokensField: "max_tokens",
      thinkingFormat: "qwen",
    },
  };
  return {
    model,
    createTextFilter: () => createCredentialFilter(key),
    streamFn: (_, context, options) =>
      // Pi maps a reasoning level to enable_thinking for Qwen. The provider chooses the effort.
      streamSimple(model, context, { ...options, reasoning: enableThinking ? "medium" : undefined,
        apiKey: key, maxRetries: 0 }),
  };
}
