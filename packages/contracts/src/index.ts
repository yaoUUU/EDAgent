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
    | "model_output_truncated" | "model_error" | "run_timeout" | "tool_limit" | "budget_exhausted" | "runtime_error" | ToolError | "busy" | "disposed";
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
  readonly modelRequests: number;
  readonly toolCalls: number;
  readonly coverage: Partial<Record<keyof AgentUsage, number>>;
  readonly committedIds: readonly string[];
};

export type AgentMessageEvent =
  | { readonly type: "message.started"; readonly payload: { readonly role: "assistant" } }
  | { readonly type: "message.delta"; readonly payload: { readonly text: string } }
  | { readonly type: "message.completed"; readonly payload: AgentMessage };

export type AgentEventData =
  | ToolEvent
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
  run(text: string, history?: readonly SessionMessage[], sessionId?: string): Promise<AgentRunResult>;
  tools?(): ToolSpec[];
  resetTools?(): void;
  subscribe(listener: AgentEventListener): () => void;
  cancel(): boolean;
  getStatus(): AgentStatus;
  dispose(): Promise<void>;
}

export interface AgentAdapter {
  readonly tracksRequests?: boolean;
  readonly provider?: string;
  readonly model?: string;
  run(
    text: string,
    signal: AbortSignal,
    emit: (event: AgentMessageEvent) => void,
    history?: readonly SessionMessage[],
    control?: RunControl,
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
  readonly modelRequests: number;
  readonly toolCalls: number;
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

export interface AgentSession extends Pick<AgentRuntime, "tools" | "cancel" | "subscribe" | "dispose"> {
  run(text: string): Promise<AgentRunResult>;
  snapshot(): SessionSnapshot;
  history(): readonly SessionMessage[];
  reset(): Promise<void>;
}


export type ToolField =
  | { type: "string"; maxLength?: number; enum?: readonly string[] }
  | { type: "integer"; minimum?: number; maximum?: number }
  | { type: "array"; minItems?: number; maxItems: number; items: ToolField }
  | ToolObject;
export interface ToolObject {
  type: "object";
  properties: Record<string, ToolField>;
  required: string[];
  additionalProperties: false;
}
export interface ToolSpec {
  name: string;
  description: string;
  parameters: ToolObject;
}
export interface ToolContext {
  runId: string;
  sessionId: string;
  toolCallId: string;
  signal: AbortSignal;
}
export type ToolData = Record<string, unknown>;
type ToolMetadata = Readonly<Record<string, string | boolean>>;
export interface ToolDefinition extends ToolSpec {
  /** Await resource release even if cancellation wins. */
  awaitCleanup?: boolean;
  timeoutMs?: number;
  execute(args: ToolData, context: ToolContext): Promise<ToolData>;
  validateResult(data: ToolData, args: ToolData): boolean;
  committedId?(data: ToolData): string;
  /** Safe, application-defined audit fields. Never forward raw tool arguments/results. */
  eventMetadata?(args: unknown, result: ToolResult): ToolMetadata | undefined;
}
export type ToolError = "unknown_tool" | "invalid_arguments" | "invalid_result" | "tool_failed"
  | "cleanup_failed" | "file_too_large" | "python_start_failed" | "python_version" | "python_script"
  | "python_protocol" | "python_input_limit" | "python_stdout_limit" | "python_stderr_limit"
  | "python_exit" | "python_failed" | "python_timeout"
  | "pdf_dependency_missing" | "pdf_empty" | "pdf_invalid" | "pdf_password_required"
  | "pdf_parse_failed" | "pdf_limit" | "artifact_invalid" | "candidate_mismatch"
  | "skill_required" | "evidence_required" | "evidence_mismatch" | "duplicate_assignment"
  | "tool_timeout" | "cancelled" | "stale_reference" | "workspace_error" | "call_conflict";
export type ToolResult = { ok: true; data: ToolData; committedId?: string } | { ok: false; error: ToolError };
export type ToolStatus = "started" | "completed" | "failed" | "cancelled";
export type ToolEvent = { [S in ToolStatus]: {
  type: `tool.${S}`;
  payload: { toolName: string; toolCallId: string; status: ToolStatus; durationMs: number;
    sessionId?: string; metadata?: ToolMetadata; error?: ToolError; committedId?: string };
} }[ToolStatus];
export interface RunControl {
  tools: ToolSpec[];
  context?: string;
  modelStart(): void;
  modelEnd(usage?: AgentUsage): void;
  toolStart(name: string, id: string, args: unknown): void;
  execute(): Promise<ToolResult>;
  toolEnd(): void;
  /** Application-defined outcome available after a required final write commits. */
  finalToolOutcome?(): AgentOutcome | undefined;
}
