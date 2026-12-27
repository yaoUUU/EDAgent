import type { ToolContext, ToolData, ToolDefinition, ToolError, ToolResult, ToolSpec } from "@edagent/contracts";

export class ToolFailure extends Error {
  constructor(readonly code: ToolError) { super(code); }
}

function record(value: unknown): value is ToolData {
  return !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}

// The public schema subset deliberately forbids implicit conversions, including numeric strings.
function valid(spec: ToolSpec, args: unknown): args is ToolData {
  const { properties, required } = spec.parameters;
  return record(args) && required.every(key => Object.hasOwn(args, key)) &&
    Object.entries(args).every(([key, value]) => {
      if (!Object.hasOwn(properties, key)) return false;
      const field = properties[key];
      return field.type === "string"
        ? typeof value === "string" && value.length <= (field.maxLength ?? 1024) &&
          (!field.enum || field.enum.includes(value))
        : typeof value === "number" && Number.isSafeInteger(value) &&
          value >= (field.minimum ?? -Infinity) && value <= (field.maximum ?? Infinity);
    });
}

export class ToolRegistry {
  private readonly entries = new Map<string, ToolDefinition>();

  register(tool: ToolDefinition) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(tool.name) || this.entries.has(tool.name))
      throw new Error("工具名称非法或重复。");
    if (tool.timeoutMs !== undefined && (!Number.isInteger(tool.timeoutMs) || tool.timeoutMs < 1 || tool.timeoutMs > 2147483647))
      throw new Error("工具时限非法。");
    this.entries.set(tool.name, tool);
  }

  get(name: string) { return this.entries.get(name); }

  accepts(name: string, args: unknown): args is ToolData {
    const tool = this.get(name);
    return !!tool && valid(tool, args);
  }

  list(): ToolSpec[] {
    return [...this.entries.values()].map(({ name, description, parameters }) =>
      ({ name, description, parameters: structuredClone(parameters) }));
  }

  async execute(name: string, args: unknown, context: ToolContext, timeoutMs = 10000): Promise<ToolResult> {
    const tool = this.get(name);
    if (!tool) return { ok: false, error: "unknown_tool" };
    if (!valid(tool, args)) return { ok: false, error: "invalid_arguments" };
    const deadline = new AbortController();
    const signal = deadline.signal;
    const forward = () => deadline.abort(context.signal.reason);
    if (context.signal.aborted) forward();
    else context.signal.addEventListener("abort", forward, { once: true });
    const timer = setTimeout(() => deadline.abort(new ToolFailure("tool_timeout")), tool.timeoutMs ?? timeoutMs);
    const stopped = (): ToolResult => ({ ok: false, error: signal.reason instanceof ToolFailure ? "tool_timeout" : "cancelled" });
    let cancel!: () => void;
    const aborted = new Promise<undefined>(resolve => { cancel = () => resolve(undefined); });
    signal.addEventListener("abort", cancel, { once: true });
    try {
      if (signal.aborted) return stopped();
      const pending = tool.execute(args, { ...context, signal });
      // A writer must settle before we can report whether publication happened.
      const data = tool.committedId || tool.awaitCleanup ? await pending : await Promise.race([pending, aborted]);
      if (signal.aborted && !tool.committedId) return stopped();
      if (!record(data) || !tool.validateResult(data, args)) return { ok: false, error: "invalid_result" };
      const json = JSON.stringify(data, (_, v: unknown) => {
        if (v === null || typeof v === "boolean" || typeof v === "string" ||
            (typeof v === "number" && Number.isFinite(v)) || record(v) || Array.isArray(v)) return v;
        throw new ToolFailure("invalid_result");
      });
      if (json.length > 32768) return { ok: false, error: "invalid_result" };
      return { ok: true, data: JSON.parse(json), committedId: tool.committedId?.(data) };
    } catch (error) {
      if (error instanceof ToolFailure && error.code === "cleanup_failed") return { ok: false, error: error.code };
      return signal.aborted ? stopped() : { ok: false, error: error instanceof ToolFailure ? error.code : "tool_failed" };
    } finally {
      context.signal.removeEventListener("abort", forward);
      signal.removeEventListener("abort", cancel);
      clearTimeout(timer);
    }
  }
}
