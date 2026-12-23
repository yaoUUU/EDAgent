import { Agent, type StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { AgentAdapter, AgentConfig, AgentMessage } from "@edagent/contracts";

export interface PiModelProvider {
  readonly model: Model<Api>;
  readonly streamFn: StreamFn;
}

function toMessage(message: AssistantMessage): AgentMessage {
  return {
    role: "assistant",
    text: message.content.flatMap((block) => block.type === "text" ? [block.text] : []).join(""),
  };
}

export function createPiAdapter({ systemPrompt }: AgentConfig, { model, streamFn }: PiModelProvider): AgentAdapter {
  return {
    async run(text, signal, emit) {
      const agent = new Agent({ initialState: { systemPrompt, model }, streamFn });
      let finalMessage: AssistantMessage | undefined;
      const unsubscribe = agent.subscribe((event) => {
        switch (event.type) {
          case "message_start":
            if (event.message.role === "assistant" &&
                event.message.stopReason !== "error" && event.message.stopReason !== "aborted") {
              emit({ type: "message.started", payload: { role: "assistant" } });
            }
            break;
          case "message_update":
            if (event.assistantMessageEvent.type === "text_delta") {
              emit({ type: "message.delta", payload: { text: event.assistantMessageEvent.delta } });
            }
            break;
          case "message_end":
            if (event.message.role === "assistant" && event.message.stopReason === "stop") {
              emit({ type: "message.completed", payload: toMessage(event.message) });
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
        if (signal.aborted || finalMessage?.stopReason === "aborted") {
          return { status: "cancelled", error: { code: "cancelled", message: "The run was cancelled." } };
        }
        if (finalMessage?.stopReason === "stop") {
          const { input, cacheRead, cacheWrite, output } = finalMessage.usage;
          return {
            status: "completed",
            message: toMessage(finalMessage),
            // Pi initializes every counter to zero before the server reports usage.
            usage: finalMessage.usage.totalTokens > 0
              ? { inputTokens: input + cacheRead + cacheWrite, outputTokens: output }
              : undefined,
          };
        }
        return {
          status: "failed",
          error: { code: "model_error", message: "The model did not complete its response." },
        };
      } finally {
        signal.removeEventListener("abort", abort);
        unsubscribe();
      }
    },
  };
}
