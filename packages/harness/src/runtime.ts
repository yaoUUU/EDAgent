import { randomUUID } from "node:crypto";
import type {
  AgentAdapter,
  AgentEventData,
  AgentEventListener,
  AgentOutcome,
  AgentRunResult,
  AgentRuntime,
  AgentStatus,
} from "@edagent/contracts";

const cancelled: AgentOutcome = {
  status: "cancelled",
  error: { code: "cancelled", message: "The run was cancelled." },
};
const runtimeFailure: AgentOutcome = {
  status: "failed",
  error: { code: "runtime_error", message: "The runtime could not complete the run." },
};

export function createAgentRuntime(adapter: AgentAdapter): AgentRuntime {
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

  async function execute(runId: string, text: string, signal: AbortSignal): Promise<AgentRunResult> {
    emit(runId, { type: "run.started", payload: { status: "running" } });
    let outcome: AgentOutcome = cancelled;
    try {
      if (!signal.aborted) {
        outcome = await adapter.run(text, signal, (event) => {
          if (!signal.aborted) emit(runId, event);
        });
      }
    } catch {
      outcome = runtimeFailure;
    }

    if (signal.aborted) outcome = cancelled;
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
      return { ...outcome, runId };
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
    async run(text) {
      if (closing) throw Object.assign(new Error("The runtime is disposed."), { code: "disposed" });
      if (active) throw Object.assign(new Error("The runtime is busy."), { code: "busy" });

      const controller = new AbortController();
      const runId = randomUUID();
      status = "running";
      const result = Promise.resolve().then(() => execute(runId, text, controller.signal));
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
