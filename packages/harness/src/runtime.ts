import { randomUUID } from "node:crypto";
import type {
  AgentAdapter,
  AgentEventData,
  AgentEventListener,
  AgentOutcome,
  AgentRunResult,
  AgentRuntime,
  AgentStatus,
  SessionMessage,
} from "@edagent/contracts";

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

export function createAgentRuntime(adapter: AgentAdapter, options: { modelTimeoutMs?: number } = {}): AgentRuntime {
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
    runId: string, text: string, controller: AbortController, history: readonly SessionMessage[],
  ): Promise<AgentRunResult> {
    const { signal } = controller;
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    let firstTokenLatencyMs: number | undefined;
    let timer: NodeJS.Timeout | undefined;
    emit(runId, { type: "run.started", payload: { status: "running" } });
    let outcome: AgentOutcome = cancelled;
    try {
      if (!signal.aborted) {
        // One model request per adapter invocation.
        if (options.modelTimeoutMs !== undefined) {
          timer = setTimeout(() => controller.abort(timedOut), options.modelTimeoutMs);
        }
        outcome = await adapter.run(text, signal, (event) => {
          if (active?.controller !== controller || status !== "running" || signal.aborted) return;
          if (event.type === "message.delta" && event.payload.text.trim()) {
            firstTokenLatencyMs ??= elapsed();
          }
          emit(runId, event);
        }, history);
      }
    } catch {
      outcome = runtimeFailure;
    } finally {
      clearTimeout(timer);
    }

    if (signal.aborted) {
      const reason = signal.reason === timedOut ? timedOut : cancelled;
      outcome = { ...reason, usage: outcome.usage };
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
      return { ...outcome, runId, provider: adapter.provider, model: adapter.model, metrics };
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
    async run(text, history = []) {
      if (closing) throw Object.assign(new Error("The runtime is disposed."), { code: "disposed" });
      if (active) throw Object.assign(new Error("The runtime is busy."), { code: "busy" });

      const controller = new AbortController();
      const runId = randomUUID();
      status = "running";
      const result = Promise.resolve().then(() => execute(runId, text, controller, history));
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
      status = "disposed";
    },
  };
}
