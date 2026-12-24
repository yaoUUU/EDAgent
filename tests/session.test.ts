import assert from "node:assert/strict";
import test from "node:test";
import { createAgentRuntime, createAgentSession } from "#harness";
import { createMockModelProvider, createPiAdapter, type MockModelStep, type PiModelProvider } from "#pi-adapter";
import { createTemplateSession } from "#template-config";
import type { AgentMessageEvent } from "#contracts";

function fixture(steps: MockModelStep[], limits = {}, modelTimeoutMs?: number) {
  const mock = createMockModelProvider(steps);
  const requests: Parameters<PiModelProvider["streamFn"]>[1]["messages"][] = [];
  const adapter = createPiAdapter({ systemPrompt: "系统" }, {
    ...mock,
    streamFn(model, context, options) {
      requests.push(structuredClone(context.messages));
      return mock.streamFn(model, context, options);
    },
  });
  const session = createAgentSession(createAgentRuntime(adapter, { modelTimeoutMs }), limits);
  return { session, requests };
}

function expected(...values: string[]) {
  return [{ role: "system", content: "系统" }, ...values.map((content, i) =>
    i % 2 ? { role: "assistant", content: [{ type: "text", text: content }] } : { role: "user", content })];
}

function roles(messages: Parameters<PiModelProvider["streamFn"]>[1]["messages"]) {
  return messages.map(({ role, content }) => ({ role, content }));
}

test("Pi stream receives a single system message, previous pairs and exactly one current input", async t => {
  const { session, requests } = fixture([{ chunks: ["A", "1"] }, { chunks: ["B"] }]);
  const other = fixture([]);
  t.after(() => Promise.all([session.dispose(), other.session.dispose()]).then(() => {}));
  const id = session.snapshot().sessionId;
  assert.notEqual(other.session.snapshot().sessionId, id);
  const first = await session.run("一");
  await other.session.run("独立");
  const second = await session.run("二");
  const third = await session.run("三");
  assert.equal(new Set([first.runId, second.runId, third.runId, id]).size, 4);
  assert.deepEqual(requests.map(roles), [expected("一"), expected("一", "A1", "二"), expected("一", "A1", "二", "B", "三")]);
  assert.deepEqual(other.requests.map(roles), [expected("独立")]);
  assert.equal(session.snapshot().sessionId, id);
  const history = session.history();
  assert.deepEqual(history.map(m => m.runId), [first, second, third].flatMap(r => [r.runId, r.runId]));
  assert.equal(Reflect.set(history[0], "content", "altered"), false);
  Reflect.set(history, "length", 0);
  Reflect.set(session.snapshot().usage, "requests", 20);
  assert.equal(session.history().length, 6);
  assert.equal(session.snapshot().usage.requests, 3);
  await session.reset();
  assert.notEqual(session.snapshot().sessionId, id);
  assert.equal(session.snapshot().usage.requests, 0);
  assert.deepEqual(session.history(), []);
  assert.equal(other.session.history().length, 2);
  assert.equal((await session.run("新")).model, first.model);
  assert.deepEqual(roles(requests[3]), expected("新"));
  await session.dispose();
  await assert.rejects(session.run("拒绝"), { code: "disposed" });
});

for (const mode of ["failed", "cancelled", "timeout"]) {
  test(`${mode} turn stays outside subsequent Pi context`, async t => {
    const { session, requests } = fixture([{ chunks: ["好"] }, mode === "failed" ? { error: "private" }
      : { chunks: ["partial", "tail"], delayMs: mode === "timeout" ? 2000 : 5 }], {}, 500);
    t.after(() => session.dispose());
    await session.run("一");
    const off = session.subscribe(e => {
      if (mode === "cancelled" && e.type === "message.delta") session.cancel();
    });
    const task = session.run("丢弃");
    await assert.rejects(session.run("并发"), { code: "busy" });
    const result = await task;
    off();
    assert.equal(result.status, mode === "cancelled" ? "cancelled" : "failed");
    if (mode === "timeout") assert.equal(session.snapshot().lastError, "model_timeout");
    assert.equal(session.snapshot().usage[result.status], 1);
    assert.equal((await session.run("继续")).status, "completed");
    assert.deepEqual(roles(requests[2]), expected("一", "好", "继续"));
  });
}

for (const limits of [{ maxTurns: 1 }, { maxChars: 5 }]) {
  test(`complete Pi history suffix under ${JSON.stringify(limits)}`, async t => {
    const { session, requests } = fixture([{ chunks: ["a"] }, { chunks: ["bb"] }], limits);
    t.after(() => session.dispose());
    await session.run("一");
    await session.run("二");
    assert.equal(session.snapshot().contextTurns, limits.maxTurns ?? 2);
    if (limits.maxChars) await assert.rejects(session.run("123456"), { code: "invalid_input" });
    await session.run("三三");
    assert.deepEqual(roles(requests[2]), expected("二", "bb", "三三"));
    assert.equal(session.history().length, 6);
  });
}

test("rejects invalid context settings before startup", () => {
  for (const name of ["EDAGENT_MAX_CONTEXT_TURNS", "EDAGENT_MAX_CONTEXT_CHARS"]) {
    for (const raw of ["-1", "0", "1.5", "1e3", "", "99999999999999999"]) {
      assert.throws(() => createTemplateSession("mock", { [name]: raw }), { code: "config_error" });
    }
  }
});

test("late callbacks cannot cross reset, retained history is bounded and usage counts partial coverage", async t => {
  let late: ((event: AgentMessageEvent) => void) | undefined;
  let calls = 0;
  const session = createAgentSession(createAgentRuntime({
    async run(_, signal, emit) {
      calls++;
      if (calls === 1) {
        late = emit;
        await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      }
      late?.({ type: "message.delta", payload: { text: "stale" } });
      return { status: "completed", message: { role: "assistant", text: "ok" },
        usage: calls === 2 ? { totalTokens: 7 } : { totalTokens: 5, inputTokens: 3 } };
    },
  }));
  t.after(() => session.dispose());
  let deltas = 0;
  session.subscribe(e => { if (e.type === "message.delta") deltas++; });
  const running = session.run("old");
  await Promise.resolve();
  await session.reset();
  assert.equal((await running).status, "cancelled");
  for (let i = 0; i < 201; i++) await session.run(String(i));
  assert.equal(deltas, 0);
  assert.equal(session.history().length, 400);
  assert.equal(session.history()[0].content, "1");
  const { usage } = session.snapshot();
  assert.deepEqual(usage.tokens, { totalTokens: 1007, inputTokens: 600 });
  assert.equal(usage.coverage.inputTokens, 200);
  assert.equal(usage.coverage.totalTokens, 201);
});
