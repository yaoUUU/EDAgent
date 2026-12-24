import { createAgentRuntime } from "@edagent/harness";
import { createDeepSeekProvider, createMockModelProvider, createPiAdapter } from "@edagent/pi-adapter";
import { systemPrompt } from "./system-prompt.js";

export type ProviderMode = "mock" | "deepseek";

interface TemplateAgent {
  provider: ProviderMode;
  model: string;
  modelTimeoutMs: number;
  runtime: ReturnType<typeof createAgentRuntime>;
}

function configError(message: string): never {
  throw Object.assign(new Error(message), { code: "config_error" });
}

export function createTemplateAgent(mode?: ProviderMode, env: NodeJS.ProcessEnv = process.env): TemplateAgent {
  const provider = mode ?? env.EDAGENT_PROVIDER?.trim() ?? "mock";
  if (provider !== "mock" && provider !== "deepseek") {
    configError("EDAGENT_PROVIDER 仅支持 mock 或 deepseek。");
  }
  const value = env.EDAGENT_TIMEOUT_MS?.trim() ?? "120000";
  const modelTimeoutMs = Number(value);
  if (!/^\d+$/.test(value) || modelTimeoutMs < 1 || modelTimeoutMs > 2_147_483_647) {
    configError("EDAGENT_TIMEOUT_MS 必须是 1 到 2147483647 之间的整数。");
  }

  const source = provider === "mock"
    ? createMockModelProvider()
    : createDeepSeekProvider(env.DEEPSEEK_API_KEY ?? "", env.EDAGENT_MODEL?.trim());
  const adapter = createPiAdapter({ systemPrompt }, source);
  return {
    provider,
    model: source.model.id,
    modelTimeoutMs,
    runtime: createAgentRuntime(adapter, { modelTimeoutMs }),
  };
}
