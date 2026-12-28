import assert from "node:assert/strict";
import test from "node:test";
import { createModelConfiguration, createTemplateSession } from "#template-config";
import { workspace } from "./fixtures/workspace.js";

const env = {
  EDAGENT_PROVIDER: "bailian", DASHSCOPE_API_KEY: "bailian-fixture-secret",
  DEEPSEEK_API_KEY: "deepseek-fixture-secret", EDAGENT_TIMEOUT_MS: "4000",
};

test("online inventory configuration resolves Bailian and keeps explicit offline and DeepSeek modes", () => {
  const config = createModelConfiguration(undefined, env, true);
  assert.equal(config.source.model.id, "qwen4-max");
  assert.equal(config.source.model.provider, "bailian");
  assert.equal(config.bailianThinking, false);
  assert.equal(createModelConfiguration(undefined, { ...env, EDAGENT_BAILIAN_THINKING: "true" }).bailianThinking, true);
  assert.equal(config.modelTimeoutMs, 4000);
  assert.equal(config.sanitize(env.DASHSCOPE_API_KEY + " " + env.DEEPSEEK_API_KEY), "[已隐藏] [已隐藏]");
  assert.equal(createModelConfiguration("deepseek", env).source.model.id, "deepseek-flash");
  assert.equal(createModelConfiguration("mock", env).source.model.id, "edagent-mock");
  assert.throws(() => createModelConfiguration("mock", env, true), { code: "config_error" });
  for (const override of [
    { DASHSCOPE_API_KEY: "" }, { EDAGENT_MODEL: "deepseek-flash" },
    { DASHSCOPE_BASE_URL: "http://example.test/v1" },
    { DASHSCOPE_BASE_URL: "https://example.test/v1?secret=value" },
    { DASHSCOPE_BASE_URL: "https://example.test/v1/chat/completions" },
    { EDAGENT_BAILIAN_THINKING: "on" },
  ]) {
    assert.throws(() => createModelConfiguration(undefined, { ...env, ...override }), { code: "config_error" });
  }
});

for (const thinking of [undefined, "true"] as const) test(
  "Bailian CLI session streams tool calls and usage through Pi with thinking " + (thinking ?? "off"), async t => {
  const { root } = await workspace(t);
  const agent = createTemplateSession(undefined, { ...env, EDAGENT_BAILIAN_THINKING: thinking, EDAGENT_WORKSPACE_DIR: root,
    DASHSCOPE_BASE_URL: "https://workspace.example.test/compatible-mode/v1/" });
  t.after(() => agent.session.dispose());
  assert.equal(agent.provider, "bailian");
  assert.equal(agent.model, "qwen4-max");
  const emitted: string[] = [];
  agent.session.subscribe(event => {
    if (event.type === "message.delta") emitted.push(event.payload.text);
  });
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (url: URL | Request | string, options?: RequestInit) => {
    requests++;
    assert.equal(String(url), "https://workspace.example.test/compatible-mode/v1/chat/completions");
    assert.equal(new Headers(options?.headers).get("authorization"), "Bearer " + env.DASHSCOPE_API_KEY);
    assert.ok(options?.signal instanceof AbortSignal);
    assert.equal(typeof options.body, "string");
    const body = JSON.parse(String(options.body));
    assert.equal(body.model, "qwen4-max");
    assert.equal(body.stream, true);
    assert.equal(body.enable_thinking, thinking === "true");
    assert.equal(body.reasoning_effort, undefined);
    assert.equal(body.stream_options.include_usage, true);
    assert.equal(body.messages[0].role, "system");
    assert.ok(!JSON.stringify(body).includes("fixture-secret"));
    assert.ok(body.tools.some((tool: { function: { name: string } }) => tool.function.name === "list_workspace_files"));
    if (requests === 2) {
      if (thinking) assert.equal(body.messages.at(-2).reasoning_content, "fixture reasoning");
      assert.equal(body.messages.at(-1).role, "tool");
      assert.equal(body.messages.at(-1).tool_call_id, "call_list");
      assert.equal(JSON.parse(body.messages.at(-1).content).ok, true);
    }
    const choices = requests === 1 ? [
      { delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_list", type: "function",
        function: { name: "list_workspace_files", arguments: "{}" } }] }, finish_reason: "tool_calls" },
    ] : [
      { delta: { role: "assistant", content: "已核对 bailian-fixture-" } },
      { delta: { content: "secret。" }, finish_reason: "stop" },
    ];
    const chunks: unknown[] = choices.map(choice => ({ choices: [{ index: 0, ...choice }] }));
    if (thinking && requests === 1) {
      chunks.unshift({ choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "fixture reasoning" },
        finish_reason: undefined }] });
    }
    return new Response([...chunks, { choices: [], usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 } }]
      .map(chunk => "data: " + JSON.stringify(chunk) + "\n\n").join("") + "data: [DONE]\n\n",
    { headers: { "Content-Type": "text/event-stream" } });
  });
  const result = await agent.session.run("需要核对工作区文件，请用工具查询后回复。");
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.equal(result.provider, "bailian");
  assert.equal(result.modelRequests, 2);
  assert.equal(result.toolCalls, 1);
  assert.equal(result.usage?.totalTokens, 200);
  assert.equal(requests, 2);
  assert.equal(result.message.text, "已核对 [已隐藏]。");
  assert.equal(emitted.join(""), result.message.text);
  assert.ok(!JSON.stringify(result).includes("fixture reasoning"));
});
