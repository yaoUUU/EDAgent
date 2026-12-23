import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import type { PiModelProvider } from "./adapter.js";

export function createDeepSeekProvider(apiKey: string): PiModelProvider {
  const provider = deepseekProvider();
  const model = provider.getModels().find(({ id }) => id === "deepseek-flash");
  if (!model) throw new Error("Pi 未提供 deepseek-flash 模型。");
  return {
    model,
    streamFn: (_, context, options) =>
      provider.streamSimple(model, context, { ...options, apiKey }),
  };
}
