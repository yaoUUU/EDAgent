import assert from "node:assert/strict";
import test from "node:test";
import type { AgentEvent } from "#contracts";
import { createTemplateAgent } from "#template-config";

test("one live DeepSeek request through Template Agent", async t => {
  const { runtime, model } = createTemplateAgent("deepseek");
  t.after(() => runtime.dispose());
  const events: AgentEvent[] = [];
  runtime.subscribe(event => { events.push(event); });
  const result = await runtime.run("请用一句话说明检验批质量验收记录的用途。");
  const key = process.env.DEEPSEEK_API_KEY?.trim();
  assert.ok(key && !JSON.stringify({ events, result }).includes(key), "Unexpected credential in public data");
  if (result.status !== "completed") assert.fail(`${result.error.code}: ${result.error.message}`);
  assert.equal(result.provider, "deepseek");
  assert.equal(result.model, model);
  assert.ok(result.runId && events.every(event => event.runId === result.runId));
  assert.equal(events.at(-1)?.type, "run.completed");
  assert.equal(events.filter(event => event.type.startsWith("run.") && event.type !== "run.started").length, 1);
  const text = events.filter(event => event.type === "message.delta").map(event => event.payload.text).join("");
  assert.ok(text.trim() && text === result.message.text, "Missing or inconsistent streamed text");
  const { firstTokenLatencyMs, durationMs } = result.metrics;
  assert.ok(Number.isFinite(durationMs) && firstTokenLatencyMs !== undefined &&
    firstTokenLatencyMs >= 0 && firstTokenLatencyMs <= durationMs);
  for (const count of Object.values(result.usage ?? {})) {
    assert.ok(Number.isSafeInteger(count) && count >= 0);
  }
  t.diagnostic(JSON.stringify({ runId: result.runId, provider: result.provider, model,
    status: result.status, metrics: result.metrics, usage: result.usage ?? "N/A" }));
});
