import { randomUUID } from "node:crypto";
import type {
  AgentAdapter, AgentUsage, RunControl, ToolData, ToolResult, ToolStatus,
  AgentEventData, AgentMessage, AgentMessageEvent,
  AgentEventListener,
  AgentOutcome,
  AgentRunResult,
  AgentRuntime,
  AgentStatus,
  SessionMessage,
} from "@edagent/contracts";

import { ToolRegistry } from "./tools.js";

interface ToolTarget { name: string; args: ToolData }

/** Bind the reply to a tool result in this run. Only the model can request a prerequisite. */
export interface RequiredTool {
  name: string;
  /** Let the model plan its own intermediate calls before a required final write. */
  allowOtherTools?: boolean;
  /** Set to false for side effects which must be explicitly dispatched by the model. */
  recover?: boolean;
  /** Deliver the verified result as soon as this required tool commits a write. */
  completeOnCommit?: boolean;
  readonly args: ToolData | undefined;
  /** After checking the original schema and target, constrain optional inputs for both call paths. */
  bindArgs?(args: ToolData): ToolData;
  readonly prerequisite?: ToolTarget;
  answer(result: ToolResult | undefined, modelReply?: AgentMessage): AgentOutcome;
}

function matches(expected: ToolData | undefined, args: unknown): boolean {
  return expected !== undefined && args !== null && typeof args === "object" &&
    Object.entries(expected).every(([key, value]) => Object.hasOwn(args, key) && Reflect.get(args, key) === value);
}

interface RuntimeOptions {
  modelTimeoutMs?: number;
  runTimeoutMs?: number;
  toolTimeoutMs?: number;
  maxToolCalls?: number;
  maxModelRequests?: number;
  maxTotalTokens?: number;
  registry?: ToolRegistry;
  requireTool?: (input: string, sessionId: string, runId: string) => RequiredTool | undefined;
  references?: { context(): string; settle(success: boolean): void; reset(): void };
  sanitize?: (text: string) => string;
}

const runTimeout: AgentOutcome = { status: "failed", error: { code: "run_timeout", message: "本轮运行超时。" } };
const limit: AgentOutcome = { status: "failed", error: { code: "tool_limit", message: "已达到本轮工具调用上限。" } };
const budget: AgentOutcome = { status: "failed", error: { code: "budget_exhausted", message: "已达到本轮模型预算。" } };
const cancelled: AgentOutcome = {
  status: "cancelled",
  error: { code: "cancelled", message: "已取消本次运行。" },
};
const timedOut: AgentOutcome = {
  status: "failed",
  error: { code: "model_timeout", message: "模型请求超时，已中止请求。" },
};
const runtimeFailure: AgentOutcome = {
  status: "failed",
  error: { code: "runtime_error", message: "运行时执行失败。" },
};

