import { createAgentRuntime, createAgentSession } from "@edagent/harness";
import { createDeepSeekProvider, createMockModelProvider, createPiAdapter } from "@edagent/pi-adapter";
import { createWorkspace } from "./workspace.js";
export { createWorkspace } from "./workspace.js";
export { skills, readSkills, registerSkills } from "./skills/index.js";
export { systemPrompt } from "./system-prompt.js";
export type { BusinessTable, InventoryDraft, ReviewItem, Proposal } from "./inventory/model.js";
import { systemPrompt } from "./system-prompt.js";

export const app = { project: "EDAgent", id: "template-agent", name: "Template Agent", title: "工程表模板智能体" };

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
  const key = env.DEEPSEEK_API_KEY?.trim();
  const sanitize = (text: string) => {
    const safe = text.replace(/(?:authorization|x-api-key)\s*:[^\r\n]*/gi, "[已隐藏]");
    return key ? safe.replaceAll(key, "[已隐藏]") : safe;
  };
  function positive(name: string, fallback: number) {
    const raw = env[name]?.trim() ?? String(fallback);
    if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 2147483647) configError(name + " 必须为正整数且不超过 2147483647。");
    return Number(raw);
  }
  const workspace = createWorkspace(env.EDAGENT_WORKSPACE_DIR?.trim() || "workspace",
    positive("EDAGENT_MAX_TABLES", 100), sanitize, env.EDAGENT_PYTHON_EXECUTABLE,
    positive("EDAGENT_PDF_SCAN_TIMEOUT_MS", 180000));
  const adapter = createPiAdapter({ systemPrompt }, source);
  return {
    provider,
    model: source.model.id,
    modelTimeoutMs,
    runtime: createAgentRuntime(adapter, { modelTimeoutMs, ...workspace, sanitize,
      runTimeoutMs: positive("EDAGENT_RUN_TIMEOUT_MS", 300000),
      toolTimeoutMs: positive("EDAGENT_TOOL_TIMEOUT_MS", 10000),
      maxToolCalls: positive("EDAGENT_MAX_TOOL_CALLS", 8),
    }),
  };
}

export function createTemplateSession(mode?: ProviderMode, env: NodeJS.ProcessEnv = process.env):
  Pick<TemplateAgent, "provider" | "model"> & { session: ReturnType<typeof createAgentSession> } {
  function limit(name: string, fallback: number) {
    const raw = env[name]?.trim() ?? String(fallback);
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1) {
      configError(`${name} 必须是正整数。`);
    }
    return n;
  }
  const maxTurns = limit("EDAGENT_MAX_CONTEXT_TURNS", 20);
  const maxChars = limit("EDAGENT_MAX_CONTEXT_CHARS", 30000);
  const { provider, model, runtime } = createTemplateAgent(mode, env);
  const key = env.DEEPSEEK_API_KEY?.trim();
  const session = createAgentSession(runtime, {
    maxTurns, maxChars,
    sanitize(text) {
      const safe = text.replace(/(?:authorization|x-api-key)\s*:[^\r\n]*/gi, "[已隐藏]");
      return key ? safe.replaceAll(key, "[已隐藏]") : safe;
    },
  });
  return { provider, model, session };
}
