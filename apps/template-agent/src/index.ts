import { createAgentRuntime, initialize } from "@edagent/harness";
import { checkPiDependencies, createDeepSeekProvider, createMockModelProvider, createPiAdapter } from "@edagent/pi-adapter";

async function runLive() {
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) {
    console.error("Status: Failed\n请在环境变量或根目录 .env 中配置 DEEPSEEK_API_KEY。");
    process.exitCode = 1;
    return;
  }
  const provider = createDeepSeekProvider(apiKey);
  const runtime = createAgentRuntime(createPiAdapter(
    { systemPrompt: "你是 EDAgent 工程资料智能助手。用简洁、准确的中文回答工程电子档案问题。" },
    provider,
  ));
  const question = "你好，请介绍一下工程电子档案中，检验批质量验收记录的主要用途。";
  console.log("EDAgent · 工程资料智能助手\n");
  console.log(`Runtime: Pi Agent Core\nProvider: DeepSeek\nModel: ${provider.model.id}\nStatus: Ready`);
  console.log(`\n用户：\n${question}\n\nEDAgent：`);
  let streamed = false;
  const unsubscribe = runtime.subscribe((event) => {
    if (event.type === "message.delta") {
      process.stdout.write(event.payload.text);
      streamed = true;
    }
  });
  const cancel = () => runtime.cancel();
  process.on("SIGINT", cancel);
  const start = performance.now();
  try {
    const result = await runtime.run(question);
    const duration = Math.round(performance.now() - start);
    if (result.status === "completed") {
      if (!streamed) process.stdout.write(result.message.text);
      console.log(`\n\nStatus: Completed\nDuration: ${duration} ms`);
      console.log(`Input Tokens: ${result.usage?.inputTokens ?? "N/A"}\nOutput Tokens: ${result.usage?.outputTokens ?? "N/A"}`);
    } else {
      const cancelled = result.status === "cancelled";
      console.error(`\n\nStatus: ${cancelled ? "Cancelled" : "Failed"}\nDuration: ${duration} ms\n${result.error.message}`);
      process.exitCode = cancelled ? 130 : 1;
    }
  } finally {
    process.off("SIGINT", cancel);
    unsubscribe();
    await runtime.dispose();
  }
}

async function runMock() {
  const adapter = createPiAdapter(
    { systemPrompt: "You are EDAgent's Template Agent. Reply with a short greeting." },
    createMockModelProvider(),
  );
  const runtime = createAgentRuntime(adapter);
  console.log("Runtime: Pi Agent Core\nProvider: Mock\nStatus: Ready");
  const unsubscribe = runtime.subscribe((event) => {
    const detail = event.type === "message.delta" ? ` ${event.payload.text}` : "";
    console.log(`[${event.type}]${detail}`);
  });

  try {
    const result = await runtime.run("Say hello.");
    if (result.status === "completed") {
      console.log(result.message.text);
    } else {
      console.error(result.error.message);
      process.exitCode = 1;
    }
  } finally {
    unsubscribe();
    await runtime.dispose();
  }
}

if (process.argv.includes("--live")) {
  await runLive();
} else {
  console.log(JSON.stringify(initialize("EDAgent", checkPiDependencies), null, 2));
  if (process.argv.includes("--demo")) await runMock();
}