export function createAgentRuntime(adapter: AgentAdapter, options: RuntimeOptions = {}): AgentRuntime {
  const registry = options.registry ?? new ToolRegistry();
  const defaultSession = randomUUID();
  const listeners = new Set<AgentEventListener>();
  let status: AgentStatus = "idle";
  let closing = false;
  let active: { controller: AbortController; result: Promise<AgentRunResult> } | undefined;

  function emit(runId: string, data: AgentEventData): void {
    Object.freeze(data.payload);
    const event = Object.freeze({ ...data, runId, timestamp: Date.now() });
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) continue;
      try {
        // Observers do not participate in Pi's awaited event processing.
        void Promise.resolve(listener(event)).catch(() => {});
      } catch {
        // An observer failure must not interrupt the run or other observers.
      }
    }
  }

  async function execute(
    runId: string, text: string, controller: AbortController, history: readonly SessionMessage[], sessionId: string,
  ): Promise<AgentRunResult> {
    const { signal } = controller;
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    let firstTokenLatencyMs: number | undefined;
    let timer: NodeJS.Timeout | undefined;
    const totals: Partial<Record<keyof AgentUsage, number>> = {};
    const coverage: Partial<Record<keyof AgentUsage, number>> = {};
    const committedIds = new Set<string>();
    let modelRequests = 0;
    let toolCalls = 0;
    let cleanupFailed = false;
    let required: RequiredTool | undefined;
    let observed: ToolResult | undefined;
    let finalToolOutcome: AgentOutcome | undefined;
    let call: { name: string; id: string; args: unknown; start: number; result?: ToolResult } | undefined;
    function publish(status: ToolStatus) {
      if (!call) return;
      const { name, id, result, start } = call;
      const safe = options.sanitize?.(id) ?? id;
      let metadata;
      try {
        const fields = result && registry.get(name)?.eventMetadata?.(call.args, result);
        if (fields) metadata = Object.freeze({ ...fields });
      } catch { /* Audit enrichment must not break tool settlement. */ }
      emit(runId, { type: `tool.${status}`, payload: {
        sessionId, ...(metadata && { metadata }),
        status, toolName: registry.get(name)?.name ?? "unknown",
        toolCallId: /^[\w.:-]{1,128}$/.test(safe) ? safe : "redacted",
        durationMs: Math.round(performance.now() - start),
        error: result && !result.ok ? result.error : undefined,
        committedId: result?.ok ? result.committedId : undefined,
      } });
    }
    const control: RunControl = {
      tools: registry.list(), context: options.references?.context(),
      finalToolOutcome: () => finalToolOutcome,
      modelStart() {
        if (options.maxModelRequests !== undefined && modelRequests >= options.maxModelRequests)
          controller.abort(budget);
        signal.throwIfAborted();
        modelRequests++;
        if (options.modelTimeoutMs !== undefined)
          timer = setTimeout(() => controller.abort(timedOut), options.modelTimeoutMs);
      },
      modelEnd(usage) {
        clearTimeout(timer);
        if (!usage) return;
        for (const key of Object.keys(usage) as (keyof AgentUsage)[]) {
          const value = usage[key];
          if (value === undefined) continue;
          totals[key] = (totals[key] ?? 0) + value;
          coverage[key] = (coverage[key] ?? 0) + 1;
        }
        if (options.maxTotalTokens !== undefined && (totals.totalTokens ?? 0) >= options.maxTotalTokens)
          controller.abort(budget);
      },
      toolStart(name, id, args) {
        if (signal.aborted || finalToolOutcome) return;
        if (toolCalls >= (options.maxToolCalls ?? 8)) return controller.abort(limit);
        toolCalls++;
        call = { name, id, args, start: performance.now() };
        publish("started");
      },
      async execute() {
        if (!call || signal.aborted) return { ok: false, error: "cancelled" };
        const { name } = call;
        let { args } = call;
        const target = required && (name === required.name ? required : required.prerequisite);
        if (required && (!required.allowOtherTools || name === required.name)) {
          if (required.allowOtherTools && observed?.ok) {
            call.result = { ok: false, error: "call_conflict" };
            return call.result;
          }
          if (target?.name !== name || !matches(target.args, args) || !registry.accepts(name, args)) {
            call.result = { ok: false, error: "invalid_arguments" };
            return call.result;
          }
          if (target === required && required.bindArgs) args = required.bindArgs(args);
        }
        const result = await registry.execute(name, args, {
          runId, sessionId, toolCallId: call.id, signal,
        }, options.toolTimeoutMs);
        call.result = result;
        // Keep the first successful read. An error supersedes it until a read succeeds again.
        if (required?.allowOtherTools) {
          if (name === required.name) observed = result;
        } else if (required && (!result.ok || (target === required && !observed?.ok))) observed = result;
        if (!result.ok && result.error === "cleanup_failed") {
          cleanupFailed = true;
          controller.abort();
        }
        if (result.ok && result.committedId) {
          committedIds.add(result.committedId);
          if (!signal.aborted && required?.completeOnCommit && target === required)
            finalToolOutcome = required.answer(result);
        }
        return result;
      },
      toolEnd() {
        if (!call) return;
        call.result ??= { ok: false, error: signal.aborted ? "cancelled" :
          registry.get(call.name) ? "invalid_arguments" : "unknown_tool" };
        publish(call.result.ok ? "completed" : call.result.error === "cancelled" ? "cancelled" : "failed");
        call = undefined;
      },
    };
    const deadline = setTimeout(() => controller.abort(runTimeout), options.runTimeoutMs ?? 300000);
    emit(runId, { type: "run.started", payload: { status: "running" } });
    let outcome: AgentOutcome = cancelled;
    try {
      if (!signal.aborted) {
        required = options.requireTool?.(text, sessionId, runId);
        if (required && !required.allowOtherTools) control.tools = control.tools.filter(t =>
          t.name === required?.name || t.name === required?.prerequisite?.name);
        if (!adapter.tracksRequests) control.modelStart();
        const publishMessage = (event: AgentMessageEvent) => {
          if (active?.controller !== controller || status !== "running" || signal.aborted) return;
          if (event.type === "message.delta" && event.payload.text.trim()) {
            firstTokenLatencyMs ??= elapsed();
          }
          emit(runId, event);
        };
        // Never stream an unverified draft. Keep tool events and model accounting live.
        outcome = await adapter.run(text, signal, required ? () => {} : publishMessage, history, control);
        if (!adapter.tracksRequests) control.modelEnd(outcome.usage);
        if (required && outcome.status === "completed" && !signal.aborted) {
          const args = required.args;
          if (!observed && args && required.recover !== false) {
            control.toolStart(required.name, randomUUID(), args);
            try { observed = await control.execute(); }
            finally { control.toolEnd(); }
          }
          if (!signal.aborted) {
            outcome = finalToolOutcome ?? required.answer(observed, outcome.message);
            if (outcome.status === "completed") {
              publishMessage({ type: "message.started", payload: { role: "assistant" } });
              publishMessage({ type: "message.delta", payload: { text: outcome.message.text } });
              publishMessage({ type: "message.completed", payload: outcome.message });
            }
          }
        }
      }
    } catch {
      outcome = runtimeFailure;
    } finally {
      clearTimeout(deadline);
      clearTimeout(timer);
      control.toolEnd();
    }

    if (signal.aborted) {
      const reason = [timedOut, runTimeout, limit, budget].find(item => item === signal.reason) ?? cancelled;
      outcome = { ...reason, usage: outcome.usage };
    }
    if (cleanupFailed) outcome = { status: "failed", usage: outcome.usage,
      error: { code: "cleanup_failed", message: "未能确认工具资源已释放，请检查本地运行状态。" } };
    options.references?.settle(outcome.status === "completed");
    if (Object.keys(totals).length) outcome = { ...outcome, usage: totals };
    if (outcome.status !== "completed" && committedIds.size) {
      outcome = { ...outcome, error: { ...outcome.error,
        message: outcome.error.message + " 已完成写入：" + [...committedIds].join("、") } };
    }
    const metrics = { durationMs: elapsed(), firstTokenLatencyMs };
    status = outcome.status;
    try {
      if (outcome.status === "completed") {
        emit(runId, { type: "run.completed", payload: outcome.message });
      } else {
        emit(runId, {
          type: outcome.status === "failed" ? "run.failed" : "run.cancelled",
          payload: outcome.error,
        });
      }
      return { ...outcome, modelRequests, toolCalls, coverage, committedIds: [...committedIds], runId, provider: adapter.provider, model: adapter.model, metrics };
    } finally {
      active = undefined;
    }
  }

  function cancel(): boolean {
    if (!active || status !== "running" || active.controller.signal.aborted) return false;
    active.controller.abort();
    return true;
  }

  return {
    tools: () => registry.list(),
    resetTools: () => options.references?.reset(),
    async run(text, history = [], sessionId = defaultSession) {
      if (closing) throw Object.assign(new Error("The runtime is disposed."), { code: "disposed" });
      if (active) throw Object.assign(new Error("The runtime is busy."), { code: "busy" });

      const controller = new AbortController();
      const runId = randomUUID();
      status = "running";
      const result = Promise.resolve().then(() => execute(runId, text, controller, history, sessionId));
      active = { controller, result };
      return result;
    },
    subscribe(listener) {
      if (closing) throw Object.assign(new Error("The runtime is disposed."), { code: "disposed" });
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    cancel,
    getStatus: () => status,
    async dispose() {
      closing = true;
      if (active) {
        cancel();
        await active.result;
      }
      listeners.clear();
      options.references?.reset();
      status = "disposed";
    },
  };
}
