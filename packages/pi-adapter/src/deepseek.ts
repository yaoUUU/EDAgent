import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import type { PiModelProvider } from "./adapter.js";
import { createCredentialFilter } from "./credential-filter.js";

export function createDeepSeekProvider(apiKey: string, modelId = "deepseek-flash"): PiModelProvider {
  const key = apiKey.trim();
  const provider = deepseekProvider();
  const models = provider.getModels();
  const model = models.find(({ id }) => id === modelId);
  if (!model || !key) {
    const message = !model
      ? `EDAGENT_MODEL 不受支持。可选模型为 ${models.map(({ id }) => id).join("、")}。`
      : "请在环境变量或根目录 .env 中配置 DEEPSEEK_API_KEY。";
    throw Object.assign(new Error(message), { code: "config_error" });
  }
  return {
    model,
    createTextFilter: () => createCredentialFilter(key),
    streamFn: (_, context, options) =>
      provider.streamSimple(model, context, { ...options, apiKey: key, maxRetries: 0 }),
  };
}
