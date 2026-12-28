import { initialize } from "@edagent/harness";
import { checkPiDependencies } from "@edagent/pi-adapter";
import { runCli } from "./cli.js";
import { app, createTemplateSession, createTemplateAgent, providerLabels, type ProviderMode } from "./config.js";

const question = "请用一句话说明检验批质量验收记录的用途。";

async function runDemo(mode?: ProviderMode) {
  const { runtime, provider, model } = createTemplateAgent(mode);
  const live = provider !== "mock";
  console.log(`${app.project} · ${app.name}\n${app.title}\n`);
  console.log(`Runtime: Pi Agent Core\nProvider: ${providerLabels[provider]}\nModel: ${model}\nStatus: Ready`);
  if (live) console.log(`\n用户：\n${question}\n\nEDAgent：`);

  let streamed = false;
  const unsubscribe = runtime.subscribe((event) => {
    if (!live) {
      const detail = event.type === "message.delta" ? ` ${event.payload.text}` : "";
      console.log(`[${event.type}]${detail}`);
    } else if (event.type === "message.delta" && event.payload.text) {
      process.stdout.write(event.payload.text);
      streamed = true;
    }
  });
  const cancel = () => runtime.cancel();
  process.on("SIGINT", cancel);
  try {
    const result = await runtime.run(live ? question : "Say hello.");
    const { metrics, usage } = result;
    if (result.status === "completed") {
      if (!streamed) process.stdout.write(result.message.text);
      if (!live) {
        console.log();
        return;
      }
      console.log(`\n\nStatus: Completed\nDuration: ${metrics.durationMs} ms`);
    } else {
      const cancelled = result.status === "cancelled";
      console.error(`\n\nStatus: ${cancelled ? "Cancelled" : "Failed"}\nDuration: ${metrics.durationMs} ms`);
      console.error(`${result.error.code}: ${result.error.message}`);
      process.exitCode = cancelled ? 130 : 1;
    }
    console.log(`Input Tokens: ${usage?.inputTokens ?? "N/A"}\nOutput Tokens: ${usage?.outputTokens ?? "N/A"}`);
    console.log(`Total Tokens: ${usage?.totalTokens ?? "N/A"}`);
    console.log(`Cache Read Tokens: ${usage?.cacheReadTokens ?? "N/A"}\nCache Write Tokens: ${usage?.cacheWriteTokens ?? "N/A"}`);
    const first = metrics.firstTokenLatencyMs;
    console.log(`First Token Latency: ${first === undefined ? "N/A" : first + " ms"}\nRun ID: ${result.runId}`);
  } finally {
    process.off("SIGINT", cancel);
    unsubscribe();
    await runtime.dispose();
  }
}

try {
  const flags = process.argv.slice(2);
  const demo = flags.includes("--demo");
  if (flags.includes("--cli")) {
    await runCli(createTemplateSession(flags.includes("--mock") ? "mock" : undefined));
  } else if (demo || (!flags.includes("--live") && !flags.includes("--run"))) {
    console.log(JSON.stringify(initialize(app.project, checkPiDependencies), null, 2));
    if (demo) await runDemo("mock");
  } else {
    await runDemo(flags.includes("--live") ? "deepseek" : undefined);
  }
} catch (error) {
  const reason = error instanceof Error && "code" in error && error.code === "config_error"
    ? `config_error: ${error.message}` : "runtime_error: 应用执行失败。";
  console.error(`Status: Failed\n${reason}`);
  process.exitCode = 1;
}
