globalThis.fetch = async (url, options) => {
  const body = JSON.parse(options.body);
  if (String(url) !== "https://api.deepseek.com/chat/completions" ||
      new Headers(options.headers).get("authorization") !== "Bearer fixture" ||
      body.model !== "deepseek-flash" || !body.stream || !body.stream_options?.include_usage ||
      !body.messages.at(-1).content.includes("检验批质量验收记录")) {
    return new Response("Unexpected request", { status: 400 });
  }
  if (process.env.TEST_FAILURE) return new Response("fixture", { status: 401 });
  const chunks = [
    { choices: [{ index: 0, delta: { role: "assistant", content: "记录" } }] },
    { choices: [{ index: 0, delta: { content: "验收结果。" }, finish_reason: "stop" }] },
    { choices: [], usage: { prompt_tokens: 35, prompt_cache_hit_tokens: 10, completion_tokens: 6, total_tokens: 41 } },
  ];
  return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "Content-Type": "text/event-stream" },
  });
};
