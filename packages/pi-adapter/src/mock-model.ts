import { setTimeout } from "node:timers/promises";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
} from "@earendil-works/pi-ai";
import type { PiModelProvider } from "./adapter.js";

export type MockModelStep = { readonly delayMs?: number; readonly tokens?: number } & (
  | { readonly chunks: readonly string[] }
  | { readonly calls: { id: string; name: string; arguments: Record<string, string | number | boolean | null> }[] }
  | { readonly error: string }
);

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const model: Model<Api> = {
  id: "edagent-mock",
  name: "EDAgent Mock",
  api: "edagent-mock",
  provider: "mock",
  baseUrl: "",
  input: ["text"],
  reasoning: false,
  cost,
  contextWindow: 4096,
  maxTokens: 1024,
};
const defaultStep = { chunks: ["Hello", " from the Mock model."] };

async function produce(
  stream: AssistantMessageEventStream,
  step: MockModelStep,
  signal?: AbortSignal,
): Promise<void> {
  const timestamp = Date.now();
  let text = "";
  const message = (stopReason: AssistantMessage["stopReason"]): AssistantMessage => ({
    role: "assistant",
    content: [{ type: "text", text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    stopReason,
    usage: { ...cost, input: step.tokens ?? 0, totalTokens: step.tokens ?? 0, cost: { ...cost, total: 0 } },
    timestamp,
  });
  const wait = async () => {
    if (step.delayMs) await setTimeout(step.delayMs, undefined, { signal });
    signal?.throwIfAborted();
  };

  try {
    await wait();
    if ("error" in step) throw new Error(step.error);

    stream.push({ type: "start", partial: message("pending") });
    if ("calls" in step) {
      const reply = message("toolUse");
      reply.content = step.calls.map(call => ({ type: "toolCall", ...call }));
      stream.push({ type: "done", reason: "toolUse", message: reply });
      return;
    }
    stream.push({ type: "text_start", contentIndex: 0, partial: message("pending") });
    for (const delta of step.chunks) {
      await wait();
      text += delta;
      stream.push({ type: "text_delta", contentIndex: 0, delta, partial: message("pending") });
    }
    stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message("pending") });
    stream.push({ type: "done", reason: "stop", message: message("stop") });
  } catch (error) {
    const reason = signal?.aborted ? "aborted" : "error";
    stream.push({
      type: "error",
      reason,
      error: { ...message(reason), errorMessage: error instanceof Error ? error.message : String(error) },
    });
  } finally {
    stream.end();
  }
}

export function createMockModelProvider(steps: readonly MockModelStep[] = []): PiModelProvider {
  let call = 0;
  return {
    model,
    streamFn(_model, _context, options) {
      const stream = createAssistantMessageEventStream();
      void produce(stream, steps[call++] ?? defaultStep, options?.signal);
      return stream;
    },
  };
}
