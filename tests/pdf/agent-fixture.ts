import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { AgentEvent, ToolResult } from "#contracts";
import { createAgentRuntime, createAgentSession } from "#harness";
import { createMockModelProvider, createPiAdapter, type MockModelStep, type PiModelProvider } from "#pi-adapter";
import { createWorkspace } from "#template-config";

export function agent(t: TestContext, root: string, maxToolCalls?: number) {
  const steps: MockModelStep[] = [];
  const mock = createMockModelProvider(steps);
  const messages: Parameters<PiModelProvider["streamFn"]>[1]["messages"][] = [];
  const adapter = createPiAdapter({ systemPrompt: "test" }, { ...mock, streamFn(model, ctx, options) {
    messages.push(structuredClone(ctx.messages));
    return mock.streamFn(model, ctx, options);
  } });
  const workspace = createWorkspace(root, 20, s => s);
  const session = createAgentSession(createAgentRuntime(adapter, { ...workspace, maxToolCalls }));
  t.after(() => session.dispose());
  const events: AgentEvent[] = [];
  session.subscribe(event => { events.push(event); });

  async function turn(input: string, name: string, args: Record<string, string | number>,
    answer: string, expected: "completed" | "denied" | "model_failure" = "completed") {
    const id = randomUUID();
    const call = { id, name, arguments: args };
    steps.push({ calls: [call], tokens: 2 }, expected === "model_failure" ?
      { error: "failed", tokens: 3 } : { chunks: [answer], tokens: 3 });
    const run = await session.run(input);
    const trace = events.filter(e => e.runId === run.runId);
    assert.equal(trace[0].type, "run.started");
    assert.equal(trace.at(-1)?.type, expected === "model_failure" ? "run.failed" : "run.completed");
    const toolEvents = trace.flatMap(e => "toolName" in e.payload ?
      [[e.type, e.payload.toolName, e.payload.toolCallId]] : []);
    assert.deepEqual(toolEvents, [["tool.started", name, id],
      [expected === "denied" ? "tool.failed" : "tool.completed", name, id]]);
    assert.equal(run.modelRequests, 2);
    assert.equal(run.toolCalls, 1);
    assert.equal(run.usage?.totalTokens, 5);
    assert.equal(run.coverage.totalTokens, 2);
    if (expected === "model_failure") assert.equal(run.status, "failed");
    else {
      assert.equal(run.status, "completed");
      assert.equal(run.message.text, answer);
    }
    const request = messages.at(-2)!;
    const prompt = String(request[0].content);
    assert.ok(request.every(message => message.role !== "toolResult"));
    const sent = messages.at(-1)!;
    const assistant = sent.at(-2);
    assert.ok(assistant?.role === "assistant");
    assert.deepEqual(assistant.content[0], { type: "toolCall", ...call });
    const last = sent.at(-1);
    assert.ok(last?.role === "toolResult" && last.toolCallId === id && last.content[0].type === "text");
    const reply: ToolResult = JSON.parse(last.content[0].text);
    if (expected === "denied") assert.deepEqual(reply, { ok: false, error: "stale_reference" });
    else assert.ok(reply.ok, JSON.stringify(reply));
    return { run, prompt, data: reply.ok ? reply.data : {} };
  }
  return { session, turn, events, messages, steps, registry: workspace.registry };
}
