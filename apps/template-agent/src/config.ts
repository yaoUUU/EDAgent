import { createAgentRuntime, createAgentSession } from "@edagent/harness";
import { createBailianProvider, createDeepSeekProvider, createMockModelProvider, createPiAdapter } from "@edagent/pi-adapter";
import { createWorkspace } from "./workspace.js";
import { createTemplateService, type TemplateService } from "./template/service.js";
import { createInventoryTasks } from "./inventory/tasks.js";
export { createInventoryTasks } from "./inventory/tasks.js";
export { createTemplateService } from "./template/service.js";
export { planBatches } from "./inventory/task-model.js";
export type { InventoryTask } from "./inventory/task-model.js";
export { createWorkspace } from "./workspace.js";
export { skills, readSkills, registerSkills } from "./skills/index.js";
export { systemPrompt } from "./system-prompt.js";
export type { BusinessTable, InventoryDraft, ReviewItem, Proposal } from "./inventory/model.js";
import { systemPrompt } from "./system-prompt.js";

export const app = { project: "EDAgent", id: "template-agent", name: "Template Agent", title: "工程表模板智能体" };

export const providerLabels = { mock: "Mock", deepseek: "DeepSeek", bailian: "阿里云百炼" };
export type ProviderMode = keyof typeof providerLabels;

interface TemplateAgent {
  provider: ProviderMode;
  model: string;
  modelTimeoutMs: number;
  runtime: ReturnType<typeof createAgentRuntime>;
  inventoryTasks: ReturnType<typeof createInventoryTasks>;
  templates: TemplateService;
}

function configError(message: string): never {
  throw Object.assign(new Error(message), { code: "config_error" });
}

function createSanitizer(env: NodeJS.ProcessEnv) {
  const keys = [env.DEEPSEEK_API_KEY?.trim(), env.DASHSCOPE_API_KEY?.trim()]
    .filter((key): key is string => !!key).sort((a, b) => b.length - a.length);
  return (text: string) => keys.reduce((safe, key) => safe.replaceAll(key, "[已隐藏]"),
    text.replace(/(?:authorization|x-api-key)\s*:[^\r\n]*/gi, "[已隐藏]"));
}

export function createModelConfiguration(mode?: ProviderMode, env: NodeJS.ProcessEnv = process.env,
  online = false) {
  const configuredProvider = env.EDAGENT_PROVIDER?.trim();
  const provider = mode ?? configuredProvider ?? (online ? "deepseek" : "mock");
  if (provider !== "mock" && provider !== "deepseek" && provider !== "bailian") {
    configError("EDAGENT_PROVIDER 仅支持 mock、deepseek 或 bailian。");
  }
  if (online && provider === "mock") configError("在线编目测试需要选择 deepseek 或 bailian。");
  const value = env.EDAGENT_TIMEOUT_MS?.trim() ?? "120000";
  const modelTimeoutMs = Number(value);
  if (!/^\d+$/.test(value) || modelTimeoutMs < 1 || modelTimeoutMs > 2_147_483_647) {
    configError("EDAGENT_TIMEOUT_MS 必须是 1 到 2147483647 之间的整数。");
  }

  // A pinned DeepSeek entry point must not inherit the selected Bailian model ID.
  const modelId = provider === "deepseek" && configuredProvider === "bailian" ? undefined : env.EDAGENT_MODEL?.trim();
  const thinking = env.EDAGENT_BAILIAN_THINKING?.trim() ?? "false";
  if (provider === "bailian" && thinking !== "true" && thinking !== "false") {
    configError("EDAGENT_BAILIAN_THINKING 必须是 true 或 false。");
  }
  const bailianThinking = provider === "bailian" ? thinking === "true" : undefined;
  const source = provider === "bailian"
    ? createBailianProvider(env.DASHSCOPE_API_KEY ?? "", modelId,
      env.DASHSCOPE_BASE_URL?.trim() || undefined, bailianThinking)
    : provider === "deepseek"
      ? createDeepSeekProvider(env.DEEPSEEK_API_KEY ?? "", modelId)
      : createMockModelProvider();
  return { provider, source, modelTimeoutMs, bailianThinking, sanitize: createSanitizer(env) } as const;
}

export function createTemplateAgent(mode?: ProviderMode, env: NodeJS.ProcessEnv = process.env): TemplateAgent {
  const { provider, source, modelTimeoutMs, sanitize, bailianThinking } = createModelConfiguration(mode, env);
  function positive(name: string, fallback: number) {
    const raw = env[name]?.trim() ?? String(fallback);
    if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 2147483647) configError(name + " 必须为正整数且不超过 2147483647。");
    return Number(raw);
  }
  const directory = env.EDAGENT_WORKSPACE_DIR?.trim() || "workspace";
  const scanTimeoutMs = positive("EDAGENT_PDF_SCAN_TIMEOUT_MS", 180000);
  const toolTimeoutMs = positive("EDAGENT_TOOL_TIMEOUT_MS", 10000);
  const templates = createTemplateService({ directory, admission: env.EDAGENT_TEMPLATE_ADMISSION?.trim(),
    executable: env.EDAGENT_PYTHON_EXECUTABLE });
  const workspace = createWorkspace(directory,
    positive("EDAGENT_MAX_TABLES", 100), sanitize, env.EDAGENT_PYTHON_EXECUTABLE,
    scanTimeoutMs, templates);
  const adapter = createPiAdapter({ systemPrompt }, source);
  return {
    provider,
    model: source.model.id,
    modelTimeoutMs,
    templates,
    inventoryTasks: createInventoryTasks({ directory, model: source, sanitize, scanTimeoutMs, toolTimeoutMs,
      modelTimeoutMs, thinking: bailianThinking, executable: env.EDAGENT_PYTHON_EXECUTABLE }),
    runtime: createAgentRuntime(adapter, { modelTimeoutMs, ...workspace, sanitize,
      runTimeoutMs: positive("EDAGENT_RUN_TIMEOUT_MS", 300000),
      toolTimeoutMs,
      maxToolCalls: positive("EDAGENT_MAX_TOOL_CALLS", 8),
    }),
  };
}

export function createTemplateSession(mode?: ProviderMode, env: NodeJS.ProcessEnv = process.env):
  Pick<TemplateAgent, "provider" | "model" | "inventoryTasks" | "templates"> & { session: ReturnType<typeof createAgentSession> } {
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
  const { provider, model, runtime, inventoryTasks, templates } = createTemplateAgent(mode, env);
  const session = createAgentSession(runtime, {
    maxTurns, maxChars, sanitize: createSanitizer(env),
  });
  return { provider, model, session, inventoryTasks, templates };
}
