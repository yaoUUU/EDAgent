import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import type { PiModelProvider } from "./adapter.js";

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
    createTextFilter() {
      let pending = "";
      return (chunk, final) => {
        // Retain only a possible key prefix until the next delta resolves it.
        const text = (pending + chunk).replaceAll(key, "[已隐藏]");
        let keep = final ? 0 : Math.min(key.length - 1, text.length);
        while (keep > 0 && !text.endsWith(key.slice(0, keep))) keep--;
        const split = text.length - keep;
        pending = text.slice(split);
        return text.slice(0, split);
      };
    },
    streamFn: (_, context, options) =>
      provider.streamSimple(model, context, { ...options, apiKey: key, maxRetries: 0 }),
  };
}
