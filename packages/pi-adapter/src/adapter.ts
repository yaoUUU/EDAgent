import { Agent, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { AgentAdapter, AgentConfig, AgentError, AgentMessage, AgentUsage, ToolResult } from "@edagent/contracts";

export interface PiModelProvider {
  readonly model: Model<Api>;
  readonly streamFn: StreamFn;
  /** Each stream needs its own buffer because credentials may span chunks. */
  readonly createTextFilter?: () => (text: string, final: boolean) => string;
}

function toMessage(message: AssistantMessage, filter: PiModelProvider["createTextFilter"]): AgentMessage {
  const text = message.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("");
  return {
    role: "assistant",
    text: filter?.()(text, true) ?? text,
  };
}

function toUsage(usage: AssistantMessage["usage"] | undefined): AgentUsage | undefined {
  // Pi initializes all counters to zero before receiving a usage chunk.
  if (!usage || !Number.isSafeInteger(usage.totalTokens) || usage.totalTokens <= 0) return;
  const { input, output, cacheRead, cacheWrite, totalTokens } = usage;
  if (![input, output, cacheRead, cacheWrite].every(value => Number.isSafeInteger(value) && value >= 0)) {
    return { totalTokens };
  }
  return {
    inputTokens: input + cacheRead + cacheWrite,
    outputTokens: output,
    totalTokens,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
  };
}

function modelError(status?: number, message?: AssistantMessage): AgentError {
  if (message?.stopReason === "length") {
    return { code: "model_output_truncated", message: "模型输出达到长度上限，回答不完整。" };
  }
  switch (status) {
    case 401:
      return { code: "model_auth_error", message: "模型认证失败，请检查密钥。" };
    case 402:
      return { code: "model_insufficient_balance", message: "模型账户余额不足。" };
    case 408:
    case 504:
      return { code: "model_timeout", message: "模型服务返回请求超时。" };
    case 429:
      return { code: "model_rate_limit", message: "模型请求受到限流，请稍后再试。" };
  }
  if (status !== undefined && status >= 500 && status < 600) {
    return { code: "model_unavailable", message: "模型服务暂时不可用。" };
  }
  // Pi exposes SDK connection failures as formatted strings, sometimes with a cause.
  const detail = message?.errorMessage ?? "";
  if (detail === "Provider finish_reason: network_error" ||
      (status === undefined && /^Connection error\.(?:$|: )/.test(detail))) {
    return { code: "model_network_error", message: "模型网络连接失败。" };
  }
  return { code: "model_error", message: "模型未能完成回答。" };
}

export function createPiAdapter({ systemPrompt }: AgentConfig, provider: PiModelProvider,
  presentToolResult?: (name: string, result: ToolResult) => ToolResult): AgentAdapter {
  const { model, streamFn, createTextFilter } = provider;
  return {
    tracksRequests: true,
    provider: model.provider,
    model: model.id,
    async run(text, signal, emit, history = [], control) {
      let filter = createTextFilter?.();
      let httpStatus: number | undefined;
      const messages = history.map(({ role, content, createdAt: timestamp }) => {
        if (role === "user") return { role, content, timestamp };
        // Pi requires usage metadata on replay. Only fresh responses count towards usage.
        const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        return {
          role, timestamp, content: [{ type: "text", text: content }],
          api: model.api, provider: model.provider, model: model.id, stopReason: "stop",
          usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
        } satisfies AssistantMessage;
      });
      const tools: AgentTool[] = control?.tools.map(spec => ({
        ...spec, label: spec.name,
        async execute() {
          const result = await control.execute();
          const json = JSON.stringify(presentToolResult?.(spec.name, result) ?? result);
          return { content: [{ type: "text" as const, text: createTextFilter?.()(json, true) ?? json }],
            details: { validated: true }, isError: !result.ok };
        },
      })) ?? [];
      const agent = new Agent({
        initialState: { systemPrompt: systemPrompt + (control?.context ?? ""), model, messages, tools },
        toolExecution: "sequential",
        // Pi validation errors include the full rejected input. Keep only safe error codes on replay.
        transformContext: async messages => messages.map(message => {
          if (message.role !== "toolResult" || !message.isError) return message;
          const error = tools.some(t => t.name === message.toolName) ? "invalid_arguments" : "unknown_tool";
          const details = message.details;
          if (details && typeof details === "object" && "validated" in details && details.validated === true)
            return message;
          return { ...message, content: [{ type: "text", text: JSON.stringify({ ok: false, error }) }] };
        }),
        beforeToolCall: async () => control?.finalToolOutcome?.() ? { block: true } : undefined,
        finishTurn: async () => signal.aborted || control?.finalToolOutcome?.() ? { action: "end" } : undefined,
        streamFn(...args) {
          signal.throwIfAborted();
          control?.modelStart();
          httpStatus = undefined;
          filter = createTextFilter?.();
          return streamFn(...args);
        },
        onResponse: ({ status }) => { httpStatus = status; },
      });
      let finalMessage: AssistantMessage | undefined;
      const unsubscribe = agent.subscribe((event) => {
        switch (event.type) {
          case "tool_execution_start":
            control?.toolStart(event.toolName, event.toolCallId, event.args);
            break;
          case "tool_execution_end":
            control?.toolEnd();
            break;
          case "message_start":
            if (event.message.role === "assistant" &&
                event.message.stopReason !== "error" && event.message.stopReason !== "aborted") {
              emit({ type: "message.started", payload: { role: "assistant" } });
            }
            break;
          case "message_update":
            if (event.assistantMessageEvent.type === "text_delta") {
              const { delta } = event.assistantMessageEvent;
              const visible = filter?.(delta, false) ?? delta;
              if (visible) emit({ type: "message.delta", payload: { text: visible } });
            }
            break;
          case "message_end":
            if (event.message.role === "assistant") control?.modelEnd(toUsage(event.message.usage));
            if (event.message.role === "assistant" && event.message.stopReason === "stop") {
              const tail = filter?.("", true);
              if (tail) emit({ type: "message.delta", payload: { text: tail } });
              emit({ type: "message.completed", payload: toMessage(event.message, createTextFilter) });
            }
            break;
          case "agent_end": {
            const last = event.messages.at(-1);
            if (last?.role === "assistant") finalMessage = last;
            break;
          }
        }
      });
      const abort = () => agent.abort();
      signal.addEventListener("abort", abort, { once: true });

      try {
        if (!signal.aborted) {
          await agent.prompt({ role: "user", content: text, timestamp: Date.now() });
        }
        const usage = control ? undefined : toUsage(finalMessage?.usage);
        if (signal.aborted) {
          return { status: "cancelled", error: { code: "cancelled", message: "已取消本次运行。" }, usage };
        }
        const delivered = control?.finalToolOutcome?.();
        if (delivered) return delivered;
        if (finalMessage?.stopReason === "stop") {
          return { status: "completed", message: toMessage(finalMessage, createTextFilter), usage };
        }
        return { status: "failed", error: modelError(httpStatus, finalMessage), usage };
      } finally {
        signal.removeEventListener("abort", abort);
        unsubscribe();
      }
    },
  };
}
