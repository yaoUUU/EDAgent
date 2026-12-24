import { randomUUID } from "node:crypto";
import type {
  AgentRuntime, AgentSession, AgentRunResult, AgentUsage, SessionMessage, SessionSnapshot,
} from "@edagent/contracts";
import { selectHistory, type ContextLimits } from "./context.js";

function emptyUsage() {
  return {
    requests: 0, modelRequests: 0, toolCalls: 0, completed: 0, failed: 0, cancelled: 0,
    tokens: {} as Partial<Record<keyof AgentUsage, number>>,
    coverage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  };
}

interface SessionOptions extends Partial<ContextLimits> {
  sanitize?: (text: string) => string;
}

/** Takes exclusive ownership of one idle runtime. */
export function createAgentSession(runtime: AgentRuntime, options: SessionOptions = {}): AgentSession {
  const { maxTurns = 20, maxChars = 30000, sanitize = text => text } = options;
  if (![maxTurns, maxChars].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw Object.assign(new Error("上下文轮数和字符数必须为正整数。"), { code: "config_error" });
  }
  const limits = { maxTurns, maxChars };
  const retention = { maxTurns: Math.max(200, maxTurns), maxChars: Math.max(1_000_000, maxChars) };
  let sessionId: string = randomUUID();
  let history: SessionMessage[] = [];
  let usage = emptyUsage();
  let last: Pick<SessionSnapshot, "lastRunId" | "lastMetrics" | "lastError"> = {};
  let status: SessionSnapshot["status"] = "idle";
  let active: Promise<AgentRunResult> | undefined;
  let resetting = false;
  let closing = false;

  function checkOpen() {
    if (closing) throw Object.assign(new Error("会话已释放。"), { code: "disposed" });
    if (resetting) throw Object.assign(new Error("会话正在重置。"), { code: "busy" });
  }

  async function execute(input: string) {
    const createdAt = Date.now();
    const result = await runtime.run(input, selectHistory(history, limits, input), sessionId);
    usage.modelRequests += result.modelRequests;
    usage.toolCalls += result.toolCalls;
    const { runId, metrics } = result;
    status = result.status;
    usage[status]++;
    last = { lastRunId: runId, lastMetrics: { ...metrics },
      lastError: result.status === "completed" ? undefined : result.error.code };
    for (const key of Object.keys(usage.coverage) as (keyof AgentUsage)[]) {
      const value = result.usage?.[key];
      if (value !== undefined) {
        usage.tokens[key] = (usage.tokens[key] ?? 0) + value;
        usage.coverage[key] += result.coverage[key] ?? 0;
      }
    }
    if (result.status === "completed") {
      history.push(
        Object.freeze({ role: "user", content: input, runId, createdAt }),
        Object.freeze({ role: "assistant", content: sanitize(result.message.text), runId, createdAt: Date.now() }),
      );
      history = selectHistory(history, retention);
    }
    return result;
  }

  return {
    tools: () => runtime.tools?.() ?? [],
    snapshot: () => ({
      sessionId, status, messageCount: history.length,
      contextTurns: selectHistory(history, limits).length / 2,
      ...structuredClone(last), usage: structuredClone(usage),
    }),
    history: () => history.slice(),
    subscribe: listener => runtime.subscribe(listener),
    cancel: () => runtime.cancel(),
    async run(text) {
      checkOpen();
      if (active) throw Object.assign(new Error("当前任务正在执行。"), { code: "busy" });
      const input = sanitize(text);
      if (!input.trim() || Math.max(input.length, text.length) > maxChars) {
        throw Object.assign(new Error(`输入不能为空，且不能超过 ${maxChars} 个字符。`), { code: "invalid_input" });
      }
      usage.requests++;
      status = "running";
      active = execute(input);
      try {
        return await active;
      } finally {
        active = undefined;
      }
    },
    async reset() {
      checkOpen();
      resetting = true;
      try {
        if (active) {
          runtime.cancel();
          await active;
        }
        if (closing) return;
        runtime.resetTools?.();
        sessionId = randomUUID();
        history = [];
        usage = emptyUsage();
        last = {};
        status = "idle";
      } finally {
        resetting = false;
      }
    },
    async dispose() {
      closing = true;
      await Promise.all([runtime.dispose(), active]);
      history = [];
      status = "disposed";
    },
  };
}
