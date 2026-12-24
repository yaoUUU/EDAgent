import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { AgentEvent } from "#contracts";
import { createTemplateSession } from "#template-config";

test("live DeepSeek remembers a random session identifier across two streamed runs", async t => {
  const { session } = createTemplateSession("deepseek");
  t.after(() => session.dispose());
  const { sessionId } = session.snapshot();
  const marker = randomUUID();
  const ids = new Set<string>();
  let total = 0;
  const events: AgentEvent[] = [];
  session.subscribe(event => { events.push(event); });
  for (const input of [`请记住本次会话的测试标识为 ${marker}，仅回复已记住。`, "刚才提供的测试标识是什么？仅回复标识。"]) {
    events.length = 0;
    const result = await session.run(input);
    if (result.status !== "completed") assert.fail(result.error.code);
    assert.equal(result.provider, "deepseek");
    assert.equal(session.snapshot().sessionId, sessionId);
    ids.add(result.runId);
    assert.ok(events.every(e => e.runId === result.runId));
    assert.deepEqual(events.filter(e => e.type.startsWith("run.")).map(e => e.type), ["run.started", "run.completed"]);
    const text = events.filter(e => e.type === "message.delta").map(e => e.payload.text).join("");
    assert.ok(text.trim() && text === result.message.text);
    if (!input.includes(marker)) assert.ok(text.includes(marker), "未能复述本次会话的测试标识");
    assert.ok(result.usage?.totalTokens);
    total += result.usage.totalTokens;
  }
  assert.equal(ids.size, 2);
  const { usage } = session.snapshot();
  assert.equal(usage.completed, 2);
  assert.equal(usage.coverage.totalTokens, 2);
  assert.equal(usage.tokens.totalTokens, total);
});
