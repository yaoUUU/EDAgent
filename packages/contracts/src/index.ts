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
  readonly code: "config_error" | "model_auth_error" | "model_insufficient_balance"
    | "model_rate_limit" | "model_timeout" | "model_unavailable" | "model_network_error"
    | "model_output_truncated" | "model_error" | "runtime_error" | "cancelled" | "busy" | "disposed";
  readonly message: string;
}

export interface AgentUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

export interface AgentRunMetrics {
  readonly durationMs: number;
  readonly firstTokenLatencyMs?: number;
}

export type AgentOutcome = { readonly usage?: AgentUsage } & (
  | {
      readonly status: "completed";
      readonly message: AgentMessage;
    }
  | { readonly status: "failed" | "cancelled"; readonly error: AgentError }
);

export type AgentRunResult = AgentOutcome & {
  readonly runId: string;
  readonly provider?: string;
  readonly model?: string;
  readonly metrics: AgentRunMetrics;
};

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
  run(text: string, history?: readonly SessionMessage[]): Promise<AgentRunResult>;
  subscribe(listener: AgentEventListener): () => void;
  cancel(): boolean;
  getStatus(): AgentStatus;
  dispose(): Promise<void>;
}

export interface AgentAdapter {
  readonly provider?: string;
  readonly model?: string;
  run(
    text: string,
    signal: AbortSignal,
    emit: (event: AgentMessageEvent) => void,
    history?: readonly SessionMessage[],
  ): Promise<AgentOutcome>;
}

export interface SessionMessage {
  readonly role: "user" | "assistant";
  readonly content: string;
  readonly createdAt: number;
  readonly runId: string;
}

export interface SessionUsage {
  readonly requests: number;
  readonly completed: number;
  readonly failed: number;
  readonly cancelled: number;
  readonly tokens: AgentUsage;
  readonly coverage: Readonly<Record<keyof AgentUsage, number>>;
}

export interface SessionSnapshot {
  readonly sessionId: string;
  readonly status: AgentStatus;
  readonly messageCount: number;
  readonly contextTurns: number;
  readonly lastRunId?: string;
  readonly lastMetrics?: AgentRunMetrics;
  readonly lastError?: AgentError["code"];
  readonly usage: SessionUsage;
}

export interface AgentSession extends Pick<AgentRuntime, "cancel" | "subscribe" | "dispose"> {
  run(text: string): Promise<AgentRunResult>;
  snapshot(): SessionSnapshot;
  history(): readonly SessionMessage[];
  reset(): Promise<void>;
}
