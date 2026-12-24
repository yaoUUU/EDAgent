import assert from "node:assert/strict";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

let requests = 0;
globalThis.fetch = async (url, options): Promise<Response> => {
  requests++;
  assert.equal(String(url), "https://api.deepseek.com/chat/completions");
  assert.equal(options?.method, "POST");
  assert.equal(new Headers(options.headers).get("authorization"), "Bearer fixture");
  assert.ok(options.signal instanceof AbortSignal);
  assert.ok(typeof options.body === "string");
  const body: unknown = JSON.parse(options.body);
  assert.ok(record(body));
  assert.equal(body.model, process.env.EXPECT_MODEL ?? "deepseek-flash");
  assert.equal(body.stream, true);
  assert.ok(record(body.stream_options) && body.stream_options.include_usage === true);
  assert.ok(Array.isArray(body.messages));
  const first: unknown = body.messages[0];
  const last: unknown = body.messages.at(-1);
  assert.ok(record(first) && first.role === "system" && typeof first.content === "string");
  assert.match(first.content, /EDAgent Template Agent/);
  assert.ok(record(last) && last.role === "user" && typeof last.content === "string");
  assert.match(last.content, /检验批质量验收记录/);

  const scenario = process.env.TEST_FAILURE;
  if (scenario === "network") throw new TypeError("fixture connection detail");
  if (scenario && /^\d+$/.test(scenario)) {
    return new Response("Authorization: Bearer fixture private-body", { status: Number(scenario) });
  }
  const chunks: unknown[] = [
    { choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "hidden reasoning" } }] },
    { choices: [{ index: 0, delta: { content: "记录" } }] },
    { choices: [{ index: 0, delta: { content: "验收结果。" }, finish_reason: scenario === "length" ? "length" : "stop" }] },
  ];
  if (scenario !== "missing") {
    chunks.push({ choices: [], usage: {
      prompt_tokens: 35, prompt_cache_hit_tokens: 10, prompt_tokens_details: { cache_write_tokens: 3 },
      completion_tokens: 6, total_tokens: 41,
    } });
  }
  return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "Content-Type": "text/event-stream" },
  });
};

process.on("exit", () => {
  if (requests !== Number(process.env.EXPECT_REQUESTS)) process.exitCode = 2;
});
