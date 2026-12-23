export interface PiDependencyStatus {
  loaded: true;
  agentCoreVersion: string;
  aiVersion: string;
}

export interface InitializationReport {
  project: string;
  runtime: {
    node: string;
    platform: NodeJS.Platform;
    arch: string;
  };
  pi: PiDependencyStatus;
}

export interface AgentConfig {
  systemPrompt: string;
}

export interface AgentMessage {
  readonly role: "assistant";
  readonly text: string;
}

export type AgentStatus = "idle" | "running" | "completed" | "failed" | "cancelled" | "disposed";

export interface AgentError {
  readonly code: "model_error" | "runtime_error" | "cancelled";
  readonly message: string;
}

export type AgentOutcome =
  | {
      readonly status: "completed";
      readonly message: AgentMessage;
      readonly usage?: { readonly inputTokens: number; readonly outputTokens: number };
    }
  | { readonly status: "failed" | "cancelled"; readonly error: AgentError };

export type AgentRunResult = AgentOutcome & { readonly runId: string };

export type AgentMessageEvent =
  | { readonly type: "message.started"; readonly payload: { readonly role: "assistant" } }
  | { readonly type: "message.delta"; readonly payload: { readonly text: string } }
  | { readonly type: "message.completed"; readonly payload: AgentMessage };

export type AgentEventData =
  | AgentMessageEvent
  | { readonly type: "run.started"; readonly payload: { readonly status: "running" } }
  | { readonly type: "run.completed"; readonly payload: AgentMessage }
  | { readonly type: "run.failed"; readonly payload: AgentError }
  | { readonly type: "run.cancelled"; readonly payload: AgentError };

export type AgentEvent = AgentEventData & {
  readonly runId: string;
  readonly timestamp: number;
};

export type AgentEventListener = (event: AgentEvent) => void | Promise<void>;

export interface AgentRuntime {
  run(text: string): Promise<AgentRunResult>;
  subscribe(listener: AgentEventListener): () => void;
  cancel(): boolean;
  getStatus(): AgentStatus;
  dispose(): Promise<void>;
}

export interface AgentAdapter {
  run(
    text: string,
    signal: AbortSignal,
    emit: (event: AgentMessageEvent) => void,
  ): Promise<AgentOutcome>;
}
