import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { runCli } from "#template-cli";
import { createTemplateSession } from "#template-config";
import { createAgentSession, createAgentRuntime } from "#harness";
import { createPiAdapter, createMockModelProvider } from "#pi-adapter";

function terminal(agent: Parameters<typeof runCli>[0]) {
  const input = new PassThrough();
  const output = new PassThrough();
  let log = "";
  output.setEncoding("utf8").on("data", chunk => { log += chunk; });
  const done = runCli(agent, input, output);
  return { input, done, log: () => log, async send(line: string) {
    input.write(line + "\r\n");
    await setImmediate();
  } };
}

test("CLI handles commands locally, streams Chinese turns once and clears state on reset", async () => {
  const agent = createTemplateSession("mock", { EDAGENT_PROVIDER: "deepseek", DEEPSEEK_API_KEY: "test-secret" });
  const { session } = agent;
  const signals = process.listenerCount("SIGINT");
  const { input, done, log, send } = terminal(agent);
  await send("  \n/help\n/status\n/history\n/usage\n/no\n/cancel");
  assert.equal(session.snapshot().usage.requests, 0);
  assert.match(log(), /\/exit 取消并退出/);
  assert.match(log(), /Agent ID: template-agent/);
  assert.match(log(), /暂无历史消息/);
  assert.match(log(), /总 Token: 未知/);
  assert.match(log(), /未知命令/);
  assert.match(log(), /没有可以取消/);
  await send("第一轮 test-secret");
  await send("第二轮");
  assert.equal(log().match(/Hello from the Mock model\./g)?.length, 2);
  await send("/history\n/status\n/usage");
  assert.match(log(), /第一轮 \[已隐藏\]/);
  assert.doesNotMatch(log(), /test-secret/);
  assert.match(log(), /已完成 2 轮，历史消息 4 条，有效上下文 2 轮/);
  assert.match(log(), /请求 2，成功 2/);
  const id = session.snapshot().sessionId;
  await send("/reset");
  assert.match(log(), /会话已重置/);
  assert.notEqual(session.snapshot().sessionId, id);
  await send("/exit");
  await done;
  assert.equal(process.listenerCount("SIGINT"), signals);
  assert.equal(input.listenerCount("data"), 0);
  assert.equal(session.snapshot().status, "disposed");
  assert.equal(session.snapshot().usage.requests, 0);
});

for (const action of ["/cancel", "SIGINT", "/reset", "/exit", "EOF"]) {
  test(`CLI ${action} during streaming cleans up and prevents concurrent input`, { timeout: 4000 }, async () => {
    const mock = createMockModelProvider([{ chunks: ["片段", "末尾"], delayMs: 30 }, { chunks: ["继续"] }]);
    const session = createAgentSession(createAgentRuntime(createPiAdapter({ systemPrompt: "test" }, mock)));
    const first = new Promise<void>(resolve => session.subscribe(e => {
      if (e.type === "message.delta") resolve();
    }));
    const { input, done, log, send } = terminal({ session, provider: "mock", model: mock.model.id });
    input.write("开始\n并发\n");
    await first;
    assert.match(log(), /当前任务正在执行/);
    if (action === "SIGINT") process.emit("SIGINT");
    else if (action === "EOF") input.end();
    else input.write(action + "\n");
    await setImmediate();
    if (action !== "EOF" && action !== "/exit") {
      assert.equal(session.history().length, 0);
      assert.equal(session.snapshot().usage.cancelled, action === "/reset" ? 0 : 1);
      await send("恢复");
      assert.equal(session.history()[1].content, "继续");
      process.emit("SIGINT");
    }
    await done;
    assert.equal(session.snapshot().status, "disposed");
    assert.doesNotMatch(log(), /末尾/);
    assert.equal(log().match(/片段/g)?.length, 1);
  });
}

test("offline DeepSeek wire messages, redaction, failure recovery and partial token totals", async t => {
  const bodies: { messages: { role: string; content: string }[] }[] = [];
  const fetch: typeof globalThis.fetch = async (_, init) => {
    assert.equal(typeof init?.body, "string");
    bodies.push(JSON.parse(String(init?.body)));
    if (bodies.length === 2) return new Response("private", { status: 401 });
    const chunks = [
      { choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "hidden", content: "回答 fix" } }] },
      { choices: [{ index: 0, delta: { content: "ture" }, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10, prompt_cache_hit_tokens: 2 } },
    ];
    return new Response(chunks.map(c => "data: " + JSON.stringify(c) + "\n\n").join("") + "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } });
  };
  t.mock.method(globalThis, "fetch", fetch);
  const agent = createTemplateSession("deepseek", { DEEPSEEK_API_KEY: "fixture" });
  const events: unknown[] = [];
  agent.session.subscribe(e => { events.push(e); });
  const { send, log, done } = terminal(agent);
  for (const line of ["甲 fixture", "丢弃", "乙 Authorization: Bearer private", "丙", "/usage", "/history"]) await send(line);
  assert.equal(bodies.length, 4);
  const messages = bodies[3].messages;
  assert.deepEqual(messages.map(m => m.role), ["system", "user", "assistant", "user", "assistant", "user"]);
  assert.deepEqual(messages.slice(1).map(m => m.content), ["甲 [已隐藏]", "回答 [已隐藏]", "乙 [已隐藏]", "回答 [已隐藏]", "丙"]);
  assert.match(log(), /model_auth_error/);
  assert.match(log(), /总 Token: 30（覆盖 3\/4/);
  assert.match(log(), /缓存读 Token: 6/);
  assert.doesNotMatch(JSON.stringify([agent.session.history(), events, bodies, log()]), /fixture|Authorization|private|hidden/);
  await send("/exit");
  await done;
});

test("terminal Ctrl+C aborts only the current request and Ctrl+D restores raw mode", { timeout: 4000 }, async () => {
  const modes: boolean[] = [];
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode(on: boolean) { modes.push(on); } });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80 });
  const agent = createTemplateSession("mock", {});
  const done = runCli(agent, input, output);
  input.write("保留\r");
  await setImmediate();
  input.write("取消\r\x03");
  await setImmediate();
  assert.equal(agent.session.snapshot().usage.cancelled, 1);
  assert.equal(agent.session.history()[0].content, "保留");
  input.write("\x04");
  await done;
  assert.deepEqual(modes, [true, false]);
  assert.equal(input.listenerCount("keypress"), 0);
});
